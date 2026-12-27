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
}

export interface NetCopper {
  net: string;
  places: Place[];
  at: Map<CopperItem, number>;
}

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
  own.forEach((n, i) => {
    if (n.kind === 'via') places[i].amps = viaAmps(n.drill ?? rules.viaDrill);
    if (n.kind !== 'track') return;
    const [x1, y1, x2, y2] = n.prim.pts, width = 2 * n.prim.r, layer = n.layers[0];
    let amps = trackAmps(rules, layer, width);
    // Where it ends on a pad, a short piece carries more than its width says: the pad takes its heat.
    const pads = places[i].next.map((k) => places[k].item!).filter((p) => p.kind === 'pad');
    const onPad = (x: number, y: number): boolean => pads.some((p) => primPointGap(p.prim, x, y) <= 0);
    const ends = Number(onPad(x1, y1)) + Number(onPad(x2, y2));
    if (ends) {
      const STEPS = 16;
      let free = 0;
      for (let s = 0; s <= STEPS; s++) if (!onPad(x1 + ((x2 - x1) * s) / STEPS, y1 + ((y2 - y1) * s) / STEPS)) free++;
      amps = Math.max(amps, neckAmps(width, (Math.hypot(x2 - x1, y2 - y1) * free) / (STEPS + 1), RISE, isInner(layer) ? cu.inner : cu.outer, ends));
    }
    places[i].amps = amps;
  });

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
            places.push({ item: null, amps: Infinity, next: [] });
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
