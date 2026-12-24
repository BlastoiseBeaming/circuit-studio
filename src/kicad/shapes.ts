// Curves as KiCad writes them, turned into what this program draws with.
// Everything here is in screen coordinates: Y down, angles counter-clockwise
// as seen on screen (the convention of core/geom.ts).
import { normDeg, rotatePt } from '../core/geom';

/** One piece of an outline; `bulge` as in OutlineVertex (positive bends clockwise on screen). */
export interface Edge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  bulge: number;
}

export interface ArcShape {
  cx: number;
  cy: number;
  r: number;
  /** From a0 to a1 counter-clockwise on screen, degrees. */
  a0: number;
  a1: number;
  /** How far it turns, degrees, more than 0 and at most 360. */
  sweep: number;
  /** Going from the start point to the end point turns counter-clockwise on screen. */
  ccw: boolean;
}

const screenAngle = (cx: number, cy: number, x: number, y: number): number => normDeg((Math.atan2(-(y - cy), x - cx) * 180) / Math.PI);

/** The arc from a start point through a middle point to an end point. Null when the three lie on a line. */
export function arcThrough(sx: number, sy: number, mx: number, my: number, ex: number, ey: number): ArcShape | null {
  // The centre is where the perpendicular bisectors of the two chords meet.
  const ax = mx - sx, ay = my - sy, bx = ex - mx, by = ey - my;
  const full = Math.hypot(ex - sx, ey - sy) < 1e-9;
  if (full) {
    // Start and end on one spot: a whole circle with the middle point opposite.
    const cx = (sx + mx) / 2, cy = (sy + my) / 2, r = Math.hypot(mx - sx, my - sy) / 2;
    if (r < 1e-9) return null;
    const a = screenAngle(cx, cy, sx, sy);
    return { cx, cy, r, a0: a, a1: a, sweep: 360, ccw: true };
  }
  const det = ax * by - ay * bx;
  if (Math.abs(det) < 1e-12 * Math.max(1, Math.hypot(ax, ay) * Math.hypot(bx, by))) return null;
  const p = (ax * (sx + mx) + ay * (sy + my)) / 2, q = (bx * (mx + ex) + by * (my + ey)) / 2;
  const cx = (p * by - q * ay) / det, cy = (ax * q - bx * p) / det;
  const r = Math.hypot(sx - cx, sy - cy);
  const aS = screenAngle(cx, cy, sx, sy), aM = screenAngle(cx, cy, mx, my), aE = screenAngle(cx, cy, ex, ey);
  const ccw = normDeg(aM - aS) <= normDeg(aE - aS);
  const a0 = ccw ? aS : aE, a1 = ccw ? aE : aS;
  return { cx, cy, r, a0, a1, sweep: normDeg(a1 - a0) || 360, ccw };
}

/**
 * The middle and end points of an arc written the old way: its centre, the point it starts
 * at, and how far it turns. A positive angle turns clockwise on screen.
 */
export function oldArc(cx: number, cy: number, sx: number, sy: number, angle: number): { mx: number; my: number; ex: number; ey: number } {
  const m = rotatePt(sx - cx, sy - cy, -angle / 2), e = rotatePt(sx - cx, sy - cy, -angle);
  return { mx: cx + m.x, my: cy + m.y, ex: cx + e.x, ey: cy + e.y };
}

/** The bulge of an outline edge that follows an arc from its start point to its end point. */
export const bulgeOf = (a: ArcShape): number => Math.tan((a.sweep * Math.PI) / 180 / 4) * (a.ccw ? -1 : 1);

/** Points along a curve given by four control points (x,y pairs), both ends included. */
export function bezier(pts: number[], steps = 16): number[] {
  if (pts.length < 8) return pts.slice();
  const [x0, y0, x1, y1, x2, y2, x3, y3] = pts;
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push(a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3);
  }
  return out;
}

/** Straight pieces along an arc, as x,y pairs from its start point to its end point. */
export function arcPieces(sx: number, sy: number, ex: number, ey: number, a: ArcShape, maxErr = 0.005): number[] {
  const step = (2 * Math.acos(Math.max(0, Math.min(1, 1 - maxErr / Math.max(a.r, maxErr)))) * 180) / Math.PI;
  const n = Math.max(2, Math.ceil(a.sweep / Math.max(step, 2)));
  const from = a.ccw ? a.a0 : a.a1, dir = a.ccw ? 1 : -1;
  const out: number[] = [sx, sy];
  for (let i = 1; i < n; i++) {
    const p = rotatePt(a.r, 0, from + (dir * a.sweep * i) / n);
    out.push(a.cx + p.x, a.cy + p.y);
  }
  out.push(ex, ey);
  return out;
}

/**
 * An arc for a drawing, in round numbers. KiCad writes the three points of an arc to a millionth
 * of a millimetre, which leaves the centre worked out from them a hair off.
 */
export function drawnArc(a: ArcShape): { cx: number; cy: number; r: number; a0: number; a1: number } {
  const mm = (v: number): number => Math.round(v * 1e5) / 1e5 + 0, deg = (v: number): number => (Math.round(v * 1e3) / 1e3) % 360;
  return { cx: mm(a.cx), cy: mm(a.cy), r: mm(a.r), a0: deg(a.a0), a1: deg(a.a1) };
}

const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
/** Round to what KiCad itself keeps (a millionth of a millimetre), and never write -0. */
export const tidy = (v: number): number => r6(v) + 0;
