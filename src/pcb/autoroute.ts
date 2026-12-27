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
// tracks it laid itself, rips those up, routes the boxed-in connection, and
// puts the ripped ones back in the queue.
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
// It is meant for ordinary boards. Differential pairs and length matching are
// beyond it.
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { outlineToPoly, pointInPoly, pointPolyEdgeDist, polyArea } from '../core/geom';
import { type Prim, copperLayers, padHole, primBBox, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { analyzeConnectivity, copperItems, courtyardBBox, type CopperItem, type RatLine } from '../core/board';
import { boardHoles } from '../core/drc';
import { planeLayers, pointInFill, zoneFills } from '../core/zones';
import { trackWidthOf } from '../core/heat';
import { keepoutAreas } from '../core/keepout';
import { findSwitchers, powerNets } from '../core/switcher';
import { findFootprint } from '../library';
import { trimLooseEnds } from './looseEnds';
import { carriesPower, finishPower, powerPads, POWER_WIDTH } from './powerCopper';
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
  failed: { net: string; from: string; to: string }[];
  /** Stopped before it had tried everything: the work allowed was used up, or the clock stepped in. */
  timedOut: boolean;
  /** It was the clock (or the person) that stopped it, so another run may come out differently. */
  byClock?: boolean;
  /** The work put in, in the milliseconds of `timeBudgetMs`. */
  work?: number;
  /** Ids of the tracks laid for the current of a switching regulator, while the copper is not finished yet. */
  power?: string[];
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
/** A round on the grid twice as fine takes about this many times the work of one before. */
const FINER = 3;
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
      continue;
    }
    out = { ...out, tracks: [...out.tracks, ...fine.tracks], vias: [...out.vias, ...fine.vias], routed: out.routed + fine.routed, ...(out.power || fine.power ? { power: [...(out.power ?? []), ...(fine.power ?? [])] } : {}) };
    board = withAll(out);
    open = analyzeConnectivity(board).ratsnest.filter(mine);
    out.failed = open.map((q) => ({ net: q.net, from: q.from, to: q.to }));
    opts.trace?.(`fine pass: ${r.net} ${r.from} > ${r.to}: routed, ${open.length} open`);
    opts.onBetter?.(finish(project, out, opts));
  }
  return { ...out, work: spent, byClock };
}

const finish = (project: Project, r: AutorouteResult, opts: AutorouteOptions): AutorouteResult => moreVias(project, finishPower(project, trimLooseEnds(project, r), opts.nets));

/**
 * How much work the router is given for a board, ms: three quarters of a minute, and a quarter of a
 * second more for every connection there is to make, so that a large board gets all of them tried
 * at least once (what a round that is cut short leaves open is a matter of how far it got).
 */
export const routeBudget = (project: Project): number => Math.min(180_000, 45_000 + 250 * analyzeConnectivity(project).ratsnest.length);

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
  const isPowerPad = powerPads(project, switchers);
  const isPower = carriesPower(isPowerPad);
  const heavyNets = new Set(switchers.flatMap(powerNets));
  const powerWidth = Math.max(rules.trackWidth, POWER_WIDTH);
  /** Connections between the power parts of a regulator, the most critical ones first; 0 for all others. */
  const rankOf = (r: RatLine): number => {
    if (!switchers.length || !isPower(r)) return 0;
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
  const widths = [...new Set([neck, rules.trackWidth, ...[...netNames].map(widthOf), ...(switchers.length ? [powerWidth] : [])])].sort((a, b) => a - b);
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
  const plain = new Map<string, ReturnType<typeof analyzeConnectivity>>(), trunks = new Map<string, ReturnType<typeof analyzeConnectivity>>(), filled = new Map<string, ReturnType<typeof analyzeConnectivity>>();
  const plainOf = (net: string) => plain.get(net) ?? plain.set(net, analyzeConnectivity(unpouredBoard, itemsOf.get(net) ?? [])).get(net)!;
  const trunkOf = (net: string) => trunks.get(net) ?? trunks.set(net, analyzeConnectivity(unpouredBoard, (itemsOf.get(net) ?? []).filter((it) => it.kind !== 'pad' || isPowerPad(it.net, it.label)))).get(net)!;
  const filledOf = (net: string) => filled.get(net) ?? filled.set(net, analyzeConnectivity(work, itemsOf.get(net) ?? [])).get(net)!;
  /** New copper of one net, or of any when none is named: what was known about it no longer holds. Pours change with any copper. */
  const moved = (net?: string): void => {
    regroup();
    filled.clear();
    if (net === undefined) {
      plain.clear();
      trunks.clear();
    } else {
      plain.delete(net);
      trunks.delete(net);
    }
  };
  // Everything marked so far was on the board before the router started and stays put.
  // What the router adds goes on top, and can be taken off again by starting from this copy.
  const fixedOwners = new Map<number, Int32Array>([...owners].map(([w, o]) => [w, o.slice()]));
  const fixedViaOwner = viaOwner.slice();
  interface Route { key: string; net: string; heavy: boolean; tracks: Track[]; vias: Via[] }
  let routes: Route[] = [];
  let rips = 0;
  const ripsBy = new Map<string, number>();
  const contested = new Float32Array(plane * L);
  /** Power connections for which there was no room at the full width. */
  const slim = new Set<string>();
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
  const zoneNet = new Int32Array(plane * L);
  const zoneIsland = new Int32Array(plane * L);
  const toll = new Float32Array(plane * L);
  const tollOf = board.zones.map((z) => (Math.abs(polyArea(z.pts)) < 0.6 * boardSize ? SUPPLY_POUR_COST : POUR_COST));
  let zones: { z: Project['board']['zones'][number]; zi: number; l: number; fill: number[][][] }[] = [];
  const samplePours = (fills: ReturnType<typeof zoneFills>) => {
    zoneNet.fill(0);
    zoneIsland.fill(0);
    zones = board.zones.map((z, zi) => ({ z, zi, l: layers.indexOf(z.layer), fill: fills.get(z.id) ?? [] })).filter((q) => q.l >= 0 && q.fill.length);
    const xs: number[] = [];
    for (const { z, zi, l, fill } of zones) {
      const zid = idOf(z.net);
      fill.forEach((region, ri) => {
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
            }
          }
        }
      });
    }
  };
  samplePours(zoneFills(work));
  let poursStale = false;

  const poured = new Set(board.zones.map((z) => z.net));
  const dist = new Float32Array(plane * L);
  const from = new Int32Array(plane * L);
  const settled = new Uint8Array(plane * L); // popped once already: its distance is final
  const self = new Uint8Array(plane * L); // 1 = own copper in the source cluster, 2 = own copper elsewhere (a goal)
  const painted: number[] = []; // the cells of `self` that are set, so that they need not be looked for
  const thru = new Uint8Array(plane); // own plated hole: change layer here without a new via
  const noise = new Float32Array(plane);
  const inNeckZone = new Uint8Array(plane);
  const openNeckZone = (x: number, y: number) => {
    const i0 = Math.max(0, Math.ceil((x - NECK_RANGE - x0) / g)), i1 = Math.min(W - 1, Math.floor((x + NECK_RANGE - x0) / g));
    const j0 = Math.max(0, Math.ceil((y - NECK_RANGE - y0) / g)), j1 = Math.min(H - 1, Math.floor((y + NECK_RANGE - y0) / g));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (Math.hypot(cx(i) - x, cy(j) - y) <= NECK_RANGE) inNeckZone[j * W + i] = 1;
  };
  /** Ids of the tracks and vias this run laid. */
  const laid = new Set<string>();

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
  const escapes = (pad: CopperItem, layer: number, id: number, w: number, nw: number, others: CopperItem[], maps: Map<number, Int32Array>): Omit<Escape, 'value'>[] => {
    const name = layers[layer];
    const far = ESCAPE_REACH + 3;
    const near = others.filter((o) => o.layers.includes(name) && o.bbox.x1 < pad.x + far && o.bbox.x2 > pad.x - far && o.bbox.y1 < pad.y + far && o.bbox.y2 > pad.y - far);
    const clear = (seg: { x1: number; y1: number; x2: number; y2: number; width: number }): boolean => {
      const sp = trackPrim(seg);
      return near.every((o) => primGap(sp, o.prim) >= rules.clearance - 4e-4);
    };
    const usable = (arr: Int32Array, at: number) => arr[at] === 0 || arr[at] === id;
    const wide = maps.get(w)!, slim = maps.get(nw)!;
    const { ux, uy, half, narrow } = padAxis(pad.prim);
    // As wide as the net wants, if the neighbours allow; never wider than the pad itself.
    const stubs = [...new Set([Math.min(w, narrow), 0.25, 0.2, nw].filter((v) => v >= nw - 1e-9 && v <= Math.min(w, Math.max(narrow, nw)) + 1e-9))].sort((a, b) => b - a);
    const out: Omit<Escape, 'value'>[] = [];
    for (const dir of [1, -1]) {
      let fallback: Omit<Escape, 'value'> | null = null, found: Omit<Escape, 'value'> | null = null;
      for (let d = Math.max(0, half - 0.1); d <= half + ESCAPE_REACH && !found; d += 0.1) {
        const ex = pad.x + dir * ux * d, ey = pad.y + dir * uy * d;
        const width = stubs.find((v) => clear({ x1: pad.x, y1: pad.y, x2: ex, y2: ey, width: v }));
        if (width === undefined) break; // something is in the way, and stays in the way further out
        const i0 = Math.floor((ex - x0) / g), j0 = Math.floor((ey - y0) / g);
        const cells = [[i0, j0], [i0 + 1, j0], [i0, j0 + 1], [i0 + 1, j0 + 1]]
          .filter(([i, j]) => i >= 0 && j >= 0 && i < W && j < H)
          .map(([i, j]) => ({ i, j, off: Math.hypot(cx(i) - ex, cy(j) - ey) }))
          .sort((a, b) => a.off - b.off);
        for (const { i, j, off } of cells) {
          const at = layer * plane + j * W + i;
          const roomy = usable(wide, at);
          if (!roomy && (fallback || !usable(slim, at))) continue;
          const joint = { x1: ex, y1: ey, x2: cx(i), y2: cy(j), width };
          if (off > 1e-6 && !clear(joint)) continue;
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

  const heavyOrder = [...new Set(items.filter((it) => it.kind === 'pad' && heavyNets.has(it.net) && isPowerPad(it.net, it.label)).map((it) => it.net))];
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
    const queue = (ratsnest: RatLine[]) => ratsnest
      .filter((r) => !opts.nets || opts.nets.includes(r.net))
      .map((r) => ({ r, rank: rankOf(r), key: `${r.net}|${r.x1.toFixed(3)},${r.y1.toFixed(3)}|${r.x2.toFixed(3)},${r.y2.toFixed(3)}`, len: Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * shuffle(r.net, r.from, r.to) }))
      .filter((t) => !attempted.has(t.key))
      // Nets that got boxed in go first, then those that failed in earlier rounds, then the currents of a regulator, then shortest first.
      .sort((a, b) => Number(urgent.has(b.r.net)) - Number(urgent.has(a.r.net)) || (failures.get(b.r.net) ?? 0) - (failures.get(a.r.net) ?? 0) || b.rank - a.rank || a.len - b.len);
    // Nets with a pour go last: they mostly need a via dropped somewhere free, which is easy to
    // find once the signals are in place, whereas an early via beside a pad can block its
    // neighbours' way out. It also means the pours, which take long to work out, need not be
    // refilled after every signal track: until their turn comes they are simply left out.
    const wanted = (net: string): boolean => !opts.nets || opts.nets.includes(net);
    let view = plainOf;
    let todo = queue(netOrder.filter((n) => !poured.has(n) && wanted(n)).flatMap((n) => plainOf(n).ratsnest));
    let trunkOnly = false;
    if (todo.length && heavyNets.size) {
      // The power parts of a regulator are joined to each other first, as if nothing else were on
      // their nets. Otherwise the shortest way from coil to connector may lead over the pad of
      // some resistor, and the whole current with it.
      const trunk = queue(heavyOrder.filter((n) => !poured.has(n) && wanted(n)).flatMap((n) => trunkOf(n).ratsnest));
      if (trunk.length) {
        todo = trunk;
        trunkOnly = true;
        view = trunkOf;
      }
    }
    if (!todo.length && poured.size) {
      todo = queue(netOrder.filter((n) => poured.has(n) && wanted(n)).flatMap((n) => filledOf(n).ratsnest));
      view = filledOf;
      if (poursStale) samplePours(zoneFills(work));
      poursStale = false;
    }
    if (!todo.length) break;
    const { r, key, rank } = todo[0];
    const conn = view(r.net);
    effort += TRY_MS + ITEM_MS * items.length + CELL_MS * plane * L;
    attempted.add(key);
    const id = idOf(r.net);
    // A width set by the person always holds.
    const heavy = rank > 0 && rules.netWidths?.[r.net] === undefined && !slim.has(key);
    const w = heavy ? powerWidth : widthOf(r.net);
    const owner = owners.get(w)!;
    const mine = items.filter((it) => it.net === r.net && !(trunkOnly && it.kind === 'pad' && !isPowerPad(it.net, it.label)));
    // Pads of the net too narrow for a track of its width: the end of a sense line on a supply net, a
    // small resistor, the pin of a chip. The track may narrow on its way to them instead of failing.
    const tight = heavy ? [] : mine.filter((it) => it.kind === 'pad' && padAxis(it.prim).narrow < w - 1e-9);
    const fits = tight.length && !mine.some(isFine) ? Math.min(...tight.map((it) => padAxis(it.prim).narrow)) : 0;
    // Beside its pads a wide track may shrink: to the ordinary width, to the widest in use that such a pad
    // takes, or to the neck width if they are fine.
    const nw = heavy ? Math.min(!mine.some(isFine) ? rules.trackWidth : neck, w) : Math.min(w, Math.max(neck, ...widths.filter((v) => v <= fits + 1e-9)));
    const neckOwner = owners.get(nw)!;
    const passable = (arr: Int32Array, at: number) => arr[at] === 0 || arr[at] === id;
    const srcItem = mine.find((it) => it.label === r.from && Math.abs(it.x - r.x1) < 1e-6 && Math.abs(it.y - r.y1) < 1e-6) ?? mine.find((it) => it.label === r.from);
    if (!srcItem || id === BLOCKED) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }
    const srcCluster = conn.cluster.get(srcItem.key);

    // Paint this net's own copper: where the search may start, and where it may finish.
    for (const at of painted) self[at] = 0;
    painted.length = 0;
    thru.fill(0);
    const paint = (prim: Prim, layerIdx: number[], value: number, isThru: boolean) => {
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
            if (!isThru && !passable(owner, at) && !passable(neckOwner, at)) continue;
            own(at, value);
            any = true;
          }
          if (isThru) thru[j * W + i] = 1;
        }
      }
      return any;
    };
    const seeds: number[] = [];
    /** Mark a cell as copper of this net: 1 where the search starts, 2 where it may arrive. */
    const own = (at: number, value: number): void => {
      if (self[at] === 0) painted.push(at);
      self[at] = value;
    };
    inNeckZone.fill(0);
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
    for (const it of mine) {
      const li = it.layers.map((l) => layers.indexOf(l)).filter((l) => l >= 0);
      const inSource = conn.cluster.get(it.key) === srcCluster;
      const fine = isFine(it);
      const covered = !fine && paint(it.prim, li, inSource ? 1 : 2, li.length > 1);
      if (fine) {
        // Off the grid: leave along the pad's own axis instead.
        openNeckZone(it.x, it.y);
        for (const [found, against, maps] of [[now, foreign, owners], [bare, foreignFixed, fixedOwners]] as const) {
          for (const e of escapes(it, li[0], id, w, nw, against, maps)) if (!found.has(e.at)) found.set(e.at, { ...e, value: inSource ? 1 : 2 });
        }
      }
      if (!covered && !fine && it.kind !== 'track') {
        // A pad narrower than the grid: use the nearest cell so it can still be reached or left.
        // Not so a short track between the grid lines: a route that ended there would not touch it.
        const i = Math.round((it.x - x0) / g), j = Math.round((it.y - y0) / g);
        if (i >= 0 && j >= 0 && i < W && j < H && Math.hypot(cx(i) - it.x, cy(j) - it.y) <= g) {
          for (const l of li) own(l * plane + j * W + i, inSource ? 1 : 2);
          if (li.length > 1) thru[j * W + i] = 1;
        }
      }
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
    if (poured.has(r.net)) {
      for (let at = 0; at < plane * L; at++) {
        if (zoneNet[at] !== id || self[at] || (owner[at] !== 0 && owner[at] !== id)) continue;
        own(at, sourceIslands.has(zoneIsland[at]) ? 1 : 2);
      }
    }
    for (const at of painted) if (self[at] === 1) seeds.push(at);
    // In the order of the board, whatever order the copper was painted in: the search takes them as they come.
    seeds.sort((a, b) => a - b);
    if (!seeds.length && ![...bare.values()].some((e) => e.value === 1)) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    // A* from the source copper to any other copper of the net. In rip mode the search may also
    // push through cells that only the router's own earlier tracks and vias close, at a price.
    const fixedOwner = fixedOwners.get(w)!;
    const fixedNeckOwner = fixedOwners.get(nw)!;
    /** A cell on a plane of another net: no track goes there. */
    const barred = (at: number): boolean => {
      const p = planeOf[(at / plane) | 0];
      return p !== 0 && p !== id;
    };
    const open = (at: number) => self[at] !== 0 || (!barred(at) && (passable(owner, at) || (inNeckZone[at % plane] === 1 && passable(neckOwner, at))));
    const openFixed = (at: number) => self[at] !== 0 || (!barred(at) && (passable(fixedOwner, at) || (inNeckZone[at % plane] === 1 && passable(fixedNeckOwner, at))));
    const viaOk = (c: number) => (viaOwner[c] === 0 || viaOwner[c] === id) && holeNear[c] === 0;
    // Only other nets are ripped up, so a hole of the same net in the way counts as fixed.
    const viaOkFixed = (c: number) => (fixedViaOwner[c] === 0 || fixedViaOwner[c] === id) && (holeNear[c] === 0 || (holeNear[c] === 2 && viaOwner[c] !== 0 && viaOwner[c] !== id));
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
          if (self[nat] === 0 && !passable(rip ? fixedOwner : owner, nat)) step += NECK_COST;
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
        // Change layer: free through one of the net's own plated holes, otherwise by a new via.
        const free = thru[c] === 1;
        if (free || (rip ? viaOkFixed(c) : viaOk(c))) {
          for (let nl = 0; nl < L; nl++) {
            if (nl === l) continue;
            const nat = nl * plane + c;
            if (!pass(nat)) continue;
            let nd = d0 + contested[nat] + (free ? 0.01 : ((zoneNet[nat] === id ? VIA_TO_POUR_COST : switchNets.has(r.net) ? VIA_COST * SWITCH_VIA : VIA_COST) + (onSmdPad[c] ? VIA_IN_PAD_COST : 0)) * viaScale);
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
    if (goal < 0 && routes.length && rips < MAX_RIPS && (ripsBy.get(key) ?? 0) < RIPS_EACH) {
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
        for (let at = through; at >= 0; at = from[at]) {
          const l = (at / plane) | 0, c = at % plane;
          const x = cx(c % W), y = cy((c / W) | 0);
          const viaHere = prevCell === c && prevLayer !== l && thru[c] !== 1;
          prevLayer = l;
          prevCell = c;
          if (open(at) && !(viaHere && !viaOk(c))) continue;
          contested[at] += CONTEST_COST;
          for (const rt of routes) {
            if (rt.net === r.net) continue;
            const near = (prim: Prim, reach: number) => primPointGap(prim, x, y) <= reach + 1e-6;
            const trackReach = rules.clearance + w / 2, viaSiteReach = rules.clearance + rules.viaDia / 2;
            if (
              rt.tracks.some((t) => (t.layer === layers[l] && near(trackPrim(t), trackReach)) || (viaHere && near(trackPrim(t), viaSiteReach))) ||
              rt.vias.some((v) => near(viaPrim(v), viaHere ? viaSiteReach : trackReach))
            ) victims.add(rt);
          }
        }
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: boxed in, ripping up ${[...victims].map((v) => v.net).join(', ') || 'nothing (the way through is not blocked by routed copper)'}`);
        if (victims.size) {
          rips += victims.size;
          routes = routes.filter((rt) => !victims.has(rt));
          for (const rt of victims) attempted.delete(rt.key);
          unlay([...victims]);
          poursStale = board.zones.length > 0;
          // The copper this search was set up on has changed: come round again for the same connection.
          attempted.delete(key);
          urgent.add(r.net);
          continue;
        }
      }
    }
    if (goal < 0) {
      opts.trace?.(`${r.net} ${r.from} > ${r.to}: no way through`);
      result.failed.push({ net: r.net, from: r.from, to: r.to });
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
    /** Width a track may have at a cell. */
    const widthAt = (at: number): number => (passable(owner, at) || !passable(neckOwner, at) ? w : nw);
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
    const e0 = self[path[0]] === 0 ? now.get(path[0]) : undefined;
    const a0 = e0 ? null : anchor(path[0]);
    if (e0) leave(e0);
    if (a0) addTrack(runStart.l, a0.x, a0.y, runStart.x, runStart.y, widthAt(path[0]));
    let prev = runStart;
    let dirX = 0, dirY = 0, runWidth = w;
    for (let k = 1; k < path.length; k++) {
      const p = pos(path[k]);
      // The step from the last cell to this one is as wide as the tighter of the two allows.
      const stepWidth = Math.min(widthAt(path[k - 1]), widthAt(path[k]));
      if (p.l !== prev.l) {
        addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y, runWidth);
        if (thru[p.c] !== 1) newVias.push({ id: newId('v'), net: r.net, x: p.x, y: p.y, dia: rules.viaDia, drill: rules.viaDrill });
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
    if (a1) addTrack(prev.l, prev.x, prev.y, a1.x, a1.y, widthAt(goal));

    // Keep the route only if every piece clears every other net by the full rule.
    const others = items.filter((it) => it.net !== r.net);
    const tol = 5e-4;
    let clean = true;
    for (const t of newTracks) {
      const tp = trackPrim(t);
      const tb = primBBox(tp);
      for (const it of others) {
        if (!it.layers.includes(t.layer)) continue;
        if (it.bbox.x1 > tb.x2 + rules.clearance || it.bbox.x2 < tb.x1 - rules.clearance || it.bbox.y1 > tb.y2 + rules.clearance || it.bbox.y2 < tb.y1 - rules.clearance) continue;
        if (primGap(tp, it.prim) < rules.clearance - tol) {
          clean = false;
          opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, the track (${t.x1},${t.y1})-(${t.x2},${t.y2}) on ${t.layer} would be ${primGap(tp, it.prim).toFixed(3)} mm from ${it.label} (${it.net || 'no net'})`);
          break;
        }
      }
      if (!clean) break;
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
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    // The search ends at the first copper of the net it meets, which need not be the pad this
    // connection was after. If that is so it has to come round again.
    if ((retaken.get(key) ?? 0) < 4) {
      retaken.set(key, (retaken.get(key) ?? 0) + 1);
      attempted.delete(key);
    }
    routes.push({ key, net: r.net, heavy: rank > 0 && rules.netWidths?.[r.net] === undefined, tracks: newTracks, vias: newVias });
    urgent.delete(r.net);
    opts.trace?.(`${r.net} ${r.from} > ${r.to}: routed with ${newTracks.length} segments and ${newVias.length} vias`);
    work = { ...work, board: { ...work.board, tracks: [...work.board.tracks, ...newTracks], vias: [...work.board.vias, ...newVias] } };
    items = copperItems(work);
    moved(r.net);
    for (const t of newTracks) addObstacle(trackPrim(t), t.net, [t.layer]);
    for (const v of newVias) {
      addObstacle(viaPrim(v), v.net, layers);
      keepHoleGap({ pts: [v.x, v.y], r: v.drill / 2 }, 2);
    }
    for (const q of [...newTracks, ...newVias]) laid.add(q.id);
    poursStale = board.zones.length > 0;
  }
  result.tracks = routes.flatMap((rt) => rt.tracks);
  result.vias = routes.flatMap((rt) => rt.vias);
  result.routed = routes.length;
  result.work = effort;
  if (switchers.length) result.power = routes.filter((rt) => rt.heavy).flatMap((rt) => rt.tracks.map((t) => t.id));

  // Whatever is still unconnected and was tried is reported once.
  const left = analyzeConnectivity(work, items).ratsnest.filter((r) => !opts.nets || opts.nets.includes(r.net));
  result.failed = left.map((r) => ({ net: r.net, from: r.from, to: r.to }));
  return result;
}
