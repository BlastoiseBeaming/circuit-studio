// Where the copper of a pin that measures a current joins its net.
//
// A current is measured by the voltage across a small resistor in its way. The pin that measures sees the
// voltage between the two places its copper is joined at: at the resistor's own pads that is the resistor,
// and anywhere else on the supply's copper it is the resistor and the copper between, which for a resistor
// of ten milliohms is soon a fifth of what is read. So each such pin wants a track of its own from the pad
// of the resistor, with nothing else of the net joined to it on the way.
import type { Project, Violation } from './types';
import type { CopperItem } from './board';
import { trackOhms, viaOhms } from './ampacity';
import { netCopper, type NetCopper } from './flow';
import { sensing, type SensePoint } from './heat';
import { nearestTo, primPointGap } from './shapes';
import { pointInFill, zoneFills, type ZoneFill } from './zones';

/** Copper that is measured along with a resistor is said from this share of the resistor's own ohms on. */
export const SHARED = 0.02;
/** Less shared copper than this, in ohms, is none: a micro-ohm is what two ways of reckoning one piece differ by. */
const LEAST_OHMS = 1e-6;

/** A pin that measures, and the copper between the place it is joined at and the pad of its resistor. */
export interface SenseJoint {
  point: SensePoint;
  /** The copper that is measured along with the resistor, in ohms: tracks and vias. */
  ohms: number;
  /** Part of the way is a pour, whose ohms are not known: they come on top. */
  pour: boolean;
  /** How long that copper is, mm of track. */
  length: number;
  /** Where the pin's copper meets the copper of the current. */
  x: number;
  y: number;
  item: CopperItem;
}

const shareOf = (t: CopperItem, x: number, y: number): number => {
  const [x1, y1, x2, y2] = t.prim.pts, dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  return len2 ? Math.min(1, Math.max(0, ((x - x1) * dx + (y - y1) * dy) / len2)) : 0;
};
const pointAt = (t: CopperItem, share: number): [number, number] => [t.prim.pts[0] + (t.prim.pts[2] - t.prim.pts[0]) * share, t.prim.pts[1] + (t.prim.pts[3] - t.prim.pts[1]) * share];
/** The finest a track is looked at along its length, mm, and the most points that is done at. */
const STEP = 0.05, POINTS = 400;
const stepsOf = (mm: number): number => Math.min(POINTS, Math.max(8, Math.ceil(mm / STEP)));

/**
 * The stretch of a track's middle line that lies in another piece of copper, as shares of its length from its
 * first end to its second; where none of it does (the two touch by their rims), the one point nearest the other.
 */
function touch(t: CopperItem, other: CopperItem): [number, number] {
  const [x1, y1, x2, y2] = t.prim.pts, n = stepsOf(Math.hypot(x2 - x1, y2 - y1)), b = other.bbox;
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k <= n; k++) {
    const x = x1 + ((x2 - x1) * k) / n, y = y1 + ((y2 - y1) * k) / n;
    // (Most of a long track is nowhere near the other piece: its box says so at once.)
    if (x < b.x1 || x > b.x2 || y < b.y1 || y > b.y2 || primPointGap(other.prim, x, y) > 1e-9) continue;
    lo = Math.min(lo, k / n);
    hi = k / n;
  }
  if (lo <= hi) return [lo, hi];
  const at = shareOf(t, ...nearestTo(t.prim, other.prim));
  return [at, at];
}

/**
 * The stretch of a track's middle line that lies in one piece of a pour's copper, as shares of its length. (The
 * two are joined because an end of the track or its middle lies in the piece: from there to where it leaves it,
 * found to a hundredth of its length.)
 */
function touchPour(t: CopperItem, fill: ZoneFill, piece: number): [number, number] {
  const [x1, y1, x2, y2] = t.prim.pts, within = (s: number): boolean => pointInFill(fill, x1 + (x2 - x1) * s, y1 + (y2 - y1) * s) === piece;
  const rim = (inside: number, outside: number): number => {
    for (let i = 0; i < 7; i++) {
      const mid = (inside + outside) / 2;
      if (within(mid)) inside = mid;
      else outside = mid;
    }
    return inside;
  };
  const first = within(0), middle = within(0.5), last = within(1);
  if (first && last) return [0, 1];
  if (first) return [0, middle ? rim(0.5, 1) : rim(0, 0.5)];
  if (last) return [middle ? rim(0.5, 0) : rim(1, 0.5), 1];
  return [rim(0.5, 0), rim(0.5, 1)];
}

/**
 * Which stretches of a track lie on no pad and in no via: the track in so many equal stretches from its first
 * end to its second, each taken by its middle. (What lies on a pad is the pad: the same sheet of copper, with
 * the solder and the lead of the part on it. And a via counts by its hole, whichever side one comes to it from.)
 */
const clearStretches = (t: CopperItem, pads: CopperItem[]): Uint8Array => {
  const [x1, y1, x2, y2] = t.prim.pts, n = stepsOf(Math.hypot(x2 - x1, y2 - y1)), off = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const s = (k + 0.5) / n, x = x1 + (x2 - x1) * s, y = y1 + (y2 - y1) * s;
    off[k] = pads.every((pad) => primPointGap(pad.prim, x, y) > 0) ? 1 : 0;
  }
  return off;
};
/**
 * How much of a track, between two shares of its length, lies on no pad and in no via: mm. By the same stretches whichever
 * two shares are asked about, so that from a to b and from b to c are together what from a to c is: what two
 * ways share is the difference of such lengths.
 */
const clearOf = (t: CopperItem, a: number, b: number, off: Uint8Array): number => {
  const [x1, y1, x2, y2] = t.prim.pts, n = off.length, lo = Math.min(a, b) * n, hi = Math.max(a, b) * n;
  let stretches = 0;
  for (let k = Math.max(0, Math.floor(lo)); k < n && k < hi; k++) if (off[k]) stretches += Math.min(hi, k + 1) - Math.max(lo, k);
  return (Math.hypot(x2 - x1, y2 - y1) * stretches) / n;
};

/** A place the least resistance from a pad has got to: the piece, the piece before, where on it, and what it cost to get there. */
interface Step { at: number; from: number; x: number; y: number; ohms: number; mm: number; prev: Step | null }

/**
 * For every pin that measures across a resistor and is joined to it by copper: the copper that its way to the
 * resistor's own pad has in common with the way of the current. Nothing where the pin's copper leads to that pad
 * and to nothing else that the net's current goes through.
 *
 * What is in common follows from three ways of least resistance: from the pin to the pad, from the pin to a part
 * the current comes from, and from that part to the pad. The first and the last, less the second, are twice the
 * copper the two ways to the pad share: the current from that part is in it, and the pin, which takes none, sees
 * the far end of it. (No asking where the pin's own copper ends: a track laid in steps shorter than it is wide
 * touches itself two pieces on, and a wide track reaches out beside the pad it ends on, and each was once taken
 * for shared copper, 20 % at a pin that was joined as it should be.) Where there are ways round, it is the most
 * that can be shared; the part that shares most counts.
 */
export function senseJoints(project: Project, items: CopperItem[]): SenseJoint[] {
  const { board } = project, out: SenseJoint[] = [];
  const { points, carrying } = sensing(project, items);
  const copper = new Map<string, NetCopper>(), fills = points.length ? zoneFills(project) : new Map<string, ZoneFill>();
  const pad = (label: string, net: string): CopperItem | undefined => items.find((i) => i.kind === 'pad' && i.net === net && i.label === label);
  for (const point of points) {
    const g = copper.get(point.net) ?? copper.set(point.net, netCopper(project, point.net, items)).get(point.net)!;
    const pin = pad(point.pin, point.net), at = pad(point.pad, point.net);
    if (!pin || !at) continue;
    const s = g.at.get(pin), goal = g.at.get(at);
    if (s === undefined || goal === undefined) continue;
    const P = g.places, touches = new Map<string, [number, number]>();
    /** Where along a track another place touches it: a piece of copper, or a piece of a pour. */
    const touchOf = (t: CopperItem, place: number): [number, number] => {
      const o = P[place].item, pour = P[place].pour, key = `${t.key}|${o?.key ?? place}`;
      return touches.get(key) ?? touches.set(key, o ? touch(t, o) : touchPour(t, fills.get(pour?.zone ?? '') ?? [], pour?.piece ?? -1)).get(key)!;
    };
    const solid = new Map<number, CopperItem[]>(), clear = new Map<number, Uint8Array>();
    /** The pads and vias a piece touches: what of it lies on them is no track. */
    const padsAt = (i: number): CopperItem[] => solid.get(i) ?? solid.set(i, P[i].next.flatMap((n) => (P[n].item && P[n].item!.kind !== 'track' ? [P[n].item!] : []))).get(i)!;
    const clearAt = (i: number): Uint8Array => clear.get(i) ?? clear.set(i, clearStretches(P[i].item!, padsAt(i))).get(i)!;
    /**
     * From a pad to every place of the net's copper by the copper that resists least. Along a track costs what the
     * track resists with between the point one is on it and the point where the next piece touches it, as far as
     * that lies on no pad and in no via; one goes across to the middle line of the next piece
     * through the copper of the wider of the two; a via costs its hole where the way changes layer in it. A piece
     * of a pour costs nothing (what it resists with is not known), and out of it one is on a track wherever that
     * lies in it.
     */
    const spread = (start: number, from: CopperItem, to: number[]): (Step | undefined)[] => {
      const best: (Step | undefined)[] = new Array(P.length).fill(undefined), done = new Set<number>(), wanted = new Set(to);
      const heap: Step[] = [{ at: start, from: -1, x: from.x, y: from.y, ohms: 0, mm: 0, prev: null }];
      const push = (st: Step): void => {
        let i = heap.push(st) - 1;
        for (let up = (i - 1) >> 1; i > 0 && heap[up].ohms > st.ohms; i = up, up = (i - 1) >> 1) heap[i] = heap[up];
        heap[i] = st;
      };
      const pop = (): Step => {
        const top = heap[0], last = heap.pop()!;
        for (let i = 0, n = heap.length; n; ) {
          let k = 2 * i + 1;
          if (k + 1 < n && heap[k + 1].ohms < heap[k].ohms) k++;
          if (k >= n || heap[k].ohms >= last.ohms) {
            heap[i] = last;
            break;
          }
          heap[i] = heap[k];
          i = k;
        }
        return top;
      };
      // (No further than the places that are asked about: a supply is hundreds of pieces.)
      while (heap.length && wanted.size) {
        const st = pop(), key = st.at * (P.length + 1) + st.from + 1;
        if (done.has(key)) continue;
        done.add(key);
        best[st.at] ??= st;
        wanted.delete(st.at);
        const it = P[st.at].item, free = Number.isNaN(st.x);
        for (const to of P[st.at].next) {
          const after = P[to].item, next: Step = { at: to, from: st.at, x: st.x, y: st.y, ohms: st.ohms, mm: st.mm, prev: st };
          if (!it) next.x = next.y = NaN;
          else if (it.kind !== 'track') [next.x, next.y] = [it.x, it.y];
          // (Onto a via one comes on one layer: what leaves it on another has gone through its hole.)
          if (it?.kind === 'via' && after && st.from >= 0 && P[st.from].item && !P[st.from].item!.layers.some((l) => after.layers.includes(l))) next.ohms += viaOhms(it.drill ?? board.rules.viaDrill, board.thickness);
          if (it?.kind === 'track') {
            const [lo, hi] = touchOf(it, to), [elo, ehi] = free ? touchOf(it, st.from) : [0, 0];
            const on = free ? Math.min(Math.max(lo, elo), ehi) : shareOf(it, st.x, st.y), leave = Math.min(Math.max(on, lo), hi), mm = clearOf(it, on, leave, clearAt(st.at));
            [next.x, next.y] = pointAt(it, leave);
            next.mm += mm;
            next.ohms += trackOhms(board.rules, it.layers[0], 2 * it.prim.r, mm);
          }
          if (it && it.kind !== 'pad' && after?.kind === 'track') {
            // (Where two wide tracks lie over each other by their round ends, across is as far as they are wide.)
            // (Two pieces that meet on a pad or in a via have that to go by instead, for nothing.)
            const [ax, ay] = pointAt(after, shareOf(after, next.x, next.y)), across = Math.hypot(ax - next.x, ay - next.y);
            if (across > 1e-9) {
              next.mm += across;
              next.ohms += trackOhms(board.rules, after.layers[0], 2 * Math.max(after.prim.r, it.kind === 'track' ? it.prim.r : 0), across);
            }
            [next.x, next.y] = [ax, ay];
          }
          push(next);
        }
      }
      return best;
    };
    // What the net's current goes through or to: the pads of the parts the check holds its copper to. A capacitor
    // or another pin that measures may hang on the pin's copper. (The resistor's own pad is among them, and shares nothing.)
    const live = carrying.get(point.net), parts = P.flatMap((q, e) => (q.item?.kind === 'pad' && live?.has(q.item.label) ? [e] : []));
    const fromPin = spread(s, pin, [goal, ...parts]), toPad = fromPin[goal];
    if (!toPad) continue;
    const fromPad = spread(goal, at, parts);
    let most: { part: number; ohms: number; mm: number } | null = null;
    for (const e of parts) {
      const a = fromPin[e], b = fromPad[e];
      if (!a || !b) continue;
      const ohms = (toPad.ohms + b.ohms - a.ohms) / 2, mm = (toPad.mm + b.mm - a.mm) / 2;
      if (!most || ohms > most.ohms) most = { part: e, ohms, mm };
    }
    if (!most) continue;
    const wayOf = (st: Step): Step[] => {
      const way: Step[] = [];
      for (let q: Step | null = st; q; q = q.prev) way.unshift(q);
      return way;
    };
    // A pour on the pin's way to the pad that the current comes through too: what it resists with comes on top, unknown.
    const mine = wayOf(toPad), theirs = new Set(wayOf(fromPad[most.part]!).map((q) => q.at));
    const pour = mine.some((q) => !P[q.at].item && theirs.has(q.at));
    const ohms = Math.max(0, most.ohms), length = Math.max(0, most.mm);
    if (!pour && ohms < LEAST_OHMS) continue;
    // Where the two ways meet: the first point of the pin's way from which no more than that is left to the pad.
    // (In a pour there is no saying where: the pin itself then.)
    const meet = mine.find((q) => toPad.ohms - q.ohms <= ohms * (1 + 1e-6) + 1e-12)!, lost = Number.isNaN(meet.x);
    out.push({ point, ohms, pour, length, x: lost ? pin.x : meet.x, y: lost ? pin.y : meet.y, item: lost ? pin : P[meet.at].item ?? pin });
  }
  return out;
}

const milli = (ohms: number): string => {
  const m = ohms * 1000;
  return `${m >= 100 ? Math.round(m) : Number(m.toPrecision(2))} mΩ`;
};

/** The warnings of the board check about pins that measure a current and are joined away from their resistor. */
export function senseProblems(project: Project, items: CopperItem[]): Violation[] {
  const out: Violation[] = [];
  const idOf = new Map(project.board.components.map((k) => [k.ref, k.id]));
  for (const j of senseJoints(project, items)) {
    const { point } = j;
    if (!j.pour && j.ohms < SHARED * point.ohms) continue;
    const ref = point.pin.slice(0, point.pin.lastIndexOf('.'));
    const more = Math.round((j.ohms / point.ohms) * 100);
    const what = j.pour
      ? `its copper joins the ${point.net} pour, not the pad of the resistor: what the pour drops between the two is measured with the resistor${j.ohms ? `, and about ${milli(j.ohms)} of track and vias besides` : ''}`
      : `its copper joins ${point.net} ${j.length < 0.05 ? 'a via' : `about ${j.length >= 10 ? Math.round(j.length) : Math.round(j.length * 10) / 10} mm of track`} before the pad of the resistor: about ${milli(j.ohms)} of copper that the current goes through are measured with the ${milli(point.ohms)} of ${point.resistor}, which reads up to ${more} % too much`;
    out.push({
      severity: 'warning', code: 'sense-point', x: j.x, y: j.y, layer: j.item.layers[0], ids: [idOf.get(ref) ?? ref, idOf.get(point.resistor) ?? point.resistor],
      message: `${point.pin} measures the current through ${point.resistor} by the voltage across it, and ${what}. Lead it to ${point.pad} by a track of its own that joins nothing else of ${point.net} on the way`,
    });
  }
  return out;
}
