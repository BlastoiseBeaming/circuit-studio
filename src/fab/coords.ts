// The fabrication coordinate frame. Gerber, drill and placement files all go
// through this one helper so they can never disagree with each other.
//
// Board space is millimetres with Y pointing DOWN. Fabrication space is
// millimetres with the origin at the bottom-left corner of the board outline's
// bounding box and Y pointing UP, so every coordinate on the board is positive:
//
//     fabX = boardX - minX          fabY = maxY - boardY
//
// Flipping Y only relabels the axis: the picture is still the board seen from
// the top, so clockwise on screen stays clockwise and a rotation that is
// counter-clockwise on screen is counter-clockwise (positive) here. What
// changes is the sign of an angle computed with atan2 from the numbers: a
// positive `ArcInfo.sweep` (board numbers, Y down) is clockwise on screen and
// therefore a clockwise Gerber arc (G02).
import type { OutlinePath, Project } from '../core/types';
import { type BBox, arcFromBulge, bboxValid, emptyBBox, growBBox, outlineToPoly, polyArea } from '../core/geom';
import { footprintBBox } from '../core/shapes';
import { findFootprint } from '../library';

export interface FabFrame {
  /** Board-space box the frame is anchored to. */
  box: BBox;
  /** Size of that box. */
  width: number;
  height: number;
  /** False when the board has no usable outline and the frame fell back to the extent of what is on it. */
  fromOutline: boolean;
  /** Board X -> fabrication X. */
  x(boardX: number): number;
  /** Board Y -> fabrication Y. */
  y(boardY: number): number;
}

const HALF_PI = Math.PI / 2;
const snapNm = (v: number): number => Math.round(v * 1e6) / 1e6;

/** True when the path encloses some area (three corners, or two joined by arcs). */
export function outlineUsable(path: OutlinePath | undefined): path is OutlinePath {
  if (!path || path.pts.length < 2) return false;
  if (path.pts.length === 2 && !path.pts.some((p) => Math.abs(p.bulge ?? 0) > 1e-9)) return false;
  return Math.abs(polyArea(outlineToPoly(path, 0.01))) > 1e-6;
}

/** Bounding box of an outline with its arcs taken exactly (no tessellation error). */
export function outlineExactBBox(path: OutlinePath): BBox {
  const b = emptyBBox();
  const n = path.pts.length;
  for (let i = 0; i < n; i++) {
    const p = path.pts[i];
    const q = path.pts[(i + 1) % n];
    growBBox(b, p.x, p.y);
    const bulge = p.bulge ?? 0;
    if (n < 2 || Math.abs(bulge) < 1e-9 || Math.hypot(q.x - p.x, q.y - p.y) < 1e-9) continue;
    const arc = arcFromBulge(p.x, p.y, q.x, q.y, bulge);
    // The arc reaches past its end points wherever it crosses an axis direction.
    const lo = Math.min(arc.a0, arc.a1);
    const hi = Math.max(arc.a0, arc.a1);
    for (let k = Math.ceil(lo / HALF_PI - 1e-9); k * HALF_PI <= hi + 1e-9; k++) {
      growBBox(b, arc.cx + arc.r * Math.cos(k * HALF_PI), arc.cy + arc.r * Math.sin(k * HALF_PI));
    }
  }
  return b;
}

/** Extent of everything placed on the board, used only when there is no outline. */
function contentBBox(project: Project): BBox {
  const board = project.board;
  let b = emptyBBox();
  for (const c of board.components) {
    const fb = footprintBBox(c, findFootprint(project, c.footprintId));
    growBBox(b, fb.x1, fb.y1);
    growBBox(b, fb.x2, fb.y2);
  }
  for (const t of board.tracks) {
    growBBox(b, t.x1, t.y1, t.width / 2);
    growBBox(b, t.x2, t.y2, t.width / 2);
  }
  for (const v of board.vias) growBBox(b, v.x, v.y, v.dia / 2);
  for (const z of board.zones) {
    for (const poly of z.filled ?? []) {
      const outer = poly[0] ?? [];
      for (let i = 0; i + 1 < outer.length; i += 2) growBBox(b, outer[i], outer[i + 1]);
    }
  }
  if (!bboxValid(b)) b = { x1: 0, y1: 0, x2: 0, y2: 0 };
  return b;
}

export function fabFrame(project: Project): FabFrame {
  const outline = project.board.outline;
  const fromOutline = outlineUsable(outline);
  const raw = fromOutline ? outlineExactBBox(outline) : contentBBox(project);
  const box: BBox = { x1: snapNm(raw.x1), y1: snapNm(raw.y1), x2: snapNm(raw.x2), y2: snapNm(raw.y2) };
  return {
    box,
    width: box.x2 - box.x1,
    height: box.y2 - box.y1,
    fromOutline,
    x: (boardX) => boardX - box.x1,
    y: (boardY) => box.y2 - boardY,
  };
}
