// Automatic part placement.
//
// Places the parts that are not on the board yet (the ones parked beside the
// outline after "Update from schematic"), leaving everything already placed
// where it is. Parts are treated as their courtyard boxes on a 0.25 mm grid,
// in quarter-turn rotations, never overlapping and never off the board.
//
// What it optimises is wire length, measured by what each net is for:
// - a signal net costs the half perimeter of the box round its pads;
// - every bypass capacitor is tied to one supply pin of one chip, the chip it
//   is drawn closest to on the schematic, and costs its distance to that pin
//   (tying it to "the nearest pad on the net" instead lets capacitors satisfy
//   each other in a chain, far from the chip);
// - any other pad on a supply or ground net costs a little of the distance to
//   the nearest pad of that net, since a pour or a wide track will join them;
// - the parts of a switching regulator are tied to each other pad by pad (see
//   switcher.ts): there a few millimetres decide between quiet and noisy.
//
// It builds a first placement greedily, biggest parts first, then improves it
// with a seeded random search (shift, turn, swap, jump towards the parts it
// connects to), from a few starting points, so the same board gives the same
// result. Mounting holes
// go to the corners. Connectors are drawn to the board edge; one whose pads sit
// off-centre in its body (a USB socket, a right-angle header) is turned so its
// opening faces outward and pushed flush with the edge.
//
// The board may have any shape and cutouts. The result is a starting point to
// adjust by hand, not a finished layout: it knows nothing about heat, about noise
// outside switching regulators, or which connector belongs on which side.
import type { BoardComponent, FootprintDef, Project } from '../core/types';
import { type BBox, fpToWorld, outlineBBox, outlineToPoly, pointInPoly, polyArea } from '../core/geom';
import { courtyardBBox } from '../core/board';
import { keepoutFront } from '../core/keepout';
import { placedPads, primBBox } from '../core/shapes';
import { isGroundNetName, isPowerNetName } from '../core/build';
import { faradsOf, findSwitchers, ownCaps, type StorageCap } from '../core/switcher';
import { findFootprint } from '../library';
import { componentBBox } from '../schematic/schgeom';

export interface AutoplaceOptions {
  /** Parts to place. Default: every part whose centre is outside the board outline. */
  refs?: string[];
  /** Gap kept between courtyards, mm. Default: 0.4 to 1.2, as much as the board has room for. */
  spacing?: number;
  /** Gap kept between a courtyard and the board edge, mm. */
  edgeMargin?: number;
  /** Seed for the random search. The same seed gives the same placement. */
  seed?: number;
  /** How many different starting points to try; the best result is kept. Default 5. */
  tries?: number;
  /** Stop improving after this many milliseconds. A board that hits the limit may come out differently on another machine. */
  timeBudgetMs?: number;
}

export interface Placement {
  ref: string;
  x: number;
  y: number;
  rot: number;
}

export interface AutoplaceResult {
  placed: Placement[];
  /** Parts that found no free spot (the board is too small or too full) or have no known footprint. */
  unplaced: string[];
  /** Estimated wire length of the result, mm (the figure the search minimises). */
  wireLength: number;
}

const GRID = 0.25;
/**
 * Gap between a bypass capacitor and its chip. Measured over six arrangements of the RP2040 board
 * for each value: at 0.4 the capacitors fence the chip in (2.5 connections left open on average,
 * against 1.2 to 1.8 from 0.6 up), and at 1.0 they can end up twice as far from their pins.
 */
const BYPASS_GAP = 0.8;
/** Pull of a capacitor towards its pin, per mm, where a signal net costs 1: small ones work only if close. */
const SMALL_BYPASS = 1.3, BULK_BYPASS = 0.8;
/**
 * The same for the parts of a switching regulator. HOT: both pads of the capacitors whose current
 * is chopped, at the pads it flows through; more capacitors on the same net matter less once the
 * first is in place. SMOOTH: the capacitors on the quiet side of the inductor.
 */
const HOT_TIE = 3, MORE_HOT_TIE = 1.2, SMOOTH_TIE = 1;
/** The inductor at the switch pin of the chip, on the side where the pin points. */
const SWITCH_TIE = 1.5, SWITCH_LEAD = 1.5;
/** The distance, mm, at which one of two ties that are to come out alike costs twice what its length says. */
const EVEN = 4;
/** Weight of the wire length of the switch node and of the feedback net, where a signal net counts 1. */
const SWITCH_NET = 3, FEEDBACK_NET = 2;
/** The feedback parts keep this far from the inductor, mm, at this cost per mm short of it. */
const QUIET_GAP = 2.5, QUIET_PUSH = 2;
const snap = (v: number): number => Math.round(v / GRID) * GRID;

/**
 * Wants pad `pad` of this part close to the nearest of `targets`, pads of another part. With a
 * `lead` the distance is taken from a point that far in front of the target, on the side where a
 * track leaves it: a spot behind the pin looks just as near, but the track has to go round the chip.
 */
interface Tie {
  pad: number; part: number; targets: number[]; weight: number; lead?: number;
  /** One of two ties that are to come out alike: far costs more than as much again as near. */
  even?: boolean;
}

interface LocalPad { x: number; y: number; net: number }

interface Part {
  c: BoardComponent;
  movable: boolean;
  /** Courtyard box relative to the part origin, per quarter turn. Fixed parts have one entry. */
  box: BBox[];
  pads: LocalPad[][];
  x: number;
  y: number;
  k: number;
  placed: boolean;
  kind: 'part' | 'connector' | 'hole';
  /** Direction the part's opening faces, in footprint coordinates, when it can be told. */
  front: [number, number] | null;
  /** Snapped to a board edge: may overhang it, and is no longer moved. */
  onEdge: boolean;
  /** Surface-mount only: may share its spot with a part on the other side of the board. */
  smd: boolean;
  area: number;
  signalNets: number[];
  /** Gap other large parts keep from this one, when it needs a ring of bypass capacitors. */
  halo: number;
  /** For a bypass capacitor: from its supply pad to the chip pad it serves. For parts of a switching regulator: see `assignSwitchers`. */
  ties: Tie[];
  /** The chip this part belongs beside, or -1. Its group may stand closer together and is moved as one. */
  chip: number;
  /** Order in which the small parts of a group are first placed: higher goes earlier. */
  rank: number;
  /** A part to keep away from, or -1. */
  shun: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box of the drawn body (fab layer) with the part at the origin, turned by `rot`; the courtyard when there is none. */
function bodyBox(c: BoardComponent, fp: FootprintDef, rot = 0): BBox {
  const probe: BoardComponent = { ...c, x: 0, y: 0, rot };
  const fab: FootprintDef = { ...fp, pads: [], graphics: fp.graphics.filter((g) => g.layer === 'fab' && g.kind !== 'text') };
  if (fab.graphics.length) return courtyardBBox(probe, { ...fab, graphics: fab.graphics.map((g) => ({ ...g, layer: 'courtyard' as const })) });
  return courtyardBBox(probe, fp);
}

/** Box round the copper pads of a placed part, ignoring the drawings. */
function copperBox(c: BoardComponent, fp: FootprintDef): BBox {
  const b: BBox = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  for (const p of placedPads(c, fp)) {
    if (p.pad.type === 'npth') continue;
    const q = primBBox(p.prim);
    b.x1 = Math.min(b.x1, q.x1);
    b.y1 = Math.min(b.y1, q.y1);
    b.x2 = Math.max(b.x2, q.x2);
    b.y2 = Math.max(b.y2, q.y2);
  }
  return b;
}

/** Supply names the plain list does not cover: VBUS1, VCC_IO, +5V_USB, VOUT... */
const SUPPLY_RE = /^(\+|V(BUS|CC|DD|IN|OUT|BAT|SYS|REF|PP))/i;

type Apart = (a: string, b: string) => number;

/** Distance between two parts on the schematic, from edge to edge: the symbol of a big chip reaches far out from its centre. */
function drawnApart(project: Project): Apart {
  const drawn = new Map<string, { s: number; b: BBox }>();
  project.sheets.forEach((sheet, s) => sheet.components.forEach((c) => drawn.set(c.ref, { s, b: componentBBox(project, c) })));
  return (a, b) => {
    const p = drawn.get(a), q = drawn.get(b);
    if (!p || !q || p.s !== q.s) return 1e4;
    return Math.hypot(Math.max(0, p.b.x1 - q.b.x2, q.b.x1 - p.b.x2), Math.max(0, p.b.y1 - q.b.y2, q.b.y1 - p.b.y2));
  };
}

/**
 * Tie the parts of each switching regulator together, pad to pad. Of the
 * capacitors on its supply nets it takes those drawn closer to it than to any
 * other chip on that net, and the nearest large one in any case.
 * Returns the weight of the nets that count for more than others.
 */
function assignSwitchers(project: Project, parts: Part[], padNumbers: string[][], apart: Apart): Map<string, number> {
  const weights = new Map<string, number>();
  const index = new Map(parts.map((p, i) => [p.c.ref, i]));
  for (const s of findSwitchers(project)) {
    const chip = index.get(s.chip), coil = index.get(s.inductor);
    if (chip === undefined || coil === undefined) continue;
    const pads = (ref: string, numbers: string[]): number[] => padNumbers[index.get(ref)!].flatMap((n, i) => (numbers.includes(n) ? [i] : []));
    const join = (ref: string, rank: number, ties: Tie[] = []): void => {
      const p = parts[index.get(ref)!];
      p.ties.push(...ties);
      p.chip = chip;
      p.rank = Math.max(p.rank, rank);
    };
    const tie = (cap: string, pad: string, ref: string, to: string[], weight: number): Tie => ({ pad: pads(cap, [pad])[0], part: index.get(ref)!, targets: pads(ref, to), weight });
    const own = (net: string, caps: StorageCap[], anchors: string[], bulkOnly: boolean): StorageCap[] =>
      ownCaps(project.board.components, s, net, caps.filter((c) => parts[index.get(c.ref)!].chip < 0), anchors, apart, bulkOnly);
    for (const n of s.switchNets) weights.set(n, SWITCH_NET);
    for (const loop of s.hot) {
      const caps = own(loop.net, loop.caps, [s.chip, loop.at.ref], false);
      // The first large one and the first small one carry the chopped current between them.
      const first = [caps[0], caps.find((c) => c.farads <= 0.9e-6)];
      for (const c of caps) {
        const w = first.includes(c) ? HOT_TIE : MORE_HOT_TIE;
        join(c.ref, 60 + w, [tie(c.ref, c.pad, loop.at.ref, loop.at.pads, w), tie(c.ref, c.groundPad, loop.ground.ref, loop.ground.pads, w * 0.8)]);
      }
    }
    if (s.diode) join(s.diode, 60);
    join(s.inductor, 50, s.switchNets.map((net) => {
      const on = (ref: string): string[] => Object.entries(parts[index.get(ref)!].c.padNets).filter(([, n]) => n === net).map(([p]) => p);
      // A coil between two pins of the chip belongs as near the one as the other: with the capacitors at the pins
      // beside them it used to be put against one pin and a coil's length from the other, as often as not.
      return { ...tie(s.inductor, on(s.inductor)[0], s.chip, on(s.chip), SWITCH_TIE), lead: SWITCH_LEAD, ...(s.switchNets.length > 1 ? { even: true } : {}) };
    }));
    for (const b of s.boot) join(b, 40);
    if (s.smooth) {
      const ground = s.hot[0].ground;
      for (const c of own(s.smooth.net, s.smooth.caps, [s.chip, s.inductor], true)) {
        join(c.ref, 30, [tie(c.ref, c.pad, s.inductor, [s.smooth.pad], SMOOTH_TIE), tie(c.ref, c.groundPad, ground.ref, ground.pads, SMOOTH_TIE * 0.5)]);
      }
    }
    if (s.feedback) {
      weights.set(s.feedback.net, FEEDBACK_NET);
      for (const r of s.feedback.parts) {
        join(r, 20);
        parts[index.get(r)!].shun = coil;
      }
    }
    parts[chip].chip = chip;
  }
  return weights;
}

/**
 * Tie each bypass capacitor (supply to ground) to a chip supply pin. Every
 * supply pin takes one capacitor before any takes a second; which chip a
 * capacitor goes to follows the schematic, nearest first.
 */
function assignBypass(parts: Part[], netPads: { part: number; pad: number }[][], ground: boolean[], supply: boolean[], apart: Apart): void {
  const caps: { i: number; pad: number; net: number; farads: number }[] = [];
  parts.forEach((p, i) => {
    const pads = p.pads[0];
    if (pads.length !== 2 || !/^C/i.test(p.c.ref) || p.ties.length) return;
    const pad = pads.findIndex((q) => q.net >= 0 && supply[q.net]);
    if (pad < 0 || pads[1 - pad].net < 0 || !ground[pads[1 - pad].net]) return;
    caps.push({ i, pad, net: pads[pad].net, farads: faradsOf(p.c.value) });
  });
  for (const net of new Set(caps.map((c) => c.net))) {
    const on = (kind: Part['kind']) => {
      const m = new Map<number, number[]>();
      for (const e of netPads[net]) {
        if (parts[e.part].kind !== kind || parts[e.part].pads[0].length < 3) continue;
        m.set(e.part, [...(m.get(e.part) ?? []), e.pad]);
      }
      return m;
    };
    let chips = on('part');
    if (!chips.size) chips = on('connector');
    if (!chips.size) continue;
    const used = new Map<number, number[]>([...chips.keys()].map((k) => [k, []]));
    const pairs = caps.filter((c) => c.net === net).flatMap((cap) => [...chips.keys()].map((part) => ({ cap, part, d: apart(parts[cap.i].c.ref, parts[part].c.ref) })));
    pairs.sort((a, b) => a.d - b.d || a.cap.farads - b.cap.farads || a.cap.i - b.cap.i || a.part - b.part);
    const take = (cap: (typeof caps)[number], part: number): void => {
      // Of the chip's pins on this net, the one furthest from those already served.
      const at = parts[part].pads[0], taken = used.get(part)!;
      const free = chips.get(part)!.filter((q) => !taken.includes(q));
      const room = (q: number): number => Math.min(...taken.map((t) => Math.hypot(at[t].x - at[q].x, at[t].y - at[q].y)));
      const target = (free.length ? free : chips.get(part)!).reduce((a, q) => (taken.length && room(q) > room(a) ? q : a));
      taken.push(target);
      const weight = cap.farads < 0.9e-6 ? SMALL_BYPASS : BULK_BYPASS;
      Object.assign(parts[cap.i], { ties: [{ pad: cap.pad, part, targets: [target], weight }], chip: part, rank: weight });
    };
    for (const round of [0, 1]) {
      for (const { cap, part } of pairs) {
        if (parts[cap.i].ties.length || (round === 0 && used.get(part)!.length >= chips.get(part)!.length)) continue;
        take(cap, part);
      }
    }
  }
}

const isHole = (fp: FootprintDef): boolean => fp.pads.length > 0 && fp.pads.every((p) => p.type === 'npth');

function isConnector(c: BoardComponent, fp: FootprintDef): boolean {
  if (/^(J|JP|P|CN|CON|USB|USBC|X)\d/i.test(c.ref)) return true;
  if (fp.keywords?.some((k) => /connector|header|terminal|socket|receptacle/i.test(k))) return true;
  return /USB|PinHeader|TerminalBlock|HDR|CONN/i.test(fp.id);
}

/** Parts that belong at an edge of the board: connectors, and radio modules with their antenna over it. */
const atEdge = (c: BoardComponent, fp: FootprintDef): boolean => isConnector(c, fp) || !!fp.keepouts?.length;

/**
 * The body as far as it stands on the board when its front is at the edge. A radio module stops where its
 * antenna begins: makers want the antenna beyond the edge, with no board below it.
 */
function seatBox(c: BoardComponent, fp: FootprintDef, rot: number): BBox {
  const b = bodyBox(c, fp, rot), area = fp.keepouts?.[0], front = area && keepoutFront(fp);
  if (!area || !front) return b;
  const probe: BoardComponent = { ...c, x: 0, y: 0, rot }, f = fpToWorld(probe, front[0], front[1]);
  const pts = Array.from({ length: area.length / 2 }, (_, i) => fpToWorld(probe, area[i * 2], area[i * 2 + 1]));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  if (f.x > 0.9) return { ...b, x2: Math.min(...xs) };
  if (f.x < -0.9) return { ...b, x1: Math.max(...xs) };
  return f.y > 0 ? { ...b, y2: Math.min(...ys) } : { ...b, y1: Math.max(...ys) };
}

/** Which way the part's opening faces, in footprint coordinates, or null when it has no obvious front. */
function frontOf(c: BoardComponent, fp: FootprintDef): [number, number] | null {
  const antenna = keepoutFront(fp);
  if (antenna) return antenna;
  const m = /faces ([+-])([XY])/i.exec(fp.description ?? '');
  if (m) return m[2].toUpperCase() === 'X' ? [m[1] === '+' ? 1 : -1, 0] : [0, m[1] === '+' ? 1 : -1];
  const pads = fp.pads.filter((p) => p.type !== 'npth');
  if (pads.length < 2) return null;
  const b = bodyBox({ ...c, side: 'top' }, fp);
  const px = pads.reduce((a, p) => a + p.x, 0) / pads.length, py = pads.reduce((a, p) => a + p.y, 0) / pads.length;
  const dx = (b.x1 + b.x2) / 2 - px, dy = (b.y1 + b.y2) / 2 - py;
  const rx = Math.abs(dx) / Math.max(0.1, b.x2 - b.x1), ry = Math.abs(dy) / Math.max(0.1, b.y2 - b.y1);
  if (Math.max(rx, ry) < 0.15) return null;
  return rx > ry ? [Math.sign(dx), 0] : [0, Math.sign(dy)];
}

/** Where the line x = at (or y = at) crosses a polygon, sorted. */
function crossings(poly: number[], axis: 'x' | 'y', at: number): number[] {
  const a = axis === 'x' ? 0 : 1, b = 1 - a;
  const out: number[] = [];
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    const a1 = poly[i + a], a2 = poly[j + a];
    if (a1 <= at === a2 <= at) continue;
    out.push(poly[i + b] + ((at - a1) / (a2 - a1)) * (poly[j + b] - poly[i + b]));
  }
  return out.sort((p, q) => p - q);
}

/**
 * Answers "is this box entirely on the board?" for a board of any shape, in
 * constant time: a raster of the cells that are off the board or in a cutout,
 * summed so that any rectangle of cells can be counted with four lookups.
 */
function boardMask(poly: number[], cutouts: number[][], bb: BBox): (b: BBox) => boolean {
  const nx = Math.max(1, Math.ceil((bb.x2 - bb.x1) / GRID)), ny = Math.max(1, Math.ceil((bb.y2 - bb.y1) / GRID));
  const w = nx + 1;
  const sum = new Uint32Array(w * (ny + 1));
  const row = new Uint8Array(nx);
  const paint = (p: number[], y: number, v: number): void => {
    const xs = crossings(p, 'y', y);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const from = Math.max(0, Math.ceil((xs[i] - bb.x1) / GRID - 0.5)), to = Math.min(nx - 1, Math.floor((xs[i + 1] - bb.x1) / GRID - 0.5));
      for (let x = from; x <= to; x++) row[x] = v;
    }
  };
  for (let y = 0; y < ny; y++) {
    row.fill(1);
    const cy = bb.y1 + (y + 0.5) * GRID;
    paint(poly, cy, 0);
    for (const c of cutouts) paint(c, cy, 1);
    let run = 0;
    for (let x = 0; x < nx; x++) {
      run += row[x];
      sum[(y + 1) * w + x + 1] = sum[y * w + x + 1] + run;
    }
  }
  return (b) => {
    if (b.x1 < bb.x1 - 1e-6 || b.y1 < bb.y1 - 1e-6 || b.x2 > bb.x2 + 1e-6 || b.y2 > bb.y2 + 1e-6) return false;
    const x1 = Math.max(0, Math.floor((b.x1 - bb.x1) / GRID + 1e-6)), x2 = Math.min(nx, Math.ceil((b.x2 - bb.x1) / GRID - 1e-6));
    const y1 = Math.max(0, Math.floor((b.y1 - bb.y1) / GRID + 1e-6)), y2 = Math.min(ny, Math.ceil((b.y2 - bb.y1) / GRID - 1e-6));
    return sum[y2 * w + x2] - sum[y1 * w + x2] - sum[y2 * w + x1] + sum[y1 * w + x1] === 0;
  };
}

export type Edge = 'left' | 'right' | 'top' | 'bottom';
const EDGES: Edge[] = ['left', 'right', 'top', 'bottom'];

/**
 * Places where a part sits on a board edge, nearest to `along` first (a Y
 * position for the left and right edges, an X position for the others).
 *
 * A connector with an opening is turned to face outward with its body flush
 * with the edge; a surface-mount one overhangs by 0.3 mm so a plug can seat.
 * Anything else stands just inside, long side along the edge. Either way the
 * copper keeps the board's edge rule. Follows outlines that are not straight.
 * Other parts are not considered: the caller checks for those.
 */
export function* edgeSpots(project: Project, c: BoardComponent, edge: Edge, along: number, margin = 0.6, rot?: number): Generator<{ x: number; y: number; rot: number }> {
  const fp = findFootprint(project, c.footprintId);
  const poly = outlineToPoly(project.board.outline, 0.05);
  if (!fp || poly.length < 6) return;
  const bb = outlineBBox(project.board.outline);
  const upright = edge === 'left' || edge === 'right'; // slides up and down rather than sideways
  const far = edge === 'right' || edge === 'bottom'; // the edge at the larger coordinate
  const at = (turn: number): BoardComponent => ({ ...c, x: 0, y: 0, rot: turn });
  const front = atEdge(c, fp) ? frontOf(c, fp) : null;
  const reachOf = (b: BBox): number => (edge === 'left' ? -b.x1 : edge === 'right' ? b.x2 : edge === 'top' ? -b.y1 : b.y2);

  let turn = rot;
  if (turn === undefined && front) {
    const want = { x: edge === 'left' ? -1 : edge === 'right' ? 1 : 0, y: edge === 'top' ? -1 : edge === 'bottom' ? 1 : 0 };
    turn = [0, 90, 180, 270].find((t) => {
      const f = fpToWorld(at(t), front[0], front[1]);
      return Math.abs(f.x - want.x) < 0.01 && Math.abs(f.y - want.y) < 0.01;
    });
  }
  if (turn === undefined) {
    const b = courtyardBBox(at(0), fp);
    turn = upright === b.y2 - b.y1 >= b.x2 - b.x1 ? 0 : 90;
  }
  const placed = at(turn);
  const court = courtyardBBox(placed, fp);
  const copper = copperBox(placed, fp);
  const outward = front ? fpToWorld(placed, front[0], front[1]) : null;
  const opensOut = !!outward && (upright ? outward.x : outward.y) * (far ? 1 : -1) > 0.99;
  const body = opensOut ? reachOf(seatBox(c, fp, turn)) - (fp.smd && !fp.keepouts?.length ? 0.3 : 0) : reachOf(court) + margin;
  const reach = Math.max(body, Number.isFinite(copper.x1) ? reachOf(copper) + project.board.rules.edgeClearance : 0);

  const [bodyLo, bodyHi] = upright ? [court.y1, court.y2] : [court.x1, court.x2];
  const lo = (upright ? bb.y1 : bb.x1) - bodyLo + margin, hi = (upright ? bb.y2 : bb.x2) - bodyHi - margin;
  if (hi < lo) return;
  const start = Math.min(hi, Math.max(lo, along));
  for (let off = 0; off <= hi - lo + 0.5; off += 0.5) {
    for (const v of off === 0 ? [start] : [start + off, start - off]) {
      if (v < lo - 1e-6 || v > hi + 1e-6) continue;
      // The innermost point of the outline across the width of the part.
      let line = far ? Infinity : -Infinity;
      for (let t = 0; t <= 8; t++) {
        const cross = crossings(poly, upright ? 'y' : 'x', v + bodyLo + ((bodyHi - bodyLo) * t) / 8);
        if (cross.length) line = far ? Math.min(line, cross[cross.length - 1]) : Math.max(line, cross[0]);
        else line = NaN;
      }
      if (!Number.isFinite(line)) continue;
      const fixed = far ? line - reach : line + reach;
      const round = (n: number): number => Math.round(n * 1000) / 1000;
      yield { x: round(upright ? fixed : v), y: round(upright ? v : fixed), rot: turn };
    }
  }
}

/** True when the part already sits on the board (its origin is inside the outline). */
export function isOnBoard(project: Project, c: BoardComponent): boolean {
  const poly = outlineToPoly(project.board.outline, 0.05);
  return poly.length >= 6 && pointInPoly(c.x, c.y, poly);
}

export function autoplace(project: Project, opts: AutoplaceOptions = {}): AutoplaceResult {
  const deadline = Date.now() + (opts.timeBudgetMs ?? 10_000);
  const seed = opts.seed ?? 1;
  let best = attempt(project, opts, seed, deadline);
  for (let t = 1; t < (opts.tries ?? 5) && best.placed.length && Date.now() < deadline; t++) {
    const next = attempt(project, opts, seed + t * 1000, deadline);
    if (next.unplaced.length < best.unplaced.length || (next.unplaced.length === best.unplaced.length && next.wireLength < best.wireLength)) best = next;
  }
  return best;
}

function attempt(project: Project, opts: AutoplaceOptions, seed: number, deadline: number): AutoplaceResult {
  const board = project.board;
  const edgeMargin = opts.edgeMargin ?? 0.6;
  const rnd = mulberry32(seed);
  const poly = outlineToPoly(board.outline, 0.05);
  const result: AutoplaceResult = { placed: [], unplaced: [], wireLength: 0 };
  if (poly.length < 6) return result;
  // An area without copper is no place for parts either.
  const cutouts = [...board.cutouts.filter((c) => c.pts.length >= 2).map((c) => outlineToPoly(c, 0.05)), ...board.zones.filter((z) => z.keepout && z.pts.length >= 6).map((z) => z.pts)];
  const bb = outlineBBox(board.outline);
  const wanted = opts.refs ? new Set(opts.refs) : null;

  // ---- parts, pads and nets
  const netIds = new Map<string, number>();
  const netId = (name: string): number => {
    if (!name) return -1;
    let id = netIds.get(name);
    if (id === undefined) netIds.set(name, (id = netIds.size));
    return id;
  };
  const parts: Part[] = [];
  const padNumbers: string[][] = [];
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    // A locked part is never moved, not even when it is named.
    const movable = !c.locked && (wanted ? wanted.has(c.ref) : !isOnBoard(project, c));
    if (!fp) {
      if (movable) result.unplaced.push(c.ref);
      continue;
    }
    const turns = movable ? [0, 90, 180, 270] : [c.rot];
    const box: BBox[] = [];
    const pads: LocalPad[][] = [];
    for (const rot of turns) {
      const probe: BoardComponent = { ...c, x: 0, y: 0, rot };
      box.push(courtyardBBox(probe, fp));
      pads.push(fp.pads.filter((p) => p.type !== 'npth').map((p) => ({ ...fpToWorld(probe, p.x, p.y), net: netId(c.padNets[p.number] ?? '') })));
    }
    parts.push({
      c, movable, box, pads, x: c.x, y: c.y, k: 0, placed: !movable,
      kind: isHole(fp) ? 'hole' : isConnector(c, fp) ? 'connector' : 'part',
      front: atEdge(c, fp) ? frontOf(c, fp) : null, onEdge: false, smd: fp.pads.every((q) => q.type === 'smd'), area: (box[0].x2 - box[0].x1) * (box[0].y2 - box[0].y1), signalNets: [], halo: 0, ties: [], chip: -1, rank: 0, shun: -1,
    });
    padNumbers.push(fp.pads.filter((p) => p.type !== 'npth').map((p) => p.number));
  }
  const movable = parts.map((_, i) => i).filter((i) => parts[i].movable);
  if (!movable.length) return result;

  const netPads: { part: number; pad: number }[][] = Array.from({ length: netIds.size }, () => []);
  parts.forEach((p, i) => p.pads[0].forEach((pad, j) => pad.net >= 0 && netPads[pad.net].push({ part: i, pad: j })));
  const ground: boolean[] = [], supply: boolean[] = [], signal: boolean[] = [], netWeight: number[] = [];
  const apart = drawnApart(project);
  const weights = assignSwitchers(project, parts, padNumbers, apart);
  for (const [name, n] of netIds) {
    netWeight[n] = weights.get(name) ?? 1;
    ground[n] = isGroundNetName(name);
    supply[n] = !ground[n] && !weights.has(name) && (isPowerNetName(name) || SUPPLY_RE.test(name) || netPads[n].length > 8);
    signal[n] = !ground[n] && !supply[n] && new Set(netPads[n].map((e) => e.part)).size >= 2;
  }
  for (const p of parts) p.signalNets = [...new Set(p.pads[0].map((pad) => pad.net).filter((n) => n >= 0 && signal[n]))];
  assignBypass(parts, netPads, ground, supply, apart);
  /** The parts of each chip's group, without the chip. */
  const groupOf: number[][] = parts.map((_, i) => parts.flatMap((q, j) => (q.chip === i && j !== i ? [j] : [])));

  // With room to spare the parts stand further apart, which leaves the tracks somewhere to go.
  const usable = Math.abs(polyArea(poly)) - cutouts.reduce((a, c) => a + Math.abs(polyArea(c)), 0);
  const taken = (gap: number): number => parts.reduce((a, p) => (p.kind === 'hole' ? a : a + (p.box[0].x2 - p.box[0].x1 + gap) * (p.box[0].y2 - p.box[0].y1 + gap)), 0);
  const spacing = opts.spacing ?? [1.2, 1, 0.8, 0.6].find((gap) => taken(gap) < 0.45 * usable) ?? 0.4;

  // ---- geometry tests
  const boxAt = (p: Part, x: number, y: number, k: number): BBox => {
    const b = p.box[k];
    return { x1: x + b.x1, y1: y + b.y1, x2: x + b.x2, y2: y + b.y2 };
  };
  const onBoard = boardMask(poly, cutouts, bb);
  const insideBoard = (b: BBox): boolean => onBoard({ x1: b.x1 - edgeMargin, y1: b.y1 - edgeMargin, x2: b.x2 + edgeMargin, y2: b.y2 + edgeMargin });
  // Room for a ring of bypass capacitors round a chip that has several: without it the other
  // large parts, which are placed first, press up against the chip and shut the capacitors out.
  for (const p of parts) {
    const caps = parts.filter((q) => q !== p && q.ties.length && parts[q.chip] === p);
    // A module seated at the edge can have a connector right beside it, so there one is enough.
    if (caps.length >= (p.front ? 1 : 3)) p.halo = Math.max(...caps.map((q) => Math.min(q.box[0].x2 - q.box[0].x1, q.box[0].y2 - q.box[0].y1))) + BYPASS_GAP + spacing;
  }

  /** Parts being moved together: they do not block each other's way. */
  const lifted = new Uint8Array(parts.length);
  /** Gap between two parts. One that belongs to a chip may sit closer to it, and to the others round the same chip. */
  const gapOf = (a: Part, b: Part): number => {
    const chip = a.chip >= 0 && parts[a.chip] !== a ? a.chip : b.chip >= 0 && parts[b.chip] !== b ? b.chip : undefined;
    if (chip === undefined) return Math.max(spacing, a.halo && b.pads[0].length > 2 ? a.halo : 0, b.halo && a.pads[0].length > 2 ? b.halo : 0);
    const belongs = (p: Part): boolean => p.chip === chip || parts[chip] === p;
    return belongs(a) && belongs(b) ? Math.min(spacing, BYPASS_GAP) : spacing;
  };
  const clash = (i: number, b: BBox): boolean => {
    for (let q = 0; q < parts.length; q++) {
      if (q === i || lifted[q] || !parts[q].placed) continue;
      if (parts[q].c.side !== parts[i].c.side && parts[q].smd && parts[i].smd) continue;
      const spacing = gapOf(parts[i], parts[q]);
      const o = boxAt(parts[q], parts[q].x, parts[q].y, parts[q].k);
      if (b.x1 < o.x2 + spacing && b.x2 + spacing > o.x1 && b.y1 < o.y2 + spacing && b.y2 + spacing > o.y1) return true;
    }
    return false;
  };
  const fits = (i: number, x: number, y: number, k: number): boolean => {
    const b = boxAt(parts[i], x, y, k);
    return insideBoard(b) && !clash(i, b);
  };

  // ---- cost
  const padX = (e: { part: number; pad: number }) => parts[e.part].x + parts[e.part].pads[parts[e.part].k][e.pad].x;
  const padY = (e: { part: number; pad: number }) => parts[e.part].y + parts[e.part].pads[parts[e.part].k][e.pad].y;
  const signalCost = (n: number): number => {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity, count = 0;
    for (const e of netPads[n]) {
      if (!parts[e.part].placed) continue;
      const x = padX(e), y = padY(e);
      x1 = Math.min(x1, x);
      x2 = Math.max(x2, x);
      y1 = Math.min(y1, y);
      y2 = Math.max(y2, y);
      count++;
    }
    return count < 2 ? 0 : (x2 - x1 + (y2 - y1)) * netWeight[n];
  };
  /** Distance from the tied pads of a part to the pads they belong at, weighted; only those of one other part when it is given. */
  const tieCost = (i: number, to = -1): number => {
    const p = parts[i];
    if (!p.ties.length || !p.placed) return 0;
    let total = 0;
    for (const t of p.ties) {
      const q = parts[t.part];
      if ((to >= 0 && t.part !== to) || !q.placed) continue;
      const own = p.pads[p.k][t.pad], x = p.x + own.x, y = p.y + own.y;
      let near = Infinity;
      for (const n of t.targets) {
        const at = q.pads[q.k][n];
        let tx = q.x + at.x, ty = q.y + at.y;
        if (t.lead) {
          const b = q.box[q.k], mx = at.x - (b.x1 + b.x2) / 2, my = at.y - (b.y1 + b.y2) / 2;
          if (Math.abs(mx) / (b.x2 - b.x1) > Math.abs(my) / (b.y2 - b.y1)) tx += Math.sign(mx) * t.lead;
          else ty += Math.sign(my) * t.lead;
        }
        near = Math.min(near, Math.abs(x - tx) + Math.abs(y - ty));
      }
      total += t.weight * (t.even ? near * (1 + near / EVEN) : near);
    }
    return total;
  };
  /** The parts tied to each part: moving a chip away from them costs as much as moving them away from it. */
  const tiedTo: number[][] = parts.map((_, i) => parts.flatMap((q, j) => (q.ties.some((t) => t.part === i) ? [j] : [])));
  /** The parts that keep away from each part. */
  const shunnedBy: number[][] = parts.map((_, i) => parts.flatMap((q, j) => (q.shun === i ? [j] : [])));
  const shunCost = (i: number): number => {
    const p = parts[i], q = parts[p.shun];
    if (!q?.placed || !p.placed) return 0;
    const a = boxAt(p, p.x, p.y, p.k), b = boxAt(q, q.x, q.y, q.k);
    return QUIET_PUSH * Math.max(0, QUIET_GAP - Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2)));
  };
  /** The part's other pads on supply and ground nets. */
  const powerCost = (i: number): number => {
    const p = parts[i];
    let total = 0;
    p.pads[p.k].forEach((pad, j) => {
      if (pad.net < 0 || signal[pad.net] || p.ties.some((t) => t.pad === j)) return;
      const x = p.x + pad.x, y = p.y + pad.y;
      let best = Infinity;
      for (const e of netPads[pad.net]) {
        if (e.part === i || !parts[e.part].placed) continue;
        best = Math.min(best, Math.abs(padX(e) - x) + Math.abs(padY(e) - y));
      }
      if (best < Infinity) total += best * (ground[pad.net] ? 0.1 : 0.4);
    });
    return total;
  };
  /** Connectors want to be at an edge. */
  const edgeCost = (i: number): number => {
    const p = parts[i];
    if (p.kind !== 'connector') return 0;
    const b = boxAt(p, p.x, p.y, p.k);
    return 0.8 * Math.max(0, Math.min(b.x1 - bb.x1, bb.x2 - b.x2, b.y1 - bb.y1, bb.y2 - b.y2) - edgeMargin);
  };
  const partCost = (i: number): number =>
    parts[i].signalNets.reduce((a, n) => a + signalCost(n), 0) + tieCost(i) + tiedTo[i].reduce((a, j) => a + tieCost(j, i), 0) + powerCost(i) + edgeCost(i) + shunCost(i) + shunnedBy[i].reduce((a, j) => a + shunCost(j), 0);

  // ---- mounting holes into the corners
  const corners: [number, number][] = [[bb.x1, bb.y1], [bb.x2, bb.y1], [bb.x1, bb.y2], [bb.x2, bb.y2]];
  for (const i of movable) {
    const p = parts[i];
    if (p.kind !== 'hole') continue;
    const b = p.box[0];
    for (const [cx, cy] of corners) {
      const x = snap(cx === bb.x1 ? bb.x1 - b.x1 + edgeMargin : bb.x2 - b.x2 - edgeMargin);
      const y = snap(cy === bb.y1 ? bb.y1 - b.y1 + edgeMargin : bb.y2 - b.y2 - edgeMargin);
      // The hole is round, so its box may stick out past a rounded corner; the hole itself may not.
      const r = Math.min(b.x2 - b.x1, b.y2 - b.y1) / 2;
      const ring = Array.from({ length: 16 }, (_, a) => [x + r * Math.cos((a * Math.PI) / 8), y + r * Math.sin((a * Math.PI) / 8)]);
      if (ring.some(([rx, ry]) => !pointInPoly(rx, ry, poly) || cutouts.some((c) => pointInPoly(rx, ry, c))) || clash(i, boxAt(p, x, y, 0))) continue;
      Object.assign(p, { x, y, k: 0, placed: true });
      break;
    }
  }

  // ---- greedy construction, then random improvement, for a set of parts
  const run = (set: number[]): void => {
    // Chips and connectors first, then the parts that belong beside their pins while those spots are free, then the rest.
    const rank = (p: Part): number => (p.pads[0].length > 2 ? 1e6 + p.pads[0].length : 1000 * p.rank);
    const order = [...set].sort((a, b) => rank(parts[b]) - rank(parts[a]) || parts[b].pads[0].length - parts[a].pads[0].length || parts[b].area - parts[a].area || parts[a].c.ref.localeCompare(parts[b].c.ref, undefined, { numeric: true }));
    const step = Math.max(0.5, snap(Math.min(bb.x2 - bb.x1, bb.y2 - bb.y1) / 64));
    for (const i of order) {
      const p = parts[i];
      // Pull towards what is already down, so the layout stays compact.
      const down = parts.filter((q) => q.placed && q.kind !== 'hole');
      const ax = down.length ? down.reduce((a, q) => a + q.x, 0) / down.length : (bb.x1 + bb.x2) / 2;
      const ay = down.length ? down.reduce((a, q) => a + q.y, 0) / down.length : (bb.y1 + bb.y2) / 2;
      let best = Infinity, bx = 0, by = 0, bk = 0;
      p.placed = true;
      for (let k = 0; k < 4; k++) {
        for (let y = snap(bb.y1); y <= bb.y2; y += step) {
          for (let x = snap(bb.x1); x <= bb.x2; x += step) {
            if (!fits(i, x, y, k)) continue;
            p.x = x;
            p.y = y;
            p.k = k;
            const cost = partCost(i) + 0.03 * (Math.abs(x - ax) + Math.abs(y - ay));
            if (cost < best) {
              best = cost;
              bx = x;
              by = y;
              bk = k;
            }
          }
        }
      }
      if (best === Infinity) p.placed = false;
      else Object.assign(p, { x: bx, y: by, k: bk });
    }

    const live = set.filter((i) => parts[i].placed);
    if (live.length < 1) return;
    const cx = live.reduce((a, i) => a + parts[i].x, 0) / live.length, cy = live.reduce((a, i) => a + parts[i].y, 0) / live.length;
    const drift = (i: number): number => 0.01 * (Math.abs(parts[i].x - cx) + Math.abs(parts[i].y - cy));
    const full = (i: number): number => partCost(i) + drift(i);
    const steps = Math.min(250_000, 3000 * live.length);
    for (let s = 0; s < steps; s++) {
      if ((s & 1023) === 0 && Date.now() > deadline) break;
      const temp = 1.5 * Math.pow(0.01, s / steps);
      const i = live[Math.floor(rnd() * live.length)];
      const p = parts[i];
      const kind = rnd();
      if (kind > 0.93 && groupOf[i].length) {
        // Shift a chip together with the parts that belong to it.
        const group = [i, ...groupOf[i].filter((j) => live.includes(j))];
        const reach = 1 + 5 * (1 - s / steps);
        const dx = snap((rnd() * 2 - 1) * reach), dy = snap((rnd() * 2 - 1) * reach);
        for (const j of group) lifted[j] = 1;
        const free = group.every((j) => fits(j, parts[j].x + dx, parts[j].y + dy, parts[j].k));
        for (const j of group) lifted[j] = 0;
        if (!free) continue;
        const sum = (): number => group.reduce((a, j) => a + full(j), 0);
        const shift = (way: number): void => group.forEach((j) => Object.assign(parts[j], { x: parts[j].x + way * dx, y: parts[j].y + way * dy }));
        const old = sum();
        shift(1);
        const delta = sum() - old;
        if (delta > 0 && rnd() >= Math.exp(-delta / temp)) shift(-1);
        continue;
      }
      const before = { x: p.x, y: p.y, k: p.k };
      if (kind < 0.8 || live.length < 2) {
        let nx = p.x, ny = p.y, nk = p.k;
        if (kind < 0.45) {
          const reach = 0.5 + 3 * (1 - s / steps);
          nx = snap(p.x + (rnd() * 2 - 1) * reach);
          ny = snap(p.y + (rnd() * 2 - 1) * reach);
        } else if (kind < 0.6) {
          nk = Math.floor(rnd() * 4);
        } else {
          // Jump towards the pads this part connects to.
          let sx = 0, sy = 0, n = 0;
          const pull = (e: { part: number; pad: number }) => {
            if (e.part === i || !parts[e.part].placed) return;
            sx += padX(e);
            sy += padY(e);
            n++;
          };
          if (p.ties.length) for (const t of p.ties) for (const pad of t.targets) pull({ part: t.part, pad });
          else for (const net of p.signalNets) netPads[net].forEach(pull);
          if (!n) continue;
          nx = snap(sx / n + (rnd() * 2 - 1) * 2);
          ny = snap(sy / n + (rnd() * 2 - 1) * 2);
          nk = Math.floor(rnd() * 4);
        }
        if ((nx === p.x && ny === p.y && nk === p.k) || !fits(i, nx, ny, nk)) continue;
        const old = full(i);
        Object.assign(p, { x: nx, y: ny, k: nk });
        const delta = full(i) - old;
        if (delta > 0 && rnd() >= Math.exp(-delta / temp)) Object.assign(p, before);
      } else {
        // Swap places with another part.
        const j = live[Math.floor(rnd() * live.length)];
        if (j === i) continue;
        const q = parts[j];
        const qBefore = { x: q.x, y: q.y, k: q.k };
        lifted[i] = lifted[j] = 1;
        const free = fits(i, q.x, q.y, p.k) && fits(j, p.x, p.y, q.k);
        lifted[i] = lifted[j] = 0;
        if (!free) continue;
        const old = full(i) + full(j);
        Object.assign(p, { x: qBefore.x, y: qBefore.y });
        Object.assign(q, { x: before.x, y: before.y });
        // The two boxes are different sizes: make sure they do not collide in their new spots.
        const pb = boxAt(p, p.x, p.y, p.k), qb = boxAt(q, q.x, q.y, q.k), spacing = gapOf(p, q);
        const collide = pb.x1 < qb.x2 + spacing && pb.x2 + spacing > qb.x1 && pb.y1 < qb.y2 + spacing && pb.y2 + spacing > qb.y1;
        const delta = full(i) + full(j) - old;
        if (collide || (delta > 0 && rnd() >= Math.exp(-delta / temp))) {
          Object.assign(p, before);
          Object.assign(q, qBefore);
        }
      }
    }
  };

  const general = movable.filter((i) => parts[i].kind !== 'hole' || !parts[i].placed);
  run(general);

  // ---- connectors with a front, and radio modules, go flush to the nearest edge, opening outward; then the rest is placed again round them
  const edgeParts = general.filter((i) => parts[i].placed && parts[i].front);
  if (edgeParts.length) {
    for (const i of general) if (!edgeParts.includes(i)) parts[i].placed = false;
    const wish = edgeParts.map((i) => ({ i, x: parts[i].x, y: parts[i].y }));
    /** Seat every connector at the free spot closest to where it wants to be, on any edge. False when one finds none. */
    const seat = (packed: boolean): boolean => {
      for (const { i } of wish) Object.assign(parts[i], { placed: false, onEdge: false });
      let all = true;
      for (const { i, x, y } of wish) {
        const p = parts[i];
        let best = Infinity, at = { x: 0, y: 0, rot: 0 };
        for (const edge of EDGES) {
          // Packed: start from the corner, so no edge is left with two gaps that are both too short.
          const along = packed ? -Infinity : edge === 'left' || edge === 'right' ? y : x;
          for (const spot of edgeSpots(project, p.c, edge, along, edgeMargin)) {
            if (clash(i, boxAt(p, spot.x, spot.y, spot.rot / 90))) continue;
            const far = Math.hypot(spot.x - x, spot.y - y);
            if (far < best) {
              best = far;
              at = spot;
            }
            break;
          }
        }
        if (best < Infinity) Object.assign(p, { x: at.x, y: at.y, k: at.rot / 90, placed: true, onEdge: true });
        else all = false;
      }
      return all;
    };
    if (!seat(false) && !seat(true)) seat(false);
    run(general.filter((i) => !parts[i].onEdge));
  }

  for (const i of movable) {
    const p = parts[i];
    if (p.placed) result.placed.push({ ref: p.c.ref, x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000, rot: p.k * 90 });
    else result.unplaced.push(p.c.ref);
  }
  for (let n = 0; n < netPads.length; n++) if (signal[n]) result.wireLength += signalCost(n);
  for (let i = 0; i < parts.length; i++) if (parts[i].placed) result.wireLength += tieCost(i) + powerCost(i) + shunCost(i);
  result.wireLength = Math.round(result.wireLength * 10) / 10;
  return result;
}

/**
 * True when a connector's opening points at the board instead of over its edge,
 * so nothing could be plugged in. Connectors with no recognisable front (a pin
 * header, a vertical socket) are never reported.
 */
export function opensOntoBoard(project: Project, c: BoardComponent): boolean {
  const fp = findFootprint(project, c.footprintId);
  const front = fp && atEdge(c, fp) ? frontOf(c, fp) : null;
  if (!fp || !front || !isOnBoard(project, c)) return false;
  // Just past the middle of the body's front face there should be no board left.
  const b = bodyBox({ ...c, side: 'top' }, fp);
  const reach = 2;
  const fx = front[0] > 0 ? b.x2 + reach : front[0] < 0 ? b.x1 - reach : (b.x1 + b.x2) / 2;
  const fy = front[1] > 0 ? b.y2 + reach : front[1] < 0 ? b.y1 - reach : (b.y1 + b.y2) / 2;
  const q = fpToWorld(c, fx, fy);
  return pointInPoly(q.x, q.y, outlineToPoly(project.board.outline, 0.05));
}

/** Write a placement into the project. Call inside `doc.update`. */
export function applyPlacement(draft: Project, placed: Placement[]): void {
  for (const m of placed) {
    const c = draft.board.components.find((k) => k.ref === m.ref);
    if (!c) continue;
    c.x = m.x;
    c.y = m.y;
    c.rot = m.rot;
  }
}

/**
 * A rectangular board size (mm) that should hold every part with room to route:
 * the courtyards fill about a third of it, at roughly 3:2.
 */
export function suggestBoardSize(project: Project, fill = 0.33): { width: number; height: number } {
  let area = 0, longest = 0;
  for (const c of project.board.components) {
    const fp = findFootprint(project, c.footprintId);
    if (!fp) continue;
    const b = courtyardBBox({ ...c, x: 0, y: 0, rot: 0 }, fp);
    area += (b.x2 - b.x1 + 0.4) * (b.y2 - b.y1 + 0.4);
    longest = Math.max(longest, b.x2 - b.x1, b.y2 - b.y1);
  }
  const total = Math.max(area / fill, 100);
  const height = Math.max(Math.ceil(Math.sqrt(total / 1.5)), Math.ceil(longest + 4));
  const width = Math.max(Math.ceil(total / height), Math.ceil(longest + 4));
  return { width, height };
}
