// The copper of one net as places a current goes through, each good for so many amperes, and how
// much gets from some pads to others when every way is used at once. Ways side by side add up (two
// vias carry twice what one does), which the widest single way through the copper cannot tell.
import type { Project } from './types';
import { type CopperItem, candidatePairs, sharesLayer } from './board';
import { copperOf, isInner, neckAmps, RISE, trackAmps, viaAmps, widthOn } from './ampacity';
import { type PourGraph, pourGraph } from './section';
import { primGap, primPointGap } from './shapes';
import { type Box, fillWithin, planeLayers, pointInFill, zoneFills } from './zones';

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

  const pours = board.zones.filter((z) => !z.keepout && z.net === net), fills = pours.length ? zoneFills(project) : null;
  /** Whether a point on a layer lies in the copper of a pour of the net: what of a track lies there is the pour's copper. */
  const poured = (n: CopperItem, x: number, y: number): boolean => pours.some((z) => z.layer === n.layers[0] && pointInFill(fills!.get(z.id) ?? [], x, y) >= 0);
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
      // How long it is clear of the pad, and of the pours of its net: where a pour is laid over a thin piece that
      // comes out of a pad, the current is in the pour from where the piece comes into it, and the piece is a
      // neck only for what sticks out between the two. (An area over the 3 mm of thin track from a pin between
      // close neighbours, where its copper stops short of the pin, used to change nothing.)
      const STEPS = 16;
      let free = 0;
      for (let s = 0; s <= STEPS; s++) {
        const x = x1 + ((x2 - x1) * s) / STEPS, y = y1 + ((y2 - y1) * s) / STEPS;
        if (!onPad(x, y) && !(pours.length && poured(n, x, y))) free++;
      }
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

  if (fills) {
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

/** What was seen through the windows into a piece of a fill, by the windows and the width that counts as wide. */
const lookedInto = new WeakMap<number[][], Map<string, { inside: PourGraph; out: number[] }[]>>();

/** A piece of a pour with more corners than this is a plane, or as good as one: see `withPourWidths`. */
export const BIG_PIECE = 3000;
/** How far round a pad the copper of such a piece is looked into, mm. */
const ROUND = 8;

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
 * short piece of track that ends on a pad does. What takes the heat is the wide parts of the pour, the pads
 * in it, and the tracks in it that carry `amps` by themselves.
 *
 * The place that stood for the piece stays, joined to the body of the pour, its largest part; the parts and
 * narrow places come after the places there were, and say which pour they are of as it does.
 *
 * `near` are the pads that are asked about (the parts a current goes through). With them, a piece of more
 * than `BIG_PIECE` corners, which is the fill of a whole layer, is looked into only round those pads, as far
 * as `ROUND` mm: what a pad hangs on is there, and cutting up a whole layer takes longer than all the rest of
 * a board's check. The rest of such a piece carries whatever comes, as it did, and so does all of one that is
 * a plane inside the board (`planeLayers`); a pad that sits in such a plane, a pin with a hole, is looked round
 * on no other layer either. Smaller pieces, every copper area among them, are taken apart whole.
 */
export function withPourWidths(project: Project, g: NetCopper, amps: number, near?: readonly CopperItem[]): NetCopper {
  if (!(amps > 0) || !g.places.some((pl) => pl.pour)) return g;
  const { board } = project, fills = zoneFills(project), cu = copperOf(board.rules);
  let places: Place[] | null = null;
  const big = (region: number[][]): boolean => region.reduce((n, ring) => n + ring.length / 2, 0) > BIG_PIECE;
  // What sits in a plane inside the board: such a plane is cut by nothing but holes and is taken whole, and a pad
  // in it has all the copper it needs there. Nobody has to look round it on the other layers.
  const planes = near ? planeLayers(board) : new Map<string, string>(), inPlane = new Set<number>();
  for (const pl of planes.size ? g.places : []) {
    const zone = pl.pour && board.zones.find((z) => z.id === pl.pour!.zone), region = zone && (fills.get(zone.id) ?? [])[pl.pour!.piece];
    if (zone && region && planes.get(zone.layer) === zone.net && big(region)) for (const k of pl.next) inPlane.add(k);
  }
  g.places.forEach((pl, i) => {
    if (!pl.pour) return;
    const zone = board.zones.find((z) => z.id === pl.pour!.zone), fill = zone ? fills.get(zone.id) ?? [] : [];
    const region = fill[pl.pour.piece];
    if (!zone || !region) return;
    const wide = widthOn(board.rules, zone.layer, amps), oz = isInner(zone.layer) ? cu.inner : cu.outer;
    const here = (x: number, y: number): boolean => pointInFill(fill, x, y) === pl.pour!.piece;

    // What is taken apart: the piece whole, or what of it lies in a window round the pads that are asked about.
    // `out` are the places on the rim of a window, where the copper goes on into the rest of the piece.
    let parts: { inside: PourGraph; out: number[] | null }[];
    const windows: Box[] = [];
    if (near && big(region)) {
      for (const pad of near) {
        if (pad.kind !== 'pad' || inPlane.has(g.at.get(pad) ?? -1) || !pad.layers.includes(zone.layer) || !padSpots(pad).some(([x, y]) => here(x, y))) continue;
        windows.push([pad.bbox.x1 - ROUND, pad.bbox.y1 - ROUND, pad.bbox.x2 + ROUND, pad.bbox.y2 + ROUND]);
      }
      // None of them lies in it, or it is a plane, in which no pad is looked round: it is taken whole.
      if (!windows.length) return;
      // Remembered for the piece: while a fill stays what it is, the same windows into it show the same.
      const key = `${wide}|${windows.map((box) => box.join(',')).join(';')}`;
      let known = lookedInto.get(region);
      if (!known) lookedInto.set(region, (known = new Map()));
      let seen = known.get(key);
      if (!seen) {
        const onRim = (x: number, y: number): boolean => windows.some((box) => x >= box[0] - 1e-6 && x <= box[2] + 1e-6 && y >= box[1] - 1e-6 && y <= box[3] + 1e-6 && (Math.abs(x - box[0]) < 1e-6 || Math.abs(x - box[2]) < 1e-6 || Math.abs(y - box[1]) < 1e-6 || Math.abs(y - box[3]) < 1e-6));
        seen = fillWithin(region, windows).map((local) => {
          const inside = pourGraph(local, wide);
          return { inside, out: inside.touching(onRim) };
        });
        known.set(key, seen);
      }
      parts = seen;
    } else {
      const inside = pourGraph(region, wide);
      // One part and nothing narrow in it: it is what it was taken for.
      if (inside.places.length < 2) return;
      parts = [{ inside, out: null }];
    }

    places ??= g.places.map((q) => ({ ...q, next: [...q.next] }));
    const all = places;
    const join = (a: number, b: number): void => {
      if (a === b || all[a].next.includes(b)) return;
      all[a].next.push(b);
      all[b].next.push(a);
    };
    const held = all[i].next;
    all[i].next = [];
    const inWindow = (x: number, y: number): boolean => windows.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
    // Where each thing that sat in the piece stands: a track can lie in several places, a pad in all it covers.
    // Through windows only what lies in one is asked where it stands; `beyond` is what lies outside them all.
    const beyond = held.map(() => false);
    const spotsOf = held.map((j, k): [number, number][] => {
      const item = all[j].item;
      if (!item) return [];
      const list = item.kind === 'pad' ? padSpots(item) : spots(item);
      if (!windows.length) return list.filter(([x, y]) => here(x, y));
      beyond[k] = list.some(([x, y]) => !inWindow(x, y));
      return list.filter(([x, y]) => inWindow(x, y) && here(x, y));
    });
    const found = held.map(() => false);
    for (const { inside, out } of parts) {
      const stands = spotsOf.map((list) => list.flatMap(([x, y]) => inside.reach(x, y)));
      // What takes the heat of a narrow place at its end: a pad, and a track that carries the current in question
      // by itself, which is wide copper as much as a wide part of the pour is (a wide track, or a short one that
      // a pad keeps cool). An area laid from the end of a trunk to a pin used to count as a strip with nothing at
      // either end, and came out thinner than the thin track it was laid instead of.
      const cools = (q: Place): boolean => q.item?.kind === 'pad' || (q.item?.kind === 'track' && q.amps >= amps * (1 - 1e-6));
      const far = leads(inside, held.flatMap((j, k) => (cools(all[j]) ? stands[k] : [])));
      // How long the narrow stretch is that a place lies in: twice as far as its middle is from copper that takes its
      // heat. The places of one stretch are those that hang together without wide copper between them.
      // A stretch that goes on beyond the rim of a window is as long as nobody has looked.
      const most = new Float64Array(inside.places.length).fill(-1), onRim = new Set(out ?? []);
      inside.places.forEach((q, start) => {
        if (q.wide || most[start] >= 0) return;
        const run = [start];
        most[start] = 0;
        let top = 0;
        for (let n = 0; n < run.length; n++) {
          top = onRim.has(run[n]) ? Infinity : Math.max(top, far[run[n]]);
          for (const k of inside.beside[run[n]]) if (!inside.places[k].wide && most[k] < 0) (most[k] = 0, run.push(k));
        }
        for (const k of run) most[k] = top;
      });
      // The parts and narrow places.
      const own = inside.places.map((q, k) => {
        const narrow = q.width !== Infinity;
        all.push({ item: null, amps: narrow ? Math.max((amps / wide) * q.width, neckAmps(1, MOUTH + far[k], RISE, oz)) : Infinity, next: [], pour: pl.pour, ...(narrow ? { neck: { x: q.x, y: q.y, width: q.width, length: 2 * most[k] * q.width } } : {}), ...(q.wide ? { wide: true } : {}) });
        return all.length - 1;
      });
      for (const [a, b] of inside.links) join(own[a], own[b]);
      // The place that stood for the piece stays. Taken apart whole, it is joined to the body: what could not be
      // found in the copper hangs there. Seen through a window, it is the rest of the piece, beyond the rim.
      if (out) for (const k of out) join(i, own[k]);
      else if (inside.places.length) join(i, own[inside.body]);
      stands.forEach((list, k) => {
        for (const q of list) join(held[k], own[q]);
        if (list.length) found[k] = true;
      });
    }
    held.forEach((j, k) => {
      all[j].next = all[j].next.filter((q) => q !== i);
      // In the rest of the piece: what was found nowhere, and what lies beyond the windows, wholly or in part.
      if (!found[k] || beyond[k]) join(j, i);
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

/**
 * The same copper for questions about no more than `enough` amperes: places that carry that much are as good
 * as any, so every run of them that hangs together is drawn into one place. What is left is the few places
 * that can hold such a current back, and each answer of `carried` up to `enough` is the one the whole copper
 * gives (a cut of less than `enough` goes through none of the places that were drawn together). The ground of
 * a board is thousands of places, nearly all of them one. `back` gives a place of the copper as it was for
 * each place here: for one that holds a current back, that very place.
 */
export function drawnTogether(c: NetCopper, enough: number): { copper: NetCopper; back: number[] } {
  const n = c.places.length, home = new Int32Array(n).fill(-1), back: number[] = [];
  for (let start = 0; start < n; start++) {
    if (home[start] >= 0) continue;
    const here = back.push(start) - 1;
    home[start] = here;
    if (c.places[start].amps < enough) continue;
    const todo = [start];
    while (todo.length) {
      for (const k of c.places[todo.pop()!].next) {
        if (home[k] >= 0 || c.places[k].amps < enough) continue;
        home[k] = here;
        todo.push(k);
      }
    }
  }
  const places: Place[] = back.map((i) => ({ ...c.places[i], next: [], ...(c.places[i].amps >= enough ? { amps: Infinity } : {}) }));
  const joined = new Set<number>();
  c.places.forEach((p, i) => {
    for (const k of p.next) {
      const a = home[i], b = home[k];
      if (a >= b || joined.has(a * back.length + b)) continue;
      joined.add(a * back.length + b);
      places[a].next.push(b);
      places[b].next.push(a);
    }
  });
  const at = new Map<CopperItem, number>();
  for (const [item, i] of c.at) at.set(item, home[i]);
  return { copper: { net: c.net, places, at }, back };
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
    // (A heap: a pour that was looked into is thousands of places.)
    const back = new Int32Array(n).fill(-1), cost = new Float64Array(n).fill(Infinity), done = new Uint8Array(n);
    const heap: [number, number][] = [];
    const before = (a: [number, number], b: [number, number]): boolean => a[0] < b[0];
    const put = (k: number): void => {
      let i = heap.push([cost[k], k]) - 1;
      while (i > 0) {
        const up = (i - 1) >> 1;
        if (!before(heap[i], heap[up])) break;
        [heap[up], heap[i]] = [heap[i], heap[up]];
        i = up;
      }
    };
    const take = (): number => {
      const top = heap[0], last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          const l = 2 * i + 1, r = l + 1;
          let first = i;
          if (l < heap.length && before(heap[l], heap[first])) first = l;
          if (r < heap.length && before(heap[r], heap[first])) first = r;
          if (first === i) break;
          [heap[first], heap[i]] = [heap[i], heap[first]];
          i = first;
        }
      }
      return top[1];
    };
    for (const i of from) if (c.places[i].amps >= least && cost[i] !== 0) (cost[i] = 0, put(i));
    while (heap.length) {
      const i = take();
      // A place is put in again whenever a shorter way to it turns up: only its first turn counts.
      if (done[i]) continue;
      if (goal.has(i)) return { end: i, back };
      done[i] = 1;
      for (const k of c.places[i].next) {
        if (done[k] || c.places[k].amps < least) continue;
        const more = cost[i] + lengthOf(c.places[k]) + 1e-6;
        if (more < cost[k]) {
          cost[k] = more;
          back[k] = i;
          put(k);
        }
      }
    }
    return null;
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
