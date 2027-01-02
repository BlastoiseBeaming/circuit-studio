// Autorouter: finishes the connections that are still unrouted.
//
// It is a maze router on a regular grid. Every cell remembers which net may
// pass through it: cells closer to another net's copper than a track plus the
// clearance are closed to everyone but that net. Each missing connection is
// then searched with A*, moving in eight directions on a layer and changing
// layer through a via. A route is kept only if its finished segments pass the
// same clearance test the design rule check uses, so the router never adds a
// violation; a connection it cannot do cleanly is left for the user.
//
// Connections are laid one after another, so an early track can box in a later
// net. When that happens the router looks for the cheapest way through the
// tracks it laid itself, rips those up, routes the boxed-in connection at once,
// whatever its turn, and puts the ripped ones back in the queue.
//
// Pads too fine for the grid are left by an "escape": a short stub along the
// pad's own centre line, as wide as its neighbours allow, that joins the grid
// once it is clear of the row. Near such pads a track may also run at a reduced
// neck width, and it widens again where there is room.
//
// Switching regulators get some care of their own (see switcher.ts): the tracks
// that carry their current go first and wide, the switch node stays on one layer,
// the feedback track goes round both, and powerCopper.ts finishes the copper once
// the routing stands.
//
// Where a current is known for a net, the copper between the parts it goes through
// (heat.ts says which) is a trunk: it is laid before everything else, at the width
// the current asks for, on a layer whose copper carries it, with as many vias side
// by side as it takes, and narrower only as close to a pad as the pad keeps it cool.
// What is laid is then judged the way the rule check judges it (flow.ts), and a
// trunk that cannot be had so stays open and says why: copper that joins the parts
// but cannot carry the current looks finished and is not.
//
// It is meant for ordinary boards. Differential pairs and length matching are
// beyond it.
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { outlineToPoly, pointInPoly, pointPolyEdgeDist, polyArea, polyBBox } from '../core/geom';
import { type Prim, copperLayers, padHole, primBBox, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { analyzeConnectivity, copperItems, courtyardBBox, type CopperItem, type RatLine } from '../core/board';
import { boardHoles } from '../core/drc';
import { planeLayers, pointInFill, unfedFills, zoneFills } from '../core/zones';
import { currentParts, groundParts, idlePads, LEEWAY, sensing, thinTracks, trackWidthOf } from '../core/heat';
import { copperOf, neckAmps, RISE, trackAmps, viaAmps, widthForCurrent, widthOn } from '../core/ampacity';
import { pourGraph } from '../core/section';
import { carried, netCopper, type Place, withPourWidths } from '../core/flow';
import { keepoutAreas } from '../core/keepout';
import { findSwitchers, powerNets } from '../core/switcher';
import { findFootprint } from '../library';
import { trimLooseEnds } from './looseEnds';
import { carriesPower, finishPower, groundLack, groundVias, powerPads, POWER_WIDTH, regulatorGrounds, roomOn, type GroundWant } from './powerCopper';
import { isGroundNetName } from '../core/build';
import { moreVias } from './viaCount';

export interface AutorouteOptions {
  /** Grid pitch in mm. Smaller finds more routes and takes longer. */
  grid?: number;
  /**
   * How much work to put in, as the milliseconds it takes on an ordinary computer. It is counted in
   * steps of the search, not read off the clock, so that the same board comes out the same however
   * busy the computer is. The clock only steps in after three times as long (`timedOut` and `byClock`).
   */
  timeBudgetMs?: number;
  /** The moment the clock steps in, when it is to be another than three times the work allowed: a job with a deadline of its own gives it. */
  until?: number;
  /** Route only these nets. Default: every net with a missing connection. */
  nets?: string[];
  /**
   * Any whole number but 0 takes the connections in another order, from the first round on: the same board
   * then comes out differently, which is worth a try when connections stayed open. Without it, or with the
   * same one, the same board comes out the same.
   */
  seed?: number;
  /**
   * An inner layer that is poured all over is a plane, there to carry ground or a supply to every
   * part and to give the signals above and below it a return path, and it does that only while it
   * is whole. So no track of another net is laid on it; vias pass through and its own net drops
   * into it. `true` lets tracks onto such layers all the same, for a board that cannot be finished
   * on the outer layers alone.
   */
  usePlanes?: boolean;
  /** Look at this part of the board only (the router's own last pass over single connections). */
  window?: { x1: number; y1: number; x2: number; y2: number };
  /** Called with one line per decision the router takes, for finding out why a connection failed. */
  trace?: (line: string) => void;
  /** Called whenever a round does better than all before it. */
  onBetter?: (best: AutorouteResult) => void;
}

export interface AutorouteResult {
  tracks: Track[];
  vias: Via[];
  routed: number;
  /** What is still open. `why` is said where a way was there and was not taken: copper too thin for the net's current. */
  failed: { net: string; from: string; to: string; why?: string }[];
  /** Stopped before it had tried everything: the work allowed was used up, or the clock stepped in. */
  timedOut: boolean;
  /** It was the clock (or the person) that stopped it, so another run may come out differently. */
  byClock?: boolean;
  /** The work put in, in the milliseconds of `timeBudgetMs`. */
  work?: number;
  /** Ids of the tracks laid for the current of a switching regulator, while the copper is not finished yet. */
  power?: string[];
  /** Vias set for the ground pads of parts that carry a current, into the ground pour: they are among `vias`, and no connection was open for them. */
  groundVias?: number;
  /** Such ground pads that got fewer vias of their own than they were to have: there was no room beside them for more. */
  ungrounded?: string[];
  /** The same pads with how many vias each has and how many what comes back through it takes. */
  groundLack?: { label: string; have: number; count: number }[];
}

const BLOCKED = -1;
/** Via costs are in steps of a 0.25 mm grid: 14 means a via is worth a detour of 3.5 mm. */
const VIA_COST = 14;
/**
 * Cost of a via that drops straight into the net's own pour on the other side. Cheap, so a
 * ground pad gets its own via to the plane right beside it instead of a long track to the
 * next ground pad, which would also cut through whatever pour lies between them.
 */
const VIA_TO_POUR_COST = 3;
/** Extra cost of a via that would land on a surface-mount pad: solder wicks down the hole. */
const VIA_IN_PAD_COST = 40;
/**
 * Extra cost per cell of crossing another net's pour. Small on purpose: on a board that is
 * poured all over, a large value turns the bare gaps between pours into the cheapest way
 * through and the tracks crowd into them.
 */
const POUR_COST = 0.25;
/**
 * The same for a pour that covers only part of the board. Someone drew it there to carry a supply
 * current, so a track should cut it only when there is no reasonable way round.
 */
const SUPPLY_POUR_COST = 2;
const MAX_EXPANSIONS = 600_000;
/** A far end with no more free cells round it than this, and no way on from them, is shut in. */
const SHUT_IN = 4000;
/** Cost per cell of pushing through copper this run laid for another net, when looking for what to rip up. */
const RIP_COST = 25;
/** Routes that may be taken out again in one round, so nets cannot evict each other for ever. */
const MAX_RIPS = 250;
/** Times one connection may rip others up in a round. */
const RIPS_EACH = 6;
/** And how often a pin that measures may, for its way to the pad of its resistor: after that it is joined where its net is nearest. */
const SENSE_RIPS = 2;
/**
 * Added to the cost of a cell each time two nets fight over it. Contested ground gets dearer
 * for everyone, so the nets that have another way round take it and leave it to the one that
 * does not.
 */
const CONTEST_COST = 1;

/**
 * How far the queue is shuffled from the third round on, as a power of two: 2 moves a connection
 * as if it were up to twice as long or half as long. Measured on six arrangements of the RP2040
 * board with 25 s each: 2.2 connections left open on average without it, 1.0 with it.
 */
const JITTER = 2;
/** Most times the router starts over. */
const ROUNDS = 12;
/** Width of a track squeezed between fine-pitch pads; never below the minimum in the rules. */
const NECK_WIDTH = 0.15;
/** Extra cost per cell of running at the neck width, so that it is kept short. */
const NECK_COST = 0.6;
/** How far from a fine pad a track may be necked down, mm. */
const NECK_RANGE = 3;
/** A pad larger than this both ways, below a chip, is there for heat and ground. */
const BIG_PAD = 1.5;
/** A pad narrower than this is offered escapes. */
const FINE_PAD = 0.45;
/** Longest escape stub beyond the end of the pad, mm. */
const ESCAPE_REACH = 1.6;
/** Vias of a switch node cost this many times more: every one adds to what radiates, on both sides of the board. */
const SWITCH_VIA = 5;
/** Extra cost per 0.25 mm of running a feedback track within NOISE_REACH mm of a switch node or below its inductor. */
const NOISE_COST = 2, NOISE_REACH = 1;
/** A piece of track no longer than this, mm, may come out narrower than the grid said when it would not clear its neighbours otherwise. */
const SHORT = 1;
/** Most vias side by side where a trunk changes layer. */
const GROUP_MOST = 6;
/** Each further via of such a group costs this much of a via: the more it takes, the more a trunk had better stay on its layer. */
const GROUP_COST = 0.5;
/** Times a trunk is tried again, with what held the current back the time before taken out of its way. */
const TRUNK_TRIES = 3;
/** Judging what a route carries (flow.ts), in the milliseconds the work is counted in: measured with the rest. */
const FLOW_MS = 5;
/** A part that an ampere or more goes through gets vias of its own from its ground pads into the ground pour. */
const GROUND_FROM = 1;
/** Finding the place for such a via, per pad, in the same milliseconds. */
const DROP_MS = 20;
/** Times a round has what it laid judged by the rule check and lays again what that finds too thin; and what one such look costs. */
const AUDITS = 3, AUDIT_MS = 150;

/** Binary min-heap of cell indices keyed by a float priority. */
class Heap {
  private idx: number[] = [];
  private key: number[] = [];
  get size(): number {
    return this.idx.length;
  }
  push(i: number, k: number): void {
    const a = this.idx, b = this.key;
    let n = a.length;
    a.push(i);
    b.push(k);
    while (n > 0) {
      const p = (n - 1) >> 1;
      if (b[p] <= k) break;
      a[n] = a[p];
      b[n] = b[p];
      n = p;
    }
    a[n] = i;
    b[n] = k;
  }
  pop(): number {
    const a = this.idx, b = this.key;
    const top = a[0];
    const li = a.pop()!, lk = b.pop()!;
    const n = a.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && b[c + 1] < b[c]) c++;
        if (b[c] >= lk) break;
        a[i] = a[c];
        b[i] = b[c];
        i = c;
      }
      a[i] = li;
      b[i] = lk;
    }
    return top;
  }
}

/** The long axis of a pad: a unit vector along it, half its length, and its width across. */
function padAxis(p: Prim): { ux: number; uy: number; half: number; narrow: number } {
  const n = p.pts.length / 2;
  const edge = (i: number, j: number) => ({ x: p.pts[j * 2] - p.pts[i * 2], y: p.pts[j * 2 + 1] - p.pts[i * 2 + 1] });
  if (n < 2) return { ux: 1, uy: 0, half: p.r, narrow: 2 * p.r };
  const a = edge(0, 1), b = n >= 3 ? edge(1, 2) : { x: 0, y: 0 };
  const la = Math.hypot(a.x, a.y), lb = Math.hypot(b.x, b.y);
  const [v, long, short] = la >= lb ? [a, la, lb] : [b, lb, la];
  return { ux: v.x / (long || 1), uy: v.y / (long || 1), half: long / 2 + p.r, narrow: short + 2 * p.r };
}
/** A surface-mount pad too narrow to rely on the grid: tracks leave it through its escapes only. */
const isFine = (it: CopperItem): boolean => it.kind === 'pad' && it.layers.length === 1 && padAxis(it.prim).narrow < FINE_PAD;

/**
 * Where the other vias of a group of `n` stand, in steps of `p` cells from the first: every way of
 * laying the group out, the compact ones first.
 */
function groupShapes(n: number, p: number): [number, number][][] {
  if (n <= 1) return [[]];
  if (n === 2) return [[[p, 0]], [[-p, 0]], [[0, p]], [[0, -p]]];
  const out: [number, number][][] = [];
  if (n === 3) out.push([[-p, 0], [p, 0]], [[0, -p], [0, p]]);
  for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
    const block: [number, number][] = [[sx * p, 0], [0, sy * p], [sx * p, sy * p]];
    if (n === 3) out.push(block.slice(0, 2));
    else if (n === 4) out.push(block);
    else out.push([...block, [2 * sx * p, 0], [2 * sx * p, sy * p]].slice(0, n - 1) as [number, number][], [...block, [0, 2 * sy * p], [sx * p, 2 * sy * p]].slice(0, n - 1) as [number, number][]);
  }
  return out;
}

const DIRS: [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * Route what is missing. Connections are laid one after another, so the order
 * matters even with rip-up. The router therefore starts over several times: the
 * nets that failed most often so far go first, and from the third round on the
 * grid is twice as fine. It keeps the round that leaves the fewest connections
 * open, and stops as soon as one leaves none.
 */
export function autoroute(project: Project, opts: AutorouteOptions = {}): AutorouteResult {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 10_000;
  const until = opts.until ?? started + Math.max(budget * CLOCK, budget + CLOCK_LEAST);
  const grid = opts.grid ?? 0.25;
  const better = (a: AutorouteResult, b: AutorouteResult) =>
    a.failed.length < b.failed.length || (a.failed.length === b.failed.length && a.vias.length + a.tracks.length < b.vias.length + b.tracks.length);
  const failures = new Map<string, number>();
  let best: AutorouteResult | null = null;
  let slowest = 0, spent = 0, byClock = false;
  for (let round = 0; round < ROUNDS; round++) {
    const next = routeOnce(project, { ...opts, grid: round < 2 ? grid : grid / 2, timeBudgetMs: Math.max(200, budget - spent), until }, failures, round);
    spent += next.work ?? 0;
    slowest = Math.max(slowest, next.work ?? 0);
    byClock ||= !!next.byClock;
    opts.trace?.(`round ${round + 1}: ${next.failed.length} open${next.timedOut ? ' (out of time)' : ''}`);
    opts.trace?.(`work: ${Math.round(next.work ?? 0)} for that round, ${Math.round(spent)} of ${Math.round(budget)} so far`);
    if (!best || better(next, best)) {
      best = next;
      opts.onBetter?.(finish(project, best, opts));
    }
    if (!best.failed.length || byClock) break;
    // A round that found no way for anything finds none in another order either: only the finer grid is worth a try.
    if (!next.routed) {
      if (round >= 2) break;
      round = 1;
    }
    // A round that would be cut short is not worth starting.
    if (budget - spent < Math.max(slowest * (round === 1 ? FINER : 1), budget * 0.2)) break;
    for (const net of new Set(next.failed.map((f) => f.net))) failures.set(net, (failures.get(net) ?? 0) + 1);
  }
  if (best!.failed.length && !opts.window && !byClock) {
    best = closeUp(project, best!, opts, failures, budget * FINE_SHARE, until + budget * FINE_SHARE);
    spent += best.work ?? 0;
    byClock = !!best.byClock;
  }
  return finish(project, { ...best!, work: spent, byClock: byClock || undefined }, opts);
}

/**
 * What the work is counted in: a step of the search, a connection taken up (which has every cell
 * of the grid gone over a few times), in milliseconds as measured on one computer in 2026. Only
 * roughly right, and it need not be more: it decides when to stop, the same way every time.
 */
const STEP_MS = 1.2e-3, TRY_MS = 5, ITEM_MS = 4e-3, CELL_MS = 5.75e-6;
/** Setting a round up: every cell of the grid is looked at, and all the copper there is marked on it. */
const SETUP_MS = 2.2e-3;
/**
 * A round on the grid twice as fine takes about this many times the work of one before: between 2 and 3.5
 * times on the large board it was measured on. With less than this left it is not started.
 */
const FINER = 2.5;
/**
 * The clock steps in when a run takes this many times the work it was allowed, and never before so many
 * ms over. Generous, because the count leaves out what filling pours again costs: a board with planes
 * was measured at 1.6 times its allowance.
 */
const CLOCK = 3, CLOCK_LEAST = 5000;

/** The last pass over what is still open: its grid in mm, how far round a connection it looks, and the largest grid it takes on. */
const FINE_GRID = 0.05, FINE_MARGIN = 3, FINE_CELLS = 3_000_000;
/** It may put in this much of the work allowed, on top of it. */
const FINE_SHARE = 0.25;
/** Connections it tries at most. */
const FINE_TRIES = 60;

/**
 * What the rounds left open is tried once more, one connection at a time, shortest first, on a
 * grid five times as fine that covers only the ground round that connection. The rounds stall on
 * the last hop to a small pin: its neighbours' tracks and vias leave a pocket in which a via or
 * a track fits only between the points of the ordinary grid. Nothing laid before is moved.
 */
function closeUp(project: Project, best: AutorouteResult, opts: AutorouteOptions, failures: ReadonlyMap<string, number>, budget: number, until: number): AutorouteResult {
  const L = copperLayers(project.board.copperLayers).length;
  const withAll = (r: AutorouteResult): Project => ({ ...project, board: { ...project.board, tracks: [...project.board.tracks, ...r.tracks], vias: [...project.board.vias, ...r.vias] } });
  const mine = (r: RatLine): boolean => !opts.nets || opts.nets.includes(r.net);
  const key = (r: RatLine): string => `${r.net}|${r.x1.toFixed(3)},${r.y1.toFixed(3)}|${r.x2.toFixed(3)},${r.y2.toFixed(3)}`;
  const tried = new Set<string>();
  /** The reason an open connection was given: by the pass over its net if there was one since, else as it stood. */
  const whyOf = (q: { net: string; from: string; to: string }, lists: AutorouteResult['failed'][]): { why?: string } => {
    for (const list of lists) {
      const f = list.find((k) => k.net === q.net && k.from === q.from && k.to === q.to && k.why);
      if (f) return { why: f.why };
    }
    return {};
  };
  let out = best;
  let board = withAll(out);
  let open = analyzeConnectivity(board).ratsnest.filter(mine);
  let spent = 0, byClock = false;
  for (let n = 0; n < FINE_TRIES && open.length && spent < budget && !byClock; n++) {
    const r = open.filter((q) => !tried.has(key(q))).sort((a, b) => Math.hypot(a.x2 - a.x1, a.y2 - a.y1) - Math.hypot(b.x2 - b.x1, b.y2 - b.y1))[0];
    if (!r) break;
    tried.add(key(r));
    const window = { x1: Math.min(r.x1, r.x2) - FINE_MARGIN, y1: Math.min(r.y1, r.y2) - FINE_MARGIN, x2: Math.max(r.x1, r.x2) + FINE_MARGIN, y2: Math.max(r.y1, r.y2) + FINE_MARGIN };
    const cells = (g: number): number => ((window.x2 - window.x1) / g) * ((window.y2 - window.y1) / g) * L;
    const g = [FINE_GRID, FINE_GRID * 2].find((v) => cells(v) <= FINE_CELLS);
    if (!g) continue;
    const fine = routeOnce(board, { ...opts, grid: g, window, nets: [r.net], timeBudgetMs: budget - spent, until, onBetter: undefined }, failures, ROUNDS);
    spent += fine.work ?? 0;
    byClock = !!fine.byClock;
    if (!fine.tracks.length && !fine.vias.length) {
      opts.trace?.(`fine pass: ${r.net} ${r.from} > ${r.to}: no way either`);
      // It may have found that a way there is cannot carry the net's current: that is said then.
      out = { ...out, failed: out.failed.map((f) => (f.net === r.net ? { net: f.net, from: f.from, to: f.to, ...whyOf(f, [fine.failed, [f]]) } : f)) };
      continue;
    }
    out = { ...out, tracks: [...out.tracks, ...fine.tracks], vias: [...out.vias, ...fine.vias], routed: out.routed + fine.routed, ...(out.power || fine.power ? { power: [...(out.power ?? []), ...(fine.power ?? [])] } : {}) };
    board = withAll(out);
    open = analyzeConnectivity(board).ratsnest.filter(mine);
    const before = out.failed;
    out.failed = open.map((q) => ({ net: q.net, from: q.from, to: q.to, ...whyOf(q, q.net === r.net ? [fine.failed, before] : [before]) }));
    opts.trace?.(`fine pass: ${r.net} ${r.from} > ${r.to}: routed, ${open.length} open`);
    opts.onBetter?.(finish(project, out, opts));
  }
  return { ...out, work: spent, byClock };
}

/**
 * The parts each known current goes through. That follows from the schematic and the parts on the board, not
 * from the copper, and the last pass asks again for every single connection: so it is kept by the parts.
 */
const carried0 = new WeakMap<object, { from: unknown[]; parts: ReturnType<typeof currentParts> }>();
function carryingOn(project: Project): ReturnType<typeof currentParts> {
  const from = [project.sheets, project.symbols, project.footprints, project.board.rules];
  const known = carried0.get(project.board.components);
  if (known && known.from.every((v, i) => v === from[i])) return known.parts;
  const parts = currentParts(project);
  carried0.set(project.board.components, { from, parts });
  return parts;
}

const finish = (project: Project, r: AutorouteResult, opts: AutorouteOptions): AutorouteResult => {
  const trimmed = trimLooseEnds(project, r), powered = finishPower(project, trimmed, opts.nets);
  // The vias a regulator's power parts get here are ground vias like the others, and are counted with them.
  const more = powered.vias.length - trimmed.vias.length;
  return moreVias(project, more > 0 ? { ...powered, groundVias: (powered.groundVias ?? 0) + more } : powered);
};

/**
 * How much work the router is given for a board, ms: fifty seconds, and a good quarter of a second
 * more for every connection there is to make, so that a large board gets all of them tried at least
 * once (what a round that is cut short leaves open is a matter of how far it got). On the board of
 * 447 connections it was fitted to, that is enough for two rounds and a third on the finer grid.
 */
export const routeBudget = (project: Project): number => Math.min(200_000, 50_000 + 260 * analyzeConnectivity(project).ratsnest.length);

/** Rules that give the router room between the pads of a 0.4 mm pitch chip; within the standard process of the usual makers. */
export const FINE_PITCH_RULES = { clearance: 0.15, trackWidth: 0.2 };

/** Parts with pads at 0.4 mm pitch or less, when the rules are too coarse to route them well. */
export function tooFineForRules(project: Project): string[] {
  const { clearance, trackWidth } = project.board.rules;
  if (clearance <= FINE_PITCH_RULES.clearance + 1e-9 && trackWidth <= FINE_PITCH_RULES.trackWidth + 1e-9) return [];
  const verdict = new Map<string, boolean>();
  const fine = (footprintId: string): boolean => {
    let v = verdict.get(footprintId);
    if (v === undefined) {
      const pads = (findFootprint(project, footprintId)?.pads ?? []).filter((p) => p.type === 'smd' && Math.min(p.w, p.h) < 0.3);
      v = pads.some((p, i) => pads.some((q, j) => j > i && p.number !== q.number && Math.hypot(p.x - q.x, p.y - q.y) < 0.42));
      verdict.set(footprintId, v);
    }
    return v;
  };
  return project.board.components.filter((c) => fine(c.footprintId)).map((c) => c.ref);
}

function routeOnce(project: Project, opts: AutorouteOptions, failures: ReadonlyMap<string, number>, round: number): AutorouteResult {
  const budget = opts.timeBudgetMs ?? 10_000;
  const until = opts.until ?? Date.now() + Math.max(budget * CLOCK, budget + CLOCK_LEAST);
  let effort = 0;
  const board = project.board;
  const rules = board.rules;
  const layers = copperLayers(board.copperLayers);
  const L = layers.length;
  const g = opts.grid ?? 0.25;
  const result: AutorouteResult = { tracks: [], vias: [], routed: 0, failed: [], timedOut: false };

  const outline = outlineToPoly(board.outline, 0.02);
  if (outline.length < 6) return result;
  const cutouts = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => outlineToPoly(c, 0.02));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < outline.length; i += 2) {
    x0 = Math.min(x0, outline[i]);
    x1 = Math.max(x1, outline[i]);
    y0 = Math.min(y0, outline[i + 1]);
    y1 = Math.max(y1, outline[i + 1]);
  }
  if (opts.window) {
    x0 = Math.max(x0, opts.window.x1);
    y0 = Math.max(y0, opts.window.y1);
    x1 = Math.min(x1, opts.window.x2);
    y1 = Math.min(y1, opts.window.y2);
  }
  // Grid lines sit on multiples of the pitch so tracks land on round coordinates.
  x0 = Math.floor(x0 / g) * g;
  y0 = Math.floor(y0 / g) * g;
  const W = Math.round((x1 - x0) / g) + 1;
  const H = Math.round((y1 - y0) / g) + 1;
  if (W < 2 || H < 2 || W * H * L > 6_000_000) return result;
  const cx = (i: number) => x0 + i * g;
  const cy = (j: number) => y0 + j * g;
  const plane = W * H;
  const boardSize = Math.abs(polyArea(outline));
  effort += SETUP_MS * plane * L;

  // The nets of a switching regulator are sized below, by what each track of them does.
  const widthOf = (net: string) => (heavyNets.has(net) ? rules.netWidths?.[net] ?? rules.trackWidth : trackWidthOf(rules, net));
  const switchers = findSwitchers(project);
  const switchNets = new Set(switchers.flatMap((s) => s.switchNets));
  const heavyNets = new Set(switchers.flatMap(powerNets));
  // Nets whose current goes through two parts or more for certain: how much it is, and the pads it goes by.
  // Where it is one such part and one chip, the chip is where the current goes, as the rule check has it.
  /** A part a net's current goes through: how much of it, and by how many pads, which share it. */
  interface Carrier { ref: string; amps: number; pads: number }
  const trunks = new Map<string, { amps: number; pads: Map<string, Carrier> }>();
  const carrying = carryingOn(project);
  for (const c of carrying) {
    const certain = c.parts.filter((q) => q.sure), sure = certain.length === 1 && c.parts.length === 2 ? c.parts : certain;
    if (sure.length < 2) continue;
    const pads = new Map<string, Carrier>();
    for (const q of sure) {
      const part: Carrier = { ref: q.ref, amps: q.amps, pads: q.pins.length };
      for (const n of q.pins) pads.set(`${q.ref}.${n}`, part);
    }
    trunks.set(c.net, { amps: c.amps, pads });
  }
  const isTerminal = (net: string, label: string): boolean => !!trunks.get(net)?.pads.has(label);
  /** Pads that carry none of their net's current for certain, as `net|label`. */
  const idle = idlePads(project);
  /**
   * The pins that measure a current across a resistor, as `net|label`, each with the pad of the resistor its copper
   * belongs at: joined to the net anywhere else, it measures the copper between along with the resistor.
   */
  const measured = sensing(project, copperItems(project));
  const senseAt = new Map(measured.points.map((q): [string, string] => [`${q.net}|${q.pin}`, q.pad]));
  const senseNets = new Set([...senseAt.keys()].map((k) => k.slice(0, k.lastIndexOf('|'))));
  /**
   * A trunk goes before the signals where it needs more room than one of them: more than one via, or more
   * than twice the ordinary width. A lighter one (an ampere on a small board) is laid by the same rules but
   * takes its turn by its length: put first, it stands in the way of the fine pins beside its own.
   */
  const heavy = (amps: number): boolean => amps > viaAmps(rules.viaDrill) || widthForCurrent(amps, RISE, cu.outer) > 2 * rules.trackWidth;
  const early = (net: string): boolean => heavy(trunks.get(net)?.amps ?? 0);
  const ofRegulator = powerPads(project, switchers);
  // (A pin that measures across a resistor on a regulator's net is no part of its power copper, whatever its size.)
  const isPowerPad = (net: string, label: string): boolean => !senseAt.has(`${net}|${label}`) && (ofRegulator(net, label) || (isTerminal(net, label) && early(net)));
  const isPower = carriesPower(isPowerPad);
  const powerWidth = Math.max(rules.trackWidth, POWER_WIDTH);
  /** The width of the copper a net's current goes through: what its current asks for, and a regulator's at least its own. A width set by the person always holds. */
  const trunkWidth = (net: string): number => rules.netWidths?.[net] ?? Math.max(heavyNets.has(net) ? powerWidth : 0, trackWidthOf(rules, net));
  /** Connections between parts that carry a current, the most critical ones of a regulator first; 0 for all others. */
  const rankOf = (r: RatLine): number => {
    if (!isPower(r)) return 0;
    return switchNets.has(r.net) ? 3 : switchers.some((s) => s.hot.some((h) => h.net === r.net)) ? 2 : 1;
  };
  /** Where feedback tracks had better not run: the inductors, seen from above. */
  const coils = switchers.flatMap((s) => {
    const c = board.components.find((k) => k.ref === s.inductor);
    return c ? [courtyardBBox(c, findFootprint(project, c.footprintId))] : [];
  });
  const feedbackNets = new Set(switchers.flatMap((s) => (s.feedback ? [s.feedback.net] : [])));
  const netNames = new Set<string>();
  for (const c of board.components) for (const n of Object.values(c.padNets)) if (n) netNames.add(n);
  // One obstacle map per track width in use. A wide supply track needs more room than a
  // signal track, and if every net were held to the widest one no signal could leave a
  // fine-pitch pad once a single net has been given a wide track.
  const viaScale = 0.25 / g;
  const neck = Math.max(rules.minTrackWidth, NECK_WIDTH);
  const inUse = new Set([neck, rules.trackWidth, ...[...netNames].map(widthOf), ...(switchers.length ? [powerWidth] : []), ...[...netNames].filter((n) => heavyNets.has(n) || trunks.has(n)).map(trunkWidth)]);
  // A trunk narrows towards a small pad step by step, through the widths there are maps for. Where
  // nothing lies between a wide one and the thin ones, a step is put in.
  for (const net of trunks.keys()) {
    const w = trunkWidth(net);
    if (![...inUse].some((v) => v > w / 4 && v < w / 1.5)) inUse.add(Math.max(neck, Math.round(w / 2 / 0.05) * 0.05));
  }
  const widths = [...inUse].sort((a, b) => a - b);
  const cu = copperOf(rules);
  const netId = new Map<string, number>([...netNames].map((n, i) => [n, i + 1]));
  const idOf = (net: string) => netId.get(net) ?? BLOCKED;
  /** Per layer: the net of the plane that layer is, or 0 for a layer that tracks may use. */
  const planes = opts.usePlanes ? new Map<CopperLayer, string>() : planeLayers(board);
  const planeOf = layers.map((name) => (planes.has(name) ? idOf(planes.get(name)!) : 0));

  // owners[width][layer][cell]: 0 free, BLOCKED, or the one net allowed through with a track of that width.
  const owners = new Map<number, Int32Array>(widths.map((w) => [w, new Int32Array(plane * L)]));
  // viaOwner[cell]: the same, for the larger footprint of a via through every layer.
  const viaOwner = new Int32Array(plane);
  // holeNear[cell]: 1 where the hole of a new via would come too close to one already there, be it
  // of the same net. The router's own vias are marked 2 so that they can be taken off again.
  const holeNear = new Uint8Array(plane);
  const keepHoleGap = (hole: Prim, as: 1 | 2) => {
    const reach = rules.minHoleGap + rules.viaDrill / 2;
    const b = primBBox(hole);
    const i0 = Math.max(0, Math.ceil((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.floor((b.x2 + reach - x0) / g));
    const j0 = Math.max(0, Math.ceil((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.floor((b.y2 + reach - y0) / g));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const at = j * W + i;
        if (holeNear[at] === 0 && primPointGap(hole, cx(i), cy(j)) < reach - 5e-4) holeNear[at] = as;
      }
    }
  };
  const claim = (arr: Int32Array, at: number, id: number) => {
    const cur = arr[at];
    if (cur === 0) arr[at] = id;
    else if (cur !== id) arr[at] = BLOCKED;
  };
  /** Close the cells within `reach` of a shape to everyone but `id`. */
  const mark = (prim: Prim, id: number, layerIdx: number[], reach: number, arr: Int32Array, perLayer: boolean) => {
    const b = primBBox(prim);
    const i0 = Math.max(0, Math.floor((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 + reach - x0) / g));
    const j0 = Math.max(0, Math.floor((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 + reach - y0) / g));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (primPointGap(prim, cx(i), cy(j)) > reach) continue;
        if (perLayer) for (const l of layerIdx) claim(arr, l * plane + j * W + i, id);
        else claim(arr, j * W + i, id);
      }
    }
  };
  const viaReach = rules.clearance + rules.viaDia / 2;
  const allLayers = layers.map((_, i) => i);
  const addObstacle = (prim: Prim, net: string, itemLayers: CopperLayer[]) => {
    const id = idOf(net);
    const li = itemLayers.map((l) => layers.indexOf(l)).filter((l) => l >= 0);
    for (const [w, owner] of owners) mark(prim, id, li, rules.clearance + w / 2, owner, true);
    mark(prim, id, allLayers, viaReach, viaOwner, false);
  };

  // Board edge, cutouts and unplated holes are closed to everyone.
  const viaEdgeReach = rules.edgeClearance + rules.viaDia / 2;
  // So are the areas without copper, up to their very edge.
  const bare = keepoutAreas(project).map((a) => a.pts);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = cx(i), y = cy(j);
      let d = pointInPoly(x, y, outline) ? pointPolyEdgeDist(x, y, outline) : -1;
      for (const c of cutouts) d = pointInPoly(x, y, c) ? -1 : Math.min(d, pointPolyEdgeDist(x, y, c));
      const at = j * W + i;
      for (const [w, owner] of owners) if (d < rules.edgeClearance + w / 2) for (let l = 0; l < L; l++) owner[l * plane + at] = BLOCKED;
      if (d < viaEdgeReach) viaOwner[at] = BLOCKED;
      for (const a of bare) {
        const off = pointInPoly(x, y, a) ? 0 : pointPolyEdgeDist(x, y, a);
        for (const [w, owner] of owners) if (off < w / 2) for (let l = 0; l < L; l++) owner[l * plane + at] = BLOCKED;
        if (off < rules.viaDia / 2) viaOwner[at] = BLOCKED;
      }
    }
  }
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    for (const pad of fp?.pads ?? []) {
      if (pad.type !== 'npth') continue;
      const h = padHole(c, pad);
      if (!h) continue;
      for (const [w, owner] of owners) mark(h, BLOCKED, allLayers, rules.edgeClearance + w / 2, owner, true);
      mark(h, BLOCKED, allLayers, rules.edgeClearance + rules.viaDia / 2, viaOwner, false);
    }
  }

  for (const h of boardHoles(project)) keepHoleGap(h.prim, 1);

  // Pours are refilled after every route. Relief spokes make no difference to what is connected
  // and take time to work out, so the working copy has solid ones.
  let work: Project = { ...project, board: { ...board, zones: board.zones.map((z) => ({ ...z, relief: 'none' as const })) } };
  let items: CopperItem[] = copperItems(work);
  for (const it of items) addObstacle(it.prim, it.net, it.layers);
  // What is joined to what is worked out net by net and kept until that net gets new copper. Done
  // for the whole board before every connection it took half the time of a large board.
  let itemsOf = new Map<string, CopperItem[]>();
  const regroup = (): void => {
    itemsOf = new Map();
    for (const it of items) {
      if (!it.net) continue;
      const l = itemsOf.get(it.net);
      if (l) l.push(it);
      else itemsOf.set(it.net, [it]);
    }
  };
  regroup();
  /** The nets in the order their first pad comes, which is the order their connections are listed in. */
  const netOrder = [...itemsOf.keys()];
  const unpouredBoard: Project = { ...work, board: { ...work.board, zones: [] } };
  /** Per net: joined by tracks and vias alone; the same among the power pads of a regulator only; and with the pours. */
  const plain = new Map<string, ReturnType<typeof analyzeConnectivity>>(), trunkWays = new Map<string, ReturnType<typeof analyzeConnectivity>>(), filled = new Map<string, ReturnType<typeof analyzeConnectivity>>();
  const plainOf = (net: string) => plain.get(net) ?? plain.set(net, analyzeConnectivity(unpouredBoard, itemsOf.get(net) ?? [])).get(net)!;
  const trunkOf = (net: string) => trunkWays.get(net) ?? trunkWays.set(net, analyzeConnectivity(unpouredBoard, (itemsOf.get(net) ?? []).filter((it) => it.kind !== 'pad' || isPowerPad(it.net, it.label)))).get(net)!;
  const filledOf = (net: string) => filled.get(net) ?? filled.set(net, analyzeConnectivity(work, itemsOf.get(net) ?? [])).get(net)!;
  /** The same with the pours, among the parts a net's current goes through only: how they stand to the pour of their net. */
  const drops = new Map<string, ReturnType<typeof analyzeConnectivity>>();
  const dropOf = (net: string) => drops.get(net) ?? drops.set(net, analyzeConnectivity(work, (itemsOf.get(net) ?? []).filter((it) => it.kind !== 'pad' || isPowerPad(it.net, it.label)))).get(net)!;
  /**
   * Per net with a trunk: the copper its current can reach from a part it goes through, or from its pour,
   * without a place on the way that is too thin for it. A trunk starts and ends on such copper only: a
   * thin track that hangs on a pad is joined to it and is still no way for the current.
   */
  const grades = new Map<string, Set<string>>();
  const gradeOf = (net: string, amps: number): Set<string> => {
    const name = `${net}|${amps.toFixed(3)}`;
    const known = grades.get(name);
    if (known) return known;
    effort += FLOW_MS;
    const g = netCopper(poured.has(net) ? work : unpouredBoard, net, itemsOf.get(net) ?? []);
    const seen = new Uint8Array(g.places.length), todo: number[] = [];
    g.places.forEach((pl, i) => {
      if (pl.item ? pl.item.kind === 'pad' && isTerminal(net, pl.item.label) : true) {
        seen[i] = 1;
        todo.push(i);
      }
    });
    while (todo.length) {
      for (const k of g.places[todo.pop()!].next) {
        if (seen[k] || g.places[k].amps * LEEWAY < amps) continue;
        seen[k] = 1;
        todo.push(k);
      }
    }
    const out = new Set<string>();
    g.places.forEach((pl, i) => {
      if (seen[i] && pl.item) out.add(pl.item.key);
    });
    grades.set(name, out);
    return out;
  };
  /** New copper of one net, or of any when none is named: what was known about it no longer holds. Pours change with any copper. */
  const moved = (net?: string): void => {
    regroup();
    filled.clear();
    drops.clear();
    if (net === undefined) {
      plain.clear();
      trunkWays.clear();
      grades.clear();
    } else {
      plain.delete(net);
      trunkWays.delete(net);
      for (const name of grades.keys()) if (name.startsWith(`${net}|`)) grades.delete(name);
    }
  };
  // Everything marked so far was on the board before the router started and stays put.
  // What the router adds goes on top, and can be taken off again by starting from this copy.
  const fixedOwners = new Map<number, Int32Array>([...owners].map(([w, o]) => [w, o.slice()]));
  const fixedViaOwner = viaOwner.slice();
  interface Route {
    key: string; net: string; heavy: boolean; tracks: Track[]; vias: Via[];
    /** Where this is the way of a pin that measures to the pad of its resistor: the pin and what hung on it by then (pads by their keys, copper by its ids). */
    sense?: string[];
  }
  let routes: Route[] = [];
  let rips = 0;
  const ripsBy = new Map<string, number>();
  const contested = new Float32Array(plane * L);
  /** Power connections for which there was no room at the full width. */
  const slim = new Set<string>();
  /** Pins that measure for which there was no way of their own to the pad of their resistor: they join their net where it is nearest. */
  const tapped = new Set<string>();
  /** Connections among the parts a current goes through that turned out to be a pin's that measures: they wait for the turn of all the pads. */
  const later = new Set<string>();
  /** Nets that had routes ripped up for them: they go to the front of the queue. */
  const urgent = new Set<string>();
  const relay = () => {
    for (const [w, o] of owners) o.set(fixedOwners.get(w)!);
    viaOwner.set(fixedViaOwner);
    for (let c = 0; c < plane; c++) if (holeNear[c] === 2) holeNear[c] = 0;
    for (const rt of routes) {
      for (const t of rt.tracks) addObstacle(trackPrim(t), t.net, [t.layer]);
      for (const v of rt.vias) {
        addObstacle(viaPrim(v), v.net, layers);
        keepHoleGap({ pts: [v.x, v.y], r: v.drill / 2 }, 2);
      }
    }
    work = { ...work, board: { ...work.board, tracks: [...board.tracks, ...routes.flatMap((rt) => rt.tracks)], vias: [...board.vias, ...routes.flatMap((rt) => rt.vias)] } };
    items = copperItems(work);
    moved();
  };
  /**
   * Take routes out again. Only the ground round their copper is put back to what stands fixed
   * and then given what the remaining routes have there: marking is the same however often it
   * is done, so a piece of track that only reaches into that ground can be marked whole. (All
   * routes used to be marked afresh, which on a large board took longer than the searching.)
   */
  const unlay = (victims: Route[]) => {
    const far = Math.max(rules.clearance + widths[widths.length - 1] / 2, viaReach, rules.minHoleGap + rules.viaDrill / 2) + g;
    const boxes = victims.flatMap((rt) => [...rt.tracks.map((t) => primBBox(trackPrim(t))), ...rt.vias.map((v) => primBBox(viaPrim(v)))]).map((b) => ({ x1: b.x1 - far, y1: b.y1 - far, x2: b.x2 + far, y2: b.y2 + far }));
    for (const b of boxes) {
      const i0 = Math.max(0, Math.floor((b.x1 - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 - x0) / g));
      const j0 = Math.max(0, Math.floor((b.y1 - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 - y0) / g));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const c = j * W + i;
          viaOwner[c] = fixedViaOwner[c];
          if (holeNear[c] === 2) holeNear[c] = 0;
        }
        for (const [w, o] of owners) {
          const fixed = fixedOwners.get(w)!;
          for (let l = 0; l < L; l++) {
            const from = l * plane + j * W;
            o.set(fixed.subarray(from + i0, from + i1 + 1), from + i0);
          }
        }
      }
    }
    const near = (b: { x1: number; y1: number; x2: number; y2: number }): boolean => boxes.some((k) => b.x1 - far <= k.x2 && b.x2 + far >= k.x1 && b.y1 - far <= k.y2 && b.y2 + far >= k.y1);
    for (const rt of routes) {
      for (const t of rt.tracks) {
        const tp = trackPrim(t);
        if (near(primBBox(tp))) addObstacle(tp, t.net, [t.layer]);
      }
      for (const v of rt.vias) {
        const vp = viaPrim(v);
        if (!near(primBBox(vp))) continue;
        addObstacle(vp, v.net, layers);
        keepHoleGap({ pts: [v.x, v.y], r: v.drill / 2 }, 2);
      }
    }
    work = { ...work, board: { ...work.board, tracks: [...board.tracks, ...routes.flatMap((rt) => rt.tracks)], vias: [...board.vias, ...routes.flatMap((rt) => rt.vias)] } };
    items = copperItems(work);
    moved();
  };
  // Cells where a via would overlap a surface-mount pad (a pad on one layer only).
  const onSmdPad = new Uint8Array(plane);
  for (const it of items) {
    if (it.kind !== 'pad' || it.layers.length !== 1) continue;
    const reach = rules.viaDia / 2;
    const b = primBBox(it.prim);
    const i0 = Math.max(0, Math.floor((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 + reach - x0) / g));
    const j0 = Math.max(0, Math.floor((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 + reach - y0) / g));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (primPointGap(it.prim, cx(i), cy(j)) < reach) onSmdPad[j * W + i] = 1;
  }

  // Where the pours are: per cell the pour's net and which island of fill it is. Pours refill
  // themselves around new copper, so they are not obstacles; a pour of the net being routed is
  // copper to start from or arrive at, and other nets' pours are merely better left whole.
  // A new track can cut an island in two, so this is sampled again after every route: an old
  // picture would call a pad joined to copper that is by then on the far side of a track.
  //
  // A pour on a layer where nothing of its net is yet has no copper: the fill leaves out what
  // nothing feeds. Such a piece is still where copper will be the moment a via of the net lands
  // in it, so it is sampled too (`unfed`), where copper of its net lies over it on another layer:
  // parts on top and their ground poured on the bottom meet there, each by a via of its own.
  const zoneNet = new Int32Array(plane * L);
  const zoneIsland = new Int32Array(plane * L);
  const unfed = new Uint8Array(plane * L);
  const toll = new Float32Array(plane * L);
  const tollOf = board.zones.map((z) => (Math.abs(polyArea(z.pts)) < 0.6 * boardSize ? SUPPLY_POUR_COST : POUR_COST));
  /** Per pour with something to it: its copper, and after it the pieces nothing feeds yet, each with the pads of its net that lie over it. */
  let zones: { z: Project['board']['zones'][number]; zi: number; l: number; fill: number[][][]; dry: { region: number[][]; over: CopperItem[] }[] }[] = [];
  const samplePours = (p: Project) => {
    const fills = zoneFills(p), waiting = unfedFills(p);
    zoneNet.fill(0);
    zoneIsland.fill(0);
    unfed.fill(0);
    zones = board.zones
      .map((z, zi) => {
        // Only pads can lie over such a piece and not be in it: a via or a pin with a hole would feed it.
        const pads = waiting.has(z.id) ? (itemsOf.get(z.net) ?? []).filter((it) => it.kind === 'pad') : [];
        const dry = (waiting.get(z.id) ?? []).map((region) => {
          const b = polyBBox(region[0]);
          return { region, over: pads.filter((it) => it.x >= b.x1 && it.x <= b.x2 && it.y >= b.y1 && it.y <= b.y2 && pointInFill([region], it.x, it.y) >= 0) };
        });
        return { z, zi, l: layers.indexOf(z.layer), fill: fills.get(z.id) ?? [], dry: dry.filter((q) => q.over.length) };
      })
      .filter((q) => q.l >= 0 && q.fill.length + q.dry.length > 0);
    const xs: number[] = [];
    for (const { z, zi, l, fill, dry } of zones) {
      const zid = idOf(z.net);
      [...fill, ...dry.map((q) => q.region)].forEach((region, ri) => {
        let by0 = Infinity, by1 = -Infinity;
        for (let k = 1; k < region[0].length; k += 2) {
          by0 = Math.min(by0, region[0][k]);
          by1 = Math.max(by1, region[0][k]);
        }
        const j0 = Math.max(0, Math.ceil((by0 - y0) / g)), j1 = Math.min(H - 1, Math.floor((by1 - y0) / g));
        // Scan line by line: the crossings of all rings (outer and holes) pair up into copper spans.
        for (let j = j0; j <= j1; j++) {
          const y = cy(j);
          xs.length = 0;
          for (const ring of region) {
            for (let k = 0, n = ring.length; k < n; k += 2) {
              const ay = ring[k + 1], by = ring[(k + 3) % n];
              if (ay > y !== by > y) xs.push(ring[k] + ((y - ay) * (ring[(k + 2) % n] - ring[k])) / (by - ay));
            }
          }
          xs.sort((p, q) => p - q);
          for (let q = 0; q + 1 < xs.length; q += 2) {
            const i0 = Math.max(0, Math.ceil((xs[q] - x0) / g - 1e-9)), i1 = Math.min(W - 1, Math.floor((xs[q + 1] - x0) / g + 1e-9));
            for (let i = i0; i <= i1; i++) {
              const at = l * plane + j * W + i;
              zoneNet[at] = zid;
              toll[at] = tollOf[zi];
              zoneIsland[at] = zi * 4096 + ri + 1;
              if (ri >= fill.length) unfed[at] = 1;
            }
          }
        }
      });
    }
  };
  samplePours(work);
  let poursStale = false;

  const poured = new Set(board.zones.map((z) => z.net));
  const dist = new Float32Array(plane * L);
  const from = new Int32Array(plane * L);
  const settled = new Uint8Array(plane * L); // popped once already: its distance is final
  const self = new Uint8Array(plane * L); // 1 = own copper in the source cluster, 2 = own copper elsewhere (a goal)
  const painted: number[] = []; // the cells of `self` that are set, so that they need not be looked for
  /** Cells where this connection sets no via: one there would touch copper of its own net that it is to keep off, on some layer. */
  const noVia = new Uint8Array(plane), barred: number[] = [];
  /**
   * The widest a track of this connection may be at a cell for the same reason, as one more than its place among
   * the connection's widths; 0 where nothing narrows it. (Beside a pin it is to keep off, a wide track goes on
   * narrower, as it does beside a pad of another net: kept off by its full width, it found no way past a pin at
   * half a millimetre from the one it was after.)
   */
  const cap = new Uint8Array(plane * L), capped: number[] = [];
  const thru = new Uint8Array(plane); // own plated hole: change layer here without a new via
  const noise = new Float32Array(plane);
  // least[cell]: the narrowest a track of the connection in hand may be there, as a place in the list of
  // its widths. The widest everywhere but near pads that are too small for it.
  const least = new Uint8Array(plane * L);
  /** What is tried differently when a trunk comes round again, per connection. */
  interface Fuss { tries: number; safe: number; noVia: Set<number>; avoid: Set<string>; /** The pour of its net is too thin to arrive in: tracks all the way. */ noPour?: boolean }
  const fussy = new Map<string, Fuss>();
  /** Why a trunk was left open, per net, and the pads of the parts that were cut off by it. */
  const whyOpen = new Map<string, string>(), cutOff = new Set<string>();
  let dropsOver = false;
  /** Ids of the tracks and vias this run laid. */
  const laid = new Set<string>();

  /**
   * What stands when the queue is empty is judged by the rule check itself. Each trunk was good for its
   * current when it was laid, but a route taken out later for another net and laid again elsewhere can
   * leave one hanging on what was only a track to a small part. The routes that hold a place the check
   * calls too thin are taken out and come round again; after the last look they stay out, with the reason.
   */
  let audits = 0;
  const audit = (): boolean => {
    if (!trunks.size || audits > AUDITS) return false;
    const last = audits++ === AUDITS;
    effort += AUDIT_MS;
    let any = false;
    for (const v of thinTracks(work, items)) {
      const ids = new Set(v.ids ?? []);
      // Only where the router has the means to do better: on a net with a trunk, and not where the width itself
      // falls short (one a person set, or the widest a track is given): there the check speaks whatever is laid.
      const mends = (net: string): boolean => trunks.has(net) && trackAmps(rules, layers[0], trunkWidth(net)) * LEEWAY >= trunks.get(net)!.amps;
      const out = routes.filter((rt) => mends(rt.net) && (rt.tracks.some((t) => ids.has(t.id)) || rt.vias.some((q) => ids.has(q.id))));
      // The pour of the net is what is too thin: the routes that end in a narrow part of it took a strip for copper
      // that carries the current. They are taken out, and come round again with the pour as nowhere to arrive:
      // tracks all the way. What came down into wide copper of it stays: a plane that is pinched somewhere between
      // two of its wide parts is not mended by laying its connections anew, and is left to the check to say.
      const thin = board.zones.filter((z) => !z.keepout && ids.has(z.id) && mends(z.net));
      if (thin.length) {
        const fills = zoneFills(work);
        for (const z of thin) {
          const fill = fills.get(z.id) ?? [], wide = widthOn(rules, z.layer, trunks.get(z.net)!.amps);
          const inIt = (x: number, y: number): boolean => {
            const k = pointInFill(fill, x, y);
            if (k < 0) return false;
            const inside = pourGraph(fill[k], wide), at = inside.at(x, y);
            return at < 0 || !inside.places[at].wide;
          };
          for (const rt of routes) {
            if (rt.net !== z.net || out.includes(rt)) continue;
            if (!rt.vias.some((q) => inIt(q.x, q.y)) && !rt.tracks.some((t) => t.layer === z.layer && (inIt(t.x1, t.y1) || inIt(t.x2, t.y2)))) continue;
            const fuss = fussy.get(rt.key) ?? fussy.set(rt.key, { tries: 0, safe: 1, noVia: new Set(), avoid: new Set() }).get(rt.key)!;
            fuss.noPour = true;
            out.push(rt);
          }
        }
      }
      if (!out.length) continue;
      any = true;
      routes = routes.filter((rt) => !out.includes(rt));
      unlay(out);
      opts.trace?.(`${out[0].net}: taken out again, the rule check finds it too thin for its current${last ? '' : '; it comes round again'}`);
      for (const rt of out) {
        if (!last) attempted.delete(rt.key);
        else {
          whyOpen.set(rt.net, `no room for copper good for the ${Math.round((trunks.get(rt.net)?.amps ?? 0) * 100) / 100} A of ${rt.net}`);
          for (const label of trunks.get(rt.net)?.pads.keys() ?? []) cutOff.add(`${rt.net}|${label}`);
        }
      }
    }
    if (any) poursStale = board.zones.length > 0;
    return any && !last;
  };

  // What comes in through a part goes back through its ground pads. Those of the parts a current goes
  // through get vias of their own into the ground pour on another layer, so many that they carry it:
  // the fill on their own layer reaches such a pad through the gaps its neighbours leave, if at all.
  // They are set in their turn, before the signals, where the part is one whose trunks go first; those of
  // lighter parts and of regulators at the end of the round, where they take nobody's place.
  const grounds: GroundWant[] = [], soon = new Set<string>();
  if (!opts.window) {
    const add = (w: GroundWant, first: boolean, more = false): void => {
      if (opts.nets && !opts.nets.includes(w.net)) return;
      const have = grounds.find((q) => q.label === w.label);
      // What a pad was given by rule stands, unless the rule check will ask for more (`more`).
      if (have && !more) return;
      if (have) have.count = Math.max(have.count, w.count);
      else grounds.push(w);
      if (first) soon.add(w.label);
    };
    const most = new Map<string, number>();
    for (const c of carrying) for (const q of c.parts) if (q.sure && q.amps >= GROUND_FROM) most.set(q.ref, Math.max(most.get(q.ref) ?? 0, q.amps));
    for (const s of switchers) for (const w of regulatorGrounds(project, s)) add(w, heavy(most.get(s.chip) ?? 0));
    for (const part of board.components) {
      const amps = most.get(part.ref);
      const pads = amps ? Object.entries(part.padNets).filter(([, n]) => n && isGroundNetName(n)) : [];
      const each = pads.length ? Math.max(1, Math.ceil(Math.ceil(amps! / viaAmps(rules.viaDrill) - 1e-9) / pads.length)) : 0;
      for (const [n, net] of pads) add({ label: `${part.ref}.${n}`, net, count: each }, heavy(amps!));
    }
    // And what the rule check holds the ground to: the pads a current comes back through for certain, those of
    // the chips that use it up among them, share as many vias as carry it.
    for (const g of groundParts(project, items)) {
      for (const q of g.parts) {
        if (q.amps < GROUND_FROM) continue;
        const each = Math.max(1, Math.ceil(Math.ceil(q.amps / viaAmps(rules.viaDrill) - 1e-9) / q.pins.length));
        for (const label of q.pins) add({ label, net: g.net, count: each }, heavy(q.amps), true);
      }
    }
  }
  const fitsOn = grounds.length ? roomOn(project) : null;
  let grounded = !soon.size, ungrounded: string[] = [], lacking: NonNullable<AutorouteResult['groundLack']> = [];
  /**
   * Sets those vias where there is room now. Like any route they can be ripped up, and come back at the end
   * of the round if the room is still there. A via goes through every layer, and a pour of another net that
   * is only a strip where it stands comes apart for it: such a via is not kept. Where setting them all leaves
   * more open on other nets than there was, they are set pad by pad, and the ones that do the harm stay out.
   */
  const ground = (which: readonly GroundWant[] = grounds): void => {
    effort += DROP_MS * which.length;
    const own = new Set(grounds.map((w) => w.net));
    const openElsewhere = (): number => analyzeConnectivity(work, items).ratsnest.filter((q) => !own.has(q.net)).length;
    /** Sets the vias of these pads and says how many routes that made. */
    const set = (wants: GroundWant[]): number => {
      const { made } = groundVias(work, wants, fitsOn!);
      if (!made.length) return 0;
      for (const m of made) {
        routes.push({ key: `ground|${m.label}`, net: wants.find((q) => q.label === m.label)!.net, heavy: false, tracks: m.tracks, vias: m.vias });
        for (const t of m.tracks) addObstacle(trackPrim(t), t.net, [t.layer]);
        for (const v of m.vias) {
          addObstacle(viaPrim(v), v.net, layers);
          keepHoleGap({ pts: [v.x, v.y], r: v.drill / 2 }, 2);
        }
        for (const q of [...m.tracks, ...m.vias]) laid.add(q.id);
      }
      work = { ...work, board: { ...work.board, tracks: [...work.board.tracks, ...made.flatMap((m) => m.tracks)], vias: [...work.board.vias, ...made.flatMap((m) => m.vias)] } };
      items = copperItems(work);
      moved();
      poursStale = board.zones.length > 0;
      return made.length;
    };
    const takeOut = (n: number): void => unlay(routes.splice(routes.length - n));
    const before = openElsewhere();
    const all = set([...which]);
    if (all && openElsewhere() > before) {
      takeOut(all);
      for (const w of which) {
        const n = set([w]);
        if (n && openElsewhere() > before) takeOut(n);
      }
    }
    lacking = groundLack(work, grounds);
    ungrounded = lacking.map((q) => q.label);
    const has = new Set(routes.filter((rt) => rt.key.startsWith('ground|')).map((rt) => rt.key.slice('ground|'.length)));
    if (has.size || ungrounded.length) opts.trace?.(`ground vias for ${[...has].join(', ') || 'none'}${ungrounded.length ? `; no room beside ${ungrounded.join(', ')}` : ''}`);
  };

  // What runs off the grid has to be asked of the board itself: the grid is what knows where the board ends, where
  // its unplated holes are and where no copper may be, and a stub along a pad's axis, or the piece from the middle
  // of a pad to the first cell, is laid between its points.
  const boardRoom = roomOn(project, 5e-4);
  const onBoard = (prim: Prim): boolean => boardRoom(prim, '', [], []);
  /** Whether nothing of the kind is near enough to a pad for any stub out of one end of it to run into: then none is asked about. */
  const stubsFree = new Map<string, boolean>();
  const freeOf = (pad: CopperItem, dir: number): boolean => {
    const name = `${pad.key}|${dir}`, known = stubsFree.get(name);
    if (known !== undefined) return known;
    const { ux, uy, half, narrow } = padAxis(pad.prim), far = half + ESCAPE_REACH + g;
    const free = onBoard(trackPrim({ x1: pad.x, y1: pad.y, x2: pad.x + dir * ux * far, y2: pad.y + dir * uy * far, width: Math.max(narrow, rules.trackWidth, 0.25) + 3 * g }));
    stubsFree.set(name, free);
    return free;
  };

  interface Escape {
    /** Grid cell (with layer) where the stub joins the grid. */
    at: number;
    layer: number;
    segments: { x1: number; y1: number; x2: number; y2: number; width: number }[];
    length: number;
    /** As in `self`: 1 when the pad is where the search starts, 2 when it is a goal. */
    value: number;
  }
  /** Ways out of a fine pad: one for each end of it, the shortest that reaches a usable grid cell. */
  const escapes = (pad: CopperItem, layer: number, id: number, w: number, nw: number, others: CopperItem[], maps: Map<number, Int32Array>, floor?: (at: number) => number): Omit<Escape, 'value'>[] => {
    const name = layers[layer];
    const far = ESCAPE_REACH + 3;
    const near = others.filter((o) => o.layers.includes(name) && o.bbox.x1 < pad.x + far && o.bbox.x2 > pad.x - far && o.bbox.y1 < pad.y + far && o.bbox.y2 > pad.y - far);
    const clear = (seg: { x1: number; y1: number; x2: number; y2: number; width: number }, free: boolean): boolean => {
      const sp = trackPrim(seg);
      return near.every((o) => primGap(sp, o.prim) >= rules.clearance - 4e-4) && (free || onBoard(sp));
    };
    const usable = (arr: Int32Array, at: number) => arr[at] === 0 || arr[at] === id;
    const wide = maps.get(w)!, slim = maps.get(nw)!;
    const { ux, uy, half, narrow } = padAxis(pad.prim);
    // As wide as the net wants, if the neighbours allow; never wider than the pad itself.
    const stubs = [...new Set([Math.min(w, narrow), 0.25, 0.2, nw].filter((v) => v >= nw - 1e-9 && v <= Math.min(w, Math.max(narrow, nw)) + 1e-9))].sort((a, b) => b - a);
    const out: Omit<Escape, 'value'>[] = [];
    for (const dir of [1, -1]) {
      const free = freeOf(pad, dir);
      let fallback: Omit<Escape, 'value'> | null = null, found: Omit<Escape, 'value'> | null = null;
      for (let d = Math.max(0, half - 0.1); d <= half + ESCAPE_REACH && !found; d += 0.1) {
        const ex = pad.x + dir * ux * d, ey = pad.y + dir * uy * d;
        const width = stubs.find((v) => clear({ x1: pad.x, y1: pad.y, x2: ex, y2: ey, width: v }, free));
        if (width === undefined) break; // something is in the way, and stays in the way further out
        const i0 = Math.floor((ex - x0) / g), j0 = Math.floor((ey - y0) / g);
        const cells = [[i0, j0], [i0 + 1, j0], [i0, j0 + 1], [i0 + 1, j0 + 1]]
          .filter(([i, j]) => i >= 0 && j >= 0 && i < W && j < H)
          .map(([i, j]) => ({ i, j, off: Math.hypot(cx(i) - ex, cy(j) - ey) }))
          .sort((a, b) => a.off - b.off);
        for (const { i, j, off } of cells) {
          const at = layer * plane + j * W + i;
          const roomy = usable(wide, at);
          // Where the full width does not fit: the narrowest the connection allows at that very place.
          if (!roomy && (fallback || !usable(floor ? maps.get(floor(at))! : slim, at))) continue;
          const joint = { x1: ex, y1: ey, x2: cx(i), y2: cy(j), width };
          // (The joint lies between a stub that was asked of the board and a cell that the grid keeps clear of it.)
          if (off > 1e-6 && !clear(joint, true)) continue;
          const way = { at, layer, length: d + off, segments: [{ x1: pad.x, y1: pad.y, x2: ex, y2: ey, width }, ...(off > 1e-6 ? [joint] : [])] };
          if (roomy) found = way;
          else fallback = way;
          break;
        }
      }
      if (fallback) out.push(fallback);
      if (found) out.push(found);
    }
    return out;
  };

  /**
   * From the third round on every connection's place in the queue is shifted by a factor that
   * depends on the round: otherwise the rounds repeat one another and get stuck on the same few
   * connections. The same board still gives the same result every time.
   */
  const shuffle = (...names: string[]): number => {
    if (round < 2 && !opts.seed) return 1;
    let h = 2166136261 ^ round ^ Math.imul(opts.seed ?? 0, 0x9e3779b1);
    for (const ch of names.join('|')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822519);
    return 2 ** ((((h ^ (h >>> 13)) >>> 0) / 4294967296 - 0.5) * JITTER);
  };

  const heavyOrder = [...new Set(items.filter((it) => it.kind === 'pad' && (heavyNets.has(it.net) || (trunks.has(it.net) && early(it.net))) && isPowerPad(it.net, it.label)).map((it) => it.net))];
  /** A connection in the queue. */
  interface Job { r: RatLine; rank: number; key: string; len: number }
  /**
   * The connection that had routes taken out for it. It is laid next, whatever the turn of the ones that were
   * taken out: a trunk goes before every signal and a signal before every net with a pour, so that a trunk taken
   * out for a pin it shut in was back in its place before the pin was tried again, as often as the pin asked.
   */
  interface Pending { job: Job; view: (net: string) => ReturnType<typeof analyzeConnectivity> }
  let pending: Pending | null = null;
  const keyOf = (r: RatLine): string => `${r.net}|${r.x1.toFixed(3)},${r.y1.toFixed(3)}|${r.x2.toFixed(3)},${r.y2.toFixed(3)}`;
  const conn0 = analyzeConnectivity(unpouredBoard, items);
  const attempted = new Set<string>();
  const retaken = new Map<string, number>();
  let nextId = 0;
  const newId = (p: string) => `${p}ar${Date.now().toString(36)}${(nextId++).toString(36)}`;

  // A fine pin on the same net as the big pad under its own chip is joined to that pad straight
  // away, by a track of a millimetre on ground no other net has a use for. Left to its turn, with
  // the other ground connections at the very end, it is shut in by then: the signals' vias stand
  // round the inside of the pin row. Like any other route it can be ripped up again.
  for (const pin of items) {
    if (!pin.net || !isFine(pin) || (opts.nets && !opts.nets.includes(pin.net))) continue;
    const base = items.find((it) => it.id === pin.id && it.net === pin.net && it.kind === 'pad' && it.layers.length === 1 && Math.min(it.bbox.x2 - it.bbox.x1, it.bbox.y2 - it.bbox.y1) > BIG_PAD);
    if (!base || primGap(base.prim, pin.prim) < 0.005 || conn0.cluster.get(base.key) === conn0.cluster.get(pin.key)) continue;
    const { ux, uy } = padAxis(pin.prim);
    const way = (base.x - pin.x) * ux + (base.y - pin.y) * uy > 0 ? 1 : -1;
    let reach = 0;
    while (reach < 4 && primPointGap(base.prim, pin.x + way * ux * reach, pin.y + way * uy * reach) > 1e-6) reach += 0.05;
    if (reach >= 4) continue;
    reach += neck;
    const t: Track = { id: newId('t'), net: pin.net, layer: pin.layers[0], width: neck, x1: pin.x, y1: pin.y, x2: pin.x + way * ux * reach, y2: pin.y + way * uy * reach };
    if (items.some((it) => it.net !== pin.net && it.layers.includes(t.layer) && primGap(it.prim, trackPrim(t)) < rules.clearance - 4e-4)) continue;
    routes.push({ key: `stub|${pin.key}`, net: pin.net, heavy: false, tracks: [t], vias: [] });
    laid.add(t.id);
  }
  if (routes.length) relay();

  for (let guard = 0; guard < 2000; guard++) {
    if (effort > budget || Date.now() > until) {
      result.timedOut = true;
      if (effort <= budget) result.byClock = true;
      break;
    }
    // A connection to a pad of a part that is on the trunk by another of its pads already (the two supply pins
    // of a connector, with the data pins between them) is no trunk to be laid first: it takes its turn among the
    // rest, by its length. Laid first, it fences in whatever lies between the two, and laid first again after
    // every rip-up it never gives way.
    const sibling = (q: RatLine): boolean => {
      const pads = trunks.get(q.net)?.pads;
      if (!pads) return false;
      const conn = trunkOf(q.net);
      const partsAt = (label: string, x: number, y: number): Carrier[] => {
        const end = conn.items.find((it) => it.label === label && Math.abs(it.x - x) < 1e-6 && Math.abs(it.y - y) < 1e-6);
        const k = end && conn.cluster.get(end.key);
        return k === undefined ? [] : conn.items.filter((it) => it.kind === 'pad' && conn.cluster.get(it.key) === k && pads.has(it.label)).map((it) => pads.get(it.label)!);
      };
      const there = new Set(partsAt(q.to, q.x2, q.y2));
      return partsAt(q.from, q.x1, q.y1).some((part) => there.has(part));
    };
    const queue = (ratsnest: RatLine[]): Job[] => ratsnest
      .filter((r) => !opts.nets || opts.nets.includes(r.net))
      .map((r) => ({ r, rank: sibling(r) ? 0 : rankOf(r), key: keyOf(r), len: Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * shuffle(r.net, r.from, r.to) }))
      .filter((t) => !attempted.has(t.key))
      // Nets that got boxed in go first, then those that failed in earlier rounds, then the currents of a regulator, then shortest first.
      .sort((a, b) => Number(urgent.has(b.r.net)) - Number(urgent.has(a.r.net)) || (failures.get(b.r.net) ?? 0) - (failures.get(a.r.net) ?? 0) || b.rank - a.rank || a.len - b.len);
    // Nets with a pour go last: they mostly need a via dropped somewhere free, which is easy to
    // find once the signals are in place, whereas an early via beside a pad can block its
    // neighbours' way out. It also means the pours, which take long to work out, need not be
    // refilled after every signal track: until their turn comes they are simply left out.
    // Where the net has a pour, taking a track out can be all it took: the fill comes in where the track was and
    // joins the two by itself. Then there is nothing to lay first, and the connection is asked about again when
    // what was taken out is back.
    const wanted = (net: string): boolean => !opts.nets || opts.nets.includes(net);
    const first: Pending | null = pending && pending.view(pending.job.r.net).ratsnest.some((q) => keyOf(q) === pending!.job.key) ? pending : null;
    pending = null;
    let view: Pending['view'] = plainOf;
    let todo: Job[] = first ? [first.job] : queue(netOrder.filter((n) => !poured.has(n) && wanted(n)).flatMap((n) => plainOf(n).ratsnest));
    /** Among the parts a current goes through only: the other pads of the net are left out of it. */
    const trunkOnly = (): boolean => view === trunkOf || view === dropOf;
    // (The pours are as they were looked at for it before: what was taken out since has only let them grow.)
    if (first) view = first.view;
    else if (todo.length && heavyOrder.length) {
      // The parts a current goes through are joined to each other first, as if nothing else were
      // on their nets: before the signals take the room, and so that the shortest way from coil to
      // connector does not lead over the pad of some resistor, and the whole current with it.
      const trunk = queue(heavyOrder.filter((n) => !poured.has(n) && wanted(n)).flatMap((n) => trunkOf(n).ratsnest.filter((q) => !sibling(q) && !later.has(keyOf(q)))));
      if (trunk.length) {
        todo = trunk;
        view = trunkOf;
      }
    }
    if (!trunkOnly() && !dropsOver) {
      // Then the same parts on nets that have a pour drop into it, each by vias enough for the current,
      // while there is still room beside their pads.
      const nets = heavyOrder.filter((n) => poured.has(n) && trunks.has(n) && wanted(n));
      if (nets.length) {
        if (poursStale) samplePours(work);
        poursStale = false;
        const into = queue(nets.flatMap((n) => dropOf(n).ratsnest.filter((q) => !later.has(keyOf(q)))));
        if (into.length) {
          todo = into;
          view = dropOf;
        }
      }
      dropsOver = !trunkOnly();
    }
    if (!trunkOnly() && !grounded) {
      // The trunks stand: now the ground vias of the same parts, before the signals take the places beside their pads.
      grounded = true;
      ground(grounds.filter((w) => soon.has(w.label)));
      continue;
    }
    if (!todo.length && poured.size) {
      todo = queue(netOrder.filter((n) => poured.has(n) && wanted(n)).flatMap((n) => filledOf(n).ratsnest));
      view = filledOf;
      if (poursStale) samplePours(work);
      poursStale = false;
    }
    if (!todo.length) {
      if (audit()) continue;
      break;
    }
    const { key, rank } = todo[0];
    // What is laid a second time starts from its other end, and the time after from this one again. A route ends
    // at the first copper of its net that it meets, which need not be what this connection was after: from a via
    // in the net's pour towards a pad the pour does not reach, that is another piece of the pour, time after time,
    // each with a via of its own and the pad no nearer, where from the pad there is one thing to do. And a route
    // that was taken out because it shut another in, laid again the same way, shuts it in again. (Measured on 64
    // arrangements of the RP2040 board: 62 come out complete so, 59 with every connection laid from the same end
    // each time, and no more with only the one or only the other kind turned round.)
    const back = (retaken.get(key) ?? 0) % 2 === 1, there = todo[0].r;
    const conn = view(there.net);
    effort += TRY_MS + ITEM_MS * items.length + CELL_MS * plane * L;
    attempted.add(key);
    const id = idOf(there.net);
    const mine = items.filter((it) => it.net === there.net && !(trunkOnly() && it.kind === 'pad' && !isPowerPad(it.net, it.label)));
    // A pad that takes none of its net's current (a pin that measures, a boot capacitor, a test point), with
    // nothing on it yet and nothing else to be joined through it: the copper to it needs no width, whatever the
    // net's current asks for or was set for it. (Laid at the width of the supply, such links took the room under
    // the chips they lead to.)
    const lone = (label: string): boolean => {
      if (!idle.has(`${there.net}|${label}`)) return false;
      const pad = mine.find((q) => q.kind === 'pad' && q.label === label);
      if (!pad) return false;
      const k = conn.cluster.get(pad.key);
      return mine.every((q) => q.label === label || conn.cluster.get(q.key) !== k) && conn.ratsnest.filter((q) => q.from === label || q.to === label).length <= 1;
    };
    const endOf = (label: string, x: number, y: number): CopperItem | undefined => mine.find((it) => it.label === label && Math.abs(it.x - x) < 1e-6 && Math.abs(it.y - y) < 1e-6) ?? mine.find((it) => it.label === label);
    // A pin that measures a current across a resistor goes to the pad of that resistor and to nothing else its
    // net's current goes through: from the pin, and from what hangs on it by then and carries none of the current
    // (a capacitor between the two lines, another pin that measures), the pad is the one place to arrive, and all
    // other copper of the net is kept off, whichever pad the open connection names. Where there is no such way it
    // is joined like any other pad, and the rule check says what is measured along with the resistor then.
    // (What hangs together is asked of the net's copper as it lies, every pad counted: among the parts a current
    // goes through only, such a pin is not looked at, and a connection to the copper that hangs on it is put off
    // until the pin is.)
    const joins = senseNets.has(there.net) ? plainOf(there.net) : null, whole = joins ? itemsOf.get(there.net) ?? [] : [];
    const ends = [endOf(there.from, there.x1, there.y1), endOf(there.to, there.x2, there.y2)].map((it) => (it ? joins?.cluster.get(it.key) : undefined));
    const heldBy = (k: number | undefined): CopperItem[] => (k === undefined ? [] : whole.filter((q) => joins!.cluster.get(q.key) === k));
    // (What the current goes through or to, as the rule check has it for such a net: a chip that is fed from behind
    // the resistor is among them though no current is stated there.)
    const carries = (q: CopperItem): boolean => q.kind === 'pad' && (isTerminal(q.net, q.label) || !!measured.carrying.get(q.net)?.has(q.label));
    /** What hangs together there holds such a pin and nothing the current goes through: the pin, and the pad it belongs at. */
    const measuring = (k: number | undefined): { pin: CopperItem; pad: CopperItem } | undefined => {
      const all = heldBy(k);
      if (all.some(carries)) return undefined;
      for (const pin of all) {
        const label = pin.kind === 'pad' ? senseAt.get(`${pin.net}|${pin.label}`) : undefined, pad = label === undefined ? undefined : whole.find((q) => q.kind === 'pad' && q.label === label);
        if (pad && joins!.cluster.get(pad.key) !== k) return { pin, pad };
      }
      return undefined;
    };
    const lines = ends.map(measuring), which = lines[0] && !lines[1] ? 0 : lines[1] && !lines[0] ? 1 : -1;
    // Two such sides, or one and something else that carries nothing, are joined as they come: that is one side the more.
    const sense = which < 0 || tapped.has(key) || !heldBy(ends[1 - which]).some((q) => q === lines[which]!.pad || carries(q)) ? undefined : lines[which];
    if (sense && trunkOnly()) {
      attempted.delete(key);
      later.add(key);
      continue;
    }
    const kelvin = sense?.pad;
    const r: RatLine = sense
      ? { ...there, from: sense.pin.label, to: sense.pad.label, x1: sense.pin.x, y1: sense.pin.y, x2: sense.pad.x, y2: sense.pad.y }
      : back ? { ...there, from: there.to, to: there.from, x1: there.x2, y1: there.y2, x2: there.x1, y2: there.y1 } : there;
    // The copper that is such a pin's own way to its resistor, with the pin and what hung on it: nothing else of the
    // net starts at it, ends on it or touches it. What hung on it would have its current measured along with the resistor's.
    const kept = new Set<string>(), ways = new Set<string>();
    for (const rt of routes) {
      if (rt.net !== r.net || !rt.sense) continue;
      for (const q of rt.sense) kept.add(q);
      for (const q of [...rt.tracks, ...rt.vias]) kept.add(q.id), ways.add(q.id);
    }
    // And such a pin that is yet to be joined, with what hangs on it, where this connection is none of theirs: a
    // track of the net that ran over the pin's pad on the way to something else would have joined it there, for good.
    const shy: CopperItem[] = [], looked = new Set<number>();
    for (const q of whole) {
      const label = q.kind === 'pad' ? senseAt.get(`${q.net}|${q.label}`) : undefined, k = joins!.cluster.get(q.key);
      if (label === undefined || k === undefined || looked.has(k) || ends.includes(k)) continue;
      looked.add(k);
      const all = heldBy(k);
      // Joined to its resistor or to what the current goes through already: there is nothing to keep clean there.
      if (!all.some((m) => carries(m) || (m.kind === 'pad' && m.label === label))) shy.push(...all);
    }
    for (const q of shy) kept.add(q.kind === 'pad' ? q.key : q.id);
    const passable = (arr: Int32Array, at: number) => arr[at] === 0 || arr[at] === id;
    const srcItem = endOf(r.from, r.x1, r.y1);
    if (!srcItem || id === BLOCKED) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }
    const srcCluster = conn.cluster.get(srcItem.key);

    // A trunk: the net's current is known, and both sides of this connection hold a part it goes through, or
    // the net's pour, which carries whatever comes. A part that is not in the pour yet has to get into it.
    const trunk = trunks.get(r.net);
    /** One side of a connection: whether the net's pour is in it, and how many pads of which parts the current goes through. */
    interface Side { wet: boolean; pads: Map<Carrier, number> }
    const sides = new Map<number, Side>();
    if (trunk) {
      const fills = poured.has(r.net) ? zones.filter((q) => q.z.net === r.net) : [];
      for (const it of mine) {
        const wet = fills.some(({ z, fill }) => it.layers.includes(z.layer) && pointInFill(fill, it.x, it.y) >= 0);
        const part = it.kind === 'pad' ? trunk.pads.get(it.label) : undefined;
        if (!wet && !part) continue;
        const k = conn.cluster.get(it.key)!;
        const side = sides.get(k) ?? sides.set(k, { wet: false, pads: new Map() }).get(k)!;
        side.wet ||= wet;
        if (part) side.pads.set(part, (side.pads.get(part) ?? 0) + 1);
      }
    }
    /** Clusters that hold a part the current goes through, or a piece of the net's pour. */
    const live = (k: number | undefined): boolean => k !== undefined && sides.has(k);
    /**
     * What one side can bring to a connection, or take from it. With the pour in it, or more than one such
     * part, that is all the net carries. A part by itself brings what goes through it, and where it has
     * several pads they share it. (So the way of a part's first pad is laid for one pad's share. When the
     * next pad is joined to it and not led its own way, the look at the end of the round finds the first
     * way too thin for the two, and it is laid again for what hangs on it by then.)
     */
    const brings = (x: Side): number => {
      if (x.wet || x.pads.size > 1) return trunk!.amps;
      const [t] = x.pads.keys();
      return t ? (t.amps * x.pads.get(t)!) / t.pads : trunk!.amps;
    };
    const srcSide = sides.get(srcCluster!);
    const dstItem = trunk ? endOf(r.to, r.x2, r.y2) : undefined;
    const dstSide = dstItem ? sides.get(conn.cluster.get(dstItem.key)!) : undefined;
    // A trunk: both sides hold such a part, or the pour. A part that is not in its net's pour yet has to get into it.
    const far = srcSide ? dstSide ?? (poured.has(r.net) && !srcSide.wet ? { wet: true, pads: new Map<Carrier, number>() } : undefined) : undefined;
    // It has to carry what the smaller side brings, or what the width set for the net carries on an outside layer.
    const need = srcSide && far ? Math.min(brings(srcSide), brings(far), trackAmps(rules, layers[0], trunkWidth(r.net))) : 0;
    /** Not a trunk, but it starts at one: it may pick up a small part, and not join another part the current goes through. */
    const aside = !!trunk && !need && live(srcCluster);
    const fuss = need ? fussy.get(key) ?? fussy.set(key, { tries: 0, safe: 1, noVia: new Set(), avoid: new Set() }).get(key)! : null;
    const grade = need ? gradeOf(r.net, need) : null;
    /** Left open on purpose: the way there is cannot carry the current. */
    const giveUp = (): void => {
      whyOpen.set(r.net, `no room for copper good for the ${Math.round(need * 100) / 100} A of ${r.net}`);
      // The side with fewer of the net's parts is the one cut off, as the rule check has it.
      const padsOf = (k: number | undefined): string[] => mine.filter((it) => it.kind === 'pad' && isTerminal(it.net, it.label) && conn.cluster.get(it.key) === k).map((it) => `${it.net}|${it.label}`);
      const a = padsOf(srcCluster), b = dstItem && dstSide ? padsOf(conn.cluster.get(dstItem.key)) : [];
      for (const label of b.length && b.length <= a.length ? b : a) cutOff.add(label);
      opts.trace?.(`${r.net} ${r.from} > ${r.to}: left open, no room for copper good for ${need.toFixed(2)} A`);
      result.failed.push({ net: r.net, from: r.from, to: r.to });
    };

    const thin = !need && (!!kelvin || lone(r.from) || lone(r.to));
    // A width set by the person always holds where current goes.
    const heavy = !need && !thin && rank > 0 && heavyNets.has(r.net) && rules.netWidths?.[r.net] === undefined && !slim.has(key);
    // Where the way of the net's current is known, what branches off it is no wider than twice the pad it ends
    // on, and no thinner than the ordinary width: the current does not go through that pad, and the pin of a
    // chip that hangs on a 5 A supply takes what its lead takes. At the width of the supply such branches took
    // the room the pins beside them needed to get out. (So too where the width was set for the net by hand: it
    // was set for the current. The copper between a regulator's own power parts is not a branch.)
    const branch = !need && rank === 0 && trunk
      ? [r.from, r.to].flatMap((label) => (trunk.pads.has(label) ? [] : mine.find((q) => q.kind === 'pad' && q.label === label) ?? []))
      : [];
    const most = branch.length ? Math.max(rules.trackWidth, 2 * Math.min(...branch.map((pad) => padAxis(pad.prim).narrow))) : Infinity;
    const asked = thin ? Math.min(widthOf(r.net), rules.trackWidth) : need || heavy ? trunkWidth(r.net) : widthOf(r.net);
    // The widest of the widths there are maps for that is no wider than that (the ordinary width is one of them).
    const w = asked <= most + 1e-9 ? asked : widths.filter((v) => v <= most + 1e-9).pop()!;
    const owner = owners.get(w)!;
    // Pads of the net too narrow for a track of its width: the end of a sense line on a supply net, a
    // small resistor, the pin of a chip. The track may narrow on its way to them instead of failing.
    const tight = heavy || need ? [] : mine.filter((it) => it.kind === 'pad' && padAxis(it.prim).narrow < w - 1e-9);
    const fits = tight.length && !mine.some(isFine) ? Math.min(...tight.map((it) => padAxis(it.prim).narrow)) : 0;
    // Beside its pads a wide track may shrink: to the ordinary width, to the widest in use that such a pad
    // takes, or to the neck width if they are fine. A trunk may be as narrow as anything, where a pad keeps it cool.
    const nw = need ? widths[0] : heavy ? Math.min(!mine.some(isFine) ? rules.trackWidth : neck, w) : Math.min(w, Math.max(neck, ...widths.filter((v) => v <= fits + 1e-9)));
    const neckOwner = owners.get(nw)!;
    // The widths a track of this connection may have, narrowest first, with their maps. Where it is
    // narrow it is as wide as there is room for, step by step.
    const tiers = widths.filter((v) => v >= nw - 1e-9 && v <= w + 1e-9);
    const tierOwners = tiers.map((v) => owners.get(v)!), tierFixed = tiers.map((v) => fixedOwners.get(v)!);
    const top = tiers.length - 1;

    // Paint this net's own copper: where the search may start, and where it may finish.
    for (const at of painted) self[at] = 0;
    painted.length = 0;
    for (const c of barred) noVia[c] = 0;
    barred.length = 0;
    for (const at of capped) cap[at] = 0;
    capped.length = 0;
    thru.fill(0);
    const paint = (prim: Prim, layerIdx: number[], value: number, hole: number) => {
      const b = primBBox(prim);
      const i0 = Math.max(0, Math.floor((b.x1 - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 - x0) / g));
      const j0 = Math.max(0, Math.floor((b.y1 - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 - y0) / g));
      let any = false;
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          if (primPointGap(prim, cx(i), cy(j)) > 1e-6) continue;
          for (const l of layerIdx) {
            const at = l * plane + j * W + i;
            // Own copper is a place to start or end only where a track fits beside the neighbours:
            // a cell can lie inside a narrow pad or stub and still be too far off its centre line.
            if (!hole && !passable(owner, at) && !passable(neckOwner, at)) continue;
            own(at, value);
            any = true;
          }
          if (hole) thru[j * W + i] = hole;
        }
      }
      return any;
    };
    const seeds: number[] = [];
    /** Mark a cell as copper of this net: 1 where the search starts, 2 where it may arrive, 3 where it must not come. */
    const own = (at: number, value: number): void => {
      if (self[at] === 0) painted.push(at);
      self[at] = value;
    };
    least.fill(top);
    /** Near a pad too small for the full width a track may be as narrow as the connection allows. */
    const openNeckZone = (x: number, y: number) => {
      const i0 = Math.max(0, Math.ceil((x - NECK_RANGE - x0) / g)), i1 = Math.min(W - 1, Math.floor((x + NECK_RANGE - x0) / g));
      const j0 = Math.max(0, Math.ceil((y - NECK_RANGE - y0) / g)), j1 = Math.min(H - 1, Math.floor((y + NECK_RANGE - y0) / g));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (Math.hypot(cx(i) - x, cy(j) - y) <= NECK_RANGE) for (let l = 0; l < L; l++) least[l * plane + j * W + i] = 0;
    };
    // A trunk is narrower than its current asks for only where a pad takes the heat: a piece so many times
    // longer than it is wide, counted from the pad, carries the current still (`neckAmps`). So the further
    // from the pad, the wider it has to be, and beyond the reach of the full width nothing but that.
    const cool = need ? (neckAmps(1, 1, RISE, cu.outer) * fuss!.safe) / need : 0;
    const coolZone = (pad: CopperItem, li: number[]): void => {
      const far = cool * w, b = pad.bbox;
      const i0 = Math.max(0, Math.ceil((b.x1 - far - x0) / g)), i1 = Math.min(W - 1, Math.floor((b.x2 + far - x0) / g));
      const j0 = Math.max(0, Math.ceil((b.y1 - far - y0) / g)), j1 = Math.min(H - 1, Math.floor((b.y2 + far - y0) / g));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const d = Math.max(0, primPointGap(pad.prim, cx(i), cy(j)));
          if (d > far) continue;
          const k = tiers.findIndex((v) => v * cool >= d - 1e-9);
          for (const l of li) if (k >= 0 && k < least[l * plane + j * W + i]) least[l * plane + j * W + i] = k;
        }
      }
    };
    const now = new Map<number, Escape>(), bare = new Map<number, Escape>();
    const foreign = items.filter((it) => it.net !== r.net);
    const foreignFixed = routes.length ? foreign.filter((it) => !laid.has(it.id)) : foreign;
    if (heavy) for (const it of mine) if (it.kind === 'pad') openNeckZone(it.x, it.y);
    for (const it of tight) openNeckZone(it.x, it.y);
    const quiet = feedbackNets.has(r.net);
    if (quiet) {
      noise.fill(0);
      const loud = (prim: Prim, reach: number) => {
        const b = primBBox(prim);
        const i0 = Math.max(0, Math.ceil((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.floor((b.x2 + reach - x0) / g));
        const j0 = Math.max(0, Math.ceil((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.floor((b.y2 + reach - y0) / g));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (primPointGap(prim, cx(i), cy(j)) < reach) noise[j * W + i] = NOISE_COST / viaScale;
      };
      for (const it of items) if (switchNets.has(it.net)) loud(it.prim, NOISE_REACH);
      for (const b of coils) loud({ pts: [b.x1, b.y1, b.x2, b.y1, b.x2, b.y2, b.x1, b.y2], r: 0 }, 0.01);
    }
    const layersOf = (it: CopperItem): number[] => it.layers.map((l) => layers.indexOf(l)).filter((l) => l >= 0);
    /** What a piece of the net's own copper is to this connection: 1 a start, 2 a place to arrive, 3 not to be touched, 0 nothing. */
    const roleOf = (it: CopperItem): number => {
      const k = conn.cluster.get(it.key), inSource = k === srcCluster;
      if (kelvin) return inSource ? 1 : it === kelvin ? 2 : 3;
      if (kept.has(it.kind === 'pad' ? it.key : it.id)) return 3;
      // A trunk goes from copper its current can reach on the one side to such copper on the other.
      if (need) return fuss!.avoid.has(it.key) || !grade!.has(it.key) ? 0 : inSource ? 1 : 2;
      if (aside && !inSource && live(k)) return 3;
      return inSource ? 1 : 2;
    };
    /** Closes the cells a track of this connection would touch a piece of the net's own copper from, but for those that are spared. */
    const keepOff = (it: CopperItem, spared: (x: number, y: number, l: number) => boolean): void => {
      // A via is on every layer, and wider than a track: where one would touch the piece on any layer, none is set.
      const reach = w / 2 + g, far = Math.max(reach, rules.viaDia / 2 + g), b = it.bbox, li = layersOf(it);
      const i0 = Math.max(0, Math.floor((b.x1 - far - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 + far - x0) / g));
      const j0 = Math.max(0, Math.floor((b.y1 - far - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 + far - y0) / g));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const gap = primPointGap(it.prim, cx(i), cy(j));
          if (gap > far) continue;
          if (!noVia[j * W + i]) barred.push(j * W + i);
          noVia[j * W + i] = 1;
          if (gap > reach) continue;
          // The widest of the connection's widths that stays clear of the piece from here; none, and the cell is closed.
          let k = top;
          while (k >= 0 && tiers[k] / 2 + g > gap) k--;
          for (const l of li) {
            const at = l * plane + j * W + i;
            if (spared(cx(i), cy(j), l)) continue;
            if (k < 0) own(at, 3);
            else if (k < top && (!cap[at] || cap[at] > k + 1)) {
              if (!cap[at]) capped.push(at);
              cap[at] = k + 1;
            }
          }
        }
      }
    };
    if (aside || kelvin) {
      // Two parts the current goes through are joined by a trunk or not at all: whatever else starts at one keeps off the others.
      // And a pin that measures keeps off everything of its net but the pad of its resistor. Right at that pad its
      // track may touch what else ends there: that is the pad, and the end of a track that lies on it is no part
      // of the current's way.
      const reach = w / 2 + g, onto = kelvin ? layersOf(kelvin) : [];
      for (const it of mine) if (roleOf(it) === 3) keepOff(it, (x, y, l) => !!kelvin && onto.includes(l) && primPointGap(kelvin.prim, x, y) <= reach);
    }
    if (need) for (const it of mine) if (it.kind === 'pad') coolZone(it, layersOf(it));
    for (const it of mine) {
      const role = roleOf(it);
      if (role !== 1 && role !== 2) continue;
      const li = layersOf(it);
      const fine = isFine(it);
      const hole = li.length > 1 ? (it.kind === 'via' ? 2 : 1) : 0;
      const covered = !fine && paint(it.prim, li, role, hole);
      if (fine) {
        // Off the grid: leave along the pad's own axis instead.
        if (!need) openNeckZone(it.x, it.y);
        const floor = need ? (at: number): number => tiers[least[at]] : undefined;
        for (const [found, against, maps] of [[now, foreign, owners], [bare, foreignFixed, fixedOwners]] as const) {
          for (const e of escapes(it, li[0], id, w, nw, against, maps, floor)) if (!found.has(e.at)) found.set(e.at, { ...e, value: role });
        }
      }
      if (!covered && !fine && it.kind !== 'track') {
        // A pad narrower than the grid: use the nearest cell so it can still be reached or left.
        // Not so a short track between the grid lines: a route that ended there would not touch it.
        const i = Math.round((it.x - x0) / g), j = Math.round((it.y - y0) / g);
        if (i >= 0 && j >= 0 && i < W && j < H && Math.hypot(cx(i) - it.x, cy(j) - it.y) <= g) {
          for (const l of li) own(l * plane + j * W + i, role);
          if (hole) thru[j * W + i] = hole;
        }
      }
    }
    if (!kelvin && kept.size) {
      // As everything keeps off the way of a pin that measures: nothing starts beside it or ends beside it either,
      // though the copper there be the net's own. On a pad of the net (the resistor's) they may meet: that is the pad.
      const pads = mine.filter((q) => q.kind === 'pad' && !kept.has(q.key));
      // (Every pad of the net is asked: such a pin is none of the parts a current goes through, and is kept off by them all the same.)
      // The copper of the current comes before the pins that measure it: a trunk keeps off such a pin and not off
      // its track (kept off that, a wide track found no way to the pad the two share, or one through the other
      // side of the board), and once the trunk stands the track is taken out and laid again, round it.
      for (const it of whole) if (kept.has(it.kind === 'pad' ? it.key : it.id) && !(need && ways.has(it.id))) keepOff(it, (x, y, l) => pads.some((q) => q.layers.includes(layers[l]) && primPointGap(q.prim, x, y) <= 0));
    }
    // Pours of this net: an island the source cluster already sits in is a start, any other island a goal.
    const sourceIslands = new Set<number>();
    for (const { z, zi, fill } of zones) {
      if (z.net !== r.net) continue;
      for (const it of mine) {
        if (conn.cluster.get(it.key) !== srcCluster || !it.layers.includes(z.layer)) continue;
        const ri = pointInFill(fill, it.x, it.y);
        if (ri >= 0) sourceIslands.add(zi * 4096 + ri + 1);
      }
    }
    // In a pour of its net a pin that measures would be joined to all of it: its way keeps out of the pour's
    // outline, whether the pour has copper there yet or waits for some (the end of a track in it is what it waits for).
    if (kelvin) {
      for (const z of board.zones) {
        const l = layers.indexOf(z.layer);
        if (z.keepout || z.net !== r.net || l < 0) continue;
        const b = polyBBox(z.pts);
        const i0 = Math.max(0, Math.ceil((b.x1 - x0) / g)), i1 = Math.min(W - 1, Math.floor((b.x2 - x0) / g));
        const j0 = Math.max(0, Math.ceil((b.y1 - y0) / g)), j1 = Math.min(H - 1, Math.floor((b.y2 - y0) / g));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (!self[l * plane + j * W + i] && pointInPoly(cx(i), cy(j), z.pts)) own(l * plane + j * W + i, 3);
      }
    }
    if (poured.has(r.net) && !fuss?.noPour) {
      // A piece of the pour that nothing feeds yet is somewhere to arrive only where copper of the net that is
      // not joined to this side lies over it: that copper can come down into it too, and the two have met.
      const meets = new Set<number>();
      for (const { z, zi, fill, dry } of zones) {
        if (z.net !== r.net) continue;
        dry.forEach((q, k) => {
          if (q.over.some((it) => conn.cluster.get(it.key) !== srcCluster)) meets.add(zi * 4096 + fill.length + k + 1);
        });
      }
      for (let at = 0; at < plane * L; at++) {
        if (zoneNet[at] !== id || self[at] || (owner[at] !== 0 && owner[at] !== id)) continue;
        if (unfed[at] && !meets.has(zoneIsland[at])) continue;
        own(at, sourceIslands.has(zoneIsland[at]) ? 1 : 2);
      }
    }
    for (const at of painted) if (self[at] === 1) seeds.push(at);
    // In the order of the board, whatever order the copper was painted in: the search takes them as they come.
    seeds.sort((a, b) => a - b);
    if (!seeds.length && ![...bare.values()].some((e) => e.value === 1)) {
      if (need) giveUp();
      else result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    // A* from the source copper to any other copper of the net. In rip mode the search may also
    // push through cells that only the router's own earlier tracks and vias close, at a price.
    const fixedOwner = fixedOwners.get(w)!;
    /** A layer no track of this connection goes on: a plane of another net, or copper too thin for a trunk's current at its width. */
    const shut = layers.map((name, l) => (planeOf[l] !== 0 && planeOf[l] !== id) || (need > 0 && trackAmps(rules, name, w) * LEEWAY < need * (1 - 1e-9)));
    /** Not narrowed below what it has to be there: see `cap`. */
    const wideEnough = (at: number): boolean => !cap[at] || least[at] < cap[at];
    const open = (at: number): boolean => {
      const s = self[at];
      return s === 1 || s === 2 || (s === 0 && !shut[(at / plane) | 0] && wideEnough(at) && passable(tierOwners[least[at]], at));
    };
    const openFixed = (at: number): boolean => {
      const s = self[at];
      return s === 1 || s === 2 || (s === 0 && !shut[(at / plane) | 0] && wideEnough(at) && passable(tierFixed[least[at]], at));
    };
    const viaOk = (c: number) => (viaOwner[c] === 0 || viaOwner[c] === id) && holeNear[c] === 0;
    // Only other nets are ripped up, so a hole of the same net in the way counts as fixed.
    const viaOkFixed = (c: number) => (fixedViaOwner[c] === 0 || fixedViaOwner[c] === id) && (holeNear[c] === 0 || (holeNear[c] === 2 && viaOwner[c] !== 0 && viaOwner[c] !== id));
    // A trunk changes layer through as many vias side by side as its current takes: a group, the others
    // beside the first on the grid, each with room for itself and for the short piece that joins it.
    const nVias = need ? Math.min(GROUP_MOST, Math.max(1, Math.ceil(need / viaAmps(rules.viaDrill) - 1e-9))) : 1;
    const shapes = nVias > 1 ? groupShapes(nVias, Math.ceil((Math.max(rules.viaDia, rules.viaDrill + rules.minHoleGap) + 0.02) / g - 1e-9)) : [];
    const linkWidth = Math.min(rules.viaDia, w);
    const linkAt = tiers.findIndex((v) => v >= linkWidth - 1e-9);
    const linkTier = linkAt < 0 ? top : linkAt;
    /** The first way of laying the group out, from `first` on, that fits beside a via at `c` between two layers; -1 when none does. */
    const groupAt = (c: number, la: number, lb: number, fixed: boolean, first = 0): number => {
      const i = c % W, j = (c / W) | 0, maps = fixed ? tierFixed : tierOwners, ok = fixed ? viaOkFixed : viaOk;
      for (let s = first; s < shapes.length; s++) {
        const fits = shapes[s].every(([di, dj]) => {
          const ni = i + di, nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= W || nj >= H) return false;
          const q = nj * W + ni;
          return ok(q) && onSmdPad[q] === 0 && passable(maps[linkTier], la * plane + q) && passable(maps[linkTier], lb * plane + q);
        });
        if (fits) return s;
      }
      return -1;
    };
    const ti = (r.x2 - x0) / g, tj = (r.y2 - y0) / g;
    const h = (i: number, j: number) => {
      const dx = Math.abs(i - ti), dy = Math.abs(j - tj);
      return 0.9 * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy));
    };
    const search = (rip: boolean): number => {
      const pass = rip ? openFixed : open;
      dist.fill(Infinity);
      from.fill(-1);
      settled.fill(0);
      const heap = new Heap();
      const seed = (s: number, cost: number) => {
        if (cost >= dist[s]) return;
        dist[s] = cost;
        const c = s % plane;
        heap.push(s, cost + h(c % W, (c / W) | 0));
      };
      for (const s of seeds) seed(s, 0);
      const ways = rip ? bare : now;
      for (const e of ways.values()) if (e.value === 1) seed(e.at, e.length / g);
      let expansions = 0;
      const ended = (at: number): number => {
        effort += expansions * STEP_MS;
        return at;
      };
      while (heap.size) {
        const at = heap.pop();
        if (self[at] === 2 || ways.get(at)?.value === 2) return ended(at);
        // A cell is pushed again whenever a shorter way to it turns up; only its first pop counts.
        if (settled[at]) continue;
        settled[at] = 1;
        if (++expansions > MAX_EXPANSIONS) break;
        const l = (at / plane) | 0;
        const c = at % plane;
        const i = c % W, j = (c / W) | 0;
        const d0 = dist[at];
        for (const [di, dj, base] of DIRS) {
          const ni = i + di, nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
          const nat = l * plane + nj * W + ni;
          if (!pass(nat)) continue;
          // No cutting the corner between two closed cells.
          if (di !== 0 && dj !== 0 && (!pass(l * plane + j * W + ni) || !pass(l * plane + nj * W + i))) continue;
          // Even layers prefer running left-right, odd layers up-down: this keeps the layers from fighting.
          const against = l % 2 === 0 ? dj !== 0 && di === 0 : di !== 0 && dj === 0;
          let step = base * (against ? 1.3 : 1);
          if (self[nat] === 0 && zoneNet[nat] !== 0 && zoneNet[nat] !== id) step += toll[nat];
          if (self[nat] === 0 && (cap[nat] !== 0 || !passable(rip ? fixedOwner : owner, nat))) step += NECK_COST;
          step += contested[nat];
          if (quiet) step += noise[nj * W + ni];
          if (rip && !open(nat)) step += RIP_COST;
          const nd = d0 + step;
          if (nd < dist[nat]) {
            dist[nat] = nd;
            from[nat] = at;
            heap.push(nat, nd + h(ni, nj));
          }
        }
        // Change layer: free through one of the net's own plated holes, otherwise by a new via. A trunk does
        // not go through a single via that happens to be there, and takes a place where its whole group fits.
        const free = thru[c] === 1 || (thru[c] === 2 && nVias === 1);
        if (free || ((rip ? viaOkFixed(c) : viaOk(c)) && !fuss?.noVia.has(c) && !noVia[c])) {
          for (let nl = 0; nl < L; nl++) {
            if (nl === l) continue;
            const nat = nl * plane + c;
            if (!pass(nat)) continue;
            if (!free && nVias > 1 && groupAt(c, l, nl, rip) < 0) continue;
            let nd = d0 + contested[nat] + (free ? 0.01 : ((zoneNet[nat] === id ? VIA_TO_POUR_COST : switchNets.has(r.net) ? VIA_COST * SWITCH_VIA : VIA_COST) * (1 + GROUP_COST * (nVias - 1)) + (onSmdPad[c] ? VIA_IN_PAD_COST : 0)) * viaScale);
            if (rip && ((!free && !viaOk(c)) || !open(nat))) nd += RIP_COST;
            if (nd < dist[nat]) {
              dist[nat] = nd;
              from[nat] = at;
              heap.push(nat, nd + h(i, j));
            }
          }
        }
      }
      return ended(-1);
    };
    /**
     * Whether everything the search could arrive at is shut in: nothing but a little free ground
     * round it, and none of it the copper the search starts from. Found by spreading out from
     * the far end over the same steps the search takes, which costs next to nothing, where the
     * search itself would first cover the whole board before it gave up. On a large board those
     * fruitless searches took most of the time, and they are what a fine pin that is boxed in
     * by its neighbours' tracks gives rise to.
     */
    const shutIn = (): boolean => {
      settled.fill(0);
      const stack: number[] = [];
      const put = (at: number): void => {
        if (settled[at]) return;
        settled[at] = 1;
        stack.push(at);
      };
      for (const at of painted) {
        if (stack.length > SHUT_IN) break;
        if (self[at] === 2) put(at);
      }
      for (const e of now.values()) if (e.value === 2) put(e.at);
      let seen = stack.length;
      while (stack.length) {
        if (seen > SHUT_IN) return false;
        const at = stack.pop()!;
        if (self[at] === 1 || now.get(at)?.value === 1) return false;
        const l = (at / plane) | 0, c = at % plane;
        const i = c % W, j = (c / W) | 0;
        for (const [di, dj] of DIRS) {
          const ni = i + di, nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
          const nat = l * plane + nj * W + ni;
          if (settled[nat] || !open(nat)) continue;
          if (di !== 0 && dj !== 0 && (!open(l * plane + j * W + ni) || !open(l * plane + nj * W + i))) continue;
          put(nat);
          seen++;
        }
        if (thru[c] === 1 || viaOk(c)) {
          for (let nl = 0; nl < L; nl++) {
            const nat = nl * plane + c;
            if (nl === l || settled[nat] || !open(nat)) continue;
            put(nat);
            seen++;
          }
        }
      }
      return true;
    };
    const boxed = shutIn();
    const goal = boxed ? -1 : search(false);
    if (goal < 0 && heavy) {
      opts.trace?.(`${r.net} ${r.from} > ${r.to}: no room for a ${w} mm track, trying the ordinary width`);
      slim.add(key);
      attempted.delete(key);
      continue;
    }
    // (A pin that measures asks twice for routes to be taken out of its way to its resistor, and is then joined like any other pad.)
    if (goal < 0 && routes.length && rips < MAX_RIPS && (ripsBy.get(key) ?? 0) < (kelvin ? SENSE_RIPS : RIPS_EACH)) {
      // Boxed in. Find the cheapest way through what the router laid itself and take those routes out.
      ripsBy.set(key, (ripsBy.get(key) ?? 0) + 1);
      const through = search(true);
      if (through >= 0) {
        const victims = new Set<Route>();
        // The stubs that leave the pads at either end need their room too.
        let first = through;
        while (from[first] >= 0) first = from[first];
        for (const e of [bare.get(first), bare.get(through)]) {
          if (!e) continue;
          for (const seg of e.segments) {
            const sp = trackPrim(seg);
            for (const rt of routes) {
              if (rt.net === r.net) continue;
              if (rt.tracks.some((t) => t.layer === layers[e.layer] && primGap(trackPrim(t), sp) < rules.clearance - 1e-6) || rt.vias.some((v) => primGap(viaPrim(v), sp) < rules.clearance - 1e-6)) victims.add(rt);
            }
          }
        }
        let prevLayer = -1, prevCell = -1;
        /** The routes that stand in the way of a track through a place, or of a via there. */
        const blame = (x: number, y: number, l: number, viaHere: boolean): void => {
          for (const rt of routes) {
            if (rt.net === r.net) continue;
            const near = (prim: Prim, reach: number) => primPointGap(prim, x, y) <= reach + 1e-6;
            const trackReach = rules.clearance + w / 2, viaSiteReach = rules.clearance + rules.viaDia / 2;
            if (
              rt.tracks.some((t) => (t.layer === layers[l] && near(trackPrim(t), trackReach)) || (viaHere && near(trackPrim(t), viaSiteReach))) ||
              rt.vias.some((v) => near(viaPrim(v), viaHere ? viaSiteReach : trackReach))
            ) victims.add(rt);
          }
        };
        for (let at = through; at >= 0; at = from[at]) {
          const l = (at / plane) | 0, c = at % plane;
          const x = cx(c % W), y = cy((c / W) | 0);
          const viaHere = prevCell === c && prevLayer !== l && !(thru[c] === 1 || (thru[c] === 2 && nVias === 1));
          // The other vias of a trunk's group need their room too.
          const beside = viaHere && nVias > 1 ? shapes[groupAt(c, l, prevLayer, true)] ?? [] : [];
          for (const [di, dj] of beside) {
            const q = c + dj * W + di;
            if (!viaOk(q) || !passable(tierOwners[linkTier], l * plane + q) || !passable(tierOwners[linkTier], prevLayer * plane + q)) blame(cx(q % W), cy((q / W) | 0), l, true);
          }
          // A step across a corner passes between two cells, and the search takes it only where both are free:
          // closed by what this run laid, they are as much in the way as a closed cell on the way itself.
          if (prevLayer === l) {
            const i = c % W, j = (c / W) | 0, pi = prevCell % W, pj = (prevCell / W) | 0;
            for (const q of i !== pi && j !== pj ? [pj * W + i, j * W + pi] : []) {
              if (open(l * plane + q)) continue;
              contested[l * plane + q] += CONTEST_COST;
              blame(cx(q % W), cy((q / W) | 0), l, false);
            }
          }
          prevLayer = l;
          prevCell = c;
          if (open(at) && !(viaHere && !viaOk(c))) continue;
          contested[at] += CONTEST_COST;
          blame(x, y, l, viaHere);
        }
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: boxed in, ripping up ${[...victims].map((v) => v.net).join(', ') || 'nothing (the way through is not blocked by routed copper)'}`);
        if (victims.size) {
          rips += victims.size;
          routes = routes.filter((rt) => !victims.has(rt));
          for (const rt of victims) attempted.delete(rt.key);
          unlay([...victims]);
          poursStale = board.zones.length > 0;
          // The copper this search was set up on has changed: come round again for the same connection, at once.
          attempted.delete(key);
          urgent.add(r.net);
          pending = { job: todo[0], view };
          continue;
        }
      }
    }
    if (goal < 0) {
      if (kelvin) {
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: no way of its own to the pad of the resistor it measures across, joining the net where it is nearest`);
        tapped.add(key);
        ripsBy.delete(key);
        attempted.delete(key);
      } else if (need) giveUp();
      else {
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: no way through`);
        result.failed.push({ net: r.net, from: r.from, to: r.to });
      }
      continue;
    }

    // Walk back from the goal, turning the cell path into straight segments and vias.
    const path: number[] = [];
    for (let at = goal; at >= 0; at = from[at]) path.push(at);
    path.reverse();
    const newTracks: Track[] = [];
    const newVias: Via[] = [];
    const pos = (at: number) => {
      const c = at % plane;
      return { l: (at / plane) | 0, x: cx(c % W), y: cy((c / W) | 0), c };
    };
    const addTrack = (layer: number, ax: number, ay: number, bx: number, by: number, width = w) => {
      if (Math.hypot(ax - bx, ay - by) < 1e-6) return;
      newTracks.push({ id: newId('t'), net: r.net, layer: layers[layer], width, x1: ax, y1: ay, x2: bx, y2: by });
    };
    /** Width a track may have at a cell: the widest there is room for, and on the net's own copper whatever fits. */
    const widthAt = (at: number): number => {
      const most = cap[at] ? Math.min(top, cap[at] - 1) : top;
      for (let k = most, lo = self[at] ? 0 : least[at]; k >= lo; k--) if (passable(tierOwners[k], at)) return tiers[k];
      return tiers[most];
    };
    const tol = 5e-4;
    /** Whether a new piece keeps the clearance from every other net on these layers. */
    const clears = (prim: Prim, on: readonly CopperLayer[]): boolean => {
      const b = primBBox(prim), k = rules.clearance;
      for (const it of foreign) {
        if (it.bbox.x1 > b.x2 + k || it.bbox.x2 < b.x1 - k || it.bbox.y1 > b.y2 + k || it.bbox.y2 < b.y1 - k) continue;
        if (on.some((l) => it.layers.includes(l)) && primGap(prim, it.prim) < k - tol) return false;
      }
      return true;
    };
    /**
     * The other vias of a trunk's group beside the one at a cell, each joined to it by a short piece on both
     * layers. False when no way of laying the group out is clear of everything: the grid said there was room,
     * and it is only roughly right.
     */
    const group = (v: Via, c: number, la: number, lb: number): boolean => {
      for (let s = groupAt(c, la, lb, false); s >= 0; s = groupAt(c, la, lb, false, s + 1)) {
        const more: Via[] = shapes[s].map(([di, dj], k) => ({ ...v, id: `${v.id}+${k + 1}`, x: cx((c % W) + di), y: cy(((c / W) | 0) + dj) }));
        const links: Track[] = more.flatMap((q) => [la, lb].map((l) => ({ id: newId('t'), net: r.net, layer: layers[l], width: linkWidth, x1: v.x, y1: v.y, x2: q.x, y2: q.y })));
        if (!more.every((q) => clears(viaPrim(q), layers)) || !links.every((t) => clears(trackPrim(t), [t.layer]))) continue;
        newVias.push(...more);
        newTracks.push(...links);
        return true;
      }
      return false;
    };
    let noGroup = -1;
    /** Centre of the pad or via of this net that covers a cell, so the track ends neatly on it. */
    const anchor = (at: number): { x: number; y: number } | null => {
      const p = pos(at);
      const hit = mine.find((it) => it.kind !== 'track' && !isFine(it) && it.layers.includes(layers[p.l]) && primPointGap(it.prim, p.x, p.y) <= g);
      return hit ? { x: hit.x, y: hit.y } : null;
    };
    let runStart = pos(path[0]);
    const leave = (e: Escape) => {
      for (const t of e.segments) addTrack(e.layer, t.x1, t.y1, t.x2, t.y2, t.width);
    };
    /** The piece from the middle of a pad to the cell beside it is as wide as fits at both: a pad narrower than the track has neighbours close by. */
    const onPad = (at: number, a: { x: number; y: number }): number => {
      const i = Math.round((a.x - x0) / g), j = Math.round((a.y - y0) / g);
      return i < 0 || j < 0 || i >= W || j >= H ? widthAt(at) : Math.min(widthAt(at), widthAt(((at / plane) | 0) * plane + j * W + i));
    };
    const e0 = self[path[0]] === 0 ? now.get(path[0]) : undefined;
    const a0 = e0 ? null : anchor(path[0]);
    if (e0) leave(e0);
    if (a0) addTrack(runStart.l, a0.x, a0.y, runStart.x, runStart.y, onPad(path[0], a0));
    let prev = runStart;
    let dirX = 0, dirY = 0, runWidth = w;
    for (let k = 1; k < path.length; k++) {
      const p = pos(path[k]);
      // The step from the last cell to this one is as wide as the tighter of the two allows.
      const stepWidth = Math.min(widthAt(path[k - 1]), widthAt(path[k]));
      if (p.l !== prev.l) {
        addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y, runWidth);
        if (!(thru[p.c] === 1 || (thru[p.c] === 2 && nVias === 1))) {
          // The vias of a trunk are counted by its current. The mark in their ids keeps more from being set beside them by its width.
          const v: Via = { id: `${newId('v')}${need ? '+0' : ''}`, net: r.net, x: p.x, y: p.y, dia: rules.viaDia, drill: rules.viaDrill };
          newVias.push(v);
          if (nVias > 1 && !group(v, p.c, prev.l, p.l)) noGroup = p.c;
        }
        runStart = p;
        dirX = dirY = 0;
      } else {
        const ndx = Math.sign(p.x - prev.x), ndy = Math.sign(p.y - prev.y);
        if ((dirX !== 0 || dirY !== 0) && (ndx !== dirX || ndy !== dirY || stepWidth !== runWidth)) {
          addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y, runWidth);
          runStart = prev;
        }
        dirX = ndx;
        dirY = ndy;
        runWidth = stepWidth;
      }
      prev = p;
    }
    addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y, runWidth);
    const e1 = self[goal] === 0 ? now.get(goal) : undefined;
    const a1 = e1 ? null : anchor(goal);
    if (e1) leave(e1);
    if (a1) addTrack(prev.l, prev.x, prev.y, a1.x, a1.y, onPad(goal, a1));

    /** A trunk that does not carry its current as it came out: the next time round goes without what held it back. */
    const again = (what: string): void => {
      fuss!.tries++;
      opts.trace?.(`${r.net} ${r.from} > ${r.to}: ${what}${fuss!.tries < TRUNK_TRIES ? ', trying another way' : ''}`);
      if (fuss!.tries < TRUNK_TRIES) attempted.delete(key);
      else giveUp();
    };
    if (noGroup >= 0) {
      fuss!.noVia.add(noGroup);
      again(`no room for ${nVias} vias side by side at (${cx(noGroup % W)},${cy((noGroup / W) | 0)})`);
      continue;
    }

    // Keep the route only if every piece clears every other net by the full rule.
    const others = foreign;
    let clean = true;
    for (let k = 0; k < newTracks.length && clean; k++) {
      // The grid is only roughly right about what fits between two of its points: a short piece that comes out
      // a hair too close is tried at the next width down before the whole route is given up.
      for (let t = newTracks[k]; ; ) {
        const tp = trackPrim(t);
        const tb = primBBox(tp);
        const hit = others.find((it) => it.layers.includes(t.layer) && !(it.bbox.x1 > tb.x2 + rules.clearance || it.bbox.x2 < tb.x1 - rules.clearance || it.bbox.y1 > tb.y2 + rules.clearance || it.bbox.y2 < tb.y1 - rules.clearance) && primGap(tp, it.prim) < rules.clearance - tol);
        // And off the edge of the board, its unplated holes and the areas without copper, as the grid keeps every piece that runs on it.
        if (!hit && onBoard(tp)) {
          newTracks[k] = t;
          break;
        }
        const less = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) <= SHORT ? [...tiers].reverse().find((v) => v < t.width - 1e-9) : undefined;
        if (less === undefined) {
          clean = false;
          opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, the track (${t.x1},${t.y1})-(${t.x2},${t.y2}) on ${t.layer} would be ${hit ? `${primGap(tp, hit.prim).toFixed(3)} mm from ${hit.label} (${hit.net || 'no net'})` : 'too near the edge of the board, an unplated hole or an area without copper'}`);
          break;
        }
        t = { ...t, width: less };
      }
    }
    for (const v of newVias) {
      if (!clean) break;
      const vp = viaPrim(v);
      const hit = others.find((it) => primGap(vp, it.prim) < rules.clearance - tol);
      if (hit) {
        clean = false;
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, the via at (${v.x},${v.y}) would be ${primGap(vp, hit.prim).toFixed(3)} mm from ${hit.label} (${hit.net || 'no net'})`);
      }
    }
    // Two layer changes within one route can still land next to each other.
    for (let a = 0; clean && a < newVias.length; a++) {
      for (let b = a + 1; b < newVias.length; b++) {
        if (Math.hypot(newVias[a].x - newVias[b].x, newVias[a].y - newVias[b].y) - rules.viaDrill >= rules.minHoleGap - tol) continue;
        clean = false;
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, two of its vias would be too close together at (${newVias[a].x},${newVias[a].y})`);
        break;
      }
    }
    if (!clean || (!newTracks.length && !newVias.length)) {
      if (kelvin) {
        tapped.add(key);
        attempted.delete(key);
      } else result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    const nextWork: Project = { ...work, board: { ...work.board, tracks: [...work.board.tracks, ...newTracks], vias: [...work.board.vias, ...newVias] } };
    const nextItems = copperItems(nextWork);
    if (need) {
      // A trunk is judged the way the rule check will judge it: what gets from the parts the current goes
      // through on the one side to those on the other, or into the pour, by every way there is now.
      effort += FLOW_MS;
      const fresh = new Set<string>([...newTracks, ...newVias].map((q) => q.id));
      const now2 = netCopper(poured.has(r.net) ? nextWork : unpouredBoard, r.net, nextItems);
      // What hangs together through the new copper, and on which side of it each piece was: 1 where the search began, 2 where it came to.
      const where = new Int8Array(now2.places.length), todo2: number[] = [];
      now2.places.forEach((pl, i) => {
        if (pl.item && fresh.has(pl.item.id)) todo2.push(i);
      });
      const reached = new Uint8Array(now2.places.length);
      for (const i of todo2) reached[i] = 1;
      while (todo2.length) {
        for (const k of now2.places[todo2.pop()!].next) {
          if (reached[k]) continue;
          reached[k] = 1;
          todo2.push(k);
        }
      }
      const sideA: Side = { wet: false, pads: new Map() }, sideB: Side = { wet: false, pads: new Map() };
      now2.places.forEach((pl, i) => {
        if (!reached[i] || (pl.item && fresh.has(pl.item.id))) return;
        // A piece of the pour belongs to the side that lay in it before; one that only the new copper reaches is where it arrives.
        const held = pl.item ? [pl.item] : pl.next.map((k) => now2.places[k].item).filter((it): it is CopperItem => !!it && !fresh.has(it.id));
        where[i] = held.some((it) => conn.cluster.get(it.key) === srcCluster) ? 1 : 2;
        const side = where[i] === 1 ? sideA : sideB, part = pl.item?.kind === 'pad' ? trunk!.pads.get(pl.item.label) : undefined;
        if (!pl.item) side.wet = true;
        if (part) side.pads.set(part, (side.pads.get(part) ?? 0) + 1);
      });
      const want = Math.min(brings(sideA), brings(sideB), trackAmps(rules, layers[0], w));
      // With the pours looked into, as the check does: a trunk that comes down into a strip of pour is no better than the strip.
      const fine2 = poured.has(r.net) ? withPourWidths(nextWork, now2, trunk!.amps, nextItems.filter((it) => it.kind === 'pad' && it.net === r.net && trunk!.pads.has(it.label))) : now2;
      // What the smaller side brings has to get from the parts and the pour of the one to those of the other.
      // In a pour is in its wide copper, or anywhere in it where it has none (a strip): whether a strip between two
      // parts carries the current is for the look at the end, which sees the parts.
      const endsOf = (which: 1 | 2): number[] => {
        const list: number[] = [], pours = new Set<NonNullable<Place['pour']>>();
        now2.places.forEach((pl, i) => {
          if (where[i] !== which) return;
          if (!pl.item || (pl.item.kind === 'pad' && trunk!.pads.has(pl.item.label))) list.push(i);
          if (!pl.item && pl.pour) pours.add(pl.pour);
        });
        for (const of of pours) {
          const own: number[] = [];
          for (let i = now2.places.length; i < fine2.places.length; i++) if (fine2.places[i].pour === of) own.push(i);
          const wide = own.filter((i) => fine2.places[i].wide);
          list.push(...(wide.length ? wide : own));
        }
        return list;
      };
      const from2 = endsOf(1), to2 = endsOf(2);
      const got = from2.length && to2.length ? carried(fine2, from2, to2, want / LEEWAY) : null;
      if (got && got.amps * LEEWAY < want * (1 - 1e-9)) {
        const narrow = got.narrow.map((i) => fine2.places[i].item).filter((it): it is CopperItem => !!it);
        for (const it of narrow) {
          if (!fresh.has(it.id)) fuss!.avoid.add(it.key);
          else if (it.kind === 'via') fuss!.noVia.add(Math.round((it.y - y0) / g) * W + Math.round((it.x - x0) / g));
        }
        // The pour of its own net is the narrow place, a strip too thin for this current: it is nowhere to arrive
        // then, and the next try lays a track all the way (beside the strip or over it: the two add up).
        if (got.narrow.some((i) => fine2.places[i].neck)) fuss!.noPour = true;
        // Its own track is the narrow place: it was let too far from a pad at less than its width.
        else if (!narrow.length || narrow.some((it) => fresh.has(it.id) && it.kind === 'track')) fuss!.safe /= 2;
        again(`as laid it would carry ${got.amps.toFixed(2)} A of ${want.toFixed(2)} A`);
        continue;
      }
    }

    // The search ends at the first copper of the net it meets, which need not be the pad this
    // connection was after. If that is so it has to come round again.
    if ((retaken.get(key) ?? 0) < 4) {
      retaken.set(key, (retaken.get(key) ?? 0) + 1);
      attempted.delete(key);
    }
    routes.push({ key, net: r.net, heavy: rank > 0 && rules.netWidths?.[r.net] === undefined, tracks: newTracks, vias: newVias, ...(kelvin ? { sense: heldBy(srcCluster).map((q) => (q.kind === 'pad' ? q.key : q.id)) } : {}) });
    urgent.delete(r.net);
    opts.trace?.(`${r.net} ${r.from} > ${r.to}: routed with ${newTracks.length} segments and ${newVias.length} vias`);
    work = nextWork;
    items = nextItems;
    moved(r.net);
    for (const t of newTracks) addObstacle(trackPrim(t), t.net, [t.layer]);
    for (const v of newVias) {
      addObstacle(viaPrim(v), v.net, layers);
      keepHoleGap({ pts: [v.x, v.y], r: v.drill / 2 }, 2);
    }
    for (const q of [...newTracks, ...newVias]) laid.add(q.id);
    poursStale = board.zones.length > 0;
    if (need && ways.size) {
      const lines = routes.filter((rt) => rt.net === r.net && rt.sense);
      opts.trace?.(`${r.net}: the ${lines.length === 1 ? 'track' : 'tracks'} of the ${lines.length === 1 ? 'pin that measures' : 'pins that measure'} there taken out, to be laid again round the copper of the current`);
      routes = routes.filter((rt) => !lines.includes(rt));
      for (const rt of lines) attempted.delete(rt.key);
      unlay(lines);
    }
  }
  // However the round ended, nothing too thin for its current is handed back.
  audits = Math.max(audits, AUDITS);
  audit();
  // Ground vias that were ripped up for a signal, or found no room the first time, get another try now.
  if (grounds.length && !result.byClock) ground();
  result.tracks = routes.flatMap((rt) => rt.tracks);
  result.vias = routes.flatMap((rt) => rt.vias);
  const forGround = routes.filter((rt) => rt.key.startsWith('ground|'));
  result.routed = routes.length - forGround.length;
  if (forGround.length) result.groundVias = forGround.reduce((n, rt) => n + rt.vias.length, 0);
  result.work = effort;
  if (switchers.length) result.power = routes.filter((rt) => rt.heavy).flatMap((rt) => rt.tracks.map((t) => t.id));

  // Whatever is still unconnected and was tried is reported once.
  const end = analyzeConnectivity(work, items);
  const left = end.ratsnest.filter((r) => !opts.nets || opts.nets.includes(r.net));
  // Why, where a trunk was left open: said of what is open at a part that was cut off.
  const holds = new Set<number>();
  for (const it of items) if (it.kind === 'pad' && cutOff.has(`${it.net}|${it.label}`)) holds.add(end.cluster.get(it.key)!);
  const sideOf = (net: string, label: string, x: number, y: number): boolean => {
    const it = items.find((q) => q.net === net && q.label === label && Math.abs(q.x - x) < 1e-6 && Math.abs(q.y - y) < 1e-6);
    return !!it && holds.has(end.cluster.get(it.key)!);
  };
  result.failed = left.map((r) => ({ net: r.net, from: r.from, to: r.to, ...(whyOpen.has(r.net) && (sideOf(r.net, r.from, r.x1, r.y1) || sideOf(r.net, r.to, r.x2, r.y2)) ? { why: whyOpen.get(r.net) } : {}) }));
  if (ungrounded.length) [result.ungrounded, result.groundLack] = [ungrounded, lacking];
  return result;
}
