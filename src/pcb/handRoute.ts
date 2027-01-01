// A track or a via put down by hand is not put where it would come closer to copper of another
// net than the rule allows: the click is refused and says what is in the way. Holding Shift
// puts it there anyway, for whoever knows better. (The rule check reported such a track only
// afterwards, among everything else it reports.)
import type { CopperItem } from '../core/board';
import { nearestOn, type Prim, primBBox, primGap } from '../core/shapes';
import type { CopperLayer } from '../core/types';

/** Copper about to be put down: its shape, and the layers it is on (a via is on all of them). */
export interface NewCopper {
  prim: Prim;
  layers: CopperLayer[] | 'all';
}

export interface InTheWay {
  item: CopperItem;
  /** How far the new copper would be from it, mm; nothing or less when they touch. */
  gap: number;
  /** Where it comes nearest to the new copper: the place to look at, which on a long track is not its middle. */
  x: number;
  y: number;
}

/**
 * The point of a track that is nearest to new copper, a via or a straight piece: where the two cross if they do,
 * else the nearest of the points that an end of the one has nearest on the other.
 */
function nearestTo(of: Prim, to: Prim): [number, number] {
  const [ax, ay, bx, by] = of.pts, p = to.pts;
  if (p.length === 4) {
    const rx = bx - ax, ry = by - ay, sx = p[2] - p[0], sy = p[3] - p[1], cross = rx * sy - ry * sx;
    if (Math.abs(cross) > 1e-12) {
      const t = ((p[0] - ax) * sy - (p[1] - ay) * sx) / cross, u = ((p[0] - ax) * ry - (p[1] - ay) * rx) / cross;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return [ax + t * rx, ay + t * ry];
    }
  }
  let best: [number, number] = [ax, ay], least = Infinity;
  const tried = (q: [number, number], x: number, y: number): void => {
    const d = Math.hypot(q[0] - x, q[1] - y);
    if (d < least) [best, least] = [q, d];
  };
  // The ends of the new copper against the track, and the ends of the track against the new copper.
  for (let i = 0; i < p.length; i += 2) tried(nearestOn(of, p[i], p[i + 1]), p[i], p[i + 1]);
  for (const [x, y] of [[ax, ay], [bx, by]] as const) {
    const [qx, qy] = nearestOn(to, x, y);
    tried([x, y], qx, qy);
  }
  return best;
}

/**
 * What is nearest to the new copper among the copper of other nets that is nearer than the
 * clearance, or null when there is room. Pours are not copper in this sense: they give way.
 */
export function inTheWay(items: CopperItem[], net: string, copper: NewCopper[], clearance: number): InTheWay | null {
  let worst: { item: CopperItem; gap: number; by: Prim } | null = null;
  for (const c of copper) {
    const b = primBBox(c.prim);
    for (const it of items) {
      if (it.net === net) continue;
      if (c.layers !== 'all' && !it.layers.some((l) => c.layers.includes(l))) continue;
      if (it.bbox.x1 > b.x2 + clearance || it.bbox.x2 < b.x1 - clearance || it.bbox.y1 > b.y2 + clearance || it.bbox.y2 < b.y1 - clearance) continue;
      const gap = primGap(c.prim, it.prim);
      // Half a micron of grace, as the rule check gives.
      if (gap < clearance - 5e-4 && (!worst || gap < worst.gap)) worst = { item: it, gap, by: c.prim };
    }
  }
  if (!worst) return null;
  // A pad or a via is a small thing with a middle; a track may be long, and is named where it comes nearest.
  const [x, y] = worst.item.kind === 'track' ? nearestTo(worst.item.prim, worst.by) : [worst.item.x, worst.item.y];
  return { item: worst.item, gap: worst.gap, x, y };
}

/** In words: how the new copper would stand to what is in its way. */
export function tooNear(hit: InTheWay, clearance: number): string {
  const it = hit.item;
  const name = `${it.kind === 'pad' ? `pad ${it.label}` : `a ${it.label}`}${it.net ? ` of ${it.net}` : ''}`;
  // Rounded down: a gap just short of the rule must not read as the rule.
  return hit.gap <= 0.001 ? `would touch ${name}` : `would be ${(Math.floor(hit.gap * 100 + 1e-9) / 100).toFixed(2)} mm from ${name}, and the rule is ${clearance} mm`;
}

/** What to tell the person whose click was refused. */
export const refusal = (what: 'track' | 'via', hit: InTheWay, clearance: number): string => `Not placed: the ${what} ${tooNear(hit, clearance)}. Hold Shift to put it there anyway.`;
