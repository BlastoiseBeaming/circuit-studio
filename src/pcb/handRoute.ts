// A track or a via put down by hand is not put where it would come closer to copper of another
// net than the rule allows: the click is refused and says what is in the way. Holding Shift
// puts it there anyway, for whoever knows better. (The rule check reported such a track only
// afterwards, among everything else it reports.)
import type { CopperItem } from '../core/board';
import { nearestOn, nearestTo, type Prim, primBBox, primGap, primPointGap } from '../core/shapes';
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
  // Named where it comes nearest: a track may be long, and the middle of a large pad can be further off than a
  // look at the place would take in, while its rim is what is in the way.
  const [x, y] = worst.item.kind === 'track' ? nearestTo(worst.item.prim, worst.by) : rimTowards(worst.item.prim, worst.by);
  return { item: worst.item, gap: worst.gap, x, y };
}

/** The point on the rim of a pad or via that is nearest to new copper. */
function rimTowards(of: Prim, to: Prim): [number, number] {
  const mid = [0, 0];
  for (let i = 0; i < of.pts.length; i += 2) [mid[0], mid[1]] = [mid[0] + (of.pts[i] * 2) / of.pts.length, mid[1] + (of.pts[i + 1] * 2) / of.pts.length];
  // The point of the new copper's middle line that is nearest the middle of the pad, and from the pad's own
  // middle line (its middle, or the outline it is rounded off from) out towards that by as much as it is rounded.
  const [qx, qy] = nearestOn(to, mid[0], mid[1]);
  // The new copper's middle line on the pad itself: there.
  if (primPointGap(of, qx, qy) <= 0) return [qx, qy];
  const [px, py] = nearestOn(of, qx, qy), far = Math.hypot(qx - px, qy - py);
  const out = far > 0 ? Math.min(of.r, far) / far : 0;
  return [px + (qx - px) * out, py + (qy - py) * out];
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
