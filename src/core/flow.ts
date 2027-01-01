// The copper of one net as places a current goes through, each good for so many amperes, and how
// much gets from some pads to others when every way is used at once. Ways side by side add up (two
// vias carry twice what one does), which the widest single way through the copper cannot tell.
import type { Project } from './types';
import { type CopperItem, candidatePairs, sharesLayer } from './board';
import { copperOf, isInner, neckAmps, RISE, trackAmps, viaAmps, widthOn } from './ampacity';
import { type PourGraph, pourGraph } from './section';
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
  /**
   * For a narrow place in a pour (`withPourWidths`): where it is, how many mm of copper it has across, and about
   * how many mm the narrow stretch it lies in is long (Infinity where no wide copper or pad is at either end).
   */
  neck?: { x: number; y: number; width: number; length: number };
  /** For a part of a pour (`withPourWidths`): that it is wide copper, with room to take heat and to arrive in. */
  wide?: boolean;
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
/**
 * Where a pad lies, for the copper of a pour under it: its middle, and points towards its rim all round. A pad
 * is metal all over: current that comes in through it is in every bit of pour it covers.
 */
function padSpots(n: CopperItem): [number, number][] {
  const out: [number, number][] = [[n.x, n.y]], { pts, r } = n.prim;
  if (pts.length <= 2) for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) out.push([n.x + dx * r * 0.7, n.y + dy * r * 0.7]);
  else {
    for (let i = 0; i < pts.length; i += 2) {
      const j = (i + 2) % pts.length;
      out.push([n.x + (pts[i] - n.x) * 0.9, n.y + (pts[i + 1] - n.y) * 0.9], [n.x + ((pts[i] + pts[j]) / 2 - n.x) * 0.9, n.y + ((pts[i + 1] + pts[j + 1]) / 2 - n.y) * 0.9]);
    }
  }
  return out;
}

/**
 * A narrow place opens into wide copper like a neck this many widths longer: the current has to draw together
 * there and the heat to spread out, which copper does no better than it carries along a neck.
 */
const MOUTH = 1;

/**
 * How far each place of a piece is from copper that takes its heat, along the copper, in widths (mm of length
 * per mm of width, as a neck of track is counted): from the wide parts and from the places where pads stand.
 */
function leads(inside: PourGraph, cool: number[]): Float64Array {
  const { places, beside } = inside, far = new Float64Array(places.length).fill(Infinity);
  // The nearest first: a heap of [how far, place].
  const heap: [number, number][] = [];
  const put = (d: number, p: number): void => {
    if (d >= far[p]) return;
    far[p] = d;
    let i = heap.push([d, p]) - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (heap[up][0] <= heap[i][0]) break;
      [heap[up], heap[i]] = [heap[i], heap[up]];
      i = up;
    }
  };
  places.forEach((q, p) => { if (q.wide) put(0, p); });
  for (const p of cool) put(0, p);
  while (heap.length) {
    const [d, p] = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1;
        let least = i;
        if (l < heap.length && heap[l][0] < heap[least][0]) least = l;
        if (r < heap.length && heap[r][0] < heap[least][0]) least = r;
        if (least === i) break;
        [heap[least], heap[i]] = [heap[i], heap[least]];
        i = least;
      }
    }
    if (d > far[p]) continue;
    // To the far end of the next place.
    for (const q of beside[p]) put(d + places[q].long, q);
  }
  return far;
}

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

/**
 * The same copper with its pours looked into. A piece of a pour is one place that carries whatever comes,
 * which is true of a plane and not of a strip of fill between two rows of pads. Here a piece that has
 * narrow places is taken apart into its wide parts and the narrow places between them (`pourGraph`), so
 * that the flow through it is held back like the flow through a thin track: all ways round its holes
 * count together, as they do for tracks and vias side by side.
 *
 * What a narrow place carries is what a track there would, by the same two rules. By its width: so much
 * per mm as a track for `amps` on that layer comes to, so that a section which has, in all, the width such
 * a track would have carries `amps` (a thinner track carries more per mm, and a pour is not given the
 * benefit of that: the places side by side warm each other). Or, where that is more, by how far it is
 * from copper that takes its heat (`neckAmps`): a short pinch between two wide parts, the spokes of a pad
 * and the copper between two pads close together carry far more than a long strip of their width, as a
 * short piece of track that ends on a pad does.
 *
 * The place that stood for the piece stays, joined to the body of the pour, its largest part; the parts and
 * narrow places come after the places there were, and say which pour they are of as it does.
 */
export function withPourWidths(project: Project, g: NetCopper, amps: number): NetCopper {
  if (!(amps > 0) || !g.places.some((pl) => pl.pour)) return g;
  const { board } = project, fills = zoneFills(project), cu = copperOf(board.rules);
  let places: Place[] | null = null;
  g.places.forEach((pl, i) => {
    if (!pl.pour) return;
    const zone = board.zones.find((z) => z.id === pl.pour!.zone), fill = zone ? fills.get(zone.id) ?? [] : [];
    const region = fill[pl.pour.piece];
    if (!zone || !region) return;
    const wide = widthOn(board.rules, zone.layer, amps);
    const inside = pourGraph(region, wide);
    // One part and nothing narrow in it: it is what it was taken for.
    if (inside.places.length < 2) return;
    places ??= g.places.map((q) => ({ ...q, next: [...q.next] }));
    const all = places;
    const join = (a: number, b: number): void => {
      if (a === b || all[a].next.includes(b)) return;
      all[a].next.push(b);
      all[b].next.push(a);
    };
    // What sat in the piece sits in the part of it that it lies in (a track can lie in several, a pad in all it covers).
    const held = all[i].next;
    const stands = held.map((j): number[] => {
      const item = all[j].item;
      if (!item) return [];
      return (item.kind === 'pad' ? padSpots(item) : spots(item)).filter(([x, y]) => pointInFill(fill, x, y) === pl.pour!.piece).flatMap(([x, y]) => inside.reach(x, y));
    });
    const far = leads(inside, held.flatMap((j, k) => (all[j].item?.kind === 'pad' ? stands[k] : [])));
    const oz = isInner(zone.layer) ? cu.inner : cu.outer;
    // How long the narrow stretch is that a place lies in: twice as far as its middle is from copper that takes its
    // heat. The places of one stretch are those that hang together without wide copper between them.
    const most = new Float64Array(inside.places.length).fill(-1);
    inside.places.forEach((q, start) => {
      if (q.wide || most[start] >= 0) return;
      const run = [start];
      most[start] = 0;
      let top = 0;
      for (let n = 0; n < run.length; n++) {
        top = Math.max(top, far[run[n]]);
        for (const k of inside.beside[run[n]]) if (!inside.places[k].wide && most[k] < 0) (most[k] = 0, run.push(k));
      }
      for (const k of run) most[k] = top;
    });
    // The parts and narrow places of the piece.
    const own = inside.places.map((q, k) => {
      const narrow = q.width !== Infinity;
      all.push({ item: null, amps: narrow ? Math.max((amps / wide) * q.width, neckAmps(1, MOUTH + far[k], RISE, oz)) : Infinity, next: [], pour: pl.pour, ...(narrow ? { neck: { x: q.x, y: q.y, width: q.width, length: 2 * most[k] * q.width } } : {}), ...(q.wide ? { wide: true } : {}) });
      return all.length - 1;
    });
    // The place that stood for the piece stays, joined to the body of it: what could not be found in the copper hangs there.
    all[i].next = [];
    join(i, own[inside.body]);
    for (const [a, b] of inside.links) join(own[a], own[b]);
    held.forEach((j, k) => {
      all[j].next = all[j].next.filter((q) => q !== i);
      if (stands[k].length) for (const q of stands[k]) join(j, own[q]);
      else join(j, i);
    });
  });
  return places ? { net: g.net, places, at: g.at } : g;
}

/**
 * What one piece of a pour carries from some things in it to others, by itself: the flow through the parts and
 * narrow places it was taken apart into (`withPourWidths`), with nothing else of the net to go round by and
 * whatever the things themselves carry left out. Infinity where nothing in the piece holds a current back.
 */
export function throughPour(g: NetCopper, pour: { zone: string; piece: number }, from: number[], to: number[]): number {
  const ends = new Set([...from, ...to]);
  const keep = g.places.map((q, i) => ends.has(i) || (q.pour?.zone === pour.zone && q.pour.piece === pour.piece));
  const index = new Map<number, number>();
  keep.forEach((k, i) => { if (k) index.set(i, index.size); });
  const places = [...index.keys()].map((i): Place => ({ ...g.places[i], amps: g.places[i].pour ? g.places[i].amps : Infinity, next: g.places[i].next.filter((n) => keep[n]).map((n) => index.get(n)!) }));
  return carried({ net: g.net, places, at: new Map() }, from.map((i) => index.get(i)!), to.map((i) => index.get(i)!)).amps;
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
