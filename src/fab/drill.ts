// Excellon drill files: one for plated holes (vias and through-hole pads) and
// one for unplated holes. Metric, absolute, coordinates written with explicit
// decimal points, laid out the way KiCad writes them.
import { padHole } from '../core/shapes';
import type { FabContext } from './gerber';
import { GENERATOR, GENERATOR_VERSION } from './gerberWriter';

export interface DrillHole {
  /** Fabrication coordinates. */
  x: number;
  y: number;
  /** Finished hole diameter, or the width of a slot. */
  d: number;
  plated: boolean;
  /** Present for a slot: the centre of its other end, (x, y) being the first. */
  x2?: number;
  y2?: number;
}

const um = (v: number): number => Math.round(v * 1000);
const mm3 = (v: number): string => {
  const s = (um(v) / 1000).toFixed(3);
  return s === '-0.000' ? '0.000' : s;
};

/** Every hole to drill, in fabrication coordinates. */
export function drillHoles(ctx: FabContext): DrillHole[] {
  const f = ctx.frame;
  const holes: DrillHole[] = [];
  for (const { comp, fp } of ctx.placed) {
    for (const pad of fp.pads) {
      if (pad.type === 'smd') continue;
      const label = `${comp.ref} pad ${pad.number || '(unnumbered)'}`;
      if (!(pad.drill && pad.drill > 0)) {
        ctx.warnings.push(`${label} is a ${pad.type === 'thru' ? 'through-hole' : 'non-plated'} pad without a drill size; no hole was written for it.`);
        continue;
      }
      const hole = padHole(comp, pad)!;
      const h: DrillHole = { x: f.x(hole.pts[0]), y: f.y(hole.pts[1]), d: pad.drill, plated: pad.type === 'thru' };
      if (hole.pts.length === 4) {
        h.x2 = f.x(hole.pts[2]);
        h.y2 = f.y(hole.pts[3]);
      }
      holes.push(h);
    }
  }
  for (const v of ctx.project.board.vias) {
    if (!(v.drill > 0)) {
      ctx.warnings.push(`Via ${v.id} has no drill size; no hole was written for it.`);
      continue;
    }
    holes.push({ x: f.x(v.x), y: f.y(v.y), d: v.drill, plated: true });
  }
  return holes;
}

/** Excellon text for one set of holes, or null when there are none. */
export function excellon(holes: DrillHole[], plated: boolean, layerCount: number, title: string): string | null {
  const mine = holes.filter((h) => h.plated === plated);
  if (!mine.length) return null;
  // One tool per diameter, smallest first.
  const sizes = [...new Set(mine.map((h) => um(h.d)))].sort((a, b) => a - b);
  const out: string[] = [
    'M48',
    `; DRILL file {${GENERATOR} ${GENERATOR_VERSION}} ${title.replace(/[^\x20-\x7e]/g, '?')}`,
    ';FORMAT={-:-/ absolute / metric / decimal}',
    `; #@! TF.GenerationSoftware,${GENERATOR},${GENERATOR},${GENERATOR_VERSION}`,
    `; #@! TF.FileFunction,${plated ? 'Plated' : 'NonPlated'},1,${layerCount},${plated ? 'PTH' : 'NPTH'}`,
    'FMAT,2',
    'METRIC',
  ];
  sizes.forEach((s, i) => out.push(`T${i + 1}C${(s / 1000).toFixed(3)}`));
  out.push('%', 'G90', 'G05');
  sizes.forEach((s, i) => {
    out.push(`T${i + 1}`);
    for (const h of mine) {
      if (um(h.d) !== s) continue;
      // A slot is routed from one end centre to the other with the same tool (G85).
      const slot = h.x2 !== undefined && h.y2 !== undefined ? `G85X${mm3(h.x2)}Y${mm3(h.y2)}` : '';
      out.push(`X${mm3(h.x)}Y${mm3(h.y)}${slot}`);
    }
  });
  out.push('M30');
  return out.join('\n') + '\n';
}
