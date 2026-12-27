// A track or a via put down by hand is not put where it would come closer to copper of another
// net than the rule allows: the click is refused and says what is in the way. Holding Shift
// puts it there anyway, for whoever knows better. (The rule check reported such a track only
// afterwards, among everything else it reports.)
import type { CopperItem } from '../core/board';
import { type Prim, primBBox, primGap } from '../core/shapes';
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
}

/**
 * What is nearest to the new copper among the copper of other nets that is nearer than the
 * clearance, or null when there is room. Pours are not copper in this sense: they give way.
 */
export function inTheWay(items: CopperItem[], net: string, copper: NewCopper[], clearance: number): InTheWay | null {
  let worst: InTheWay | null = null;
  for (const c of copper) {
    const b = primBBox(c.prim);
    for (const it of items) {
      if (it.net === net) continue;
      if (c.layers !== 'all' && !it.layers.some((l) => c.layers.includes(l))) continue;
      if (it.bbox.x1 > b.x2 + clearance || it.bbox.x2 < b.x1 - clearance || it.bbox.y1 > b.y2 + clearance || it.bbox.y2 < b.y1 - clearance) continue;
      const gap = primGap(c.prim, it.prim);
      // Half a micron of grace, as the rule check gives.
      if (gap < clearance - 5e-4 && (!worst || gap < worst.gap)) worst = { item: it, gap };
    }
  }
  return worst;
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
