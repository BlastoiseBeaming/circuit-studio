// Component placement list (pick-and-place) in the layout JLCPCB takes:
// Designator, Val, Package, Mid X, Mid Y, Rotation, Layer.
//
// Positions are the component origins in the fabrication frame (see
// coords.ts), i.e. the same numbers as in the Gerber and drill files, and they
// are NOT mirrored for bottom-side parts.
//
// Rotation convention
//   top:     comp.rot, counter-clockwise seen from the top.
//   bottom:  (360 - comp.rot) mod 360, i.e. counter-clockwise seen from the
//            BOTTOM of the board. A bottom part with comp.rot = 0 is the
//            footprint mirrored in X as seen from the top, which is the plain
//            unrotated footprint when you turn the board over left-to-right,
//            so it reports 0; turning it counter-clockwise on screen (top
//            view) turns it clockwise for someone looking at the bottom.
//            This is what JLCPCB's tooling expects (it is the "180 - KiCad
//            angle" correction the KiCad-to-JLCPCB exporters apply).
// Both are then corrected for how JLCPCB's own library draws the part, which
// is often a quarter or half turn from the footprint here (orientation.ts).
import type { BoardComponent, Project } from '../core/types';
import { findFootprint } from '../library';
import { footprintLabel, naturalCompare } from './bom';
import { fabFrame } from './coords';
import { csvLine } from './csv';
import { partTurn, type Turn, type Turns } from './orientation';

export interface CplRow {
  designator: string;
  value: string;
  footprint: string;
  /** Component origin in the fabrication frame, mm. */
  x: number;
  y: number;
  /** Degrees, 0 <= rotation < 360. See the convention at the top of cpl.ts. */
  rotation: number;
  layer: 'top' | 'bottom';
  /** True when nothing confirmed how the assembler's library draws this part, so the angle may be off. */
  unconfirmed?: true;
}

/**
 * Rotation as it is written to the placement file. `turn` is how far our
 * footprint has to be turned to look like the assembler's: ours at `turn`
 * equals theirs at 0, so ours at `rot` is theirs at `rot - turn`.
 */
export function placementRotation(c: Pick<BoardComponent, 'rot' | 'side'>, turn: Turn = 0): number {
  const raw = (c.side === 'bottom' ? -c.rot : c.rot) - turn;
  const deg = Math.round((((raw % 360) + 360) % 360) * 1000) / 1000;
  return deg >= 360 ? 0 : deg;
}

const r4 = (v: number): number => {
  const n = Math.round(v * 1e4) / 1e4;
  return n === 0 ? 0 : n;
};

/** Surface-mount, populated components. Through-hole and DNP parts are left out. */
export function generateCpl(project: Project, turns?: Turns): CplRow[] {
  const frame = fabFrame(project);
  const rows: CplRow[] = [];
  for (const c of project.board.components) {
    if (c.dnp) continue;
    const fp = findFootprint(project, c.footprintId);
    if (!fp || !fp.smd) continue;
    const { turn, sure } = partTurn(project, c, turns);
    rows.push({
      designator: c.ref,
      value: c.value,
      footprint: footprintLabel(project, c),
      x: r4(frame.x(c.x)),
      y: r4(frame.y(c.y)),
      rotation: placementRotation(c, turn),
      layer: c.side === 'bottom' ? 'bottom' : 'top',
      ...(sure ? {} : { unconfirmed: true as const }),
    });
  }
  return rows.sort((a, b) => naturalCompare(a.designator, b.designator));
}

export const CPL_HEADER = ['Designator', 'Val', 'Package', 'Mid X', 'Mid Y', 'Rotation', 'Layer'];

export function cplCsv(rows: CplRow[]): string {
  const lines = [csvLine(CPL_HEADER)];
  for (const r of rows) {
    lines.push(csvLine([r.designator, r.value, r.footprint, r.x.toFixed(4), r.y.toFixed(4), String(r.rotation), r.layer === 'bottom' ? 'Bottom' : 'Top']));
  }
  return lines.join('');
}
