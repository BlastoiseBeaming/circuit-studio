// Schematic connectivity: which pins are joined into which nets.
//
// Rules (all on one sheet unless a name joins sheets):
//  - Things that share a point are connected (wire ends, pin ends, labels).
//  - A wire end, pin end, label or junction lying ON a wire is connected to it.
//  - Two wires that merely cross are NOT connected unless a junction (or any
//    other connection point) sits on the crossing.
//  - Labels and power ports with the same name are one net, on every sheet.
import type { Net, Netlist, NetlistComponent, NetPin, Project, Rot, SchComponent, Sheet, SymbolDef, SymPin, Violation } from './types';
import { pointOnSeg, ptKey, schDir, schToWorld } from './geom';
import { findSymbol } from '../library';
import { schematicHeat } from './heat';

export interface PlacedPin {
  comp: SchComponent;
  symbol: SymbolDef;
  pin: SymPin;
  x: number;
  y: number;
  /** Direction from the connection point toward the body, in sheet space. */
  dir: Rot;
}

/** Pins of one component at their sheet positions (only the pins of its unit). */
export function componentPins(project: Pick<Project, 'symbols'>, comp: SchComponent): PlacedPin[] {
  const symbol = findSymbol(project, comp.symbolId);
  if (!symbol) return [];
  const unit = comp.unit ?? 1;
  const out: PlacedPin[] = [];
  for (const pin of symbol.pins) {
    if (pin.unit !== undefined && pin.unit !== unit) continue;
    const p = schToWorld(comp, pin.x, pin.y);
    out.push({ comp, symbol, pin, x: p.x, y: p.y, dir: schDir(comp, pin.dir) });
  }
  return out;
}

export function sheetPins(project: Pick<Project, 'symbols'>, sheet: Sheet): PlacedPin[] {
  return sheet.components.flatMap((c) => componentPins(project, c));
}

class UnionFind {
  private parent = new Map<string, string>();
  find(k: string): string {
    if (!this.parent.has(k)) {
      this.parent.set(k, k);
      return k;
    }
    let root = k;
    for (;;) {
      const p = this.parent.get(root)!;
      if (p === root) break;
      root = p;
    }
    let cur = k;
    while (cur !== root) {
      const p = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = p;
    }
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export interface NetlistResult {
  netlist: Netlist;
  /** Wire id -> net name, for highlighting. */
  wireNet: Record<string, string>;
  /** "compId:pinNumber" -> net name. */
  pinNetById: Record<string, string>;
  /** Label id -> net name. */
  labelNet: Record<string, string>;
  /** Nets that carry more than one name. */
  nameConflicts: { names: string[]; chosen: string }[];
}

const isPowerComp = (s: SymbolDef | undefined): boolean => !!s?.power;

function netNamePriority(name: string, fromPower: boolean): string {
  // Power-port names win over labels; then alphabetical for stability.
  return `${fromPower ? '0' : '1'}${name}`;
}

export function buildNetlist(project: Project): NetlistResult {
  const uf = new UnionFind();
  const nameNode = (n: string) => `name|${n}`;
  const pinsAll: { node: string; pin: PlacedPin }[] = [];
  const wireNode: Record<string, string> = {};
  const labelNode: Record<string, string> = {};
  const powerNames = new Set<string>();

  for (const sheet of project.sheets) {
    const at = (x: number, y: number) => `${sheet.id}|${ptKey(x, y)}`;
    // Every point where something can connect on this sheet.
    const points: { x: number; y: number }[] = [];
    for (const w of sheet.wires) {
      uf.union(at(w.x1, w.y1), at(w.x2, w.y2));
      wireNode[w.id] = at(w.x1, w.y1);
      points.push({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 });
    }
    for (const pp of sheetPins(project, sheet)) {
      const node = at(pp.x, pp.y);
      uf.find(node);
      points.push({ x: pp.x, y: pp.y });
      if (isPowerComp(pp.symbol)) {
        const name = pp.comp.value || pp.symbol.name;
        powerNames.add(name);
        uf.union(node, nameNode(name));
      } else {
        pinsAll.push({ node, pin: pp });
      }
    }
    for (const l of sheet.labels) {
      const node = at(l.x, l.y);
      labelNode[l.id] = node;
      points.push({ x: l.x, y: l.y });
      if (l.name) uf.union(node, nameNode(l.name));
    }
    for (const j of sheet.junctions) points.push({ x: j.x, y: j.y });
    // Anything sitting on a wire joins that wire.
    for (const w of sheet.wires) {
      const wn = at(w.x1, w.y1);
      const minX = Math.min(w.x1, w.x2) - 1e-3, maxX = Math.max(w.x1, w.x2) + 1e-3;
      const minY = Math.min(w.y1, w.y2) - 1e-3, maxY = Math.max(w.y1, w.y2) + 1e-3;
      for (const p of points) {
        if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) continue;
        if (pointOnSeg(p.x, p.y, w.x1, w.y1, w.x2, w.y2, 1e-3)) uf.union(wn, at(p.x, p.y));
      }
    }
  }

  // Names attached to each group.
  const namesByRoot = new Map<string, { name: string; power: boolean }[]>();
  const allNames = new Set<string>(powerNames);
  for (const sheet of project.sheets) for (const l of sheet.labels) if (l.name) allNames.add(l.name);
  for (const name of allNames) {
    const root = uf.find(nameNode(name));
    const list = namesByRoot.get(root) ?? [];
    list.push({ name, power: powerNames.has(name) });
    namesByRoot.set(root, list);
  }

  const pinsByRoot = new Map<string, NetPin[]>();
  for (const { node, pin } of pinsAll) {
    const root = uf.find(node);
    const list = pinsByRoot.get(root) ?? [];
    list.push({ ref: pin.comp.ref, pin: pin.pin.number, pinName: pin.pin.name, type: pin.pin.type, compId: pin.comp.id });
    pinsByRoot.set(root, list);
  }

  const nameConflicts: NetlistResult['nameConflicts'] = [];
  const rootName = new Map<string, string>();
  const nets: Net[] = [];
  const used = new Set<string>();
  const roots = new Set<string>([...pinsByRoot.keys(), ...namesByRoot.keys()]);
  // Named nets first so generated names never collide with them.
  const ordered = [...roots].sort((a, b) => Number(namesByRoot.has(b)) - Number(namesByRoot.has(a)));
  for (const root of ordered) {
    const pins = (pinsByRoot.get(root) ?? []).sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }) || a.pin.localeCompare(b.pin, undefined, { numeric: true }));
    const names = namesByRoot.get(root);
    let name: string;
    if (names?.length) {
      const sorted = [...names].sort((a, b) => netNamePriority(a.name, a.power).localeCompare(netNamePriority(b.name, b.power)));
      name = sorted[0].name;
      if (sorted.length > 1) nameConflicts.push({ names: sorted.map((n) => n.name), chosen: name });
    } else {
      if (pins.length === 0) continue;
      const first = pins[0];
      const base = `Net-(${first.ref}-${first.pinName && first.pinName !== '~' && !/^\d+$/.test(first.pinName) ? first.pinName : 'Pad' + first.pin})`;
      name = base;
      let i = 2;
      while (used.has(name)) name = `${base}_${i++}`;
    }
    used.add(name);
    rootName.set(root, name);
    if (pins.length > 0) nets.push({ name, pins, named: !!names?.length });
  }

  const pinNet: Record<string, string> = {};
  const pinNetById: Record<string, string> = {};
  for (const net of nets) {
    for (const p of net.pins) {
      pinNet[`${p.ref}.${p.pin}`] = net.name;
      pinNetById[`${p.compId}:${p.pin}`] = net.name;
    }
  }
  const wireNet: Record<string, string> = {};
  for (const [id, node] of Object.entries(wireNode)) {
    const n = rootName.get(uf.find(node));
    if (n) wireNet[id] = n;
  }
  const labelNet: Record<string, string> = {};
  for (const [id, node] of Object.entries(labelNode)) {
    const n = rootName.get(uf.find(node));
    if (n) labelNet[id] = n;
  }

  // Physical components: power ports are not parts; units of one package share a ref.
  const compMap = new Map<string, NetlistComponent>();
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      const sym = findSymbol(project, c.symbolId);
      if (isPowerComp(sym) || c.ref.startsWith('#')) continue;
      const existing = compMap.get(c.ref);
      if (existing) {
        existing.compIds.push(c.id);
        existing.footprintId ??= c.footprintId;
        existing.part ??= c.part;
      } else {
        compMap.set(c.ref, { ref: c.ref, value: c.value, footprintId: c.footprintId, part: c.part, dnp: c.dnp, compIds: [c.id] });
      }
    }
  }
  const components = [...compMap.values()].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  nets.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { netlist: { nets, components, pinNet }, wireNet, pinNetById, labelNet, nameConflicts };
}

/**
 * Points that need a visible junction dot: three or more connections meeting,
 * counting a wire that passes straight through as two.
 */
export function junctionDots(project: Pick<Project, 'symbols'>, sheet: Sheet): { x: number; y: number }[] {
  const count = new Map<string, { x: number; y: number; n: number }>();
  const bump = (x: number, y: number, n: number) => {
    const k = ptKey(x, y);
    const e = count.get(k);
    if (e) e.n += n;
    else count.set(k, { x, y, n });
  };
  for (const w of sheet.wires) {
    bump(w.x1, w.y1, 1);
    bump(w.x2, w.y2, 1);
  }
  for (const p of sheetPins(project, sheet)) bump(p.x, p.y, 1);
  for (const j of sheet.junctions) bump(j.x, j.y, 0);
  for (const e of count.values()) {
    for (const w of sheet.wires) {
      const isEnd = (Math.abs(e.x - w.x1) < 1e-3 && Math.abs(e.y - w.y1) < 1e-3) || (Math.abs(e.x - w.x2) < 1e-3 && Math.abs(e.y - w.y2) < 1e-3);
      if (!isEnd && pointOnSeg(e.x, e.y, w.x1, w.y1, w.x2, w.y2, 1e-3)) e.n += 2;
    }
  }
  return [...count.values()].filter((e) => e.n >= 3).map(({ x, y }) => ({ x, y }));
}

// -------------------------------------------------------------------- ERC

const DRIVER_TYPES = new Set(['output', 'power_out', 'bidirectional', 'tristate', 'passive', 'open_collector', 'open_emitter', 'unspecified']);

const GROUND_NAME = /^([ADP]?GND[A-Z]*|VSS[A-Z]*)$/i;
/** Two-pin parts that pass supply current along. Capacitors and crystals do not. */
const SERIES_PARTS = new Set(['R', 'L', 'D', 'FB', 'F', 'SW', 'JP']);
const BLOCKING_PARTS = new Set(['C', 'Y']);

/**
 * Nets that feed a chip's power input but have nothing to supply them, e.g. a
 * regulator expecting +5V in a design whose connector delivers VBUS. A source is
 * an output, or any pin of a connector or chip that is not itself an input;
 * supply also reaches a net through a series part from a net that has one.
 * Ground never counts: an LED from the rail to ground does not feed the rail.
 */
export function unsuppliedNets(project: Project, netlist: Netlist = buildNetlist(project).netlist): { net: Net; loads: NetPin[] }[] {
  const prefix = new Map<string, { letter: string; pins: number }>();
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      const sym = findSymbol(project, c.symbolId);
      if (sym) prefix.set(c.id, { letter: sym.refPrefix, pins: sym.pins.length });
    }
  }
  const supplied = new Set<string>();
  const links = new Map<string, string[]>();
  const ends = new Map<string, string[]>();
  for (const net of netlist.nets) {
    if (GROUND_NAME.test(net.name)) continue;
    for (const pin of net.pins) {
      const part = prefix.get(pin.compId);
      const two = part?.pins === 2;
      if (two && BLOCKING_PARTS.has(part.letter)) continue;
      if (two && SERIES_PARTS.has(part.letter)) {
        ends.set(pin.compId, [...(ends.get(pin.compId) ?? []), net.name]);
        continue;
      }
      if (pin.type !== 'power_in' && pin.type !== 'input' && pin.type !== 'no_connect') supplied.add(net.name);
    }
  }
  for (const nets of ends.values()) {
    if (nets.length !== 2 || nets[0] === nets[1]) continue;
    links.set(nets[0], [...(links.get(nets[0]) ?? []), nets[1]]);
    links.set(nets[1], [...(links.get(nets[1]) ?? []), nets[0]]);
  }
  const queue = [...supplied];
  for (let n = queue.pop(); n !== undefined; n = queue.pop()) {
    for (const m of links.get(n) ?? []) {
      if (supplied.has(m)) continue;
      supplied.add(m);
      queue.push(m);
    }
  }
  return netlist.nets
    .filter((net) => !supplied.has(net.name) && !GROUND_NAME.test(net.name))
    .map((net) => ({ net, loads: net.pins.filter((q) => q.type === 'power_in') }))
    .filter((e) => e.loads.length > 0);
}

export function runErc(project: Project): Violation[] {
  const out: Violation[] = [];
  const res = buildNetlist(project);
  const pinPos = new Map<string, { x: number; y: number; sheetId: string }>();
  const refOwners = new Map<string, SchComponent[]>();

  for (const sheet of project.sheets) {
    const pins = sheetPins(project, sheet);
    for (const pp of pins) pinPos.set(`${pp.comp.id}:${pp.pin.number}`, { x: pp.x, y: pp.y, sheetId: sheet.id });
    const ncKeys = new Set(sheet.noConnects.map((n) => ptKey(n.x, n.y)));

    for (const c of sheet.components) {
      const sym = findSymbol(project, c.symbolId);
      if (!sym) {
        out.push({ severity: 'error', code: 'missing-symbol', message: `${c.ref}: symbol "${c.symbolId}" not found`, x: c.x, y: c.y, sheetId: sheet.id, ids: [c.id] });
        continue;
      }
      if (sym.power) continue;
      if (/\?$/.test(c.ref)) out.push({ severity: 'error', code: 'unannotated', message: `${c.ref} has no number. Use Annotate`, x: c.x, y: c.y, sheetId: sheet.id, ids: [c.id] });
      const list = refOwners.get(c.ref) ?? [];
      list.push(c);
      refOwners.set(c.ref, list);
      if (!c.footprintId && sym.pins.length > 0) {
        out.push({ severity: 'warning', code: 'no-footprint', message: `${c.ref} has no footprint, so it will not appear on the board`, x: c.x, y: c.y, sheetId: sheet.id, ids: [c.id] });
      }
    }

    // Pins left unconnected.
    for (const pp of pins) {
      if (pp.symbol.power) continue;
      const netName = res.pinNetById[`${pp.comp.id}:${pp.pin.number}`];
      const net = res.netlist.nets.find((n) => n.name === netName);
      const alone = !net || (net.pins.length < 2 && !net.named);
      const flagged = ncKeys.has(ptKey(pp.x, pp.y));
      if (pp.pin.type === 'no_connect') {
        if (!alone) out.push({ severity: 'warning', code: 'nc-connected', message: `${pp.comp.ref} pin ${pp.pin.number} (${pp.pin.name}) is a no-connect pin but is wired`, x: pp.x, y: pp.y, sheetId: sheet.id, ids: [pp.comp.id] });
        continue;
      }
      if (alone && !flagged) {
        const power = pp.pin.type === 'power_in';
        out.push({
          severity: power ? 'error' : 'warning', code: 'unconnected-pin',
          message: `${pp.comp.ref} pin ${pp.pin.number}${pp.pin.name && pp.pin.name !== '~' ? ` (${pp.pin.name})` : ''} is not connected`,
          x: pp.x, y: pp.y, sheetId: sheet.id, ids: [pp.comp.id],
        });
      } else if (!alone && flagged) {
        out.push({ severity: 'warning', code: 'nc-connected', message: `${pp.comp.ref} pin ${pp.pin.number} has a no-connect flag but is wired`, x: pp.x, y: pp.y, sheetId: sheet.id, ids: [pp.comp.id] });
      }
    }

    // Wire ends that touch nothing.
    const ends = new Map<string, number>();
    const mark = (x: number, y: number) => ends.set(ptKey(x, y), (ends.get(ptKey(x, y)) ?? 0) + 1);
    for (const w of sheet.wires) {
      mark(w.x1, w.y1);
      mark(w.x2, w.y2);
    }
    for (const pp of pins) mark(pp.x, pp.y);
    for (const l of sheet.labels) mark(l.x, l.y);
    for (const w of sheet.wires) {
      for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]] as const) {
        if ((ends.get(ptKey(x, y)) ?? 0) > 1) continue;
        const onOther = sheet.wires.some((o) => o.id !== w.id && pointOnSeg(x, y, o.x1, o.y1, o.x2, o.y2, 1e-3));
        if (!onOther) out.push({ severity: 'warning', code: 'dangling-wire', message: 'Wire end is not connected to anything', x, y, sheetId: sheet.id, ids: [w.id] });
      }
    }
    for (const l of sheet.labels) {
      const touches = (ends.get(ptKey(l.x, l.y)) ?? 0) > 1 || sheet.wires.some((w) => pointOnSeg(l.x, l.y, w.x1, w.y1, w.x2, w.y2, 1e-3));
      if (!touches) out.push({ severity: 'warning', code: 'dangling-label', message: `Label "${l.name}" is not attached to a wire or pin`, x: l.x, y: l.y, sheetId: sheet.id, ids: [l.id] });
    }
  }

  for (const [ref, comps] of refOwners) {
    if (comps.length < 2 || /\?$/.test(ref)) continue;
    const units = new Set(comps.map((c) => `${c.symbolId}#${c.unit ?? 1}`));
    const sameSymbol = new Set(comps.map((c) => c.symbolId)).size === 1;
    if (!sameSymbol || units.size !== comps.length) {
      const c = comps[1];
      out.push({ severity: 'error', code: 'duplicate-ref', message: `Reference ${ref} is used by ${comps.length} components`, x: c.x, y: c.y, ids: comps.map((x) => x.id) });
    }
  }

  for (const net of res.netlist.nets) {
    const where = pinPos.get(`${net.pins[0].compId}:${net.pins[0].pin}`);
    if (net.pins.length === 1 && net.named && net.pins[0].type !== 'no_connect') {
      const p = net.pins[0];
      out.push({ severity: 'warning', code: 'single-pin-net', message: `Net ${net.name} connects only ${p.ref} pin ${p.pin}; nothing else uses that name`, ...where, ids: [p.compId] });
    }
    if (net.pins.length < 2) continue;
    if (net.named && net.pins.every((q) => q.ref === net.pins[0].ref)) {
      out.push({ severity: 'warning', code: 'single-pin-net', message: `Net ${net.name} connects only to ${net.pins[0].ref}; nothing else uses that name`, ...where, ids: [net.pins[0].compId] });
    }
    const outs = net.pins.filter((p) => p.type === 'output' || p.type === 'power_out');
    if (outs.length > 1) {
      out.push({
        severity: 'error', code: 'output-conflict',
        message: `Net ${net.name}: outputs driving each other (${outs.map((p) => `${p.ref}.${p.pin}`).join(', ')})`,
        ...pinPos.get(`${outs[0].compId}:${outs[0].pin}`), ids: outs.map((p) => p.compId),
      });
    }
    const hasDriver = net.pins.some((p) => DRIVER_TYPES.has(p.type));
    const needsPower = net.pins.filter((p) => p.type === 'power_in');
    if (!hasDriver && !net.named) {
      const kind = needsPower.length === net.pins.length ? 'power inputs' : 'inputs';
      out.push({ severity: 'warning', code: 'undriven', message: `Net ${net.name} has only ${kind} and nothing driving it`, ...where, ids: net.pins.map((p) => p.compId) });
    }
  }

  for (const { net, loads } of unsuppliedNets(project, res.netlist)) {
    if (net.pins.length < 2 && !net.named) continue; // already reported as an unconnected pin
    const pins = loads.slice(0, 4).map((q) => `${q.ref}.${q.pin}`).join(', ') + (loads.length > 4 ? ` and ${loads.length - 4} more` : '');
    out.push({
      severity: 'warning', code: 'no-supply', message: `Net ${net.name} powers ${pins} but nothing supplies it. Connect it to a regulator output, a connector or another supply net`,
      ...pinPos.get(`${loads[0].compId}:${loads[0].pin}`), ids: loads.map((q) => q.compId),
    });
  }

  for (const c of res.nameConflicts) {
    out.push({ severity: 'warning', code: 'net-names', message: `Nets ${c.names.join(', ')} are joined together; using "${c.chosen}"` });
  }
  out.push(...schematicHeat(project));
  return out;
}

/** Next free reference designator for a prefix, e.g. "R" -> "R7". */
export function nextRef(project: Project, prefix: string, extraUsed: Iterable<string> = []): string {
  const used = new Set<string>(extraUsed);
  for (const s of project.sheets) for (const c of s.components) used.add(c.ref);
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** Give numbers to every component whose reference still ends in "?". */
export function annotate(draft: Project): number {
  let changed = 0;
  const used = new Set<string>();
  for (const s of draft.sheets) for (const c of s.components) if (!/\?$/.test(c.ref)) used.add(c.ref);
  for (const s of draft.sheets) {
    const todo = s.components.filter((c) => /\?$/.test(c.ref)).sort((a, b) => a.y - b.y || a.x - b.x);
    for (const c of todo) {
      const prefix = c.ref.replace(/\?$/, '');
      let n = 1;
      while (used.has(`${prefix}${n}`)) n++;
      c.ref = `${prefix}${n}`;
      used.add(c.ref);
      changed++;
    }
  }
  return changed;
}
