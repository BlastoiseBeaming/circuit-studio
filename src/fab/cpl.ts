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
import type { BoardComponent, Project } from '../core/types';
import { findFootprint } from '../library';
import { footprintLabel, naturalCompare } from './bom';
import { fabFrame } from './coords';
import { csvLine } from './csv';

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
}

/** Rotation as it is written to the placement file. */
export function placementRotation(c: Pick<BoardComponent, 'rot' | 'side'>): number {
  const raw = c.side === 'bottom' ? -c.rot : c.rot;
  const deg = Math.round((((raw % 360) + 360) % 360) * 1000) / 1000;
  return deg >= 360 ? 0 : deg;
}

const r4 = (v: number): number => {
  const n = Math.round(v * 1e4) / 1e4;
  return n === 0 ? 0 : n;
};

/** Surface-mount, populated components. Through-hole and DNP parts are left out. */
export function generateCpl(project: Project): CplRow[] {
  const frame = fabFrame(project);
  const rows: CplRow[] = [];
  for (const c of project.board.components) {
    if (c.dnp) continue;
    const fp = findFootprint(project, c.footprintId);
    if (!fp || !fp.smd) continue;
    rows.push({
      designator: c.ref,
      value: c.value,
      footprint: footprintLabel(project, c),
      x: r4(frame.x(c.x)),
      y: r4(frame.y(c.y)),
      rotation: placementRotation(c),
      layer: c.side === 'bottom' ? 'bottom' : 'top',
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
