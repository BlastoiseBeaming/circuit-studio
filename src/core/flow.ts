// The copper of one net as places a current goes through, each good for so many amperes, and how
// much gets from some pads to others when every way is used at once. Ways side by side add up (two
// vias carry twice what one does), which the widest single way through the copper cannot tell.
import type { Project } from './types';
import { type CopperItem, candidatePairs, sharesLayer } from './board';
import { copperOf, isInner, neckAmps, RISE, trackAmps, viaAmps } from './ampacity';
import { primGap, primPointGap } from './shapes';
import { pointInFill, zoneFills } from './zones';

export interface Place {
  /** The pad, track or via; null for a piece of a pour. */
  item: CopperItem | null;
  /** What it carries at the usual rise, A. Pads and pours take whatever comes. */
  amps: number;
  next: number[];
  /** For a piece of a pour: which pour, and which piece of its fill. */
  pour?: { zone: string; piece: number };
}

export interface NetCopper {
  net: string;
  places: Place[];
  at: Map<CopperItem, number>;
}

/** Two pieces of track follow one another where their ends are no further apart than this, mm. */
const MEET = 0.02;
/** A neck counts as at least this long, mm, and no longer as one from this many mm of length per mm of width on. */
const NECK_LEAST = 0.05, NECK_MOST = 100;

/** Where a pour is asked whether it holds an item: a track at both ends and in the middle. */
const spots = (n: CopperItem): [number, number][] => (n.kind === 'track' ? [[n.x, n.y], [n.prim.pts[0], n.prim.pts[1]], [n.prim.pts[2], n.prim.pts[3]]] : [[n.x, n.y]]);

/** The copper of a net, joined as it lies: items that touch on a layer, and whatever one piece of a pour holds. */
export function netCopper(project: Project, net: string, items: CopperItem[]): NetCopper {
  const { board } = project, { rules } = board;
  const own = items.filter((i) => i.net === net);
  const places: Place[] = own.map((item) => ({ item, amps: Infinity, next: [] }));
  const at = new Map(own.map((n, i): [CopperItem, number] => [n, i]));
  const join = (a: number, b: number): void => {
    places[a].next.push(b);
    places[b].next.push(a);
  };
  candidatePairs(own, 0.01, (a, b) => {
    if (sharesLayer(a, b) && primGap(a.prim, b.prim) <= 0.005) join(at.get(a)!, at.get(b)!);
  });

  const cu = copperOf(rules);
  const ozOf = (n: CopperItem): number => (isInner(n.layers[0]) ? cu.inner : cu.outer);
  // Where it ends on a pad, a short piece carries more than its width says: the pad takes its heat. A neck is
  // often several pieces in a row (a stub out of the pad, a bend, a wider piece), and the heat of all of them goes
  // the same way: what counts is the sum of length over width from the pad on, `lead`, in mm per mm.
  const lead = new Float64Array(2 * own.length).fill(Infinity);
  const runs: { i: number; way: 0 | 1; lead: number }[] = [];
  own.forEach((n, i) => {
    if (n.kind === 'via') places[i].amps = viaAmps(n.drill ?? rules.viaDrill);
    if (n.kind !== 'track') return;
    const [x1, y1, x2, y2] = n.prim.pts, width = 2 * n.prim.r;
    let amps = trackAmps(rules, n.layers[0], width);
    const pads = places[i].next.map((k) => places[k].item!).filter((p) => p.kind === 'pad');
    const onPad = (x: number, y: number): boolean => pads.some((p) => primPointGap(p.prim, x, y) <= 0);
    const at = [onPad(x1, y1), onPad(x2, y2)], ends = Number(at[0]) + Number(at[1]);
    if (ends) {
      const STEPS = 16;
      let free = 0;
      for (let s = 0; s <= STEPS; s++) if (!onPad(x1 + ((x2 - x1) * s) / STEPS, y1 + ((y2 - y1) * s) / STEPS)) free++;
      const clear = (Math.hypot(x2 - x1, y2 - y1) * free) / (STEPS + 1);
      // Between two pads it cools at both ends, and nothing goes on from it.
      if (ends === 2) amps = Math.max(amps, neckAmps(width, clear, RISE, ozOf(n), 2));
      else runs.push({ i, way: at[0] ? 0 : 1, lead: Math.max(clear, NECK_LEAST) / width });
    }
    places[i].amps = amps;
  });
  // From each pad along the pieces that follow one another end to end on its layer, the shortest lead first.
  const endOf = (n: CopperItem, far: 0 | 1): [number, number] => [n.prim.pts[far * 2], n.prim.pts[far * 2 + 1]];
  while (runs.length) {
    let least = 0;
    for (let k = 1; k < runs.length; k++) if (runs[k].lead < runs[least].lead) least = k;
    const run = runs.splice(least, 1)[0];
    if (run.lead >= lead[2 * run.i + run.way]) continue;
    lead[2 * run.i + run.way] = run.lead;
    const n = own[run.i], [fx, fy] = endOf(n, run.way === 0 ? 1 : 0);
    places[run.i].amps = Math.max(places[run.i].amps, neckAmps(1, run.lead, RISE, ozOf(n)));
    for (const k of places[run.i].next) {
      const m = own[k];
      // Whatever touches a track is on its layer: a track has one.
      if (!m || m.kind !== 'track') continue;
      for (const way of [0, 1] as const) {
        const [x, y] = endOf(m, way);
        if (Math.hypot(x - fx, y - fy) > MEET) continue;
        const [bx, by] = endOf(m, way === 0 ? 1 : 0);
        const more = run.lead + Math.hypot(bx - x, by - y) / (2 * m.prim.r);
        if (more < NECK_MOST && more < lead[2 * k + way]) runs.push({ i: k, way, lead: more });
      }
    }
  }

  const pours = board.zones.filter((z) => !z.keepout && z.net === net);
  if (pours.length) {
    const fills = zoneFills(project);
    for (const z of pours) {
      const fill = fills.get(z.id) ?? [], pieces = new Map<number, number>();
      own.forEach((n, i) => {
        if (!n.layers.includes(z.layer)) return;
        const held = new Set<number>();
        for (const [x, y] of spots(n)) {
          const k = pointInFill(fill, x, y);
          if (k < 0 || held.has(k)) continue;
          held.add(k);
          let p = pieces.get(k);
          if (p === undefined) {
            p = places.length;
            places.push({ item: null, amps: Infinity, next: [], pour: { zone: z.id, piece: k } });
            pieces.set(k, p);
          }
          join(p, i);
        }
      });
    }
  }
  return { net, places, at };
}

export interface Carried {
  /** What gets across, A: Infinity when nothing holds it back, 0 when the copper does not lead there. */
  amps: number;
  /** The places that hold it back: every way across goes through one of them. Empty when `enough` got across. */
  narrow: number[];
}

/** Stands for "whatever comes". */
const BIG = 1e9;

/**
 * How much current the copper carries from some places to others, all ways together, and where it is
 * held back. Stops as soon as `enough` gets across.
 */
export function carried(c: NetCopper, from: number[], to: number[], enough = Infinity): Carried {
  const n = c.places.length, goal = new Set(to);
  if (from.some((i) => goal.has(i))) return { amps: Infinity, narrow: [] };

  // One way that is wide enough all along settles it, which is the usual case.
  if (Number.isFinite(enough)) {
    const seen = new Uint8Array(n), todo = [...from];
    for (const i of from) seen[i] = 1;
    while (todo.length) {
      const i = todo.pop()!;
      if (goal.has(i)) return { amps: enough, narrow: [] };
      for (const k of c.places[i].next) {
        if (seen[k] || c.places[k].amps < enough) continue;
        seen[k] = 1;
        todo.push(k);
      }
    }
  }

  // Every place is a way in and a way out with what it carries between them; S feeds, T takes.
  const S = 2 * n, T = 2 * n + 1;
  const head = new Int32Array(2 * n + 2).fill(-1), next: number[] = [], dest: number[] = [], room: number[] = [];
  const edge = (a: number, b: number, amps: number): void => {
    dest.push(b); room.push(amps); next.push(head[a]); head[a] = dest.length - 1;
    dest.push(a); room.push(0); next.push(head[b]); head[b] = dest.length - 1;
  };
  c.places.forEach((p, i) => {
    edge(2 * i, 2 * i + 1, Math.min(p.amps, BIG));
    for (const k of p.next) edge(2 * i + 1, 2 * k, BIG);
  });
  for (const i of from) edge(S, 2 * i, BIG);
  for (const i of to) edge(2 * i + 1, T, BIG);

  const EPS = 1e-9, via = new Int32Array(2 * n + 2);
  let amps = 0;
  for (;;) {
    via.fill(-1);
    via[S] = -2;
    const todo = [S];
    for (let q = 0; q < todo.length && via[T] === -1; q++) {
      const a = todo[q];
      for (let e = head[a]; e >= 0; e = next[e]) {
        if (room[e] <= EPS || via[dest[e]] !== -1) continue;
        via[dest[e]] = e;
        todo.push(dest[e]);
      }
    }
    if (via[T] === -1) break;
    let more = Infinity;
    for (let a = T; a !== S; a = dest[via[a] ^ 1]) more = Math.min(more, room[via[a]]);
    for (let a = T; a !== S; a = dest[via[a] ^ 1]) {
      room[via[a]] -= more;
      room[via[a] ^ 1] += more;
    }
    amps += more;
    if (amps >= BIG / 2) return { amps: Infinity, narrow: [] };
    if (amps >= enough) return { amps, narrow: [] };
  }
  // What the last search still reached lies before the narrow place; a place it got into but not out of is it.
  const narrow: number[] = [];
  for (let i = 0; i < n; i++) if (via[2 * i] !== -1 && via[2 * i + 1] === -1) narrow.push(i);
  return { amps, narrow };
}

export interface Way {
  /** The places on the way in order, from one of those it starts at to one of those it leads to. */
  places: number[];
  /** What this way carries by itself: what its thinnest place does. */
  amps: number;
  /** The length of its tracks, mm. */
  length: number;
}

/**
 * The one way through the copper that carries most, and the shortest of those: what somebody who
 * follows the copper from the one to the other would walk along. Null where it does not lead there.
 * (What gets across by all ways together is `carried`; side by side they add up, and this is one of them.)
 */
export function bestWay(c: NetCopper, from: number[], to: number[]): Way | null {
  const n = c.places.length, goal = new Set(to);
  /** The places reached from the start through places good for at least `least`, each with the one it was reached from. */
  const walk = (least: number): { end: number; back: Int32Array } | null => {
    // Shortest first, by the length of track gone along, and by the number of pieces where that is the same.
    const back = new Int32Array(n).fill(-1), cost = new Float64Array(n).fill(Infinity), done = new Uint8Array(n);
    for (const i of from) if (c.places[i].amps >= least) cost[i] = 0;
    for (;;) {
      let i = -1;
      for (let k = 0; k < n; k++) if (!done[k] && cost[k] < Infinity && (i < 0 || cost[k] < cost[i])) i = k;
      if (i < 0) return null;
      if (goal.has(i)) return { end: i, back };
      done[i] = 1;
      for (const k of c.places[i].next) {
        if (done[k] || c.places[k].amps < least) continue;
        const more = cost[i] + lengthOf(c.places[k]) + 1e-6;
        if (more < cost[k]) {
          cost[k] = more;
          back[k] = i;
        }
      }
    }
  };
  // The most that one way carries: the largest of the figures places are good for at which the copper still leads there.
  const steps = [...new Set(c.places.map((p) => p.amps))].sort((a, b) => a - b);
  let lo = 0, hi = steps.length - 1;
  if (!walk(steps[0] ?? 0)) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (walk(steps[mid])) lo = mid;
    else hi = mid - 1;
  }
  const found = walk(steps[lo])!, places: number[] = [];
  for (let i = found.end; i >= 0; i = found.back[i]) places.unshift(i);
  return { places, amps: steps[lo], length: places.reduce((s, i) => s + lengthOf(c.places[i]), 0) };
}

/** How far a current goes along a place: the length of a track, and nothing for a pad, a via or a pour. */
const lengthOf = (p: Place): number => (p.item?.kind === 'track' ? Math.hypot(p.item.prim.pts[2] - p.item.prim.pts[0], p.item.prim.pts[3] - p.item.prim.pts[1]) : 0);
