// Arranges the parts of a schematic and draws the wires between them.
//
// Circuits built step by step (by the assistant, or with net labels) start out
// as parts lying apart, each pin with a name tag. That is electrically complete
// but hard to read. This takes the connections as given and draws them the way
// a person would: parts that belong together stand together, supplies point up,
// grounds hang down, and neighbours are joined by wires. Name tags stay where a
// wire would not help: grounds, supplies of big chips, and connections too far
// apart to follow by eye.
//
// The work is done in four steps:
//  1. plan:  which nets are wired and which are tagged, and which parts form an
//            island (joined by signals, or hanging on the same local supply)
//  2. place: each island on its own, biggest part first, every other part at
//            the spot where its wires come out shortest and straightest, then
//            rounds of taking each part out and putting it back somewhere better
//  3. route: wires on the grid, never over a part, never touching another net
//  4. pack:  the islands side by side on the sheet
//
// A frame (frames.ts) is a section somebody named: its parts are drawn together
// and apart from everything else, and what goes from one section to another goes
// by name. A sheet without frames is drawn as if there were no such thing.
//
// What it returns has been checked: the netlist is the same as before, pin for
// pin and name for name, or nothing is returned at all.
import { produce } from 'immer';
import type { Project, Rot, SchComponent, Sheet, SymbolDef } from '../core/types';
import { addComponent, isGroundNetName, isPowerNetName, SCH_GRID as G } from '../core/build';
import { buildNetlist, componentPins } from '../core/netlist';
import { pointOnSeg, ptKey, samePt } from '../core/geom';
import { findSwitchers, ownCaps } from '../core/switcher';
import { uid } from '../core/ids';
import { findSymbol } from '../library';
import { componentBBox, fieldBoxes, overLabelBox, sheetBBox, symbolBBox, toWorldBBox } from './schgeom';
import { frameMargins, NOTE_SIZE, sheetExtent, textWidth, TITLE_SIZE } from './frames';

// All lengths below are in grid steps (1.27 mm), except where mm() converts them.

type Dir = 0 | 1 | 2 | 3; // right, up, left, down
const DX = [1, 0, -1, 0], DY = [0, -1, 0, 1];
const opposite = (d: Dir): Dir => ((d + 2) % 4) as Dir;

interface Box { x1: number; y1: number; x2: number; y2: number }
/** An axis-parallel line: x1, y1, x2, y2. */
type Seg = [number, number, number, number];
interface TagName { name: string; power: boolean }

interface PosePin { number: string; x: number; y: number; out: Dir; net: number; group: number }
/** A supply symbol or net label with the short wires that lead to it. */
interface Tag { name: TagName; wires: Seg[]; x: number; y: number; rot: Rot; box: Box; over?: boolean }
interface Pose {
  rot: Rot;
  mirror: boolean;
  pins: PosePin[];
  /** The drawn body without its pins. */
  body: Box;
  /** Everything that needs room: first the body with its pins, then texts and tags. */
  boxes: Box[];
  tags: Tag[];
  /** How unusual it looks to draw the part this way round. */
  bias: number;
}
interface Part { comp: SchComponent; sym: SymbolDef | undefined; poses: Pose[]; nets: number[]; pinCount: number; passive: boolean; groups: number[] }
interface Spot { x: number; y: number; pose: number }
/** Pins of one net that are to be joined by wires. */
interface Group { net: number; pins: { part: number; pin: number }[] }

export interface Arrangement {
  /** The project with the sheet redrawn. */
  project: Project;
  /** References of the parts that were arranged. */
  refs: string[];
  /** Nets joined by wires. */
  wired: string[];
  /** Nets that were to be wired but are joined by name somewhere, because no clean wire was found. */
  tagged: string[];
}

/** What changes in the project: small enough to hand over from a background worker. */
export interface ArrangedSheet { sheet: Sheet; symbols: Project['symbols']; refs: string[]; wired: string[]; tagged: string[] }

export function arrangedSheet(project: Project, sheetId: string, opts: ArrangeOptions = {}): ArrangedSheet | null {
  const r = arrangeSheet(project, sheetId, opts);
  if (!r) return null;
  const { refs, wired, tagged } = r;
  const symbols = Object.fromEntries(Object.entries(r.project.symbols).filter(([id]) => !project.symbols[id]));
  return { sheet: r.project.sheets.find((s) => s.id === sheetId)!, symbols, refs, wired, tagged };
}

/** Put a redrawn sheet into the project it was made from. Call inside `doc.update`. */
export function applyArranged(draft: Project, r: ArrangedSheet): void {
  const i = draft.sheets.findIndex((s) => s.id === r.sheet.id);
  if (i < 0) return;
  draft.sheets[i] = r.sheet;
  Object.assign(draft.symbols, r.symbols);
}

export interface ArrangeOptions {
  /** Arrange only these parts and leave the rest of the sheet as it is. */
  refs?: string[];
}

const boxOf = (b: Box, x: number, y: number): Box => ({ x1: b.x1 + x, y1: b.y1 + y, x2: b.x2 + x, y2: b.y2 + y });
const segBox = (s: Seg): Box => ({ x1: Math.min(s[0], s[2]), y1: Math.min(s[1], s[3]), x2: Math.max(s[0], s[2]), y2: Math.max(s[1], s[3]) });
const segAt = (s: Seg, x: number, y: number): Seg => [s[0] + x, s[1] + y, s[2] + x, s[3] + y];
/** Shared area of two boxes that should keep `gap` between them; 0 when they do. */
const overlap = (a: Box, b: Box, gap: number): number => {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) + gap, h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) + gap;
  return w > 0.01 && h > 0.01 ? w * h : 0;
};
const union = (list: Box[]): Box => list.reduce((a, b) => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) }), { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
const segInBox = (s: Seg, b: Box, grow = 0): boolean => Math.max(s[0], s[2]) > b.x1 - grow && Math.min(s[0], s[2]) < b.x2 + grow && Math.max(s[1], s[3]) > b.y1 - grow && Math.min(s[1], s[3]) < b.y2 + grow;

// ------------------------------------------------------------------- tags

const TEXT_W = 0.82 / G;
/** The library draws names like these as a ground symbol, hanging down. */
const hangs = (name: string): boolean => /^(GND|VSS|AGND|DGND|PGND)/i.test(name);
const asPower = (n: TagName): boolean => n.power || isPowerNetName(n.name);
/** Supplies go by many names that have no symbol of their own: VBUS1, VOUT, 5V_SW, +3V3_A. */
const asRail = (n: TagName): boolean => asPower(n) || /^(\+\d|\d+V|V(BUS|IN|OUT|CC|DD|BAT|SYS|MOT)(\d|_|$))/i.test(n.name);
const homeDir = (name: string): Dir => (hangs(name) ? 3 : 1);

/** A net label at the end of a wire, its text running on in direction `out`. */
function labelBox(name: string, x: number, y: number, out: Dir): Box {
  const w = name.length * TEXT_W + 0.9, h = 0.75;
  return union([
    { x1: x, y1: y, x2: x, y2: y },
    { x1: x - Math.abs(DY[out]) * h, y1: y - Math.abs(DX[out]) * h, x2: x + Math.abs(DY[out]) * h, y2: y + Math.abs(DX[out]) * h },
    { x1: x + DX[out] * w, y1: y + DY[out] * w, x2: x + DX[out] * w, y2: y + DY[out] * w },
  ]);
}
/** A supply or ground symbol on a point, pointing in direction `to`, with its name. */
function powerBox(name: string, x: number, y: number, to: Dir): Box {
  const text = (name.length * 0.74) / G, long = hangs(name) ? 1.9 : 2.1;
  if (DY[to]) {
    const half = Math.max(1, text / 2 + 0.1);
    return DY[to] > 0 ? { x1: x - half, y1: y, x2: x + half, y2: y + long + 1.4 } : { x1: x - half, y1: y - long - 1.3, x2: x + half, y2: y };
  }
  const w = long + 0.6 + text;
  return DX[to] > 0 ? { x1: x, y1: y - 1, x2: x + w, y2: y + 1 } : { x1: x - w, y1: y - 1, x2: x, y2: y + 1 };
}
/** Rotation that makes a supply symbol point in a direction. */
const powerRot = (name: string, to: Dir): Rot => (((to - homeDir(name) + 4) % 4) * 90) as Rot;

const labelTag = (n: TagName, q: { x: number; y: number; out: Dir }, stub: number): Tag => {
  const x = q.x + DX[q.out] * stub, y = q.y + DY[q.out] * stub;
  return { name: n, wires: [[q.x, q.y, x, y]], x, y, rot: (q.out * 90) as Rot, box: labelBox(n.name, x, y, q.out) };
};

/** Tags for the pins that are not wired: neighbouring pins on the same supply share one. */
function makeTags(pins: PosePin[], names: TagName[][]): Tag[] {
  const tags: Tag[] = [];
  const done = new Set<PosePin>();
  const busy = pins.filter((q) => q.net >= 0);
  for (const q of busy) {
    if (done.has(q) || q.group >= 0) continue;
    done.add(q);
    names[q.net].forEach((n, k) => {
      if (!asPower(n)) {
        tags.push(labelTag(n, q, 2 + k * 2));
        return;
      }
      const home = homeDir(n.name);
      if (q.out === home && k === 0) {
        // Pins next to each other on the same supply share a bar and one symbol.
        const edge = busy.filter((o) => o.out === q.out && Math.abs(o.y - q.y) < 0.01).sort((a, b) => a.x - b.x);
        const run = [q];
        for (let i = edge.indexOf(q) + 1; i < edge.length && edge[i].net === q.net && edge[i].group < 0 && edge[i].x - edge[i - 1].x <= 4.01; i++) run.push(edge[i]);
        for (const r of run) done.add(r);
        const bar = run.length > 1 ? q.y + DY[home] * 2 : q.y, mid = run[(run.length - 1) >> 1].x;
        const wires: Seg[] = run.length > 1 ? [...run.map((r): Seg => [r.x, r.y, r.x, bar]), [run[0].x, bar, run[run.length - 1].x, bar]] : [];
        tags.push({ name: n, wires, x: mid, y: bar, rot: 0, box: powerBox(n.name, mid, bar, home) });
        return;
      }
      if (!DX[q.out] || k > 0) {
        const s = 2 + k * 2, x = q.x + DX[q.out] * s, y = q.y + DY[q.out] * s;
        tags.push({ name: n, wires: [[q.x, q.y, x, y]], x, y, rot: powerRot(n.name, q.out), box: powerBox(n.name, x, y, q.out) });
        return;
      }
      // A pin at the side: pins of the same supply next to it join in, then the symbol stands or hangs at the end.
      const side = busy.filter((o) => o.out === q.out && Math.abs(o.x - q.x) < 0.01).sort((a, b) => a.y - b.y);
      const run = [q];
      for (let i = side.indexOf(q) + 1; i < side.length && side[i].net === q.net && side[i].group < 0 && side[i].y - side[i - 1].y <= 4.01; i++) run.push(side[i]);
      for (const r of run) done.add(r);
      const end = home === 3 ? run[run.length - 1] : run[0];
      const inWay = side.some((o) => !run.includes(o) && (o.y - end.y) * DY[home] > 0 && (o.y - end.y) * DY[home] < 4.2);
      const x = q.x + DX[q.out] * 2;
      const wires: Seg[] = run.map((r) => [r.x, r.y, x, r.y]);
      if (run.length > 1) wires.push([x, run[0].y, x, run[run.length - 1].y]);
      const to = inWay ? q.out : home;
      tags.push({ name: n, wires, x, y: end.y, rot: powerRot(n.name, to), box: powerBox(n.name, x, end.y, to) });
    });
  }
  return tags;
}

// ------------------------------------------------------------------- plan

/** With more pins than this on one supply, wiring it would cover the sheet in lines. */
const RAIL_PINS = 9;
/** A part with at least this many pins can be the centre of a block. */
const ANCHOR_PINS = 5;
/** A chip with more pins than this keeps the other chips at a distance. */
const BIG_PINS = 20;
/** Bypass capacitors in one row. */
const ROW = 6;

interface Plan {
  parts: Part[]; names: TagName[][]; groups: Group[]; islands: number[][]; host: number[]; netNames: string[];
  /** Where a part stands in the flow of a supply: lower further left. Null for parts that are not in it. */
  level: (number | null)[];
  /** The frame each part is drawn in, by its number on the sheet; -1 for none. An island is in one. */
  section: number[];
}

const CONNECTOR = /^(J|P|CN|USB|X|BT)/i;

function makePlan(project: Project, comps: SchComponent[], netOf: (c: SchComponent, pin: string) => string | undefined, namesOf: (net: string) => TagName[], sectionOf: (c: SchComponent) => number = () => -1): Plan {
  const netNames: string[] = [];
  const netId = new Map<string, number>();
  const idOf = (n: string): number => {
    let i = netId.get(n);
    if (i === undefined) {
      i = netNames.push(n) - 1;
      netId.set(n, i);
    }
    return i;
  };
  const parts: Part[] = comps.map((comp) => {
    const nets = componentPins(project, comp).map((p) => {
      const n = netOf(comp, p.pin.number);
      return n === undefined ? -1 : idOf(n);
    });
    return { comp, sym: findSymbol(project, comp.symbolId), poses: [], nets, pinCount: nets.length, passive: nets.length <= 2, groups: [] };
  });
  const names = netNames.map(namesOf);
  const isGround = names.map((l) => l.some((n) => hangs(n.name) && (n.power || isGroundNetName(n.name))));
  const isSupply = names.map((l, i) => !isGround[i] && l.some(asRail));
  const onNet: { part: number; pin: number; number: string }[][] = netNames.map(() => []);
  parts.forEach((p, part) => {
    const numbers = componentPins(project, p.comp).map((q) => q.pin.number);
    p.nets.forEach((n, pin) => n >= 0 && onNet[n].push({ part, pin, number: numbers[pin] }));
  });

  // Islands: parts joined by a signal belong together, as long as they are in the same frame.
  const section = parts.map((p) => sectionOf(p.comp));
  const root = parts.map((_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) i = root[i] = root[root[i]];
    return i;
  };
  onNet.forEach((list, n) => {
    if (isGround[n] || isSupply[n]) return;
    const first = new Map<number, number>();
    for (const e of list) {
      const to = first.get(section[e.part]);
      if (to === undefined) first.set(section[e.part], e.part);
      else root[find(e.part)] = find(to);
    }
  });
  const apart = (a: number, b: number) => Math.hypot(parts[a].comp.x - parts[b].comp.x, parts[a].comp.y - parts[b].comp.y);
  const members = new Map<number, number[]>();
  parts.forEach((_, i) => members.set(find(i), [...(members.get(find(i)) ?? []), i]));
  /** The island each part is in, by the number of one of its parts. */
  const island = parts.map((_, i) => find(i));
  for (const list of members.values()) {
    // Around a big chip every other chip or connector is a block of its own, with its small parts
    // wired to it; between the blocks go names. Wires for all of that could not be followed.
    const anchors = list.filter((i) => parts[i].pinCount >= ANCHOR_PINS);
    if (anchors.length < 2 || !anchors.some((i) => parts[i].pinCount > BIG_PINS)) continue;
    const dist = new Map<number, number>(list.map((i) => [i, anchors.includes(i) ? 0 : Infinity]));
    for (const i of anchors) island[i] = i;
    const open = new Set(list);
    while (open.size) {
      const i = [...open].reduce((a, b) => (dist.get(b)! < dist.get(a)! ? b : a));
      open.delete(i);
      for (const n of new Set(parts[i].nets)) {
        if (n < 0 || isGround[n] || isSupply[n]) continue;
        for (const e of onNet[n]) {
          if (!open.has(e.part)) continue;
          const d = dist.get(i)! + 1 + onNet[n].length * 0.3 + apart(i, e.part) * 0.01;
          if (d >= dist.get(e.part)!) continue;
          dist.set(e.part, d);
          island[e.part] = island[i];
        }
      }
    }
  }
  // What hangs on supplies only (bypass capacitors, an indicator LED, a supply connector) goes to
  // a circuit on the same supply.
  const host = parts.map(() => -1);
  const follow = (own: number[], part: number) => {
    const was = island[own[0]], now = island[part];
    for (const i of own) host[i] = part;
    // Others may have joined it already; they come along. All of them are in the host's frame now.
    island.forEach((r, i) => {
      if (r !== was) return;
      island[i] = now;
      section[i] = section[part];
    });
  };
  // Nothing leaves its frame. A capacitor without a frame may go to a chip that has one, and is in it then.
  const may = (own: number, to: number, cap: boolean): boolean => section[own] === section[to] || (cap && section[own] < 0);
  const loose = [...members.values()].filter((l) => l.length <= 5 && l.every((i) => parts[i].passive));
  const looseParts = new Set(loose.flat());
  // Bypass capacitors first: every supply pin of every chip gets one before any gets a second, the
  // nearest as it was drawn. Laying out the board goes by which chip they stand next to.
  // A switching regulator keeps the capacitors that were drawn with it, on its output as well, where
  // the chip itself has no pin: handing them round like the others would give them to its loads.
  const circuit = parts.map((p) => ({ ref: p.comp.ref, value: p.comp.value, padNets: Object.fromEntries(componentPins(project, p.comp).map((q, i) => [q.pin.number, p.nets[i] >= 0 ? netNames[p.nets[i]] : ''])) }));
  const byRef = new Map(parts.map((p, i) => [p.comp.ref, i]));
  const switchers = findSwitchers(project, circuit);
  // From edge to edge: the symbol of a big chip reaches far out from its centre.
  const drawn = parts.map((p) => componentBBox(project, p.comp));
  const refsApart = (a: string, b: string) => {
    const p = drawn[byRef.get(a)!], q = drawn[byRef.get(b)!];
    return Math.hypot(Math.max(0, p.x1 - q.x2, q.x1 - p.x2), Math.max(0, p.y1 - q.y2, q.y1 - p.y2));
  };
  for (const s of switchers) {
    const take = (net: string, caps: (typeof s.hot)[number]['caps'], anchors: string[], to: string, bulkOnly: boolean) => {
      const free = caps.filter((c) => loose.some((l) => l.length === 1 && l[0] === byRef.get(c.ref)) && host[byRef.get(c.ref)!] < 0 && may(byRef.get(c.ref)!, byRef.get(to)!, true));
      for (const c of ownCaps(circuit, s, net, free, anchors, refsApart, bulkOnly)) follow([byRef.get(c.ref)!], byRef.get(to)!);
    };
    for (const h of s.hot) take(h.net, h.caps, [s.chip, h.at.ref], h.at.ref, false);
    if (s.smooth) take(s.smooth.net, s.smooth.caps, [s.chip, s.inductor], s.inductor, true);
  }
  const alone = new Set<number>();
  const isBypass = (l: number[]) => l.length === 1 && /^C/i.test(parts[l[0]].comp.ref) && parts[l[0]].nets.some((n) => n >= 0 && isSupply[n]) && parts[l[0]].nets.some((n) => n >= 0 && isGround[n]);
  onNet.forEach((list, n) => {
    if (!isSupply[n]) return;
    const caps = loose.filter((l) => isBypass(l) && host[l[0]] < 0 && parts[l[0]].nets.includes(n)).map((l) => l[0]);
    const room = new Map<number, number>();
    for (const e of list) if (!looseParts.has(e.part) && !parts[e.part].passive) room.set(e.part, (room.get(e.part) ?? 0) + 1);
    if (!caps.length || !room.size) return;
    const pairs = caps.flatMap((cap) => [...room.keys()].map((part) => ({ cap, part, d: apart(cap, part) }))).sort((a, b) => a.d - b.d);
    const has = new Map<number, number>();
    for (let round = 1; caps.some((c) => host[c] < 0 && !alone.has(c)); round++) {
      for (const p of pairs) {
        if (host[p.cap] >= 0 || alone.has(p.cap) || (has.get(p.part) ?? 0) >= room.get(p.part)! * round) continue;
        has.set(p.part, (has.get(p.part) ?? 0) + 1);
        // The capacitors are shared out as if there were no frames. One whose chip is in another
        // frame stands by itself in its own: a frame is never fuller than the same parts without it.
        if (may(p.cap, p.part, true)) follow([p.cap], p.part);
        else alone.add(p.cap);
      }
    }
  });
  for (const own of loose.sort((a, b) => a.length - b.length)) {
    if (host[own[0]] >= 0 || alone.has(own[0])) continue;
    const rails = new Set(own.flatMap((i) => parts[i].nets).filter((n) => n >= 0 && isSupply[n]));
    let best = { part: -1, d: Infinity };
    for (const n of rails) {
      for (const e of onNet[n]) {
        if (island[e.part] === island[own[0]] || !may(own[0], e.part, false)) continue;
        // Best is what the supply comes from, then any circuit, then another loose part.
        const source = /^(power_out|output)$/.test(parts[e.part].sym?.pins.find((p) => p.number === e.number)?.type ?? '');
        const d = apart(own[0], e.part) + (looseParts.has(e.part) ? 2e5 : source ? 0 : 1e5);
        if (d < best.d) best = { part: e.part, d };
      }
    }
    if (best.part >= 0) follow(own, best.part);
  }
  const byIsland = new Map<number, number[]>();
  island.forEach((r, i) => byIsland.set(r, [...(byIsland.get(r) ?? []), i]));
  const islands = [...byIsland.values()];
  // A net that is in several places on the sheet needs a name to hold it together.
  onNet.forEach((list, n) => {
    if (!names[n].length && new Set(list.map((e) => island[e.part])).size > 1) names[n] = [{ name: netNames[n], power: false }];
  });

  // Groups of pins to wire, per island.
  const groups: Group[] = [];
  const add = (net: number, pins: Group['pins']) => {
    if (pins.length > 1) groups.push({ net, pins });
  };
  onNet.forEach((list, net) => {
    if (isGround[net]) return;
    for (const r of new Set(list.map((e) => island[e.part]))) {
      const here = list.filter((e) => island[e.part] === r);
      if (!isSupply[net] || here.length <= RAIL_PINS) {
        add(net, here);
        continue;
      }
      // A supply with many pins: its bypass capacitors stand in rows, every other pin has a symbol.
      const shunt = here.filter((e) => parts[e.part].passive && parts[e.part].nets.some((n) => n >= 0 && isGround[n]));
      const rows = Math.ceil(shunt.length / ROW);
      for (let k = 0; k < rows; k++) add(net, shunt.slice(Math.floor((k * shunt.length) / rows), Math.floor(((k + 1) * shunt.length) / rows)));
    }
  });
  groups.forEach((g, i) => {
    for (const part of new Set(g.pins.map((e) => e.part))) parts[part].groups.push(i);
  });
  // A supply reads from left to right: where it comes in, the regulator, where it goes out.
  const level: (number | null)[] = parts.map(() => null);
  const sides = new Map<number, { left: Set<string>; right: Set<string> }>();
  for (const s of switchers) {
    const chip = byRef.get(s.chip)!;
    const up = s.kind === 'step-up';
    const put = (ref: string, l: number) => {
      const i = byRef.get(ref)!;
      if (island[i] === island[chip]) level[i] ??= l;
    };
    level[chip] = 0;
    if (s.kind !== 'step-up/down') put(s.inductor, up ? -1 : 1);
    if (s.diode && up) put(s.diode, 1);
    const along = (net: string, from: number, way: 1 | -1, seen: Set<string>) => {
      seen.add(net);
      for (const c of circuit) {
        const nets = Object.values(c.padNets);
        const i = byRef.get(c.ref)!;
        if (!nets.includes(net) || level[i] !== null || /^R/i.test(c.ref)) continue;
        const on = [...new Set(nets)].find((n) => s.beyond.includes(n) && !seen.has(n));
        put(c.ref, from + way * (CONNECTOR.test(c.ref) ? 2 : on ? 1 : 0));
        if (on && parts[i].passive) along(on, from + way * 2, way, seen);
      }
    };
    along(s.input, up ? -2 : -1, -1, new Set());
    along(s.output, s.kind === 'step-up/down' ? 1 : 2, 1, new Set());
    const side = { left: new Set<string>(), right: new Set<string>() };
    for (const h of s.hot) if (h.at.ref === s.chip) for (const p of h.at.pads) (h.net === s.input ? side.left : side.right).add(p);
    if (s.kind === 'step-down') for (const [p, n] of Object.entries(circuit[chip].padNets)) if (s.switchNets.includes(n)) side.right.add(p);
    sides.set(chip, side);
  }
  parts.forEach((p, i) => {
    p.poses = makePoses(project, p, i, groups, names, isGround, isSupply, sides.get(i));
  });
  return { parts, names, groups, islands, host, netNames, level, section };
}

/** Price of drawing a regulator with a power pin on the side the current does not come from or go to. */
const WRONG_SIDE = 8;

/** The ways a part may be drawn, with its pins and the tags that go with them. */
function makePoses(project: Project, p: Part, index: number, groups: Group[], names: TagName[][], isGround: boolean[], isSupply: boolean[], sides?: { left: Set<string>; right: Set<string> }): Pose[] {
  const prefix = p.sym?.refPrefix ?? '';
  const connector = CONNECTOR.test(prefix) && p.pinCount > 1;
  const chip = !connector && (/^(U|IC|A)$/i.test(prefix) || p.pinCount > 8);
  const turns: Rot[] = chip || connector ? [0] : [0, 90, 180, 270];
  const mirrors = (chip && !sides) || (p.passive && !connector) ? [false] : [false, true];
  const groupOf = new Map<number, number>();
  groups.forEach((g, gi) => g.pins.forEach((e) => e.part === index && groupOf.set(e.pin, gi)));
  const scale = (b: Box): Box => ({ x1: b.x1 / G, y1: b.y1 / G, x2: b.x2 / G, y2: b.y2 / G });
  const out: Pose[] = [];
  for (const rot of turns) {
    for (const mirror of mirrors) {
      const at: SchComponent = { ...p.comp, x: 0, y: 0, rot, mirror };
      const pins: PosePin[] = componentPins(project, at).map((q, i) => ({ number: q.pin.number, x: q.x / G, y: q.y / G, out: (((q.dir + 180) % 360) / 90) as Dir, net: p.nets[i], group: groupOf.get(i) ?? -1 }));
      const body = p.sym ? scale(toWorldBBox(at, symbolBBox(p.sym, at.unit ?? 1, false))) : { x1: -2, y1: -2, x2: 2, y2: 2 };
      const whole = union([body, ...pins.map((q) => ({ x1: q.x, y1: q.y, x2: q.x, y2: q.y }))]);
      const tags = makeTags(pins, names);
      let bias = 0;
      if (p.passive && !connector) {
        for (const q of pins) {
          if (q.net < 0) continue;
          if (isGround[q.net]) bias += q.out === 3 ? 0 : q.out === 1 ? 40 : 18;
          else if (isSupply[q.net]) bias += q.out === 1 ? 0 : q.out === 3 ? 16 : 5;
        }
        // Neither supply nor ground: such a part usually lies in the signal's path.
        if (pins.every((q) => q.net >= 0 && !isGround[q.net] && !isSupply[q.net]) && pins.some((q) => DY[q.out])) bias += 3;
      } else if (rot || mirror) bias += 2;
      for (const q of sides ? pins : []) if ((sides!.left.has(q.number) && q.out === 0) || (sides!.right.has(q.number) && q.out === 2)) bias += WRONG_SIDE;
      out.push({ rot, mirror, pins, body, boxes: [whole, ...(p.sym ? fieldBoxes(at, p.sym).map(scale) : []), ...tags.flatMap((t) => [t.box, ...t.wires.map(segBox)])], tags, bias });
    }
  }
  return out;
}

// ------------------------------------------------------------------ place

const BEND = 2.5;
/** A wire longer than this is hard to follow; its cost stops growing so that it does not pull everything along. */
const FAR = 60;
/** Two parts of a supply drawn against its flow, left to right: for each pair, and for each step they are out of place. */
const BACKWARDS = 1, BACKWARDS_STEP = 0.2;
/** A part that will have a wire over its text or name, and (per grid step) a wire that runs through one. */
const OVER_TEXT = 14, THROUGH_TEXT = 12;

interface End { x: number; y: number; out: Dir; chip: boolean }

/** Cost of the simplest wire between two pins, and where it runs. */
function simpleWire(a: End, b: End): { cost: number; segs: Seg[] } {
  const dx = b.x - a.x, dy = b.y - a.y;
  // Pin on pin is a connection, but not one anybody can see.
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { cost: 25, segs: [] };
  const h: Dir = dx > 0 ? 0 : 2, v: Dir = dy > 0 ? 3 : 1;
  // Into its own body a pin cannot be left; along a chip's edge it should not.
  const leave = (p: End, d: Dir): number => (d === p.out ? 0 : d === opposite(p.out) ? 3 * BEND + 3 : p.chip ? 2 : 0);
  if (Math.abs(dy) < 0.01) return { cost: Math.abs(dx) + leave(a, h) + leave(b, opposite(h)), segs: [[a.x, a.y, b.x, b.y]] };
  if (Math.abs(dx) < 0.01) return { cost: Math.abs(dy) + leave(a, v) + leave(b, opposite(v)), segs: [[a.x, a.y, b.x, b.y]] };
  const hv = leave(a, h) + leave(b, opposite(v)), vh = leave(a, v) + leave(b, opposite(h));
  const cost = Math.abs(dx) + Math.abs(dy) + BEND + Math.min(hv, vh);
  return { cost, segs: hv <= vh ? [[a.x, a.y, b.x, a.y], [b.x, a.y, b.x, b.y]] : [[a.x, a.y, a.x, b.y], [a.x, b.y, b.x, b.y]] };
}

/** Price of two wires of different nets meeting: crossing is tolerable, running on top of each other is not. */
function meeting(a: Seg, b: Seg): number {
  const ah = a[1] === a[3], bh = b[1] === b[3];
  if (ah === bh) {
    if (Math.abs(ah ? a[1] - b[1] : a[0] - b[0]) > 0.01) return 0;
    const [p, q] = ah ? [0, 2] : [1, 3];
    return Math.min(Math.max(a[p], a[q]), Math.max(b[p], b[q])) >= Math.max(Math.min(a[p], a[q]), Math.min(b[p], b[q])) ? 10 : 0;
  }
  const [hs, vs] = ah ? [a, b] : [b, a];
  return vs[0] >= Math.min(hs[0], hs[2]) && vs[0] <= Math.max(hs[0], hs[2]) && hs[1] >= Math.min(vs[1], vs[3]) && hs[1] <= Math.max(vs[1], vs[3]) ? 4 : 0;
}

/** Small repeatable random numbers. */
function random(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function placeIsland(plan: Plan, members: number[], seed: number): { spots: Map<number, Spot>; cost: number } {
  const { parts, groups, host, level } = plan;
  const rnd = random(seed);
  const spots = new Map<number, Spot>();
  const drawn = new Map<number, { cost: number; segs: Seg[] }>();
  const isChip = (i: number) => !parts[i].passive;

  /** Pins of a group where they stand now. `part` is taken to be at `spot`, or left out when that is null. */
  const ends = (g: number, part = -1, spot: Spot | null = null): End[] => {
    const out: End[] = [];
    for (const e of groups[g].pins) {
      const s = e.part === part ? spot : spots.get(e.part);
      if (!s) continue;
      const q = parts[e.part].poses[s.pose].pins[e.pin];
      out.push({ x: q.x + s.x, y: q.y + s.y, out: q.out, chip: isChip(e.part) });
    }
    return out;
  };
  /** Join the pins of a group with the cheapest set of simple wires (Prim). */
  const span = (list: End[]): { cost: number; segs: Seg[] } => {
    let cost = 0;
    const segs: Seg[] = [];
    if (list.length < 2) return { cost, segs };
    const left = list.slice(1);
    const near = left.map((q) => simpleWire(list[0], q));
    while (left.length) {
      let k = 0;
      for (let i = 1; i < left.length; i++) if (near[i].cost < near[k].cost) k = i;
      cost += near[k].cost > FAR ? FAR + (near[k].cost - FAR) * 0.1 : near[k].cost;
      segs.push(...near[k].segs);
      const [q] = left.splice(k, 1);
      near.splice(k, 1);
      for (let i = 0; i < left.length; i++) {
        const w = simpleWire(q, left[i]);
        if (w.cost < near[i].cost) near[i] = w;
      }
    }
    return { cost, segs };
  };
  /** What it costs to have a part at a spot; gives up once that exceeds `limit`. */
  const costAt = (i: number, spot: Spot, limit: number): number => {
    const pose = parts[i].poses[spot.pose];
    let cost = pose.bias;
    const boxes = pose.boxes.map((b) => boxOf(b, spot.x, spot.y));
    for (const [j, s] of spots) {
      if (j === i) continue;
      const other = parts[j].poses[s.pose].boxes;
      if (overlap(boxes[0], boxOf(other[0], s.x, s.y), isChip(i) && isChip(j) ? 4 : 1) > 0) cost += 200;
      for (const b of other) {
        const bb = boxOf(b, s.x, s.y);
        for (const a of boxes) {
          const o = overlap(a, bb, 0.35);
          if (o > 0) cost += 60 + o * 8;
        }
      }
      if (cost >= limit) return cost;
    }
    const segs: Seg[] = [];
    for (const g of parts[i].groups) {
      const s = span(ends(g, i, spot));
      cost += s.cost;
      segs.push(...s.segs);
    }
    if (cost >= limit) return cost;
    const body = boxOf(pose.body, spot.x, spot.y);
    for (const s of segs) if (segInBox(s, body, 0.2)) cost += 14;
    for (const [j, t] of spots) {
      if (j === i) continue;
      const other = parts[j].poses[t.pose];
      const b = boxOf(other.body, t.x, t.y);
      for (const s of segs) {
        if (segInBox(s, b, 0.2)) cost += 14;
        // Texts and tags: the wire could still go round them, but it would be a detour.
        for (let k = 1; k < other.boxes.length; k++) if (segInBox(s, boxOf(other.boxes[k], t.x, t.y), -0.1)) cost += OVER_TEXT;
      }
    }
    for (const [g, d] of drawn) {
      if (parts[i].groups.includes(g)) continue;
      for (const s of d.segs) {
        for (const b of boxes) if (segInBox(s, b, 0.1)) cost += 9;
        for (const t of segs) cost += meeting(s, t);
      }
    }
    const mine = level[i];
    if (mine !== null) {
      const mid = (b: Box) => (b.x1 + b.x2) / 2;
      for (const [j, t] of spots) {
        const other = level[j];
        if (j === i || other === null || other === mine) continue;
        const ahead = (t.x + mid(parts[j].poses[t.pose].boxes[0]) - spot.x - mid(pose.boxes[0])) * Math.sign(other - mine);
        if (ahead < 2) cost += BACKWARDS + BACKWARDS_STEP * Math.min(20, 2 - ahead);
      }
    }
    const h = host[i] >= 0 ? spots.get(host[i]) : undefined;
    if (h) cost += 0.12 * Math.hypot(h.x - spot.x, h.y - spot.y);
    return cost;
  };

  const candidates = (i: number): Spot[] => {
    const seen = new Set<string>();
    const out: Spot[] = [];
    const push = (px: number, py: number, pose: number) => {
      const x = Math.round(px), y = Math.round(py), k = `${x},${y},${pose}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ x, y, pose });
    };
    parts[i].poses.forEach((pose, pi) => {
      for (const q of pose.pins) {
        if (q.group < 0) continue;
        for (const e of ends(q.group, i).slice(0, 8)) {
          for (const d of [2, 3, 4, 5, 6, 8, 10, 12, 15, 19, 24]) for (let k = 0; k < 4; k++) push(e.x + DX[k] * d - q.x, e.y + DY[k] * d - q.y, pi);
          for (const a of [2, 4, 7, 11]) for (const b of [2, 4, 7, 11]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) push(e.x + sx * a - q.x, e.y + sy * b - q.y, pi);
        }
      }
    });
    if (!out.length) {
      // Nothing to line up with yet: anywhere around what is there.
      const all = union([...spots].map(([j, s]) => boxOf(union(parts[j].poses[s.pose].boxes), s.x, s.y)));
      for (let x = all.x1 - 8; x <= all.x2 + 8; x += 2) for (let y = all.y1 - 8; y <= all.y2 + 10; y += 2) parts[i].poses.forEach((_, pi) => push(x, y, pi));
    }
    return out;
  };
  const settle = (i: number): void => {
    let best: Spot | undefined = spots.get(i);
    let cost = best ? costAt(i, best, Infinity) : Infinity;
    for (const c of candidates(i)) {
      const v = costAt(i, c, cost);
      if (v < cost - 0.01) {
        cost = v;
        best = c;
      }
    }
    if (best) spots.set(i, best);
    for (const g of parts[i].groups) drawn.set(g, span(ends(g)));
  };

  // Biggest part first, then whatever is tied most closely to what already stands.
  const left = new Set(members);
  const first = members.reduce((a, b) => (parts[b].pinCount > parts[a].pinCount ? b : a));
  const poses = parts[first].poses;
  spots.set(first, { x: 0, y: 0, pose: isChip(first) ? poses.reduce((a, q, k) => (q.bias < poses[a].bias ? k : a), 0) : 0 });
  left.delete(first);
  while (left.size) {
    let pick = -1, score = -Infinity;
    for (const i of left) {
      let s = rnd() * (seed ? 2.5 : 0.01) + (isChip(i) ? 1 : 0);
      for (const g of parts[i].groups) if (groups[g].pins.some((e) => spots.has(e.part))) s += 4 + 4 / groups[g].pins.length;
      if (s > score) {
        score = s;
        pick = i;
      }
    }
    left.delete(pick);
    settle(pick);
  }
  const total = () => members.reduce((n, i) => n + costAt(i, spots.get(i)!, Infinity), 0);
  let last = total();
  for (let round = 0; round < 8; round++) {
    const order = members.filter((i) => i !== first).map((i) => ({ i, k: rnd() })).sort((a, b) => a.k - b.k);
    for (const e of order) settle(e.i);
    const now = total();
    if (now > last - 0.5) break;
    last = now;
  }
  return { spots, cost: last };
}

// ------------------------------------------------------------------ route

interface Drawing { wires: Seg[]; tags: Tag[]; box: Box; failed: number[]; cost: number; spots: Map<number, Spot> }

/** Binary heap of [priority, value], smallest first. */
class Queue {
  private a: [number, number][] = [];
  get size(): number { return this.a.length; }
  push(f: number, v: number): void {
    const a = this.a;
    let i = a.push([f, v]) - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): [number, number] {
    const a = this.a, top = a[0], end = a.pop()!;
    if (a.length) {
      a[0] = end;
      for (let i = 0; ;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

/** A connection dearer than this is better made by name. */
const TOO_FAR = 130;

/** Wires and names for one island, on the grid. */
function routeIsland(plan: Plan, members: number[], spots: Map<number, Spot>): Drawing {
  const { parts, groups, names, netNames } = plan;
  const placed = members.map((i) => {
    const s = spots.get(i)!, pose = parts[i].poses[s.pose];
    return { i, s, pose, pins: pose.pins.map((q) => ({ ...q, x: q.x + s.x, y: q.y + s.y })) };
  });
  const everything = union(placed.flatMap((p) => p.pose.boxes.map((b) => boxOf(b, p.s.x, p.s.y))));
  const M = 9;
  const x0 = Math.floor(everything.x1) - M, y0 = Math.floor(everything.y1) - M;
  const W = Math.ceil(everything.x2) + M - x0 + 1, H = Math.ceil(everything.y2) + M - y0 + 1;
  const N = W * H;
  const at = (x: number, y: number) => (y - y0) * W + (x - x0);
  const inside = (x: number, y: number) => x >= x0 && y >= y0 && x < x0 + W && y < y0 + H;
  const blocked = new Uint8Array(N);
  const price = new Float32Array(N);
  /** Net of a pin end or wire corner on a node: nothing else may touch it. -2 for a pin that is not wired. */
  const point = new Int32Array(N).fill(-1);
  /** Net whose wire runs through a node from left to right, and from top to bottom. */
  const across = new Int32Array(N).fill(-1), down = new Int32Array(N).fill(-1);
  const each = (b: Box, grow: number, f: (n: number) => void) => {
    for (let y = Math.max(y0, Math.ceil(b.y1 - grow)); y <= Math.min(y0 + H - 1, Math.floor(b.y2 + grow)); y++) for (let x = Math.max(x0, Math.ceil(b.x1 - grow)); x <= Math.min(x0 + W - 1, Math.floor(b.x2 + grow)); x++) f(at(x, y));
  };
  for (const p of placed) {
    const here = (b: Box) => boxOf(b, p.s.x, p.s.y);
    each(here(p.pose.body), 0.45, (n) => { blocked[n] = 1; });
    each(here(p.pose.boxes[0]), 1.1, (n) => { price[n] += parts[p.i].passive ? 0.5 : 1.2; });
    for (const b of p.pose.boxes.slice(1)) each(here(b), 0.1, (n) => { price[n] += THROUGH_TEXT; });
    for (const t of p.pose.tags) {
      each(here(t.box), 0, (n) => { blocked[n] = 1; });
      for (const w of t.wires) each(here(segBox(w)), 0.01, (n) => { blocked[n] = 1; });
    }
  }
  for (const p of placed) {
    for (const q of p.pins) {
      let x = Math.round(q.x), y = Math.round(q.y);
      const n = at(x, y);
      // From its end to the body runs the pin itself.
      for (let k = 0; k < 8; k++) {
        x -= DX[q.out];
        y -= DY[q.out];
        if (blocked[at(x, y)]) break;
        blocked[at(x, y)] = 1;
      }
      blocked[n] = q.group >= 0 ? 0 : 1;
      point[n] = q.group >= 0 ? q.net : -2;
    }
  }

  /** Take the nodes of a wire for a net. */
  const mark = (net: number, path: number[]) => {
    const step = (a: number | undefined, b: number, by: number) => a !== undefined && Math.abs(a - b) === by;
    path.forEach((n, k) => {
      const a = path[k - 1], b = path[k + 1];
      const h1 = step(a, n, 1), h2 = step(b, n, 1);
      if (h1 || h2) across[n] = net;
      if (step(a, n, W) || step(b, n, W)) down[n] = net;
      if (a === undefined || b === undefined || h1 !== h2) point[n] = net;
    });
  };
  /** May a wire of this net pass a node in this direction, or (turn) have a corner or an end there? */
  const free = (net: number, n: number, d: number, turn: boolean): boolean => {
    if (blocked[n] || (point[n] !== -1 && point[n] !== net)) return false;
    const a = across[n] !== -1 && across[n] !== net, v = down[n] !== -1 && down[n] !== net;
    if (!a && !v) return true;
    return !turn && (DX[d] ? !a : !v);
  };
  const g0 = new Float32Array(N * 4), from = new Int32Array(N * 4);
  const search = (net: number, starts: Iterable<number>, goal: number): { path: number[]; cost: number } | null => {
    g0.fill(Infinity);
    const queue = new Queue();
    const gx = goal % W, gy = (goal / W) | 0;
    const guess = (n: number) => Math.abs((n % W) - gx) + Math.abs(((n / W) | 0) - gy);
    for (const n of starts) {
      // Another wire may cross the net's own one here; a branch must not start on the crossing.
      if (!free(net, n, 0, true)) continue;
      for (let d = 0; d < 4; d++) {
        g0[n * 4 + d] = 0;
        from[n * 4 + d] = -1;
        queue.push(guess(n), n * 4 + d);
      }
    }
    while (queue.size) {
      const [f, s] = queue.pop();
      const n = s >> 2, d = s & 3, base = g0[s];
      if (f > base + guess(n) + 1e-3) continue;
      if (n === goal) {
        const path = [n];
        for (let q = from[s]; q >= 0; q = from[q]) path.push(q >> 2);
        return { path: path.reverse(), cost: base };
      }
      const x = n % W, y = (n / W) | 0, started = from[s] >= 0;
      for (let e = 0; e < 4; e++) {
        if (started && e === (d + 2) % 4) continue;
        const turning = started && e !== d;
        if (turning && !free(net, n, d, true)) continue;
        const nx = x + DX[e], ny = y + DY[e];
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const m = ny * W + nx;
        if (!free(net, m, e, m === goal)) continue;
        const other = DX[e] ? down[m] : across[m];
        const c = base + 1 + price[m] + (turning ? BEND : 0) + (other !== -1 && other !== net ? 4 : 0);
        const t = m * 4 + e;
        if (c < g0[t] - 1e-6) {
          g0[t] = c;
          from[t] = s;
          queue.push(c + guess(m), t);
        }
      }
    }
    return null;
  };

  const wires: Seg[] = [], tags: Tag[] = [], failed: number[] = [];
  let cost = 0;
  const pinsOf = (g: number) => groups[g].pins.map((e) => placed.find((q) => q.i === e.part)!.pins[e.pin]);
  const spread = (g: number) => {
    const b = union(pinsOf(g).map((p) => ({ x1: p.x, y1: p.y, x2: p.x, y2: p.y })));
    return b.x2 - b.x1 + b.y2 - b.y1;
  };
  interface Tree { net: number; nodes: Set<number>; corners: Set<number>; names: TagName[] }
  const trees: Tree[] = [];
  // Short nets first: they have the fewest ways to go.
  const local = [...new Set(members.flatMap((i) => parts[i].groups))].sort((a, b) => spread(a) - spread(b));
  for (const g of local) {
    const net = groups[g].net;
    const own: Tree[] = [];
    const offGrid = pinsOf(g).filter((p) => Math.abs(p.x - Math.round(p.x)) + Math.abs(p.y - Math.round(p.y)) > 0.01);
    let rest = pinsOf(g).filter((p) => !offGrid.includes(p)).map((p) => ({ x: p.x, y: p.y, n: at(Math.round(p.x), Math.round(p.y)) }));
    // Pins that cannot be reached start a tree of their own, joined to the others by name.
    while (rest.length) {
      const start = rest.shift()!;
      const tree: Tree = { net, nodes: new Set([start.n]), corners: new Set([start.n]), names: names[net] };
      for (;;) {
        rest = rest.filter((p) => !tree.nodes.has(p.n));
        if (!rest.length) break;
        // The pin nearest to what is already joined comes next.
        let pick = rest[0], near = Infinity;
        for (const p of rest) {
          for (const n of tree.nodes) {
            const d = Math.abs((n % W) + x0 - p.x) + Math.abs(((n / W) | 0) + y0 - p.y);
            if (d < near) {
              near = d;
              pick = p;
            }
          }
        }
        const found = search(net, tree.nodes, pick.n);
        if (!found || found.cost > TOO_FAR) break;
        const { path } = found;
        cost += found.cost;
        mark(net, path);
        path.forEach((n, k) => {
          tree.nodes.add(n);
          if (k === 0 || k === path.length - 1 || path[k + 1] - n !== n - path[k - 1]) tree.corners.add(n);
        });
        // Straight runs become one wire each.
        for (let k = 1, s = 0; k < path.length; k++) {
          if (k + 1 < path.length && path[k + 1] - path[k] === path[k] - path[k - 1]) continue;
          wires.push([(path[s] % W) + x0, ((path[s] / W) | 0) + y0, (path[k] % W) + x0, ((path[k] / W) | 0) + y0]);
          s = k;
        }
      }
      own.push(tree);
    }
    if (own.length + offGrid.length > 1) {
      failed.push(g);
      cost += 60 * (own.length + offGrid.length - 1);
      // Joined by name from now on, so it needs one.
      const said = names[net].length ? names[net] : [{ name: netNames[net], power: false }];
      for (const t of own) t.names = said;
      for (const p of offGrid) tags.push(...said.map((n, k) => labelTag({ ...n, power: false }, p, 2 + k * 2)));
    }
    trees.push(...own);
  }

  // Names: one per tree where the net has a name, so that nothing changes for the board or other sheets.
  const taken: Box[] = placed.flatMap((p) => p.pose.boxes.map((b) => boxOf(b, p.s.x, p.s.y)));
  const clutter = (b: Box, net: number, skip: number): number => {
    let c = 0;
    for (const t of taken) if (overlap(b, t, 0.2) > 0) c += 30;
    each(b, 0, (n) => {
      if (n !== skip && (across[n] !== -1 || down[n] !== -1)) c += across[n] === net || down[n] === net ? 6 : 12;
    });
    return c;
  };
  for (const tree of trees) {
    const solo = tree.nodes.size === 1;
    for (const name of tree.names) {
      const power = asPower(name);
      let best = null as { tag: Tag; cost: number } | null;
      const offer = (tag: Tag, c: number) => {
        if (!best || c < best.cost) best = { tag, cost: c };
      };
      for (const n of tree.nodes) {
        if (!free(tree.net, n, 0, true)) continue;
        const x = (n % W) + x0, y = ((n / W) | 0) + y0;
        const inward = (x - everything.x1) * 0.03;
        const pin = placed.flatMap((p) => p.pins).find((q) => Math.round(q.x) === x && Math.round(q.y) === y);
        for (const to of [0, 1, 2, 3] as Dir[]) {
          if (pin && to === opposite(pin.out)) continue;
          for (const stub of power ? [0, 1, 2, 3] : solo ? [2, 1, 3] : [1, 2, 3]) {
            let ok = true;
            for (let k = 1; k <= stub && ok; k++) {
              const sx = x + DX[to] * k, sy = y + DY[to] * k;
              ok = inside(sx, sy) && !tree.nodes.has(at(sx, sy)) && free(tree.net, at(sx, sy), to, true);
            }
            if (!ok) break;
            const ex = x + DX[to] * stub, ey = y + DY[to] * stub, end = at(ex, ey);
            const lead: Seg[] = stub ? [[x, y, ex, ey]] : [];
            const base = stub * 0.8 + inward;
            if (!power) {
              const box = labelBox(name.name, ex, ey, to);
              offer({ name, wires: lead, x: ex, y: ey, rot: (to * 90) as Rot, box }, clutter(box, tree.net, end) + base + (DX[to] ? 0 : 3) + (tree.corners.has(n) ? 0 : 0.6));
              continue;
            }
            // Standing on the wire, or at the end of a stub beside it.
            const home = homeDir(name.name);
            if (to === home || stub) {
              const box = powerBox(name.name, ex, ey, home);
              offer({ name, wires: lead, x: ex, y: ey, rot: 0, box }, clutter(box, tree.net, end) + base + (to === home ? 0 : 2.5));
            }
            if (stub && DX[to]) {
              const box = powerBox(name.name, ex, ey, to);
              offer({ name, wires: lead, x: ex, y: ey, rot: powerRot(name.name, to), box }, clutter(box, tree.net, end) + base + 7);
            }
          }
        }
        // A name written along the wire, just above it.
        if (!power && !solo && !pin) {
          const b = overLabelBox(name.name);
          const run = Array.from({ length: Math.ceil(b.x2 / G) + 1 }, (_, k) => n + k);
          if (run.every((m) => tree.nodes.has(m) && across[m] === tree.net && down[m] === -1)) {
            const box: Box = { x1: x, y1: y + b.y1 / G, x2: x + b.x2 / G, y2: y + b.y2 / G };
            offer({ name, wires: [], x, y, rot: 0, box, over: true }, clutter(box, tree.net, -1) - 2 + inward);
          }
        }
      }
      if (!best) {
        // No room anywhere: right on a pin then. Cramped, but the connection is what counts.
        const q = placed.flatMap((p) => p.pins).find((k) => k.group >= 0 && k.net === tree.net && tree.nodes.has(at(Math.round(k.x), Math.round(k.y))));
        if (!q) {
          cost += 500;
          continue;
        }
        const box = power ? powerBox(name.name, q.x, q.y, q.out) : labelBox(name.name, q.x, q.y, q.out);
        offer({ name, wires: [], x: q.x, y: q.y, rot: power ? powerRot(name.name, q.out) : ((q.out * 90) as Rot), box }, 40);
        if (!best) continue;
      }
      tags.push(best.tag);
      taken.push(best.tag.box);
      for (const w of best.tag.wires) {
        const len = Math.abs(w[2] - w[0]) + Math.abs(w[3] - w[1]);
        mark(tree.net, Array.from({ length: len + 1 }, (_, k) => at(w[0] + Math.sign(w[2] - w[0]) * k, w[1] + Math.sign(w[3] - w[1]) * k)));
      }
      cost += Math.max(0, best.cost);
    }
  }

  const own = placed.flatMap((p) => p.pose.tags.map((t) => ({ ...t, x: t.x + p.s.x, y: t.y + p.s.y, box: boxOf(t.box, p.s.x, p.s.y), wires: t.wires.map((w) => segAt(w, p.s.x, p.s.y)) })));
  const box = union([everything, ...tags.map((t) => t.box), ...wires.map(segBox)]);
  return { wires, tags: [...own, ...tags], box, failed, cost, spots };
}

// ------------------------------------------------------------------- pack

/** Places for the islands: in rows from left to right. */
function pack(boxes: Box[]): { x: number; y: number }[] {
  const GAP = 7;
  const area = boxes.reduce((n, b) => n + (b.x2 - b.x1 + GAP) * (b.y2 - b.y1 + GAP), 0);
  const wide = Math.max(...boxes.map((b) => b.x2 - b.x1), Math.sqrt(area * 2));
  const out: { x: number; y: number }[] = [];
  let x = 0, y = 0, row = 0;
  for (const b of boxes) {
    const w = b.x2 - b.x1;
    if (x > 0 && x + w > wide) {
      x = 0;
      y += row + GAP;
      row = 0;
    }
    out.push({ x: Math.round(x - b.x1), y: Math.round(y - b.y1) });
    x += w + GAP;
    row = Math.max(row, b.y2 - b.y1);
  }
  return out;
}

// -------------------------------------------------------------- the whole

/** What is physically joined on a sheet, without regard to names: returns a key per point. */
function joined(project: Project, sheet: Sheet): (x: number, y: number) => string {
  const root = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (root.has(r)) r = root.get(r)!;
    if (r !== k) root.set(k, r);
    return r;
  };
  const join = (a: string, b: string) => {
    const p = find(a), q = find(b);
    if (p !== q) root.set(p, q);
  };
  const points = [
    ...sheet.wires.flatMap((w) => [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }]),
    ...sheet.components.flatMap((c) => componentPins(project, c).map((p) => ({ x: p.x, y: p.y }))),
    ...sheet.labels, ...sheet.junctions,
  ];
  for (const w of sheet.wires) for (const p of points) if (pointOnSeg(p.x, p.y, w.x1, w.y1, w.x2, w.y2, 1e-3)) join(ptKey(p.x, p.y), ptKey(w.x1, w.y1));
  return (x, y) => find(ptKey(x, y));
}

/** Everything that makes two drawings the same circuit. */
function circuit(p: Project): string {
  const { netlist } = buildNetlist(p);
  const marks = p.sheets.flatMap((sheet) => {
    const at = new Set(sheet.noConnects.map((n) => ptKey(n.x, n.y)));
    return sheet.components.flatMap((c) => componentPins(p, c).filter((q) => at.has(ptKey(q.x, q.y))).map((q) => `${c.ref}.${q.pin.number}`));
  });
  return JSON.stringify([netlist.nets.map((n) => [n.name, n.pins.map((q) => `${q.ref}.${q.pin}`)]), netlist.components.map((c) => [c.ref, c.value, c.footprintId]), marks.sort()]);
}

/**
 * Redraw a sheet, or some of its parts, with the parts arranged and wired.
 * Returns null when there is nothing to arrange, or when the result would not
 * be the same circuit.
 */
export function arrangeSheet(project: Project, sheetId: string, opts: ArrangeOptions = {}): Arrangement | null {
  const sheet = project.sheets.find((s) => s.id === sheetId);
  if (!sheet) return null;
  const isPower = (c: SchComponent) => !!findSymbol(project, c.symbolId)?.power;
  const real = sheet.components.filter((c) => !isPower(c));
  const wanted = opts.refs && new Set(opts.refs);
  let moving = real.filter((c) => !wanted || wanted.has(c.ref));
  // The frame each part is in. A part that is to be arranged takes the rest of its frame along:
  // a section is drawn as a whole, or its frame would reach from where it was to where the part went.
  const framed = new Map<string, number>();
  sheet.frames.forEach((f, i) => {
    for (const id of f.parts ?? []) if (!framed.has(id)) framed.set(id, i);
  });
  if (wanted) {
    const whole = new Set(moving.map((c) => framed.get(c.id) ?? -1).filter((i) => i >= 0));
    if (whole.size) moving = real.filter((c) => wanted.has(c.ref) || whole.has(framed.get(c.id) ?? -1));
  }
  const groupAt = joined(project, sheet);
  const touching = (list: SchComponent[]) => new Set(list.flatMap((c) => componentPins(project, c).map((p) => groupAt(p.x, p.y))));
  // Parts wired to something that stays have to stay too.
  for (;;) {
    const fixed = touching(real.filter((c) => !moving.includes(c)));
    const next = moving.filter((c) => !componentPins(project, c).some((p) => fixed.has(groupAt(p.x, p.y))));
    if (next.length === moving.length) break;
    moving = next;
  }
  if (!moving.length) return null;
  const movingIds = new Set(moving.map((c) => c.id));
  const gone = touching(moving);
  const all = moving.length === real.length;
  const goes = (x: number, y: number): boolean => all || gone.has(groupAt(x, y));

  // The names by which each net is known in what is about to be redrawn.
  const before = buildNetlist(project);
  const known = new Map<string, TagName[]>();
  const know = (net: string | undefined, name: string, power: boolean) => {
    if (!net || !name) return;
    const l = known.get(net) ?? [];
    if (!l.some((n) => n.name === name)) known.set(net, [...l, { name, power }]);
  };
  const netNamed = (name: string): string | undefined => before.nameConflicts.find((k) => k.names.includes(name))?.chosen ?? name;
  for (const c of sheet.components) if (isPower(c) && goes(c.x, c.y)) know(netNamed(c.value || findSymbol(project, c.symbolId)!.name), c.value || findSymbol(project, c.symbolId)!.name, true);
  for (const l of sheet.labels) if (goes(l.x, l.y)) know(before.labelNet[l.id], l.name, false);

  const marks = new Set(sheet.noConnects.map((n) => ptKey(n.x, n.y)));
  const nets = new Map(before.netlist.nets.map((n) => [n.name, n]));
  const netOf = (c: SchComponent, pin: string): string | undefined => {
    const n = before.pinNetById[`${c.id}:${pin}`];
    const net = n === undefined ? undefined : nets.get(n);
    // A pin that goes nowhere has a made-up net of its own.
    return net && (net.pins.length > 1 || net.named) ? n : undefined;
  };
  const plan = makePlan(project, moving, netOf, (n) => known.get(n) ?? [], (c) => framed.get(c.id) ?? -1);

  const drawings = plan.islands.map((members) => {
    let best: Drawing | null = null;
    const tries = members.length > 45 ? 2 : members.length > 20 ? 4 : members.length > 3 ? 10 : 2;
    for (let seed = 0; seed < tries; seed++) {
      const { spots, cost } = placeIsland(plan, members, seed);
      const d = routeIsland(plan, members, spots);
      d.cost += cost;
      if (!best || d.cost < best.cost) best = d;
    }
    return { members, d: best! };
  });
  // Where the supply comes in is read first, then the biggest circuits.
  const rank = (m: number[]) => (m.some((i) => CONNECTOR.test(plan.parts[i].comp.ref)) ? -1000 : 0) - m.reduce((n, i) => n + plan.parts[i].pinCount, 0);
  drawings.sort((a, b) => rank(a.members) - rank(b.members));
  // The islands of one frame stand together, with room round them for its line, title and description.
  const sections: { frame: number; items: number[] }[] = [];
  drawings.forEach((e, k) => {
    const frame = plan.section[e.members[0]];
    const there = frame >= 0 ? sections.find((q) => q.frame === frame) : undefined;
    if (there) there.items.push(k);
    else sections.push({ frame, items: [k] });
  });
  const steps = (v: number) => Math.ceil(v / G);
  const within = sections.map((q) => {
    if (q.frame < 0) return { box: drawings[q.items[0]].d.box, at: [{ x: 0, y: 0 }] };
    const at = pack(q.items.map((k) => drawings[k].d.box));
    const u = union(q.items.map((k, j) => boxOf(drawings[k].d.box, at[j].x, at[j].y)));
    const f = sheet.frames[q.frame], room = frameMargins(f);
    const wide = steps(Math.max(textWidth(f.title, TITLE_SIZE), f.note ? textWidth('x'.repeat(16), NOTE_SIZE) : 0) + 1) + 1;
    return { box: { x1: u.x1 - steps(room.side) - 1, y1: u.y1 - steps(room.top) - 1, x2: Math.max(u.x2 + steps(room.side) + 1, u.x1 + wide), y2: u.y2 + steps(room.bottom) + 1 }, at };
  });
  const places = pack(within.map((w) => w.box));
  const offsets: { x: number; y: number }[] = [];
  sections.forEach((q, i) => q.items.forEach((k, j) => {
    offsets[k] = { x: places[i].x + within[i].at[j].x, y: places[i].y + within[i].at[j].y };
  }));

  // Start where the drawing was, or below what stays.
  const rest: Sheet = {
    ...sheet,
    components: sheet.components.filter((c) => (isPower(c) ? !goes(c.x, c.y) : !movingIds.has(c.id))),
    wires: sheet.wires.filter((w) => !goes(w.x1, w.y1)), labels: sheet.labels.filter((l) => !goes(l.x, l.y)), junctions: sheet.junctions.filter((j) => !goes(j.x, j.y)),
  };
  // Frames that stay take up room too; those of parts that move are drawn again round them.
  rest.frames = sheet.frames.filter((f) => !f.parts?.some((id) => movingIds.has(id)));
  const stays = rest.components.length + rest.wires.length + rest.labels.length + rest.texts.length + rest.frames.length > 0 ? sheetExtent(project, rest) : null;
  const old = sheetBBox(project, sheet);
  let ox = Math.round((stays ?? old).x1 / G), oy = Math.round((stays ? stays.y2 + 10 : old.y1) / G);
  // A frame has room round what it holds. When the whole sheet is drawn again, the drawing itself
  // starts where it did, or it would wander by that room every time.
  if (!stays && sections.some((q) => q.frame >= 0)) {
    const u = union(drawings.map((e, k) => boxOf(e.d.box, offsets[k].x, offsets[k].y)));
    ox -= Math.round(u.x1);
    oy -= Math.round(u.y1);
  }

  const mm = (v: number) => Math.round(v * G * 1e4) / 1e4;
  const pinsMoving = new Set(moving.flatMap((c) => componentPins(project, c).map((p) => ptKey(p.x, p.y))));
  const next = produce(project, (d) => {
    const s = d.sheets.find((q) => q.id === sheetId)!;
    const keep = new Set(rest.components.map((c) => c.id));
    s.components = s.components.filter((c) => keep.has(c.id) || movingIds.has(c.id));
    s.wires = s.wires.filter((w) => !goes(w.x1, w.y1));
    s.labels = s.labels.filter((l) => !goes(l.x, l.y));
    s.junctions = s.junctions.filter((j) => !goes(j.x, j.y));
    s.noConnects = s.noConnects.filter((n) => !pinsMoving.has(ptKey(n.x, n.y)));
    // A capacitor without a frame that was given to a chip in one belongs to that section from now on.
    plan.parts.forEach((q, i) => {
      const f = plan.section[i] >= 0 && !framed.has(q.comp.id) ? s.frames[plan.section[i]] : undefined;
      if (f) f.parts = [...(f.parts ?? []), q.comp.id];
    });
    drawings.forEach(({ members, d: dr }, k) => {
      const dx = offsets[k].x + ox, dy = offsets[k].y + oy;
      for (const i of members) {
        const spot = dr.spots.get(i)!, pose = plan.parts[i].poses[spot.pose];
        const c = s.components.find((q) => q.id === plan.parts[i].comp.id)!;
        Object.assign(c, { x: mm(spot.x + dx), y: mm(spot.y + dy), rot: pose.rot });
        if (pose.mirror) c.mirror = true;
        else delete c.mirror;
        const was = componentPins(project, plan.parts[i].comp);
        pose.pins.forEach((q, n) => {
          if (marks.has(ptKey(was[n].x, was[n].y))) s.noConnects.push({ id: uid('n'), x: mm(q.x + spot.x + dx), y: mm(q.y + spot.y + dy) });
        });
      }
      const lines = [...dr.wires, ...dr.tags.flatMap((t) => t.wires)];
      const ends = [
        ...lines.flatMap((w) => [[w[0], w[1]], [w[2], w[3]]]), ...dr.tags.map((t) => [t.x, t.y]),
        ...members.flatMap((i) => plan.parts[i].poses[dr.spots.get(i)!.pose].pins.map((q) => [q.x + dr.spots.get(i)!.x, q.y + dr.spots.get(i)!.y])),
      ];
      // A wire ends wherever something joins it, so that it follows when a part is dragged later.
      for (const w of lines) {
        const on = ends.filter(([x, y]) => pointOnSeg(x, y, ...w, 1e-3)).sort((a, b) => Math.abs(a[0] - w[0]) + Math.abs(a[1] - w[1]) - Math.abs(b[0] - w[0]) - Math.abs(b[1] - w[1]));
        for (let n = 1; n < on.length; n++) if (!samePt(on[n - 1][0], on[n - 1][1], on[n][0], on[n][1])) s.wires.push({ id: uid('w'), x1: mm(on[n - 1][0] + dx), y1: mm(on[n - 1][1] + dy), x2: mm(on[n][0] + dx), y2: mm(on[n][1] + dy) });
      }
      for (const t of dr.tags) {
        const x = mm(t.x + dx), y = mm(t.y + dy);
        if (asPower(t.name)) addComponent(d, sheetId, { symbolId: `PWR:${t.name.name}`, x, y, rot: t.rot, value: t.name.name });
        else s.labels.push({ id: uid('l'), x, y, name: t.name.name, rot: t.rot, ...(t.over ? { over: true } : {}) });
      }
    });
  });
  if (circuit(project) !== circuit(next)) return null;
  const tagged = new Set(drawings.flatMap((e) => e.d.failed).map((g) => plan.netNames[plan.groups[g].net]));
  return {
    project: next, refs: moving.map((c) => c.ref),
    wired: [...new Set(plan.groups.map((g) => plan.netNames[g.net]))].filter((n) => !tagged.has(n)),
    tagged: [...tagged],
  };
}
