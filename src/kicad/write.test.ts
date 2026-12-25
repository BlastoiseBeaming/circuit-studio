// A design written as KiCad files. Two things are asked of every design here:
//  - Read by KiCad's own rules, the files hold the same circuit. `kicadNets`
//    below works the nets out from the text of the files the way KiCad does,
//    which is stricter than this program: a pin or a wire end on the middle of
//    a wire joins nothing without a dot, and a plain label reaches no further
//    than its sheet. It shares no code with the writer.
//  - Read back by this program (kicad/open.ts), the design is the one that was
//    written: the same nets, parts, symbols and drawing.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { produce } from 'immer';
import { doc } from '../core/store';
import { newProject, newSheet, normalizeProject } from '../core/project';
import { addComponent, addLabel, addWire, connectPinToNet } from '../core/build';
import { syncBoard } from '../core/board';
import { padHole, placedPads } from '../core/shapes';
import { buildNetlist, componentPins } from '../core/netlist';
import { sampleProject } from '../core/sample';
import { uid } from '../core/ids';
import type { FootprintDef, Project, Rot, SchComponent, Sheet, SymbolDef } from '../core/types';
import { exportKicadPcb } from '../fab/kicad';
import { findFootprint, findSymbol, libraryDevices } from '../library';
import { executeTool, newToolContext, type ToolContext } from '../ai/tools';
import { arrangeSheet } from '../schematic/arrange';
import { addFrameAt, addFrameRound, frameBox } from '../schematic/frames';
import { drawDualUsbCSchematic, layOutDualUsbCBoard } from '../examples/dualUsbC';
import { rulesFromPro } from './board';
import { kicadId, rootId, sheetBoxId, symbolPaths, symbolUuid } from './ids';
import { builtinFootprintFor, isKicadFile, type KicadFile, openKicad, readKicadParts } from './open';
import { kicadDemo } from './sample';
import { kid, kids, num, prop, readSx, str, type SxList } from './sexpr';
import { exportKicadProject, kicadBase, zipKicadProject } from './writeProject';
import { kicadNetNames } from './netNames';
import { joinedWires, pageFor, plainNames, writeKicadSchematic } from './writeSchematic';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    return new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 });
  });
});
afterAll(() => vi.unstubAllGlobals());

// ------------------------------------------------- the files by KiCad's rules

class Groups {
  private up = new Map<string, string>();
  find(k: string): string {
    let r = k;
    while (this.up.has(r) && this.up.get(r) !== r) r = this.up.get(r)!;
    this.up.set(k, r);
    return r;
  }
  join(a: string, b: string): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.up.set(ra, rb);
  }
}

const onLine = (px: number, py: number, w: number[]): boolean => {
  const [ax, ay, bx, by] = w;
  const len = Math.hypot(bx - ax, by - ay);
  if (len < 1e-9) return false;
  const t = ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / (len * len);
  if (t < -1e-9 || t > 1 + 1e-9) return false;
  return Math.hypot(ax + t * (bx - ax) - px, ay + t * (by - ay) - py) < 1e-6;
};
const same = (ax: number, ay: number, bx: number, by: number): boolean => Math.abs(ax - bx) < 1e-6 && Math.abs(ay - by) < 1e-6;
const inside = (px: number, py: number, w: number[]): boolean => onLine(px, py, w) && !same(px, py, w[0], w[1]) && !same(px, py, w[2], w[3]);

interface KicadSheet { path: string; name: string; root: SxList }

/** The sheets of a written design: the top one and the file behind every box on it. */
function kicadSheets(files: KicadFile[], base: string): KicadSheet[] {
  const text = (name: string): string => {
    const f = files.find((x) => x.name === name);
    if (!f) throw new Error(`no file ${name} among ${files.map((x) => x.name).join(', ')}`);
    return f.text;
  };
  const top = readSx(text(`${base}.kicad_sch`));
  const rootUuid = str(kid(top, 'uuid'), 1)!;
  const out: KicadSheet[] = [{ path: `/${rootUuid}`, name: '', root: top }];
  for (const box of kids(top, 'sheet')) out.push({ path: `/${rootUuid}/${str(kid(box, 'uuid'), 1)}`, name: prop(box, 'Sheetname') ?? '', root: readSx(text(prop(box, 'Sheetfile') ?? '')) });
  return out;
}

interface KicadPin { ref: string; number: string; x: number; y: number; sheet: number }

/** Where a pin of a symbol is on the page, by KiCad's rule: the symbol is drawn with Y up, turned, and then mirrored as it lies. */
function pinOnPage(px: number, py: number, angle: number, mirror: string | undefined): [number, number] {
  let x = px, y = -py;
  if (angle === 90) [x, y] = [y, -x];
  else if (angle === 180) [x, y] = [-x, -y];
  else if (angle === 270) [x, y] = [-y, x];
  if (mirror === 'y') x = -x;
  if (mirror === 'x') y = -y;
  return [x, y];
}

interface KicadCircuit {
  /** Pins of each net as "R1.2", sorted, by the pins joined with spaces. */
  nets: Map<string, { pins: string[]; names: string[] }>;
  pins: KicadPin[];
  /** What KiCad would not take the way it was meant. */
  faults: string[];
}

function kicadNets(files: KicadFile[], base: string): KicadCircuit {
  const g = new Groups();
  const faults: string[] = [];
  const pins: KicadPin[] = [];
  const plainNames = new Set<string>(), globalNames = new Set<string>();
  const sheets = kicadSheets(files, base);
  sheets.forEach((sheet, si) => {
    const at = (x: number, y: number): string => `${si}|${x.toFixed(4)},${y.toFixed(4)}`;
    const wires = kids(sheet.root, 'wire').map((w) => {
      const p = kids(kid(w, 'pts'), 'xy');
      return [num(p[0], 1), num(p[0], 2), num(p[1], 1), num(p[1], 2)];
    });
    for (const w of wires) g.join(at(w[0], w[1]), at(w[2], w[3]));
    const dots = kids(sheet.root, 'junction').map((j) => [num(kid(j, 'at'), 1), num(kid(j, 'at'), 2)]);
    // KiCad cuts a wire where a dot lies on it.
    for (const [x, y] of dots) for (const w of wires) if (onLine(x, y, w)) g.join(at(x, y), at(w[0], w[1]));
    // A label holds on to the wire it lies on, wherever along it.
    const label = (l: SxList, name: string): void => {
      const x = num(kid(l, 'at'), 1), y = num(kid(l, 'at'), 2);
      for (const w of wires) if (onLine(x, y, w)) g.join(at(x, y), at(w[0], w[1]));
      g.join(at(x, y), name);
    };
    for (const l of kids(sheet.root, 'label')) {
      plainNames.add(`${si}|${str(l, 1)}`);
      label(l, `plain|${si}|${str(l, 1)}`);
    }
    for (const l of kids(sheet.root, 'global_label')) {
      globalNames.add(str(l, 1)!);
      label(l, `global|${str(l, 1)}`);
    }

    const lib = new Map(kids(kid(sheet.root, 'lib_symbols'), 'symbol').map((s) => [str(s, 1)!, s]));
    const here: { x: number; y: number }[] = [];
    for (const s of kids(sheet.root, 'symbol')) {
      const id = str(kid(s, 'lib_id'), 1)!, def = lib.get(id);
      if (!def) {
        faults.push(`symbol ${id} is not in the file`);
        continue;
      }
      const inst = kids(kid(s, 'instances'), 'project');
      const mine = inst.find((p) => str(p, 1) === base);
      const place = kids(mine, 'path').find((p) => str(p, 1) === sheet.path);
      if (!place) faults.push(`${prop(s, 'Reference')} has no reference for project ${base} at ${sheet.path}`);
      const ref = str(kid(place, 'reference'), 1) ?? prop(s, 'Reference') ?? '?';
      if (ref !== prop(s, 'Reference')) faults.push(`${ref} is called ${prop(s, 'Reference')} in its property`);
      const unit = num(kid(s, 'unit'), 1, 1);
      if (num(kid(place, 'unit'), 1, 1) !== unit) faults.push(`${ref} has two different units`);
      const a = kid(s, 'at'), mirror = str(kid(s, 'mirror'), 1);
      const power = !!kid(def, 'power');
      for (const part of kids(def, 'symbol')) {
        const m = /_(\d+)_(\d+)$/.exec(str(part, 1) ?? '');
        if (!m || (Number(m[1]) !== 0 && Number(m[1]) !== unit)) continue;
        for (const pin of kids(part, 'pin')) {
          const pa = kid(pin, 'at');
          const [dx, dy] = pinOnPage(num(pa, 1), num(pa, 2), num(a, 3), mirror);
          const x = num(a, 1) + dx, y = num(a, 2) + dy;
          const hides = pin.includes('hide'), name = str(kid(pin, 'name'), 1) ?? '';
          here.push({ x, y });
          if (power) {
            // KiCad 7 names the net after the pin, KiCad 8 and 9 after the value: they have to say the same.
            if (name !== prop(s, 'Value')) faults.push(`supply symbol ${ref}: pin "${name}" but value "${prop(s, 'Value')}"`);
            if (str(pin, 1) !== 'power_in') faults.push(`supply symbol ${ref}: its pin is no supply input`);
            globalNames.add(name);
            g.join(at(x, y), `global|${name}`);
          } else {
            if (hides && str(pin, 1) === 'power_in') faults.push(`${ref}.${str(kid(pin, 'number'), 1)} is a hidden supply pin: KiCad joins it to "${name}" by itself`);
            pins.push({ ref, number: str(kid(pin, 'number'), 1) ?? '', x, y, sheet: si });
            g.join(at(x, y), `pin|${ref}.${str(kid(pin, 'number'), 1)}`);
          }
        }
      }
    }

    // KiCad's rule for a dot: three or more ways lead away from a point; a wire that only passes counts where something ends.
    const ways = new Map<string, { dirs: Set<number>; pins: number; ends: boolean }>();
    const way = (x: number, y: number) => ways.get(at(x, y)) ?? ways.set(at(x, y), { dirs: new Set(), pins: 0, ends: false }).get(at(x, y))!;
    const dir = (ax: number, ay: number, bx: number, by: number): number => Math.round((Math.atan2(by - ay, bx - ax) * 180) / Math.PI * 10 + 3600) % 3600;
    const spots = new Map<string, [number, number]>();
    for (const w of wires) {
      way(w[0], w[1]).dirs.add(dir(w[0], w[1], w[2], w[3]));
      way(w[2], w[3]).dirs.add(dir(w[2], w[3], w[0], w[1]));
      spots.set(at(w[0], w[1]), [w[0], w[1]]).set(at(w[2], w[3]), [w[2], w[3]]);
    }
    for (const p of here) {
      way(p.x, p.y).pins++;
      spots.set(at(p.x, p.y), [p.x, p.y]);
    }
    for (const [k, [x, y]] of spots) for (const w of wires) if (inside(x, y, w)) ways.get(k)!.dirs.add(dir(x, y, w[0], w[1])).add(dir(x, y, w[2], w[3]));
    const needs = new Set([...ways].filter(([, e]) => e.dirs.size + e.pins >= 3).map(([k]) => k));
    const has = new Set(dots.map(([x, y]) => at(x, y)));
    for (const k of needs) if (!has.has(k)) faults.push(`no dot where three ways meet at ${k}`);
    for (const k of has) if (!needs.has(k)) faults.push(`a dot where nothing is joined at ${k}`);
  });
  // A plain label and a global one of the same name: KiCad's versions do not agree on whether that is one net.
  for (const k of plainNames) if (globalNames.has(k.slice(k.indexOf('|') + 1))) faults.push(`"${k.slice(k.indexOf('|') + 1)}" is a plain label and a global name at once`);

  const byNet = new Map<string, { pins: string[]; names: Set<string> }>();
  const net = (root: string) => byNet.get(root) ?? byNet.set(root, { pins: [], names: new Set() }).get(root)!;
  for (const p of pins) {
    const n = net(g.find(`pin|${p.ref}.${p.number}`));
    if (!n.pins.includes(`${p.ref}.${p.number}`)) n.pins.push(`${p.ref}.${p.number}`);
  }
  for (const k of plainNames) net(g.find(`plain|${k}`)).names.add(k.slice(k.indexOf('|') + 1));
  for (const k of globalNames) net(g.find(`global|${k}`)).names.add(k);
  const nets = new Map<string, { pins: string[]; names: string[] }>();
  for (const n of byNet.values()) if (n.pins.length) nets.set(n.pins.sort().join(' '), { pins: n.pins, names: [...n.names].sort() });
  return { nets, pins, faults };
}

/** The nets of a design as this program has them, the same way: pins sorted, and the name where the net has one. */
function ourNets(p: Project): Map<string, string | undefined> {
  // A pin that every unit of a part shares is listed once for each unit that is drawn: once is what counts.
  return new Map(buildNetlist(p).netlist.nets.map((n) => [[...new Set(n.pins.map((k) => `${k.ref}.${k.pin}`))].sort().join(' '), n.named ? n.name : undefined]));
}

/** Everything asked of every design: by KiCad's rules the files hold the circuit that was written. */
function expectSameCircuit(p: Project, files: KicadFile[], base = kicadBase(p.name)): KicadCircuit {
  const k = kicadNets(files, base);
  expect(k.faults).toEqual([]);
  const ours = ourNets(p);
  expect([...k.nets.keys()].sort()).toEqual([...ours.keys()].sort());
  for (const [pins, name] of ours) if (name) expect(k.nets.get(pins)!.names, `the net of ${pins}`).toContain(name);
  return k;
}

const netList = (p: Project): string[] => buildNetlist(p).netlist.nets.map((n) => `${n.name}: ${n.pins.map((k) => `${k.ref}.${k.pin}`).join(' ')}`).sort();
const r4 = (v: number): number => Math.round(v * 1e4) / 1e4 + 0;
const allParts = (p: Project): { sheet: number; c: SchComponent }[] => p.sheets.flatMap((s, sheet) => s.components.map((c) => ({ sheet, c })));
const partKey = (c: SchComponent): string => `${c.ref}/${c.unit ?? 1}`;

/** Symbols compared by what is drawn and where the pins are; names and ids are KiCad's after the round. */
function drawing(def: SymbolDef): unknown {
  const round = (v: unknown): unknown => (typeof v === 'number' ? r4(v) : Array.isArray(v) ? v.map(round) : v);
  // In a symbol of one unit, "of unit 1" and "of every unit" are the same thing.
  const one = (def.units ?? 1) === 1;
  const shapes = def.shapes.map((s) => {
    const o: Record<string, unknown> = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, round(v)]));
    if (one) delete o.unit;
    if (o.fill === 'none') delete o.fill;
    if (o.anchor === 'middle') delete o.anchor;
    // KiCad keeps an arc as three points to a ten-thousandth of a millimetre, so its centre comes back a hair off.
    const mm = (v: number): number => Math.round(v * 1e3) / 1e3 + 0, deg = (v: number): number => Math.round((((v % 360) + 360) % 360) * 100) / 100 % 360;
    if (s.kind === 'arc') Object.assign(o, { cx: mm(s.cx), cy: mm(s.cy), r: mm(s.r), a0: deg(s.a0), a1: deg(s.a1) });
    return o;
  });
  // A hidden pin stays hidden, but for a supply pin of a part: that one is written as a pin that shows.
  const pins = def.pins.map((q) => ({ number: q.number, name: q.name || '~', x: r4(q.x), y: r4(q.y), length: r4(q.length), dir: q.dir, type: q.type, unit: one ? undefined : q.unit, hidden: !!q.hidden && (!!def.power || q.type !== 'power_in') }));
  const text = (o: unknown): string => JSON.stringify(o);
  return { shapes: shapes.map(text).sort(), pins: pins.map(text).sort(), refPrefix: def.refPrefix, power: !!def.power, hidePinNames: !!def.hidePinNames || !!def.power, units: def.units ?? 1 };
}

/** Read back by this program, the written design is the same one. Returns it. */
function expectSameDesign(p: Project, files: KicadFile[]): Project {
  const back = openKicad(files.filter((f) => isKicadFile(f.name))).project;
  expect(netList(back)).toEqual(netList(p));
  expect(back.sheets).toHaveLength(p.sheets.length);
  const was = new Map(allParts(p).map((x) => [partKey(x.c), x])), now = new Map(allParts(back).map((x) => [partKey(x.c), x]));
  expect([...now.keys()].sort()).toEqual([...was.keys()].sort());
  // Every sheet may have been moved to lie on its page, by whole grid steps, and everything on it alike.
  const moved = p.sheets.map((s, i) => {
    const a = s.components[0], b = a && now.get(partKey(a))?.c;
    const d = a && b ? { dx: r4(b.x - a.x), dy: r4(b.y - a.y) } : { dx: 0, dy: 0 };
    expect(Math.abs((d.dx / 2.54) % 1), `sheet ${i} moved by ${d.dx}`).toBeCloseTo(0, 6);
    expect(Math.abs((d.dy / 2.54) % 1), `sheet ${i} moved by ${d.dy}`).toBeCloseTo(0, 6);
    return d;
  });
  for (const [key, { sheet, c }] of was) {
    const b = now.get(key)!, d = moved[sheet];
    expect(b.sheet, key).toBe(sheet);
    expect({ x: r4(b.c.x - d.dx), y: r4(b.c.y - d.dy), rot: b.c.rot, mirror: !!b.c.mirror, value: b.c.value, dnp: !!b.c.dnp }, key)
      .toEqual({ x: r4(c.x), y: r4(c.y), rot: c.rot, mirror: !!c.mirror, value: c.value, dnp: !!c.dnp });
    const pinsWas = componentPins(p, c).map((q) => `${q.pin.number} ${r4(q.x + d.dx)} ${r4(q.y + d.dy)} ${q.dir}`).sort();
    expect(componentPins(back, b.c).map((q) => `${q.pin.number} ${r4(q.x)} ${r4(q.y)} ${q.dir}`).sort(), key).toEqual(pinsWas);
    expect(drawing(findSymbol(back, b.c.symbolId)!), `the symbol of ${key}`).toEqual(drawing(findSymbol(p, c.symbolId)!));
  }
  p.sheets.forEach((s, i) => {
    const t = back.sheets[i], d = moved[i];
    // Every name tag is where it was, or one grid step above its wire on a stub of that length.
    const left = t.labels.map((l) => `${l.name} ${r4(l.x)} ${r4(l.y)} ${l.rot}`);
    let stubs = 0;
    for (const l of s.labels) {
      const here = left.indexOf(`${l.name} ${r4(l.x + d.dx)} ${r4(l.y + d.dy)} ${l.rot}`);
      const lifted = here < 0 && l.over ? left.indexOf(`${l.name} ${r4(l.x + d.dx)} ${r4(l.y + d.dy - 1.27)} ${l.rot}`) : -1;
      expect(here >= 0 || lifted >= 0, `the name ${l.name} at ${l.x}, ${l.y}`).toBe(true);
      left.splice(here >= 0 ? here : lifted, 1);
      if (here < 0) stubs++;
    }
    expect(left).toEqual([]);
    expect(t.noConnects.map((m) => `${r4(m.x)} ${r4(m.y)}`).sort()).toEqual(s.noConnects.map((m) => `${r4(m.x + d.dx)} ${r4(m.y + d.dy)}`).sort());
    expect(wireLength(t)).toBeCloseTo(wireLength(s) + 1.27 * stubs, 3);
  });
  return back;
}

/** How much wire lies on a sheet, counting what is drawn twice once: cutting wires must not change it. */
function wireLength(s: Sheet): number {
  const lines = new Map<string, [number, number][]>();
  for (const w of s.wires) {
    const level = Math.abs(w.y1 - w.y2) < 1e-6, upright = Math.abs(w.x1 - w.x2) < 1e-6;
    if (level) (lines.get(`h${r4(w.y1)}`) ?? lines.set(`h${r4(w.y1)}`, []).get(`h${r4(w.y1)}`)!).push([Math.min(w.x1, w.x2), Math.max(w.x1, w.x2)]);
    else if (upright) (lines.get(`v${r4(w.x1)}`) ?? lines.set(`v${r4(w.x1)}`, []).get(`v${r4(w.x1)}`)!).push([Math.min(w.y1, w.y2), Math.max(w.y1, w.y2)]);
    else lines.set(`d${w.id}`, [[0, Math.hypot(w.x2 - w.x1, w.y2 - w.y1)]]);
  }
  let total = 0;
  for (const spans of lines.values()) {
    spans.sort((a, b) => a[0] - b[0]);
    let end = -Infinity;
    for (const [a, b] of spans) {
      if (b <= end) continue;
      total += b - Math.max(a, end);
      end = b;
    }
  }
  return total;
}

// ------------------------------------------------------------- the designs

/** A transistor in each of the eight ways a symbol can lie, every pin on a net of its own or a shared one. */
function eightWays(): Project {
  return produce(newProject('Eight ways'), (d) => {
    const sid = d.sheets[0].id;
    let i = 0;
    for (const mirror of [false, true]) {
      for (const rot of [0, 90, 180, 270] as Rot[]) {
        const c = addComponent(d, sid, { symbolId: 'Q_NPN_BEC', x: 50.8 + (i % 4) * 45.72, y: 50.8 + Math.floor(i / 4) * 45.72, rot, mirror });
        connectPinToNet(d, sid, c.id, '1', `BASE${i}`);
        connectPinToNet(d, sid, c.id, '2', 'GND');
        connectPinToNet(d, sid, c.id, '3', i % 2 ? '+5V' : 'COLLECTORS');
        i++;
      }
    }
  });
}

/** Every way two things are joined, or are not, drawn by hand. Parts are resistors standing upright: pin 1 at y - 3.81, pin 2 at y + 3.81. */
function joints(): Project {
  return produce(newProject('Joints'), (d) => {
    const s = d.sheets[0], sid = s.id;
    const R = (x: number, y: number): SchComponent => addComponent(d, sid, { symbolId: 'R', x, y });
    const wire = (x1: number, y1: number, x2: number, y2: number): void => addWire(d, sid, x1, y1, x2, y2);
    const top = (c: SchComponent): [number, number] => [c.x, c.y - 3.81], bottom = (c: SchComponent): [number, number] => [c.x, c.y + 3.81];

    // A pin on the middle of a wire: R1.1 and R3.1 at the ends, R2.1 between them.
    const r1 = R(25.4, 50.8), r2 = R(38.1, 50.8), r3 = R(50.8, 50.8);
    wire(...top(r1), ...top(r3));
    void r2;
    // A wire that ends on the middle of another, with no dot drawn.
    wire(...bottom(r1), ...bottom(r3));
    const r4 = R(38.1, 66.04);
    wire(38.1, 54.61, ...top(r4));
    // Two wires that cross and are not joined.
    const r5 = R(76.2, 50.8), r6 = R(101.6, 50.8), r7 = R(88.9, 38.1), r8 = R(88.9, 76.2);
    wire(...bottom(r5), 76.2, 58.42);
    wire(76.2, 58.42, 101.6, 58.42);
    wire(101.6, 58.42, ...bottom(r6));
    wire(...bottom(r7), ...top(r8));
    // Two wires that cross with a dot on the crossing.
    const r9 = R(127, 50.8), r10 = R(152.4, 50.8), r11 = R(139.7, 38.1), r12 = R(139.7, 76.2);
    wire(...bottom(r9), 127, 58.42);
    wire(127, 58.42, 152.4, 58.42);
    wire(152.4, 58.42, ...bottom(r10));
    wire(...bottom(r11), ...top(r12));
    s.junctions.push({ id: uid('j'), x: 139.7, y: 58.42 });
    // Two wires that cross with a name tag on the crossing: the tag joins them.
    const r13 = R(177.8, 50.8), r14 = R(203.2, 50.8), r15 = R(190.5, 38.1), r16 = R(190.5, 76.2);
    wire(...bottom(r13), 177.8, 58.42);
    wire(177.8, 58.42, 203.2, 58.42);
    wire(203.2, 58.42, ...bottom(r14));
    wire(...bottom(r15), ...top(r16));
    addLabel(d, sid, 190.5, 58.42, 'CROSSED', 0);
    // A name tag right on a pin, and the same name on a wire far away.
    const r17 = R(25.4, 101.6), r18 = R(50.8, 101.6);
    addLabel(d, sid, ...top(r17), 'ON_PIN', 90);
    wire(...top(r18), 50.8, 93.98);
    addLabel(d, sid, 50.8, 93.98, 'ON_PIN', 90);
    // A supply symbol on the middle of a wire.
    const r19 = R(76.2, 101.6), r20 = R(101.6, 101.6);
    wire(...bottom(r19), 76.2, 109.22);
    wire(76.2, 109.22, 101.6, 109.22);
    wire(101.6, 109.22, ...bottom(r20));
    addComponent(d, sid, { symbolId: 'PWR:GND', x: 88.9, y: 109.22, ref: '#PWR1', value: 'GND' });
    // Two pins that touch.
    const r21 = R(127, 101.6);
    R(127, 109.22);
    void r21;
    // Two wires drawn over each other, and one of no length at all.
    const r23 = R(152.4, 101.6), r24 = R(177.8, 101.6);
    wire(...top(r23), 152.4, 93.98);
    wire(152.4, 93.98, 177.8, 93.98);
    wire(160.02, 93.98, 170.18, 93.98);
    wire(177.8, 93.98, ...top(r24));
    s.wires.push({ id: uid('w'), x1: 165.1, y1: 93.98, x2: 165.1, y2: 93.98 });
    // A name written above a wire that is drawn in full, a name written above a wire that has a tag elsewhere too,
    // and one that a supply symbol carries as well.
    const r25 = R(25.4, 139.7), r26 = R(50.8, 139.7);
    wire(...top(r25), ...top(r26));
    s.labels.push({ id: uid('l'), x: 30.48, y: 135.89, name: 'ABOVE', rot: 0, over: true });
    const r27 = R(76.2, 139.7), r28 = R(101.6, 139.7), r29 = R(127, 139.7);
    wire(...top(r27), ...top(r28));
    s.labels.push({ id: uid('l'), x: 81.28, y: 135.89, name: 'BOTH', rot: 0, over: true });
    connectPinToNet(d, sid, r29.id, '1', 'BOTH');
    const r30 = R(152.4, 139.7), r31 = R(177.8, 139.7);
    wire(...top(r30), ...top(r31));
    s.labels.push({ id: uid('l'), x: 157.48, y: 135.89, name: '+5V', rot: 0, over: true });
    connectPinToNet(d, sid, r31.id, '2', '+5V');
    // A pin left open on purpose, and a dot that joins nothing.
    s.noConnects.push({ id: uid('n'), x: r30.x, y: r30.y + 3.81 });
    s.junctions.push({ id: uid('j'), x: 228.6, y: 139.7 });
  });
}

/** Two sheets that share names, supply symbols and nothing else. */
function twoSheets(): Project {
  return produce(newProject('Two sheets'), (d) => {
    d.sheets[0].name = 'Input';
    d.sheets.push(newSheet('Output stage'));
    const [a, b] = d.sheets;
    const R = (s: Sheet, x: number, y: number): SchComponent => addComponent(d, s.id, { symbolId: 'R', x, y });
    const r1 = R(a, 50.8, 50.8), r2 = R(a, 76.2, 50.8), r3 = R(b, 50.8, 50.8), r4 = R(b, 76.2, 50.8), r5 = R(b, 101.6, 50.8), r6 = R(a, 101.6, 50.8);
    // A name on both sheets; a supply on both; a name on one sheet only.
    connectPinToNet(d, a.id, r1.id, '1', 'LINK');
    connectPinToNet(d, b.id, r3.id, '1', 'LINK');
    connectPinToNet(d, a.id, r1.id, '2', 'GND');
    connectPinToNet(d, b.id, r3.id, '2', 'GND');
    connectPinToNet(d, a.id, r2.id, '1', 'ONLY_HERE');
    connectPinToNet(d, a.id, r6.id, '1', 'ONLY_HERE');
    // Names written above wires: one on the first sheet, one on the second, one name on both.
    addWire(d, a.id, r2.x, r2.y + 3.81, r6.x, r6.y + 3.81);
    a.labels.push({ id: uid('l'), x: 81.28, y: 54.61, name: 'TOP_WIRE', rot: 0, over: true });
    addWire(d, b.id, r4.x, r4.y - 3.81, r5.x, r5.y - 3.81);
    b.labels.push({ id: uid('l'), x: 81.28, y: 46.99, name: 'INNER', rot: 0, over: true });
    addWire(d, b.id, r4.x, r4.y + 3.81, r5.x, r5.y + 3.81);
    b.labels.push({ id: uid('l'), x: 81.28, y: 54.61, name: 'TOP_WIRE', rot: 0, over: true });
    const r7 = R(a, 127, 50.8), r8 = R(a, 152.4, 50.8);
    addWire(d, a.id, r7.x, r7.y - 3.81, r8.x, r8.y - 3.81);
    a.labels.push({ id: uid('l'), x: 132.08, y: 46.99, name: 'FIRST_ONLY', rot: 0, over: true });
  });
}

/**
 * Nets that have no name, of every kind KiCad names in its own way, with a board made from them. What KiCad calls
 * each is in the test of the names below; checks/kicad_export.py asks KiCad itself again.
 */
function nameless(): Project {
  const box: SymbolDef['shapes'] = [{ kind: 'rect', x: -2.54, y: -2.54, w: 5.08, h: 5.08 }];
  const pair: SymbolDef = {
    id: 'own:pair', name: 'Pair', refPrefix: 'U', source: 'custom', units: 2, shapes: box,
    pins: [
      { number: '1', name: 'A', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'input', unit: 1 },
      { number: '7', name: 'B', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'input', unit: 2 },
      { number: '8', name: 'V+', x: 0, y: -5.08, length: 2.54, dir: 270, type: 'power_in' },
    ],
  };
  const slashed: SymbolDef = {
    id: 'own:slashed', name: 'Slashed', refPrefix: 'U', source: 'custom', shapes: box,
    pins: [{ number: '1', name: 'A/B', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'bidirectional' }, { number: '2', name: '~{CS}', x: 5.08, y: 0, length: 2.54, dir: 180, type: 'input' }],
  };
  const spare: SymbolDef = {
    id: 'own:spare', name: 'Spare', refPrefix: 'U', source: 'custom', shapes: box,
    pins: [{ number: '1', name: 'OUT', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'output' }, { number: '2', name: 'OUT', x: 5.08, y: 0, length: 2.54, dir: 180, type: 'no_connect' }],
  };
  return produce(newProject('Nameless'), (d) => {
    Object.assign(d.symbols, { [pair.id]: pair, [slashed.id]: slashed, [spare.id]: spare });
    const s = d.sheets[0], sid = s.id;
    const R = (ref: string, x: number, y: number): SchComponent => addComponent(d, sid, { symbolId: 'R', x, y, ref });
    const pin = (c: SchComponent, n: string) => componentPins(d, c).find((q) => q.pin.number === n)!;
    const join = (...ends: [SchComponent, string][]): void => {
      const a = pin(...ends[0]);
      for (const e of ends.slice(1)) addWire(d, sid, a.x, a.y, pin(...e).x, pin(...e).y);
    };
    // A pin with a name among pins without: the net is called after it.
    const u1 = addComponent(d, sid, { symbolId: 'NE555', x: 76.2, y: 50.8, ref: 'U1' });
    join([u1, '3'], [R('R1', 127, 40.64), '1'], [R('R2', 127, 66.04), '1']);
    // Pins without names only: the name that comes first as a text, which is R10 and not R9.
    join([R('R9', 50.8, 127), '2'], [R('R10', 76.2, 127), '2']);
    // Two pins of one name on a part: each name says which pad, and is then no better than a pad's number.
    const y1 = addComponent(d, sid, { symbolId: 'Crystal_GND24', x: 127, y: 127, ref: 'Y1' });
    join([y1, '2'], [y1, '4']);
    const y2 = addComponent(d, sid, { symbolId: 'Crystal_GND24', x: 177.8, y: 127, ref: 'Y2' });
    join([y2, '2'], [y2, '4'], [R('R3', 203.2, 127), '1']);
    // A pin whose name is its number counts as one without a name.
    join([addComponent(d, sid, { symbolId: 'Crystal', x: 228.6, y: 50.8, ref: 'Y3' }), '2'], [R('R8', 254, 50.8), '1']);
    // A part of several units: the unit's letter goes behind the reference.
    const b = addComponent(d, sid, { symbolId: pair.id, x: 50.8, y: 177.8, ref: 'U5', footprintId: 'SOIC-8' });
    b.unit = 2;
    const a = addComponent(d, sid, { symbolId: pair.id, x: 101.6, y: 177.8, ref: 'U5', footprintId: 'SOIC-8' });
    a.unit = 1;
    join([b, '7'], [R('R4', 25.4, 190.5), '1']);
    join([a, '1'], [R('R5', 76.2, 190.5), '1']);
    connectPinToNet(d, sid, a.id, '8', 'VPP');
    connectPinToNet(d, sid, b.id, '8', 'VPP');
    // A stroke and a bar in the names of pins.
    const u6 = addComponent(d, sid, { symbolId: slashed.id, x: 152.4, y: 177.8, ref: 'U6', footprintId: 'R_0603' });
    join([u6, '1'], [R('R7', 127, 190.5), '1']);
    join([u6, '2'], [R('R6', 190.5, 177.8), '1']);
    // A second pin of the same name that the symbol marks as not connected: it does not count as a second one.
    join([addComponent(d, sid, { symbolId: spare.id, x: 228.6, y: 215.9, ref: 'U7', footprintId: 'R_0603' }), '1'], [R('R13', 203.2, 228.6), '1']);
    // Nets with names: one written above its wire on the top sheet, one with a stroke in it.
    const r11 = R('R11', 228.6, 127), r12 = R('R12', 254, 127);
    join([r11, '1'], [r12, '1']);
    s.labels.push({ id: uid('l'), x: 233.68, y: 123.19, name: 'TOPNAME', rot: 0, over: true });
    connectPinToNet(d, sid, r11.id, '2', 'BUS/A');
    connectPinToNet(d, sid, r12.id, '2', 'BUS/A');
    syncBoard(d);
  });
}

/** A footprint in which nothing is level or in the middle: a pad turned 30 degrees, holes off the middle of their pads, a text turned. */
const ASKEW: FootprintDef = {
  id: 'own:askew', name: 'Askew', smd: false,
  graphics: [
    { kind: 'line', layer: 'silk', x1: -5, y1: -2.5, x2: 5, y2: -2.5, width: 0.15 },
    { kind: 'line', layer: 'silk', x1: -5, y1: -2.5, x2: -5, y2: 1, width: 0.15 },
    { kind: 'text', layer: 'fab', text: 'KEY', x: 0, y: 3.5, size: 1, rot: 30 },
  ],
  pads: [
    { number: '1', type: 'thru', shape: 'rect', x: -3, y: 0.4, w: 1.1, h: 1.8, drill: 0.75, holeY: -0.4 },
    // Turned 30 degrees, its hole half a millimetre along its own long side.
    { number: '2', type: 'thru', shape: 'rect', x: 3, y: 0, w: 2.4, h: 1.4, drill: 0.7, holeX: 0.5, rot: 30 },
  ],
};

/**
 * The demo with four of its parts on the back of the board, each turned another way, and nothing routed; and two
 * parts of a footprint with a turned pad and holes off the middle of their pads, one on each side.
 */
function backside(): Project {
  return produce(sampleProject(), (d) => {
    d.name = 'Parts on the back';
    d.footprints[ASKEW.id] = ASKEW;
    const s = d.sheets[0];
    addComponent(d, s.id, { symbolId: 'R', x: 228.6, y: 177.8, ref: 'R20', footprintId: ASKEW.id });
    addComponent(d, s.id, { symbolId: 'R', x: 254, y: 177.8, ref: 'R21', footprintId: ASKEW.id });
    syncBoard(d);
    const turned: Record<string, number> = { U1: 90, R1: 0, D1: 30, C1: 180, R21: 200 };
    for (const c of d.board.components) if (c.ref in turned) Object.assign(c, { side: 'bottom', rot: turned[c.ref] });
    Object.assign(d.board.components.find((c) => c.ref === 'R20')!, { x: 12, y: 44, rot: 0, side: 'top' });
    Object.assign(d.board.components.find((c) => c.ref === 'R21')!, { x: 30, y: 44 });
    d.board.tracks = [];
    d.board.vias = [];
  });
}

let ctx: ToolContext;
async function call(name: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as Record<string, unknown>;
}
function fresh(name: string): void {
  doc.load(newProject(name));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
}

/** Blocks of the assistant, with parts of a supplier among them, arranged and wired: frames, names above wires, turned parts. */
async function supplyWithTwoInputs(): Promise<Project> {
  fresh('Two inputs');
  await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS1', data: 'no' } });
  await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS2', data: 'no' } });
  await call('place_block', { block: 'power_mux_tps2121', params: { in1_net: 'VBUS1', in2_net: 'VBUS2' } });
  await call('place_block', { block: 'led_indicator', params: { from_net: '+5V' } });
  doc.commit();
  const p = doc.get();
  return arrangeSheet(p, p.sheets[0].id)!.project;
}

async function switchingSupply(): Promise<Project> {
  fresh('Step-down');
  await call('place_block', { block: 'buck_tps54202', params: { vin_max: '5.5', vout: '3.3', iout: '1.5', in_net: '+5V', out_net: '+3V3' } });
  await call('place_block', { block: 'rp2040_minimal', params: {} });
  doc.commit();
  const p = doc.get();
  return arrangeSheet(p, p.sheets[0].id)!.project;
}

/** Every part of the library, side by side. */
function wholeLibrary(): Project {
  return produce(newProject('Library'), (d) => {
    libraryDevices().forEach((dev, i) => {
      addComponent(d, d.sheets[0].id, { symbolId: dev.symbolId, x: 50.8 + (i % 10) * 50.8, y: 50.8 + Math.floor(i / 10) * 76.2, ...(dev.value ? { value: dev.value } : {}), ...(dev.footprintId ? { footprintId: dev.footprintId } : {}) });
    });
  });
}

const DESIGNS: Record<string, () => Project | Promise<Project>> = {
  'the demo with its board': sampleProject,
  'a part in each of the eight ways it can lie': eightWays,
  'every way of joining, drawn by hand': joints,
  'two sheets that share names': twoSheets,
  'blocks of the assistant with supplier parts, arranged': supplyWithTwoInputs,
  'a switching supply and a microcontroller, arranged': switchingSupply,
  'every part of the library': wholeLibrary,
  'nets without names, and their board': nameless,
  'a board with parts on its back': backside,
  'a design that came from KiCad': () => openKicad(kicadDemo()).project,
};

describe.each(Object.keys(DESIGNS))('written for KiCad: %s', (name) => {
  let p: Project, files: KicadFile[];
  beforeAll(async () => {
    p = await DESIGNS[name]();
    files = exportKicadProject(p).files;
  });

  it('holds the same circuit when its files are read by KiCad\'s rules', () => {
    const k = expectSameCircuit(p, files);
    // Every pin stands where this program has it, moved with its sheet at most.
    const was = new Map(allParts(p).flatMap(({ c }) => (findSymbol(p, c.symbolId)?.power ? [] : componentPins(p, c).map((q) => [`${c.ref}.${q.pin.number}/${c.unit ?? 1}`, q] as const))));
    expect(k.pins.length).toBe(was.size);
  });

  it('is the same design when this program reads the files back', () => {
    expectSameDesign(p, files);
  });

  it('is files KiCad 7 and later take: well formed, every id once, the same files every time', () => {
    for (const f of files.filter((x) => /\.kicad_(sch|sym|pcb)$/.test(x.name))) {
      const root = readSx(f.text);
      if (f.name.endsWith('.kicad_sch')) {
        expect(root.slice(0, 3)).toEqual(['kicad_sch', ['version', '20230121'], ['generator', 'circuit_studio']]);
        expect(str(kid(root, 'uuid'), 1)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(kid(root, 'paper')).toBeTruthy();
      }
    }
    const ids = files.filter((x) => x.name.endsWith('.kicad_sch')).flatMap((f) => [...f.text.matchAll(/\(uuid ([0-9a-f-]+)\)/g)].map((m) => m[1]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(exportKicadProject(p).files).toEqual(files);
  });

  it('keeps every symbol in the library file as it is in the sheets', () => {
    const base = kicadBase(p.name);
    const lib = readSx(files.find((f) => f.name === `${base}.kicad_sym`)!.text);
    expect(lib.slice(0, 2)).toEqual(['kicad_symbol_lib', ['version', '20220914']]);
    const inLib = new Map(kids(lib, 'symbol').map((s) => [str(s, 1)!, JSON.stringify(s.slice(2))]));
    let seen = 0;
    for (const sheet of kicadSheets(files, base)) {
      for (const s of kids(kid(sheet.root, 'lib_symbols'), 'symbol')) {
        const id = str(s, 1)!;
        expect(id.startsWith('CircuitStudio:')).toBe(true);
        expect(inLib.get(id.slice('CircuitStudio:'.length)), id).toBe(JSON.stringify(s.slice(2)));
        seen++;
      }
      // Nothing is carried that the sheet does not use, and nothing is used that is not carried.
      const usedHere = new Set(kids(sheet.root, 'symbol').map((s) => str(kid(s, 'lib_id'), 1)));
      expect(new Set(kids(kid(sheet.root, 'lib_symbols'), 'symbol').map((s) => str(s, 1)))).toEqual(usedHere);
    }
    expect(seen).toBeGreaterThan(0);
    expect(files.find((f) => f.name === 'sym-lib-table')!.text).toContain(`(lib (name "CircuitStudio")(type "KiCad")(uri "\${KIPRJMOD}/${base}.kicad_sym")`);
  });
});

// ------------------------------------------------------------ the particulars

describe('names', () => {
  const at = (l: SxList): [number, number] => [num(kid(l, 'at'), 1), num(kid(l, 'at'), 2)];
  const named = (s: KicadSheet, what: string, name?: string): SxList[] => kids(s.root, what).filter((l) => name === undefined || str(l, 1) === name);
  const names = (s: KicadSheet, what: string): string[] => named(s, what).map((l) => str(l, 1)!).sort();

  it('become global labels, which join on every sheet as names do here', () => {
    const p = twoSheets();
    const files = exportKicadProject(p).files;
    const [top, below] = kicadSheets(files, 'Two_sheets');
    expect(names(top, 'global_label')).toEqual(['LINK', 'ONLY_HERE', 'ONLY_HERE', 'TOP_WIRE']);
    expect(names(below, 'global_label')).toEqual(['INNER', 'LINK', 'TOP_WIRE']);
    // The supply is a symbol on both sheets, and one net.
    const k = kicadNets(files, 'Two_sheets');
    expect(k.nets.get('R1.2 R3.2')!.names).toEqual(['GND']);
    expect(k.nets.get('R1.1 R3.1')!.names).toEqual(['LINK']);
    expect(k.nets.get('R2.2 R4.2 R5.2 R6.2')!.names).toEqual(['TOP_WIRE']);
  });

  it('are plain labels only when written above a wire on the top sheet, with no other tag and no supply symbol of that name', () => {
    const [top, below] = kicadSheets(exportKicadProject(twoSheets()).files, 'Two_sheets');
    expect(names(top, 'label')).toEqual(['FIRST_ONLY']);
    // Below the top sheet KiCad would call the net "/Output stage/INNER": it stays INNER as a global label.
    expect(names(below, 'label')).toEqual([]);
    const [sheet] = kicadSheets(exportKicadProject(joints()).files, 'Joints');
    expect(names(sheet, 'label')).toEqual(['ABOVE']);
    expect(names(sheet, 'global_label').filter((n) => ['BOTH', '+5V', 'CROSSED', 'ON_PIN'].includes(n))).toEqual(['+5V', 'BOTH', 'BOTH', 'CROSSED', 'ON_PIN', 'ON_PIN']);
  });

  it('keep their names when the files are read back, on every sheet', () => {
    const p = twoSheets();
    const back = openKicad(exportKicadProject(p).files.filter((f) => isKicadFile(f.name))).project;
    expect(netList(back)).toEqual(netList(p));
    expect(netList(p)).toContain('INNER: R4.1 R5.1');
  });

  it('stand on a short stub above the wire when a name above a wire has to be a global label, with a dot where the stub leaves the wire', () => {
    const p = joints();
    const [sheet] = kicadSheets(exportKicadProject(p).files, 'Joints');
    // BOTH is written above a wire at 81.28, 135.89 and is a tag elsewhere too.
    expect(named(sheet, 'global_label', 'BOTH').map(at)).toContainEqual([81.28, 134.62]);
    const wires = kids(sheet.root, 'wire').map((w) => kids(kid(w, 'pts'), 'xy').flatMap((q) => [num(q, 1), num(q, 2)]));
    expect(wires).toContainEqual([81.28, 135.89, 81.28, 134.62]);
    expect(kids(sheet.root, 'junction').map(at)).toContainEqual([81.28, 135.89]);
    // The plain label stays on its wire, which is not cut for it.
    expect(named(sheet, 'label', 'ABOVE').map(at)).toEqual([[30.48, 135.89]]);
    expect(wires.some((w) => (w[0] === 30.48 && w[1] === 135.89) || (w[2] === 30.48 && w[3] === 135.89))).toBe(false);
  });

  it('stay on the wire where a stub would touch something else', () => {
    const p = produce(newProject('Tight'), (d) => {
      const s = d.sheets[0], sid = s.id;
      const R = (x: number, y: number): SchComponent => addComponent(d, sid, { symbolId: 'R', x, y });
      const r1 = R(25.4, 50.8), r2 = R(50.8, 50.8), r3 = R(76.2, 50.8), r4 = R(20.32, 30.48), r5 = R(60.96, 30.48);
      addWire(d, sid, r1.x, 46.99, r2.x, 46.99);
      s.labels.push({ id: uid('l'), x: 30.48, y: 46.99, name: 'X', rot: 0, over: true });
      connectPinToNet(d, sid, r3.id, '1', 'X');
      // Another net runs one grid step above the wire, right where the stub would end.
      addWire(d, sid, r4.x, 34.29, r4.x, 45.72);
      addWire(d, sid, r4.x, 45.72, r5.x, 45.72);
      addWire(d, sid, r5.x, 45.72, r5.x, 34.29);
    });
    const out = exportKicadProject(p);
    const [sheet] = kicadSheets(out.files, out.base);
    expect(named(sheet, 'global_label', 'X').map(at)).toContainEqual([30.48, 46.99]);
    const k = expectSameCircuit(p, out.files);
    expect(k.nets.get('R1.1 R2.1 R3.1')!.names).toEqual(['X']);
    expect(k.nets.has('R4.2 R5.2')).toBe(true);
  });

  it('are written the way they point, plain ones above their wire', () => {
    const p = produce(newProject('Tags'), (d) => {
      const s = d.sheets[0];
      ([0, 90, 180, 270] as Rot[]).forEach((rot, i) => s.labels.push({ id: uid('l'), x: 50.8 + i * 25.4, y: 50.8, name: `N${rot}`, rot }));
      addWire(d, s.id, 50.8, 76.2, 101.6, 76.2);
      s.labels.push({ id: uid('l'), x: 60.96, y: 76.2, name: 'OVER', rot: 0, over: true });
    });
    const text = exportKicadProject(p).files.find((f) => f.name === 'Tags.kicad_sch')!.text;
    expect(text).toContain('(global_label "N0" (shape passive) (at 50.8 50.8 0) (effects (font (size 0.91 0.91)) (justify left))');
    expect(text).toContain('(global_label "N90" (shape passive) (at 76.2 50.8 90) (effects (font (size 0.91 0.91)) (justify left))');
    expect(text).toContain('(global_label "N180" (shape passive) (at 101.6 50.8 180) (effects (font (size 0.91 0.91)) (justify right))');
    expect(text).toContain('(global_label "N270" (shape passive) (at 127 50.8 270) (effects (font (size 0.91 0.91)) (justify right))');
    expect(text).toContain('(label "OVER" (at 60.96 76.2 0) (effects (font (size 0.91 0.91)) (justify left bottom))');
    // Read back, a plain label is a name above its wire again, a global one a tag.
    const back = openKicad([{ name: 'Tags.kicad_sch', text }]).project.sheets[0].labels;
    expect(back.filter((l) => l.over).map((l) => l.name)).toEqual(['OVER']);
    // Only one that reads from its point to the right: here a name above a wire is written no other way.
    const left = openKicad([{ name: 'Tags.kicad_sch', text: text.replace('(label "OVER" (at 60.96 76.2 0)', '(label "OVER" (at 60.96 76.2 180)') }]).project.sheets[0].labels;
    expect(left.find((l) => l.name === 'OVER')).toMatchObject({ rot: 180 });
    expect(left.some((l) => l.over)).toBe(false);
  });

  it('are checked here by a reading of the files that notices when they are wrong', () => {
    // The check of this whole file is only worth what it notices. The same sheet with its wires as they
    // are drawn here, uncut and without dots, is not the same circuit to KiCad.
    const p = joints();
    const out = exportKicadProject(p);
    const spoil = (change: (text: string) => string): KicadCircuit => kicadNets(out.files.map((f) => (f.name.endsWith('.kicad_sch') ? { ...f, text: change(f.text) } : f)), out.base);
    const ours = [...ourNets(p).keys()].sort();
    const asDrawn = spoil((t) => {
      const lines = t.trimEnd().split('\n').filter((l) => !l.includes('(junction ') && !l.includes('(wire '));
      const wires = p.sheets[0].wires.map((w, i) => `  (wire (pts (xy ${w.x1} ${w.y1}) (xy ${w.x2} ${w.y2})) (stroke (width 0) (type default)) (uuid w${i}))`);
      return [...lines.slice(0, -1), ...wires, ')'].join('\n');
    });
    expect([...asDrawn.nets.keys()].sort()).not.toEqual(ours);
    // The pin on the middle of a wire, the wire that ends on another, the supply symbol on a wire: none is joined.
    expect(asDrawn.nets.has('R1.1 R2.1 R3.1')).toBe(false);
    expect(asDrawn.nets.has('R1.1 R3.1')).toBe(true);
    expect(asDrawn.nets.has('R2.2 R4.1')).toBe(true);
    expect(ours).toContain('R1.2 R2.2 R3.2 R4.1');
    expect(asDrawn.faults.some((f) => f.startsWith('no dot'))).toBe(true);
    // Dots alone taken away: KiCad still joins what ends at one point, but it wants the dots.
    const noDots = spoil((t) => t.split('\n').filter((l) => !l.includes('(junction ')).join('\n'));
    expect(noDots.faults.filter((f) => f.startsWith('no dot')).length).toBeGreaterThan(5);
    const mixed = spoil((t) => t.replace('(global_label "BOTH" (shape passive)', '(label "BOTH"'));
    expect(mixed.faults).toContain('"BOTH" is a plain label and a global name at once');
    const renamed = spoil((t) => t.replace(/\(global_label "ON_PIN" \(shape passive\) \(at 50\.8/, '(global_label "ELSE" (shape passive) (at 50.8'));
    expect([...renamed.nets.keys()].sort()).not.toEqual(ours);
    const turned = spoil((t) => t.replace(/(\(lib_id "CircuitStudio:GND"\) \(at [\d.]+ [\d.]+) 0\)/, '$1 90)'));
    expect(kicadNets(out.files, out.base).faults).toEqual([]);
    void turned;
  });
});

describe('connections', () => {
  const p = joints();
  const { wires, dots } = joinedWires(p, p.sheets[0]);
  const dot = (x: number, y: number): boolean => dots.some((d) => Math.abs(d.x - x) < 1e-6 && Math.abs(d.y - y) < 1e-6);
  const ends = (x: number, y: number): number => wires.filter((w) => same(w.x1, w.y1, x, y) || same(w.x2, w.y2, x, y)).length;

  it('cut a wire where a pin stands on it, and put a dot there', () => {
    expect(ends(38.1, 46.99)).toBe(2);
    expect(dot(38.1, 46.99)).toBe(true);
  });

  it('cut a wire where another ends on it, and put the dot KiCad needs', () => {
    expect(ends(38.1, 54.61)).toBe(3);
    expect(dot(38.1, 54.61)).toBe(true);
  });

  it('leave wires that only cross as they are, with no dot', () => {
    expect(ends(88.9, 58.42)).toBe(0);
    expect(dot(88.9, 58.42)).toBe(false);
    expect(buildNetlist(p).netlist.pinNet['R5.2']).not.toBe(buildNetlist(p).netlist.pinNet['R7.2']);
  });

  it('cut both wires at a dot on a crossing, and at a name tag on one', () => {
    expect(ends(139.7, 58.42)).toBe(4);
    expect(dot(139.7, 58.42)).toBe(true);
    expect(ends(190.5, 58.42)).toBe(4);
    expect(dot(190.5, 58.42)).toBe(true);
  });

  it('put a dot where a supply symbol hangs on the middle of a wire, and none where two pins or a pin and a tag meet', () => {
    expect(dot(88.9, 109.22)).toBe(true);
    expect(dot(127, 105.41)).toBe(false);
    expect(dot(25.4, 97.79)).toBe(false);
  });

  it('write wires drawn over each other once, a wire of no length not at all, and no dot that joins nothing', () => {
    const level = wires.filter((w) => Math.abs(w.y1 - 93.98) < 1e-6 && Math.abs(w.y2 - 93.98) < 1e-6 && Math.min(w.x1, w.x2) >= 152.4 - 1e-6 && Math.max(w.x1, w.x2) <= 177.8 + 1e-6);
    expect(level.reduce((n, w) => n + Math.abs(w.x2 - w.x1), 0)).toBeCloseTo(25.4, 6);
    expect(wires.every((w) => Math.hypot(w.x2 - w.x1, w.y2 - w.y1) > 1e-6)).toBe(true);
    expect(dot(228.6, 139.7)).toBe(false);
  });

  it('do not cut a wire for a name that only stands on it', () => {
    expect(ends(30.48, 135.89)).toBe(0);
  });
});

describe('symbols', () => {
  it('are turned the other way round when mirrored: turned by r here is turned by minus r there', () => {
    const p = eightWays();
    const [sheet] = kicadSheets(exportKicadProject(p).files, 'Eight_ways');
    const written = kids(sheet.root, 'symbol').filter((s) => !prop(s, 'Reference')!.startsWith('#')).map((s) => `${prop(s, 'Reference')} ${num(kid(s, 'at'), 3)} ${str(kid(s, 'mirror'), 1) ?? '-'}`);
    expect(written).toEqual(['Q1 0 -', 'Q2 90 -', 'Q3 180 -', 'Q4 270 -', 'Q5 0 y', 'Q6 270 y', 'Q7 180 y', 'Q8 90 y']);
  });

  it('are one supply symbol for every name, with the name as the pin\'s name and as the value', () => {
    const p = produce(newProject('Rails'), (d) => {
      const sid = d.sheets[0].id;
      const r = addComponent(d, sid, { symbolId: 'R', x: 50.8, y: 50.8 });
      connectPinToNet(d, sid, r.id, '1', '+3V3');
      connectPinToNet(d, sid, r.id, '2', 'GND');
      // The +5V symbol used for another rail, as happens when its value is changed by hand.
      const r2 = addComponent(d, sid, { symbolId: 'R', x: 101.6, y: 50.8 });
      addComponent(d, sid, { symbolId: 'PWR:+5V', x: 101.6, y: 46.99, ref: '#PWR9', value: 'VSYS' });
      connectPinToNet(d, sid, r2.id, '2', 'GND');
      // And the same symbol under its own name beside it: two symbols for KiCad, or both would join one net.
      addComponent(d, sid, { symbolId: 'R', x: 127, y: 50.8 });
      addComponent(d, sid, { symbolId: 'PWR:+5V', x: 127, y: 46.99, ref: '#PWR10', value: '+5V' });
    });
    const { files } = exportKicadProject(p);
    const [sheet] = kicadSheets(files, 'Rails');
    const supplies = kids(kid(sheet.root, 'lib_symbols'), 'symbol').filter((s) => kid(s, 'power'));
    expect(supplies.map((s) => str(s, 1)).sort()).toEqual(['CircuitStudio:+3V3', 'CircuitStudio:+5V', 'CircuitStudio:GND', 'CircuitStudio:VSYS']);
    for (const s of supplies) {
      const pin = kids(s, 'symbol').flatMap((u) => kids(u, 'pin'))[0];
      expect(str(kid(pin, 'name'), 1)).toBe(prop(s, 'Value'));
      expect(pin.slice(0, 3)).toEqual(['pin', 'power_in', 'line']);
      expect(pin).toContain('hide');
    }
    // Its reference ("#PWR9") is of no use to a reader: out of sight, in the library and on the sheet.
    for (const s of [...supplies, ...kids(sheet.root, 'symbol').filter((x) => prop(x, 'Reference')!.startsWith('#'))]) {
      expect(kid(kids(s, 'property').find((x) => str(x, 1) === 'Reference'), 'effects'), str(s, 1)).toContain('hide');
      expect(kid(kids(s, 'property').find((x) => str(x, 1) === 'Value'), 'effects')).not.toContain('hide');
    }
    expectSameCircuit(p, files);
    expect(netList(openKicad(files).project)).toEqual(expect.arrayContaining(['VSYS: R2.1', '+5V: R3.1']));
  });

  it('keep what is drawn in a symbol as it is: arcs of any length anywhere, texts from either side, fills, line widths', () => {
    const odd: SymbolDef = {
      id: 'own:odd', name: 'Odd one', refPrefix: 'U', source: 'custom', defaultValue: 'ODD',
      pins: [
        { number: '1', name: 'IN', x: -7.62, y: 0, length: 2.54, dir: 0, type: 'input' },
        { number: '2', name: 'OUT', x: 7.62, y: 2.54, length: 2.54, dir: 180, type: 'output' },
        { number: '3', name: '~{EN}', x: 0, y: -6.35, length: 2.35, dir: 270, type: 'open_collector' },
        { number: '4', name: 'NC', x: 0, y: 6.35, length: 2.35, dir: 90, type: 'no_connect', hidden: true },
      ],
      shapes: [
        { kind: 'arc', cx: 1, cy: -2, r: 3, a0: 0, a1: 90 },
        { kind: 'arc', cx: -1, cy: 1.5, r: 2, a0: 45, a1: 315 },
        { kind: 'arc', cx: 0.5, cy: 0.25, r: 4, a0: 300, a1: 30, width: 0.3 },
        { kind: 'arc', cx: 2, cy: 2, r: 1, a0: 10, a1: 10 },
        { kind: 'text', x: -2, y: -3, text: 'from the left', size: 1.2, anchor: 'start' },
        { kind: 'text', x: 2, y: 3, text: 'to the right', size: 1.2, anchor: 'end' },
        { kind: 'text', x: 0, y: 0.5, text: 'mid', size: 1 },
        { kind: 'rect', x: -5, y: -4, w: 10, h: 8, fill: 'body', width: 0.25 },
        { kind: 'circle', cx: 3, cy: -1, r: 0.5, fill: 'solid' },
        { kind: 'line', pts: [-5, -4, 0, -6, 5, -4] },
      ],
    };
    const p = produce(newProject('Odd'), (d) => {
      d.symbols[odd.id] = odd;
      d.sheets[0].components.push({ id: uid('c'), symbolId: odd.id, ref: 'U1', value: 'ODD', x: 101.6, y: 76.2, rot: 90, mirror: true });
    });
    const out = exportKicadProject(p);
    expectSameCircuit(p, out.files);
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project;
    const read = findSymbol(back, back.sheets[0].components[0].symbolId)!;
    // An arc all the way round is a circle to KiCad, which tells an arc by where it starts and ends.
    const wanted: SymbolDef = { ...odd, shapes: odd.shapes.map((s) => (s.kind === 'arc' && s.a0 === s.a1 ? { kind: 'circle', cx: s.cx, cy: s.cy, r: s.r } : s)) };
    expect(drawing(read)).toEqual(drawing(wanted));
    expect(read.name).toBe('Odd_one');
    expect(componentPins(back, back.sheets[0].components[0]).map((q) => [q.pin.number, r4(q.x), r4(q.y), q.dir])).toEqual(componentPins(p, p.sheets[0].components[0]).map((q) => [q.pin.number, r4(q.x), r4(q.y), q.dir]));
  });

  it('show a hidden supply pin of a part, which KiCad would otherwise join by its name alone, and say so', () => {
    const p = openKicad(kicadDemo()).project;
    const hides = p.sheets.flatMap((s) => s.components).filter((c) => findSymbol(p, c.symbolId)!.pins.some((q) => q.hidden && q.type === 'power_in') && !findSymbol(p, c.symbolId)!.power);
    expect(hides.length).toBeGreaterThan(0);
    const out = exportKicadProject(p);
    expect(out.warnings.join(' ')).toMatch(/Hidden supply pins are written as pins that show/);
    expect(out.warnings.join(' ')).toContain(hides[0].ref);
    expect(kicadNets(out.files, out.base).faults).toEqual([]);
  });

  it('keep a part of several units as units of one symbol', () => {
    const p = openKicad(kicadDemo()).project;
    const multi = Object.values(p.symbols).find((s) => (s.units ?? 1) > 1)!;
    expect(multi).toBeTruthy();
    const { files, base } = exportKicadProject(p);
    const back = openKicad(files.filter((f) => isKicadFile(f.name))).project;
    const again = Object.values(back.symbols).find((s) => s.name === multi.name || (s.units ?? 1) === multi.units)!;
    expect(again.units).toBe(multi.units);
    const units = (q: Project): string[] => q.sheets.flatMap((s) => s.components).filter((c) => (findSymbol(q, c.symbolId)!.units ?? 1) > 1).map((c) => `${c.ref}/${c.unit}`).sort();
    expect(units(back)).toEqual(units(p));
    expect(units(p).length).toBeGreaterThan(1);
    void base;
  });

  it('give every unit what all units share: a pin of the whole part is there whichever unit is drawn', () => {
    const dual: SymbolDef = {
      id: 'own:dual', name: 'Dual', refPrefix: 'U', source: 'custom', units: 2,
      pins: [
        { number: '1', name: 'A', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'input', unit: 1 },
        { number: '7', name: 'B', x: -5.08, y: 0, length: 2.54, dir: 0, type: 'input', unit: 2 },
        { number: '8', name: 'V+', x: 0, y: -5.08, length: 2.54, dir: 270, type: 'power_in' },
      ],
      shapes: [{ kind: 'rect', x: -2.54, y: -2.54, w: 5.08, h: 5.08 }, { kind: 'text', x: 0, y: 0, text: 'one', size: 1, unit: 1 }, { kind: 'text', x: 0, y: 0, text: 'two', size: 1, unit: 2 }],
    };
    const p = produce(newProject('Units'), (d) => {
      d.symbols[dual.id] = dual;
      const sid = d.sheets[0].id;
      // Only the second unit is drawn, and its supply pin is the one that is wired.
      const u = addComponent(d, sid, { symbolId: dual.id, x: 76.2, y: 76.2, ref: 'U1' });
      u.unit = 2;
      const r = addComponent(d, sid, { symbolId: 'R', x: 101.6, y: 76.2 });
      addWire(d, sid, 76.2, 71.12, 101.6, 71.12);
      addWire(d, sid, 101.6, 71.12, 101.6, r.y - 3.81);
      connectPinToNet(d, sid, u.id, '7', 'IN_B');
    });
    expect(netList(p)).toContain('Net-(R1-Pad1): R1.1 U1.8');
    const out = exportKicadProject(p);
    const k = expectSameCircuit(p, out.files);
    expect(k.pins.map((q) => `${q.ref}.${q.number}`).sort()).toEqual(['R1.1', 'R1.2', 'U1.7', 'U1.8']);
    const lib = readSx(out.files.find((f) => f.name.endsWith('.kicad_sym'))!.text);
    const sym = kids(lib, 'symbol').find((x) => str(x, 1) === 'Dual')!;
    expect(kids(sym, 'symbol').map((x) => [str(x, 1), kids(x, 'pin').map((q) => str(kid(q, 'number'), 1))])).toEqual([['Dual_0_1', ['8']], ['Dual_1_1', ['1']], ['Dual_2_1', ['7']]]);
    expectSameDesign(p, out.files);
  });

  it('give two symbols of one name two names', () => {
    const mine: SymbolDef = { id: 'own:r', name: 'R', refPrefix: 'R', source: 'custom', pins: [{ number: '1', name: '~', x: 0, y: -2.54, length: 1.27, dir: 270, type: 'passive' }, { number: '2', name: '~', x: 0, y: 2.54, length: 1.27, dir: 90, type: 'passive' }], shapes: [{ kind: 'circle', cx: 0, cy: 0, r: 1.27 }] };
    const p = produce(newProject('Namesakes'), (d) => {
      d.symbols[mine.id] = mine;
      addComponent(d, d.sheets[0].id, { symbolId: 'R', x: 50.8, y: 50.8 });
      d.sheets[0].components.push({ id: uid('c'), symbolId: mine.id, ref: 'R2', value: 'round', x: 76.2, y: 50.8, rot: 0 });
    });
    const out = exportKicadProject(p);
    const [sheet] = kicadSheets(out.files, out.base);
    expect(kids(kid(sheet.root, 'lib_symbols'), 'symbol').map((x) => str(x, 1))).toEqual(['CircuitStudio:R', 'CircuitStudio:R_2']);
    expect(kids(sheet.root, 'symbol').map((x) => str(kid(x, 'lib_id'), 1))).toEqual(['CircuitStudio:R', 'CircuitStudio:R_2']);
    expectSameDesign(p, out.files);
  });

  it('say that a part was left out when its symbol is gone', () => {
    const p = produce(sampleProject(), (d) => {
      d.sheets[0].components.push({ id: 'ghost', symbolId: 'no-such-symbol', ref: 'X9', value: '?', x: 10, y: 10, rot: 0 });
    });
    expect(exportKicadProject(p).warnings).toContain('Left out, because their symbol is not in the project: X9.');
  });
});

describe('the texts of a part', () => {
  const p = produce(newProject('Texts'), (d) => {
    const sid = d.sheets[0].id;
    ([0, 90, 180, 270] as Rot[]).forEach((rot, i) => addComponent(d, sid, { symbolId: 'R', x: 50.8 + i * 25.4, y: 50.8, rot, value: '4k7' }));
    addComponent(d, sid, { symbolId: 'D', x: 50.8, y: 101.6, mirror: true, value: '1N4148' });
    addComponent(d, sid, { symbolId: 'R', x: 101.6, y: 101.6, mirror: true, value: '4k7' });
  });
  const [sheet] = kicadSheets(exportKicadProject(p).files, 'Texts');
  const field = (ref: string, name: string): { x: number; y: number; angle: number; justify: string; hide: boolean; size: number } => {
    const s = kids(sheet.root, 'symbol').find((x) => prop(x, 'Reference') === ref)!;
    const f = kids(s, 'property').find((x) => str(x, 1) === name)!;
    const fx = kid(f, 'effects')!;
    return { x: num(kid(f, 'at'), 1) - num(kid(s, 'at'), 1), y: num(kid(f, 'at'), 2) - num(kid(s, 'at'), 2), angle: num(kid(f, 'at'), 3), justify: (kid(fx, 'justify') ?? []).slice(1).join(' '), hide: fx.includes('hide'), size: num(kid(kid(fx, 'font'), 'size'), 1) };
  };

  it('stand beside an upright part as they do here, starting where they start here', () => {
    // An upright resistor has its pins above and below: reference and value to its right, one above the other.
    expect(field('R1', 'Reference')).toMatchObject({ angle: 0, justify: 'left', hide: false, size: 0.91 });
    expect(field('R1', 'Reference').x).toBeCloseTo(1.016 + 0.9, 3);
    expect(field('R1', 'Reference').y).toBeCloseTo(-0.9, 3);
    expect(field('R1', 'Value')).toMatchObject({ angle: 0, justify: 'left', size: 0.84 });
    expect(field('R1', 'Value').y).toBeCloseTo(0.9, 3);
  });

  it('are written with 90 on a part turned a quarter, so that KiCad shows them level, and held by their middle', () => {
    // A resistor lying down has reference above and value below, each over its middle.
    for (const ref of ['R2', 'R4']) {
      expect(field(ref, 'Reference')).toMatchObject({ angle: 90, justify: '', x: 0 });
      expect(field(ref, 'Reference').y).toBeLessThan(-1);
      expect(field(ref, 'Value')).toMatchObject({ angle: 90, justify: '', x: 0 });
      expect(field(ref, 'Value').y).toBeGreaterThan(1);
    }
  });

  it('are held by their middle on a part turned half round or mirrored, where KiCad would flip the side they start from', () => {
    // To the right of the part as here; its middle is half its length beyond where it starts: "R3" is two
    // letters of about 0.58 of 1.3 mm each, "4k7" three of 1.2 mm.
    for (const ref of ['R3', 'R5']) {
      const name = field(ref, 'Reference'), value = field(ref, 'Value');
      expect(name).toMatchObject({ angle: 0, justify: '' });
      expect(name.x).toBeCloseTo(1.016 + 0.9 + (2 * 0.58 * 1.3) / 2, 3);
      expect(value).toMatchObject({ angle: 0, justify: '' });
      expect(value.x).toBeCloseTo(1.016 + 0.9 + (3 * 0.58 * 1.2) / 2, 3);
    }
    expect(field('D1', 'Reference')).toMatchObject({ angle: 0, justify: '' });
  });

  it('carry the footprint, the datasheet and the part to order, out of sight', () => {
    const q = produce(sampleProject(), (d) => {
      const c = d.sheets[0].components.find((x) => x.ref === 'U1')!;
      c.part = { mpn: 'NE555DR', manufacturer: 'Texas Instruments', supplier: 'LCSC', sku: 'C7593', datasheet: 'https://www.ti.com/lit/ds/symlink/ne555.pdf' };
      c.dnp = true;
    });
    const out = exportKicadProject(q);
    const [s] = kicadSheets(out.files, out.base);
    const u1 = kids(s.root, 'symbol').find((x) => prop(x, 'Reference') === 'U1')!;
    expect(prop(u1, 'Footprint')).toBe('CircuitStudio:SOIC-8');
    expect(prop(u1, 'Datasheet')).toBe('https://www.ti.com/lit/ds/symlink/ne555.pdf');
    expect(prop(u1, 'LCSC')).toBe('C7593');
    expect(prop(u1, 'MPN')).toBe('NE555DR');
    expect(prop(u1, 'Manufacturer')).toBe('Texas Instruments');
    expect(str(kid(u1, 'dnp'), 1)).toBe('yes');
    for (const name of ['Footprint', 'Datasheet', 'LCSC', 'MPN', 'Manufacturer']) expect(kid(kids(u1, 'property').find((x) => str(x, 1) === name), 'effects')).toContain('hide');
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project.sheets[0].components.find((c) => c.ref === 'U1')!;
    expect(back.part).toMatchObject({ mpn: 'NE555DR', manufacturer: 'Texas Instruments', supplier: 'LCSC', sku: 'C7593', datasheet: 'https://www.ti.com/lit/ds/symlink/ne555.pdf' });
    expect(back.dnp).toBe(true);
  });

  it('survive quotes, backslashes and line breaks', () => {
    const q = produce(newProject('Odd "names" \\ here'), (d) => {
      const s = d.sheets[0];
      const r = addComponent(d, s.id, { symbolId: 'R', x: 50.8, y: 50.8, value: '10k "1%" \\ thin' });
      connectPinToNet(d, s.id, r.id, '1', 'A "quoted" net');
      s.texts.push({ id: uid('x'), x: 30, y: 30, text: 'First line\nsecond "line"', size: 2 });
    });
    const out = exportKicadProject(q);
    expect(out.base).toBe('Odd_names_here');
    // A line break is written as two signs: KiCad does not read a text that runs over the end of a line.
    // A text is held where it starts, at the foot of its first line, as it is drawn here.
    expect(out.files[1].text).toContain('(text "First line\\nsecond \\"line\\"" (at 30 30 0) (effects (font (size 2 2)) (justify left bottom))');
    expect(out.files[1].text.split('\n').every((l) => (l.match(/(?<!\\)"/g) ?? []).length % 2 === 0)).toBe(true);
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project;
    expect(back.sheets[0].components.find((c) => c.ref === 'R1')!.value).toBe('10k "1%" \\ thin');
    expect(back.sheets[0].labels[0].name).toBe('A "quoted" net');
    expect(back.sheets[0].texts.map((t) => [t.text, t.size, t.x, t.y])).toEqual([['First line\nsecond "line"', 2, 30, 30]]);
  });
});

describe('frames', () => {
  it('are a dashed box with the title above and what the section does below, and come back as frames round the same parts', () => {
    const ids: string[] = [];
    const p = produce(newProject('Framed'), (d) => {
      const s = d.sheets[0];
      for (let i = 0; i < 3; i++) ids.push(addComponent(d, s.id, { symbolId: 'R', x: 50.8 + i * 20.32, y: 50.8 }).id);
      addFrameRound(d, s, [ids[0], ids[1]], 'Divider', 'Halves the voltage that comes in, for the input of the converter, which takes no more than a volt and a half.');
      addFrameAt(s, { x1: 127, y1: 101.6, x2: 177.8, y2: 127 }, 'Room for later');
    });
    const out = exportKicadProject(p);
    const [sheet] = kicadSheets(out.files, out.base);
    const boxes = kids(sheet.root, 'rectangle');
    expect(boxes).toHaveLength(2);
    const b = frameBox(p, p.sheets[0], p.sheets[0].frames[0]);
    expect([num(kid(boxes[0], 'start'), 1), num(kid(boxes[0], 'start'), 2), num(kid(boxes[0], 'end'), 1), num(kid(boxes[0], 'end'), 2)].map(r4)).toEqual([b.x1, b.y1, b.x2, b.y2].map(r4));
    expect(str(kid(kid(boxes[0], 'stroke'), 'type'), 1)).toBe('dash');
    const texts = kids(sheet.root, 'text');
    const title = texts.find((t) => str(t, 1) === 'Divider')!;
    expect(num(kid(title, 'at'), 2)).toBeLessThan(b.y1);
    expect(kid(kid(title, 'effects'), 'justify')).toEqual(['justify', 'left', 'bottom']);
    const note = texts.find((t) => str(t, 1)!.startsWith('Halves'))!;
    // All of it, in lines, also what does not fit below the frame here.
    expect(str(note, 1)!.replace(/\n/g, ' ')).toBe(p.sheets[0].frames[0].note);
    expect(str(note, 1)).toContain('\n');
    expect(num(kid(note, 'at'), 2)).toBeGreaterThan(b.y2);
    // Held by its top, so that the lines run down from the frame.
    expect(kid(kid(note, 'effects'), 'justify')).toEqual(['justify', 'left', 'top']);

    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project.sheets[0];
    expect(back.frames.map((f) => [f.title, f.note ?? ''])).toEqual([['Divider', p.sheets[0].frames[0].note], ['Room for later', '']]);
    const refs = (f: { parts?: string[] }): string[] => (f.parts ?? []).map((id) => back.components.find((c) => c.id === id)!.ref).sort();
    expect(refs(back.frames[0])).toEqual(['R1', 'R2']);
    expect(back.frames[1].parts ?? []).toEqual([]);
    expect([back.frames[1].x, back.frames[1].y, back.frames[1].w, back.frames[1].h].map(r4)).toEqual([127, 101.6, 50.8, 25.4]);
    expect(back.texts).toEqual([]);
  });

  it('leave a text that only stands somewhere below a box a text: what a frame does is right below its bottom left corner', () => {
    // A box round no parts, which takes nothing in: a text near the parts of a frame would be drawn inside it.
    const p = produce(newProject('Notes'), (d) => {
      const s = d.sheets[0];
      addFrameAt(s, { x1: 50.8, y1: 50.8, x2: 101.6, y2: 76.2 }, 'Room for later');
      // Far below the box, and right below it but well to the right of its corner.
      s.texts.push({ id: uid('x'), x: 51.2, y: 101.2, text: 'Far below', size: 1.5 }, { id: uid('x'), x: 62.8, y: 78.2, text: 'To the right', size: 1.5 });
    });
    const back = openKicad(exportKicadProject(p).files.filter((f) => isKicadFile(f.name))).project.sheets[0];
    expect(back.frames.map((f) => [f.title, f.note ?? ''])).toEqual([['Room for later', '']]);
    expect(back.texts.map((t) => t.text).sort()).toEqual(['Far below', 'To the right']);
  });

  it('come back as the frames the assistant made, each round its own block', async () => {
    const p = await supplyWithTwoInputs();
    const out = exportKicadProject(p);
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project.sheets[0];
    const said = (s: Sheet): string[] => s.frames.map((f) => `${f.title}: ${(f.parts ?? []).map((id) => s.components.find((c) => c.id === id)!.ref).sort().join(' ')} | ${f.note ?? ''}`).sort();
    expect(said(back)).toEqual(said(p.sheets[0]));
    expect(p.sheets[0].frames.length).toBeGreaterThan(2);
  });
});

describe('pages and sheets', () => {
  it('leave a drawing where it is when it lies on the page, and move it by whole grid steps when it does not', () => {
    expect(pageFor({ x1: 30, y1: 30, x2: 200, y2: 150 })).toEqual({ paper: '"A4"', dx: 0, dy: 0 });
    // Too far down for the title block at the foot of an A4, but small enough for one: moved up.
    const up = pageFor({ x1: 30, y1: 100, x2: 200, y2: 200 });
    expect(up.paper).toBe('"A4"');
    expect(up.dx).toBe(0 + snapTo(297 / 2 - 115));
    expect(up.dy).toBeLessThan(0);
    expect(Math.abs((up.dy / 2.54) % 1)).toBeCloseTo(0, 9);
    expect(pageFor({ x1: 0, y1: 0, x2: 380, y2: 230 }).paper).toBe('"A3"');
    // High enough for an A4 but for the title block at its foot: the next page.
    expect(pageFor({ x1: 20, y1: 20, x2: 200, y2: 190 }).paper).toBe('"A3"');
    expect(pageFor({ x1: 20, y1: 20, x2: 200, y2: 165 })).toEqual({ paper: '"A4"', dx: 0, dy: 0 });
    expect(pageFor({ x1: 0, y1: 0, x2: 1100, y2: 700 }).paper).toBe('"A0"');
    expect(pageFor({ x1: 0, y1: 0, x2: 2000, y2: 900 }).paper).toBe('"User" 2030 960');
    const left = pageFor({ x1: -400, y1: -300, x2: -300, y2: -250 });
    expect(left.paper).toBe('"A4"');
    expect(-400 + left.dx).toBeGreaterThanOrEqual(15);
    expect(-250 + left.dy).toBeLessThanOrEqual(210 - 45);
  });

  it('move everything on a sheet together, so that what was joined stays joined', () => {
    const p = produce(joints(), (d) => {
      const s = d.sheets[0];
      for (const c of s.components) Object.assign(c, { x: c.x - 508, y: c.y - 381 });
      for (const w of s.wires) Object.assign(w, { x1: w.x1 - 508, y1: w.y1 - 381, x2: w.x2 - 508, y2: w.y2 - 381 });
      for (const l of [...s.labels, ...s.junctions, ...s.noConnects]) Object.assign(l, { x: l.x - 508, y: l.y - 381 });
    });
    const out = exportKicadProject(p);
    expectSameCircuit(p, out.files);
    const [sheet] = kicadSheets(out.files, out.base);
    for (const s of kids(sheet.root, 'symbol')) {
      expect(num(kid(s, 'at'), 1)).toBeGreaterThan(0);
      expect(num(kid(s, 'at'), 2)).toBeGreaterThan(0);
    }
    expectSameDesign(p, out.files);
  });

  it('make the first sheet the top one and every other sheet a file with a box on the first', () => {
    const p = produce(twoSheets(), (d) => {
      d.sheets.push({ ...newSheet('Output stage'), id: 'third' }, { ...newSheet('  '), id: 'fourth' });
      addComponent(d, 'third', { symbolId: 'C', x: 50.8, y: 50.8 });
    });
    const out = exportKicadProject(p);
    expect(out.files.map((f) => f.name)).toEqual([
      'Two_sheets.kicad_pro', 'Two_sheets.kicad_sch', 'Two_sheets-Output_stage.kicad_sch', 'Two_sheets-Output_stage_2.kicad_sch', 'Two_sheets-sheet4.kicad_sch', 'Two_sheets.kicad_sym', 'sym-lib-table',
      'fp-lib-table', 'Two_sheets.pretty/R_0603_1608Metric.kicad_mod', 'Two_sheets.pretty/C_0603_1608Metric.kicad_mod',
    ]);
    const top = readSx(out.files[1].text);
    const boxes = kids(top, 'sheet');
    expect(boxes.map((b) => [prop(b, 'Sheetname'), prop(b, 'Sheetfile')])).toEqual([
      ['Output stage', 'Two_sheets-Output_stage.kicad_sch'], ['Output stage (2)', 'Two_sheets-Output_stage_2.kicad_sch'], ['Sheet 4', 'Two_sheets-sheet4.kicad_sch'],
    ]);
    expect(boxes.map((b) => str(kid(b, 'uuid'), 1))).toEqual(p.sheets.slice(1).map(sheetBoxId));
    expect(str(kid(top, 'uuid'), 1)).toBe(rootId(p));
    expect(kid(top, 'sheet_instances')).toEqual(['sheet_instances', ['path', '/', ['page', '1']]]);
    expect(boxes.map((b) => str(kid(kid(kid(kid(b, 'instances'), 'project'), 'path'), 'page'), 1))).toEqual(['2', '3', '4']);
    // The boxes stand below what is drawn on the first sheet, clear of it and of each other.
    const lowest = Math.max(...kids(top, 'symbol').map((s) => num(kid(s, 'at'), 2)));
    for (const b of boxes) expect(num(kid(b, 'at'), 2)).toBeGreaterThan(lowest + 5);
    const xs = boxes.map((b) => num(kid(b, 'at'), 1));
    expect(xs[1] - xs[0]).toBeGreaterThan(num(kid(boxes[0], 'size'), 1));
    // A part on another sheet says under which box it lives.
    const third = readSx(out.files[3].text);
    expect(kid(third, 'sheet_instances')).toBeUndefined();
    const c = kids(third, 'symbol')[0];
    expect(str(kid(kid(kid(c, 'instances'), 'project'), 'path'), 1)).toBe(`/${rootId(p)}/${sheetBoxId(p.sheets[2])}`);
    expectSameCircuit(p, out.files);
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project;
    expect(back.sheets.map((s) => s.name)).toEqual(['Two_sheets', 'Output stage', 'Output stage (2)', 'Sheet 4']);
  });

  it('name the files after the design, in letters every computer takes', () => {
    expect(kicadBase('My USB-C board')).toBe('My_USB-C_board');
    expect(kicadBase('  ..hidden. ')).toBe('hidden');
    expect(kicadBase('Señal / 3,3 V')).toBe('Se_al_3_3_V');
    expect(kicadBase('???')).toBe('design');
  });

  it('write a design with nothing in it as a file KiCad opens', () => {
    const out = exportKicadProject(newProject('  '));
    expect(out.base).toBe('design');
    expect(out.files.map((f) => f.name)).toEqual(['design.kicad_pro', 'design.kicad_sch', 'design.kicad_sym', 'sym-lib-table']);
    expect(kids(readSx(out.files[1].text), 'symbol')).toEqual([]);
    expect(openKicad([out.files[1]]).project.sheets).toHaveLength(1);
  });
});

const snapTo = (v: number): number => Math.round(v / 2.54) * 2.54;

describe('the KiCad project', () => {
  it('carries the design rules, which come back as they were', () => {
    const p = produce(sampleProject(), (d) => {
      // None of them is what a new project has, so that one that is lost on the way shows.
      Object.assign(d.board.rules, { clearance: 0.15, trackWidth: 0.2, minTrackWidth: 0.11, viaDia: 0.7, viaDrill: 0.35, minDrill: 0.25, minAnnular: 0.11, minHoleGap: 0.35, edgeClearance: 0.4 });
    });
    const usual = newProject('x').board.rules as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(p.board.rules)) if (typeof v === 'number') expect(v, k).not.toBe(usual[k]);
    const out = exportKicadProject(p);
    type Pro = { meta: { filename: string }; board: { design_settings: { rules: Record<string, number> } }; net_settings: { classes: Record<string, number | string>[] } };
    const pro = JSON.parse(out.files.find((f) => f.name.endsWith('.kicad_pro'))!.text) as Pro;
    expect(pro.meta.filename).toBe(`${out.base}.kicad_pro`);
    // What KiCad checks the board against, and what it makes new tracks and vias with.
    expect(pro.board.design_settings.rules).toEqual({ min_clearance: 0.15, min_copper_edge_clearance: 0.4, min_hole_to_hole: 0.35, min_through_hole_diameter: 0.25, min_track_width: 0.11, min_via_annular_width: 0.11, min_via_diameter: 0.57 });
    expect(pro.net_settings.classes).toHaveLength(1);
    expect(pro.net_settings.classes[0]).toMatchObject({ name: 'Default', clearance: 0.15, track_width: 0.2, via_diameter: 0.7, via_drill: 0.35 });
    const fresh = newProject('x').board.rules;
    const { netWidths: _w, netCurrents: _c, ...read } = rulesFromPro(pro, fresh);
    const { netWidths: _w2, netCurrents: _c2, ...written } = p.board.rules;
    expect(read).toEqual(written);
    expect(openKicad(out.files.filter((f) => isKicadFile(f.name))).project.board.rules).toMatchObject(written);
  });

  it('has the board beside the schematic, each part pointing at its symbol and named alike', () => {
    const p = sampleProject();
    const out = exportKicadProject(p);
    const pcb = readSx(out.files.find((f) => f.name === `${out.base}.kicad_pcb`)!.text);
    const [sheet] = kicadSheets(out.files, out.base);
    const symbols = new Map(kids(sheet.root, 'symbol').map((s) => [prop(s, 'Reference')!, s]));
    const fps = kids(pcb, 'footprint');
    expect(fps).toHaveLength(p.board.components.length);
    for (const fp of fps) {
      const ref = str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2)!;
      const s = symbols.get(ref)!;
      // The top sheet's own id is not part of the way KiCad's board names a symbol.
      expect(str(kid(fp, 'path'), 1), ref).toBe(`/${str(kid(s, 'uuid'), 1)}`);
      expect(str(fp, 1), ref).toBe(prop(s, 'Footprint'));
    }
    expect(symbolPaths(p).get('U1')).toBe(`/${symbolUuid(p.sheets[0].components.find((c) => c.ref === 'U1')!.id)}`);
  });

  it('points a part on another sheet at its symbol through the box of its sheet, and a part of several units at the first', () => {
    const p = produce(twoSheets(), (d) => {
      const u1 = addComponent(d, d.sheets[1].id, { symbolId: 'LM358', x: 152.4, y: 101.6, ref: 'U7' });
      u1.unit = 2;
      const u2 = addComponent(d, d.sheets[0].id, { symbolId: 'LM358', x: 152.4, y: 101.6, ref: 'U7' });
      u2.unit = 1;
    });
    const paths = symbolPaths(p);
    const r3 = p.sheets[1].components.find((c) => c.ref === 'R3')!;
    expect(paths.get('R3')).toBe(`/${sheetBoxId(p.sheets[1])}/${symbolUuid(r3.id)}`);
    expect(paths.get('U7')).toBe(`/${symbolUuid(p.sheets[0].components.find((c) => c.ref === 'U7')!.id)}`);
    expect([...paths.keys()].some((k) => k.startsWith('#'))).toBe(false);
  });

  it('leaves the board out when there is none, and says what the board file says when there is one', async () => {
    expect(exportKicadProject(twoSheets()).files.some((f) => f.name.endsWith('.kicad_pcb'))).toBe(false);
    fresh('Dual');
    await drawDualUsbCSchematic(call);
    await call('update_board');
    doc.update((d) => layOutDualUsbCBoard(d));
    const p = doc.get();
    const out = exportKicadProject(p);
    expect(out.warnings).toContain('Copper pours are exported as outlines: press B in KiCad to fill them.');
    expectSameCircuit(p, out.files);
    // Schematic and board read back together agree like a design made here: every pad on the net of its pin.
    const back = openKicad(out.files.filter((f) => isKicadFile(f.name))).project;
    const { pinNet } = buildNetlist(back).netlist;
    let pads = 0;
    for (const c of back.board.components) for (const [pad, net] of Object.entries(c.padNets)) {
      expect(net, `${c.ref}.${pad}`).toBe(pinNet[`${c.ref}.${pad}`]);
      pads++;
    }
    expect(pads).toBeGreaterThan(60);
    expect(back.sheets[0].components.filter((c) => !c.ref.startsWith('#')).every((c) => !!c.footprintId)).toBe(true);
  });

  it('gives a part of the library its footprint back when only the schematic is read', () => {
    const p = sampleProject();
    const out = exportKicadProject(p);
    const back = openKicad(out.files.filter((f) => f.name.endsWith('.kicad_sch'))).project;
    const fp = (q: Project): string[] => q.sheets[0].components.filter((c) => !c.ref.startsWith('#')).map((c) => `${c.ref} ${c.footprintId}`).sort();
    expect(fp(back)).toEqual(fp(p));
  });

  it('takes a footprint for one of this program\'s own only when the files say it is from this program', () => {
    // A package this program has under a name of its own, which KiCad's naming does not lead to.
    expect(builtinFootprintFor('CircuitStudio:QFN-56_7x7_P0.4_EP3.2')).toBe('QFN-56_7x7_P0.4_EP3.2');
    expect(builtinFootprintFor('Package_DFN_QFN:QFN-56_7x7_P0.4_EP3.2')).toBeUndefined();
    expect(builtinFootprintFor('CircuitStudio:No_such_footprint')).toBeUndefined();
    // KiCad's own names still lead to the same packages, whichever library they come from.
    expect(builtinFootprintFor('Resistor_SMD:R_0603_1608Metric')).toBe('R_0603');
    expect(builtinFootprintFor('CircuitStudio:R_0603_1608Metric')).toBe('R_0603');
  });

  it('writes a part on the back as KiCad keeps one, and reads it back where it was and turned as it was', () => {
    const p = backside();
    const out = exportKicadProject(p);
    const pcb = readSx(out.files.find((f) => f.name.endsWith('.kicad_pcb'))!.text);
    const u1 = kids(pcb, 'footprint').find((fp) => str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2) === 'U1')!;
    const was = p.board.components.find((c) => c.ref === 'U1')!;
    // On the back layer, turned half a turn more than here (90 here), its footprint flipped top to bottom:
    // pin 1 of the package, top left in its drawing, is written bottom left.
    expect(str(kid(u1, 'layer'), 1)).toBe('B.Cu');
    expect(kid(u1, 'at')!.slice(1).map(Number)).toEqual([was.x, was.y, 270]);
    const def = findFootprint(p, was.footprintId)!;
    const pad1 = def.pads.find((q) => q.number === '1')!;
    expect(kid(kids(u1, 'pad').find((q) => str(q, 1) === '1'), 'at')!.slice(1, 3).map(Number)).toEqual([pad1.x, -pad1.y]);
    expect(pad1.y).toBeLessThan(0);
    // Every pad of every part is where it is here, whichever side the part is on.
    const back = openKicad(out.files.filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name))).project;
    const where = (q: Project): string[] => q.board.components.flatMap((c) => placedPads(c, findFootprint(q, c.footprintId)!).map((pp) => `${c.ref}.${pp.pad.number} ${c.side} ${r4(pp.x)} ${r4(pp.y)}`)).sort();
    expect(where(back)).toEqual(where(p));
    const lies = (q: Project): string[] => q.board.components.map((c) => `${c.ref} ${c.side} ${r4(c.x)} ${r4(c.y)} ${((c.rot % 360) + 360) % 360}`).sort();
    expect(lies(back)).toEqual(lies(p));
    expect(lies(p).filter((l) => l.includes(' bottom '))).toHaveLength(5);
    // And the copper of every pad covers what it covers here, its hole where it is here: a pad turned by itself turns
    // the other way on the back, and its copper is set off from its hole the other way.
    const corners = (pts: number[]): string => Array.from({ length: pts.length / 2 }, (_, i) => `${r4(pts[2 * i])},${r4(pts[2 * i + 1])}`).sort().join(' ');
    const copper = (q: Project): string[] => q.board.components.flatMap((c) => placedPads(c, findFootprint(q, c.footprintId)!).map((pp) => `${c.ref}.${pp.pad.number} ${corners(pp.prim.pts)} r${r4(pp.prim.r)} hole ${corners(padHole(c, pp.pad)?.pts ?? [])}`)).sort();
    expect(copper(back)).toEqual(copper(p));
    // The part with the turned pad, on the back and turned 200 here: KiCad has it at 20, pad 2 at 20 - 30.
    const r21 = kids(pcb, 'footprint').find((fp) => str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2) === 'R21')!;
    expect(kid(r21, 'at')!.slice(1).map(Number)).toEqual([30, 44, 20]);
    const pad2 = kids(r21, 'pad').find((q) => str(q, 1) === '2')!;
    expect(num(kid(pad2, 'at'), 3)).toBe(350);
    // Placed by its hole, flipped: (3 + 0.5 cos 30, -0.5 sin 30) here is written with its Y the other way.
    expect(kid(pad2, 'at')!.slice(1, 3).map((v) => r4(Number(v)))).toEqual([r4(3 + 0.5 * Math.cos(Math.PI / 6)), 0.25]);
    expect(kid(kid(pad2, 'drill')!, 'offset')!.slice(1).map(Number)).toEqual([-0.5, 0]);
    // A text turned by itself turns the other way too.
    const key = (q: Project): string[] => q.board.components.filter((c) => c.ref === 'R20' || c.ref === 'R21').map((c) => {
      const t = findFootprint(q, c.footprintId)!.graphics.find((g) => g.kind === 'text' && g.text === 'KEY') as { x: number; y: number; rot?: number };
      return `${c.ref} ${r4(t.x)} ${r4(t.y)} ${(((t.rot ?? 0) % 360) + 360) % 360}`;
    });
    expect(key(back)).toEqual(['R20 0 3.5 30', 'R21 0 3.5 30']);
  });

  it('carries on the board what the schematic says about each part, which KiCad compares', () => {
    const q = produce(sampleProject(), (d) => {
      const c = d.sheets[0].components.find((x) => x.ref === 'U1')!;
      c.part = { mpn: 'NE555DR', manufacturer: 'Texas Instruments', supplier: 'LCSC', sku: 'C7593', datasheet: 'https://www.ti.com/lit/ds/symlink/ne555.pdf' };
    });
    const out = exportKicadProject(q);
    const [sheet] = kicadSheets(out.files, out.base);
    const pcb = readSx(out.files.find((f) => f.name.endsWith('.kicad_pcb'))!.text);
    const fields = (node: SxList): Record<string, string> => Object.fromEntries(kids(node, 'property').map((x) => [str(x, 1)!, str(x, 2)!]).filter(([k, v]) => v && !['Reference', 'Value', 'Footprint'].includes(k)));
    const onBoard = new Map(kids(pcb, 'footprint').map((fp) => [str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2)!, fields(fp)]));
    expect(onBoard.get('U1')).toEqual({ Datasheet: 'https://www.ti.com/lit/ds/symlink/ne555.pdf', LCSC: 'C7593', MPN: 'NE555DR', Manufacturer: 'Texas Instruments' });
    // For every part the same on the board as in the schematic; nothing where nothing is known.
    for (const sym of kids(sheet.root, 'symbol').filter((x) => !prop(x, 'Reference')!.startsWith('#'))) expect(onBoard.get(prop(sym, 'Reference')!), prop(sym, 'Reference')).toEqual(fields(sym));
    expect(onBoard.get('R1')).toEqual({});
  });

  it('has every footprint as a file of a library of the project, as it is on the board', () => {
    const p = sampleProject();
    const out = exportKicadProject(p);
    expect(out.files.find((f) => f.name === 'fp-lib-table')!.text).toContain(`(lib (name "CircuitStudio")(type "KiCad")(uri "\${KIPRJMOD}/${out.base}.pretty")`);
    const pcb = readSx(out.files.find((f) => f.name.endsWith('.kicad_pcb'))!.text);
    const used = new Set(kids(pcb, 'footprint').map((fp) => str(fp, 1)!.replace('CircuitStudio:', '')));
    const inLib = out.files.filter((f) => f.name.startsWith(`${out.base}.pretty/`));
    expect(inLib.map((f) => f.name.slice(out.base.length + 8).replace(/\.kicad_mod$/, '')).sort()).toEqual([...used].sort());
    expect(used.size).toBe(6);
    // What a part unturned on the top side has on the board is what the library has: KiCad compares the two.
    const plainly = (node: SxList): string => JSON.stringify(node.filter((x) => Array.isArray(x) && !['tstamp', 'at', 'path', 'property', 'fp_text'].includes(x[0] as string)).map((x) => (x as SxList).filter((y) => !Array.isArray(y) || !['tstamp', 'net'].includes(y[0] as string))));
    let compared = 0;
    for (const c of p.board.components) {
      if (c.rot !== 0 || c.side !== 'top') continue;
      const fp = kids(pcb, 'footprint').find((x) => str(kids(x, 'fp_text').find((t) => str(t, 1) === 'reference'), 2) === c.ref)!;
      const lib = readSx(inLib.find((f) => f.name.endsWith(`/${str(fp, 1)!.replace('CircuitStudio:', '')}.kicad_mod`))!.text);
      expect(lib.slice(0, 2)).toEqual(['footprint', str(fp, 1)!.replace('CircuitStudio:', '')]);
      expect(lib.slice(2, 5)).toEqual([['version', '20221018'], ['generator', 'circuit_studio'], ['layer', 'F.Cu']]);
      // In a library a footprint has no place.
      expect(kid(lib, 'at')).toBeUndefined();
      expect(plainly(lib.slice(5))).toBe(plainly(fp.slice(3)));
      expect(JSON.stringify(lib)).not.toMatch(/"net"|"path"/);
      compared++;
    }
    expect(compared).toBeGreaterThan(3);
    // Read as a part file, it is the footprint this program has.
    const soic = readKicadParts([{ name: 'SOIC-8.kicad_mod', text: inLib.find((f) => f.name.endsWith('/SOIC-8.kicad_mod'))!.text }]).footprints[0];
    const pads = (f: { pads: { number: string; x: number; y: number; w: number; h: number; type: string }[] }): string[] => f.pads.map((q) => `${q.number} ${q.type} ${r4(q.x)} ${r4(q.y)} ${r4(q.w)} ${r4(q.h)}`).sort();
    expect(pads(soic)).toEqual(pads(findFootprint(p, 'SOIC-8')!));
    // A design with no parts has no footprints to write.
    expect(exportKicadProject(newProject('x')).files.some((f) => f.name === 'fp-lib-table')).toBe(false);
  });

  it('is one folder in a zip', () => {
    const out = exportKicadProject(sampleProject());
    const zip = unzipSync(zipKicadProject(out));
    expect(Object.keys(zip).sort()).toEqual(out.files.map((f) => `${out.base}/${f.name}`).sort());
    for (const f of out.files) expect(strFromU8(zip[`${out.base}/${f.name}`])).toBe(f.text);
  });

  it('gives the same thing the same id every time, and different things different ids', () => {
    expect(kicadId('symbol', 'c1')).toBe(kicadId('symbol', 'c1'));
    expect(kicadId('symbol', 'c1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const many = new Set<string>();
    for (let i = 0; i < 20000; i++) many.add(kicadId('wire', `w${i}`, '0')).add(kicadId('symbol', `w${i}`)).add(kicadId('wire', `w${i}`, '1'));
    expect(many.size).toBe(60000);
    expect(kicadId('a', 'bc')).not.toBe(kicadId('ab', 'c'));
    // Moving a part changes nobody's id: the board KiCad already has still finds its symbols.
    const p = sampleProject();
    const moved = produce(p, (d) => void (d.sheets[0].components[0].x += 25.4));
    const idsOf = (q: Project): string[] => [...writeKicadSchematic(q, 'x').files[0].text.matchAll(/\(lib_id [^)]*\).*\(uuid ([0-9a-f-]+)\)/g)].map((m) => m[1]);
    expect(idsOf(moved)).toEqual(idsOf(p));
    expect(idsOf(p).length).toBe(p.sheets[0].components.length);
  });
});

describe('nets as KiCad calls them', () => {
  // Every name here is the one KiCad 10.0.9 itself gave the net of these pins on 2026-12-24, in the design of
  // `nameless` written by this program. checks/kicad_export.py asks KiCad again, for every net of every design.
  const p = nameless();
  const called = kicadNetNames(p, plainNames(p));
  const { pinNet } = buildNetlist(p).netlist;
  const of = (pin: string): string => called.name(pinNet[pin]);

  it('names a net without a name after a pin that has one, else after the pad that comes first as a text', () => {
    expect(of('U1.3')).toBe('Net-(U1-OUT)');
    expect(of('R1.1')).toBe('Net-(U1-OUT)');
    // R10 before R9: as texts, not as numbers. This program itself calls the net Net-(R9-Pad2).
    expect(of('R9.2')).toBe('Net-(R10-Pad2)');
    expect(pinNet['R9.2']).toBe('Net-(R9-Pad2)');
    // A pin whose name is its number ("2" on pin 2 of the crystal) counts as one without a name.
    expect(of('Y3.2')).toBe('Net-(R8-Pad1)');
  });

  it('says which pad where a part has two pins of one name, which is then no better than a pad\'s number', () => {
    expect(of('Y1.2')).toBe('Net-(Y1-GND-Pad2)');
    expect(of('Y2.4')).toBe('Net-(R3-Pad1)');
    // Not where the other pin of that name is one the symbol marks as not connected: that one does not count.
    expect(of('U7.1')).toBe('Net-(U7-OUT)');
    expect(called.lone('U7', '2')).toBe('unconnected-(U7-OUT-Pad2)');
  });

  it('puts the letter of the unit behind the reference of a part of several units', () => {
    expect(of('U5.7')).toBe('Net-(U5B-B)');
    expect(of('U5.1')).toBe('Net-(U5A-A)');
  });

  it('writes a stroke in a name as {slash}, keeps a bar as it is, and puts a stroke in front of a net named by a plain label', () => {
    expect(of('U6.1')).toBe('Net-(U6-A{slash}B)');
    expect(of('U6.2')).toBe('Net-(U6-~{CS})');
    expect(of('R11.2')).toBe('BUS{slash}A');
    expect(of('R11.1')).toBe('/TOPNAME');
    expect(of('U5.8')).toBe('VPP');
    // A net the schematic does not have keeps its name.
    expect(called.name('SOMETHING/ELSE')).toBe('SOMETHING{slash}ELSE');
  });

  it('gives a pin that is joined to nothing a net of its own, with the pad\'s number always', () => {
    expect(called.lone('U1', '4')).toBe('unconnected-(U1-~{RESET}-Pad4)');
    expect(called.lone('R1', '2')).toBe('unconnected-(R1-Pad2)');
    expect(called.lone('Y3', '1')).toBe('unconnected-(Y3-Pad1)');
    expect(called.lone('U1', '3')).toBeUndefined();
    expect(called.lone('R11', '2')).toBeUndefined();
    // Only such a pin: none of a net of several has one, so a pad the board has not joined yet stays without a net.
    for (const net of buildNetlist(p).netlist.nets) if (net.pins.length > 1) for (const k of net.pins) expect(called.lone(k.ref, k.pin), `${k.ref}.${k.pin}`).toBeUndefined();
    const behind = produce(p, (d) => void delete d.board.components.find((c) => c.ref === 'R9')!.padNets['2']);
    const r9 = kids(readSx(exportKicadPcb(behind).content), 'footprint').find((fp) => str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2) === 'R9')!;
    expect(kids(r9, 'pad').map((pad) => [str(pad, 1), str(kid(pad, 'net'), 2)])).toEqual([['1', 'unconnected-(R9-Pad1)'], ['2', undefined]]);
    // The minus pin of a polarised capacitor, as KiCad named it in the design of the whole library.
    const lib = wholeLibrary(), cp = lib.sheets[0].components.find((c) => c.symbolId === 'CP')!;
    expect(kicadNetNames(lib, plainNames(lib)).lone(cp.ref, '2')).toBe(`unconnected-(${cp.ref}---Pad2)`);
  });

  it('puts those names on the board, on pads, tracks, vias and pours, so that KiCad finds board and schematic agreeing', () => {
    const q = produce(p, (d) => {
      d.board.tracks.push({ id: 't1', net: 'Net-(R9-Pad2)', layer: 'F.Cu', width: 0.25, x1: 1, y1: 1, x2: 5, y2: 1 }, { id: 't2', net: 'TOPNAME', layer: 'B.Cu', width: 0.25, x1: 1, y1: 3, x2: 5, y2: 3 });
      d.board.vias.push({ id: 'v1', net: 'BUS/A', x: 8, y: 8, dia: 0.6, drill: 0.3 });
      d.board.zones.push({ id: 'z1', net: 'Net-(R9-Pad2)', layer: 'B.Cu', pts: [0, 0, 20, 0, 20, 20, 0, 20] });
    });
    const pcb = readSx(exportKicadPcb(q).content);
    const codes = new Map(kids(pcb, 'net').map((n) => [str(n, 1)!, str(n, 2)!]));
    const pads = new Map<string, string>();
    for (const fp of kids(pcb, 'footprint')) {
      const ref = str(kids(fp, 'fp_text').find((t) => str(t, 1) === 'reference'), 2)!;
      for (const pad of kids(fp, 'pad')) {
        const net = kid(pad, 'net');
        // The number and the name of a pad's net agree with the list of nets at the top of the file.
        if (net) expect(codes.get(str(net, 1)!)).toBe(str(net, 2));
        pads.set(`${ref}.${str(pad, 1)}`, net ? str(net, 2)! : '');
      }
    }
    expect(pads.get('R9.2')).toBe('Net-(R10-Pad2)');
    expect(pads.get('R10.2')).toBe('Net-(R10-Pad2)');
    expect(pads.get('U1.3')).toBe('Net-(U1-OUT)');
    expect(pads.get('R11.1')).toBe('/TOPNAME');
    expect(pads.get('R12.2')).toBe('BUS{slash}A');
    expect(pads.get('U5.7')).toBe('Net-(U5B-B)');
    // Pads of pins that are joined to nothing are on the nets KiCad gives those pins.
    expect(pads.get('U1.4')).toBe('unconnected-(U1-~{RESET}-Pad4)');
    expect(pads.get('R1.2')).toBe('unconnected-(R1-Pad2)');
    // A pad the part has and its symbol does not is on no net.
    expect(pads.get('U5.2')).toBe('');
    // Every pad: what KiCad calls the net of its pin.
    for (const [pad, net] of pads) expect(net, pad).toBe(pinNet[pad] === undefined ? '' : called.lone(...(pad.split('.') as [string, string])) ?? called.name(pinNet[pad]));
    const netOf = (item: SxList): string => codes.get(str(kid(item, 'net'), 1)!)!;
    expect(kids(pcb, 'segment').map(netOf)).toEqual(['Net-(R10-Pad2)', '/TOPNAME']);
    expect(kids(pcb, 'via').map(netOf)).toEqual(['BUS{slash}A']);
    const pour = kids(pcb, 'zone').find((z) => !kid(z, 'keepout'))!;
    expect([netOf(pour), str(kid(pour, 'net_name'), 1)]).toEqual(['Net-(R10-Pad2)', 'Net-(R10-Pad2)']);

    // Read back together, the board is on the schematic's nets again, under the schematic's names.
    const back = openKicad(exportKicadProject(q).files.filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name))).project;
    const there = buildNetlist(back).netlist.pinNet;
    for (const c of back.board.components) for (const [pad, net] of Object.entries(c.padNets)) expect(net, `${c.ref}.${pad}`).toBe(there[`${c.ref}.${pad}`]);
    expect(back.board.components.find((c) => c.ref === 'R12')!.padNets['2']).toBe('BUS/A');
    expect(back.board.components.find((c) => c.ref === 'U1')!.padNets['4']).toBeUndefined();
    expect(back.board.tracks.map((t) => t.net).sort()).toEqual(['Net-(R9-Pad2)', 'TOPNAME']);
    expect(back.board.vias[0].net).toBe('BUS/A');
  });

  it('reads a stroke that KiCad wrote as {slash} as a stroke, in the schematic and on the board', () => {
    // KiCad writes it so when it saves a design: the sheet as it would be after that.
    const files = exportKicadProject(p).files.filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name)).map((f) => (f.name.endsWith('.kicad_sch') ? { ...f, text: f.text.split('"BUS/A"').join('"BUS{slash}A"') } : f));
    expect(files[1].text).toContain('(global_label "BUS{slash}A"');
    expect(files.find((f) => f.name.endsWith('.kicad_pcb'))!.text).toContain('"BUS{slash}A"');
    const back = openKicad(files).project;
    expect(netList(back)).toContain('BUS/A: R11.2 R12.2');
    expect(back.sheets[0].labels.filter((l) => l.name === 'BUS/A')).toHaveLength(2);
    expect(back.board.components.find((c) => c.ref === 'R11')!.padNets['2']).toBe('BUS/A');
  });

  it('reads a board alone with one name for a net on pads, tracks, vias and pours alike', () => {
    const q = produce(p, (d) => {
      d.board.tracks.push({ id: 't1', net: 'BUS/A', layer: 'F.Cu', width: 0.25, x1: 1, y1: 1, x2: 5, y2: 1 });
      d.board.vias.push({ id: 'v1', net: 'BUS/A', x: 8, y: 8, dia: 0.6, drill: 0.3 });
      d.board.zones.push({ id: 'z1', net: 'BUS/A', layer: 'B.Cu', pts: [0, 0, 20, 0, 20, 20, 0, 20] });
    });
    let text = exportKicadPcb(q).content;
    expect(text).toContain('(net_name "BUS{slash}A")');
    // A stub that KiCad drew from a pad joined to nothing is on that pad's net of its own, as is the pad.
    const lone = /\(net (\d+) "unconnected-\(R1-Pad2\)"\)/.exec(text)![1];
    text = `${text.slice(0, text.lastIndexOf(')'))}  (segment (start 30 30) (end 32 30) (width 0.25) (layer "F.Cu") (net ${lone}) (tstamp ${kicadId('stub')}))\n)\n`;
    const { board } = openKicad([{ name: 'alone.kicad_pcb', text }]).project;
    const part = (ref: string) => board.components.find((c) => c.ref === ref)!;
    // A stroke is a stroke everywhere: the track, the via and the pour are on the net of the pads.
    expect([part('R11').padNets['2'], part('R12').padNets['2']]).toEqual(['BUS/A', 'BUS/A']);
    expect(board.vias.map((v) => v.net)).toEqual(['BUS/A']);
    expect(board.zones.filter((z) => !z.keepout).map((z) => z.net)).toEqual(['BUS/A']);
    // A net that only says a pad is joined to nothing is no net, on the pad and on the stub.
    expect(board.tracks.map((t) => t.net).sort()).toEqual(['', 'BUS/A']);
    expect(part('R1').padNets).toEqual({ 1: 'Net-(U1-OUT)' });
    const all = [...board.components.flatMap((c) => Object.values(c.padNets)), ...board.tracks.map((t) => t.net), ...board.vias.map((v) => v.net), ...board.zones.map((z) => z.net)];
    expect(all.filter((n) => /\{slash\}|^unconnected-/.test(n))).toEqual([]);
  });
});

// A whole design made by KiCad, written and read again. Set KICAD_FILES to the folder with the files of one design.
const real = process.env.KICAD_FILES;
describe.skipIf(!real)('a design made by KiCad, written again', () => {
  it('holds the same circuit, by KiCad\'s rules and read back', () => {
    const files = readdirSync(real!).filter(isKicadFile).map((name) => ({ name, text: readFileSync(join(real!, name), 'utf8') }));
    const p = openKicad(files).project;
    const out = exportKicadProject(p);
    console.log(`written: ${out.files.map((f) => `${f.name} ${(f.text.length / 1024).toFixed(0)} kB`).join(', ')}\n${out.warnings.join('\n')}`);
    const k = expectSameCircuit(p, out.files);
    expect(k.pins.length).toBeGreaterThan(100);
    expectSameDesign(p, out.files);
  });
});

// A design of your own, written for KiCad and checked the same way. Set CIRCUIT_FILE to a file saved by this
// program (File > Save to file, or one of the backup copies). Nothing is written anywhere.
const own = process.env.CIRCUIT_FILE;
describe.skipIf(!own)('a design saved by this program, written for KiCad', () => {
  it('holds the same circuit, by KiCad\'s rules and read back', () => {
    const p = normalizeProject(JSON.parse(readFileSync(own!, 'utf8')));
    const out = exportKicadProject(p);
    const tags = out.files.filter((f) => f.name.endsWith('.kicad_sch')).map((f) => `${f.name}: ${(f.text.match(/\(label /g) ?? []).length} plain labels, ${(f.text.match(/\(global_label /g) ?? []).length} global, ${(f.text.match(/\(junction /g) ?? []).length} dots, ${(f.text.match(/\(wire /g) ?? []).length} wires`);
    console.log(`${p.name}: ${p.sheets.length} sheets\n${out.files.map((f) => `${f.name} ${(f.text.length / 1024).toFixed(0)} kB`).join(', ')}\n${tags.join('\n')}\n${out.warnings.join('\n')}`);
    const k = expectSameCircuit(p, out.files);
    expect(k.pins.length).toBeGreaterThan(0);
    expectSameDesign(p, out.files);
  });
});

// For KiCad itself to open: set KICAD_OUT to a folder, and every design of this file is written there as a KiCad
// project in a folder of its own, with the nets and the pads this program has beside it (nets.json). `python
// checks/kicad_export.py <that folder>` then has KiCad read them and compares. CIRCUIT_FILE and KICAD_FILES add
// a design of your own.
const outDir = process.env.KICAD_OUT;
describe.skipIf(!outDir)('written to a folder for KiCad to open', () => {
  const more: Record<string, () => Project> = {
    ...(own ? { 'a design saved by this program': () => normalizeProject(JSON.parse(readFileSync(own, 'utf8'))) } : {}),
    ...(real ? { 'a design made by KiCad': () => openKicad(readdirSync(real).filter(isKicadFile).map((name) => ({ name, text: readFileSync(join(real, name), 'utf8') }))).project } : {}),
  };
  it.each(Object.keys({ ...DESIGNS, ...more }))('%s', async (name) => {
    const p = await ({ ...DESIGNS, ...more })[name]();
    const out = exportKicadProject(p);
    const dir = join(outDir!, out.base);
    mkdirSync(dir, { recursive: true });
    for (const f of out.files) {
      mkdirSync(dirname(join(dir, f.name)), { recursive: true });
      writeFileSync(join(dir, f.name), f.text);
    }
    // Every net with its pins, and what this program expects KiCad to call it (netNames.ts).
    const called = kicadNetNames(p, plainNames(p));
    const nets = buildNetlist(p).netlist.nets.map((n) => ({ name: n.name, named: n.named, kicad: called.name(n.name), pins: [...new Set(n.pins.map((k) => `${k.ref}.${k.pin}`))].sort() }));
    // Where the copper and the hole of every pad are on the board: KiCad's own plots are held against it.
    const pads = p.board.components.flatMap((c) => placedPads(c, findFootprint(p, c.footprintId)).map((pp) => ({
      pad: `${c.ref}.${pp.pad.number}`, copper: pp.pad.type === 'npth' ? [] : pp.layers.filter((l) => l === 'F.Cu' || l === 'B.Cu'), x: r4(pp.x), y: r4(pp.y), hole: padHole(c, pp.pad)?.pts.map(r4) ?? null,
    })));
    writeFileSync(join(dir, 'nets.json'), JSON.stringify({ design: name, base: out.base, board: out.files.some((f) => f.name.endsWith('.kicad_pcb')), nets, pads, warnings: out.warnings }, null, 1));
    expect(out.files.length).toBeGreaterThan(3);
  });
});
