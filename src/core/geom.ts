// Geometry helpers shared by the schematic, board, 3D and export code.
// Coordinates are millimetres with Y pointing down; positive rotation is
// counter-clockwise as seen on screen.
import type { BoardComponent, OutlinePath, Rot, SchComponent, Vec } from './types';

export const EPS = 1e-6;
const D2R = Math.PI / 180;

export const round = (v: number, step = 1e-4): number => Math.round(v / step) * step;
export const snap = (v: number, grid: number): number => Math.round(v / grid) * grid;
export const near = (a: number, b: number, tol = 1e-4): boolean => Math.abs(a - b) <= tol;
export const samePt = (ax: number, ay: number, bx: number, by: number, tol = 1e-4): boolean =>
  Math.abs(ax - bx) <= tol && Math.abs(ay - by) <= tol;
export const dist = (ax: number, ay: number, bx: number, by: number): number => Math.hypot(ax - bx, ay - by);
export const normDeg = (a: number): number => ((a % 360) + 360) % 360;

/** Key for exact-ish point matching (1 µm buckets). */
export const ptKey = (x: number, y: number): string => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;

/** Rotate a point about the origin, counter-clockwise on screen. */
export function rotatePt(x: number, y: number, deg: number): Vec {
  if (deg === 0) return { x, y };
  if (deg === 90) return { x: y, y: -x };
  if (deg === 180) return { x: -x, y: -y };
  if (deg === 270) return { x: -y, y: x };
  const c = Math.cos(deg * D2R);
  const s = Math.sin(deg * D2R);
  return { x: x * c + y * s, y: -x * s + y * c };
}

// ------------------------------------------------------------ transforms

/** Symbol-local point -> sheet coordinates. */
export function schToWorld(c: Pick<SchComponent, 'x' | 'y' | 'rot' | 'mirror'>, px: number, py: number): Vec {
  const p = rotatePt(c.mirror ? -px : px, py, c.rot);
  return { x: round(c.x + p.x), y: round(c.y + p.y) };
}

/** Direction of a symbol-local direction after the component's mirror + rotation. */
export function schDir(c: Pick<SchComponent, 'rot' | 'mirror'>, dir: Rot): Rot {
  let d: number = dir;
  if (c.mirror) d = (180 - d + 360) % 360;
  return ((d + c.rot) % 360) as Rot;
}

/** Footprint-local point -> board coordinates. */
export function fpToWorld(c: Pick<BoardComponent, 'x' | 'y' | 'rot' | 'side'>, px: number, py: number): Vec {
  const p = rotatePt(c.side === 'bottom' ? -px : px, py, c.rot);
  return { x: c.x + p.x, y: c.y + p.y };
}

/** Board coordinates -> footprint-local point. */
export function worldToFp(c: Pick<BoardComponent, 'x' | 'y' | 'rot' | 'side'>, wx: number, wy: number): Vec {
  const p = rotatePt(wx - c.x, wy - c.y, -c.rot);
  return { x: c.side === 'bottom' ? -p.x : p.x, y: p.y };
}

/** Rotation of a footprint-local angle once the component is placed. */
export function fpRot(c: Pick<BoardComponent, 'rot' | 'side'>, localDeg = 0): number {
  return normDeg(c.rot + (c.side === 'bottom' ? -localDeg : localDeg));
}

// -------------------------------------------------------------- segments

/** Distance from point P to segment AB, plus the closest point. */
export function closestOnSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): Vec & { d: number; t: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 < EPS * EPS ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx;
  const y = ay + t * dy;
  return { x, y, t, d: Math.hypot(px - x, py - y) };
}

export const pointSegDist = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number =>
  closestOnSeg(px, py, ax, ay, bx, by).d;

/** True when P lies on segment AB (within tol), endpoints included. */
export const pointOnSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number, tol = 1e-4): boolean =>
  pointSegDist(px, py, ax, ay, bx, by) <= tol;

/** True when P lies strictly inside segment AB, away from both ends. */
export function pointInsideSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number, tol = 1e-4): boolean {
  if (samePt(px, py, ax, ay, tol) || samePt(px, py, bx, by, tol)) return false;
  return pointOnSeg(px, py, ax, ay, bx, by, tol);
}

const cross = (ax: number, ay: number, bx: number, by: number): number => ax * by - ay * bx;

/** Proper or touching intersection test of segments AB and CD. */
export function segsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy);
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy);
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay);
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay);
  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) return true;
  if (Math.abs(d1) <= EPS && pointOnSeg(ax, ay, cx, cy, dx, dy, EPS)) return true;
  if (Math.abs(d2) <= EPS && pointOnSeg(bx, by, cx, cy, dx, dy, EPS)) return true;
  if (Math.abs(d3) <= EPS && pointOnSeg(cx, cy, ax, ay, bx, by, EPS)) return true;
  if (Math.abs(d4) <= EPS && pointOnSeg(dx, dy, ax, ay, bx, by, EPS)) return true;
  return false;
}

/** Intersection point of the infinite lines AB and CD, or null when parallel. */
export function lineIntersection(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): Vec | null {
  const den = cross(bx - ax, by - ay, dx - cx, dy - cy);
  if (Math.abs(den) < EPS) return null;
  const t = cross(cx - ax, cy - ay, dx - cx, dy - cy) / den;
  return { x: ax + t * (bx - ax), y: ay + t * (by - ay) };
}

/** Shortest distance between segments AB and CD (0 when they touch or cross). */
export function segSegDist(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  );
}

// -------------------------------------------------------------- polygons
// Polygons are flat arrays of x,y pairs and are implicitly closed.

export interface BBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export const emptyBBox = (): BBox => ({ x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
export function growBBox(b: BBox, x: number, y: number, pad = 0): BBox {
  if (x - pad < b.x1) b.x1 = x - pad;
  if (y - pad < b.y1) b.y1 = y - pad;
  if (x + pad > b.x2) b.x2 = x + pad;
  if (y + pad > b.y2) b.y2 = y + pad;
  return b;
}
export const bboxValid = (b: BBox): boolean => b.x2 >= b.x1 && b.y2 >= b.y1;
export const bboxOverlap = (a: BBox, b: BBox, pad = 0): boolean =>
  a.x1 - pad <= b.x2 && a.x2 + pad >= b.x1 && a.y1 - pad <= b.y2 && a.y2 + pad >= b.y1;
export function mergeBBox(a: BBox, b: BBox): BBox {
  return { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) };
}

export function polyBBox(pts: number[]): BBox {
  const b = emptyBBox();
  for (let i = 0; i < pts.length; i += 2) growBBox(b, pts[i], pts[i + 1]);
  return b;
}

/** Signed area. Positive = clockwise on screen (Y down). */
export function polyArea(pts: number[]): number {
  let a = 0;
  const n = pts.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
  }
  return a / 2;
}

/** True when two edges of a closed outline (x, y pairs) cross, which would make it no shape at all. */
export function selfCrossing(pts: number[]): boolean {
  const n = pts.length / 2;
  const at = (i: number): [number, number] => [pts[(i % n) * 2], pts[(i % n) * 2 + 1]];
  const side = (a: [number, number], b: [number, number], c: [number, number]) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const a = at(i), b = at(i + 1), c = at(j), d = at(j + 1);
      if (side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)) return true;
    }
  }
  return false;
}

export function pointInPoly(px: number, py: number, pts: number[]): boolean {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from a point to a polygon's boundary. */
export function pointPolyEdgeDist(px: number, py: number, pts: number[]): number {
  let d = Infinity;
  const n = pts.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    d = Math.min(d, pointSegDist(px, py, pts[i], pts[i + 1], pts[j], pts[j + 1]));
  }
  return d;
}

export function reversePoly(pts: number[]): number[] {
  const out: number[] = [];
  for (let i = pts.length - 2; i >= 0; i -= 2) out.push(pts[i], pts[i + 1]);
  return out;
}

// ------------------------------------------------------------------ arcs

export interface ArcInfo {
  cx: number;
  cy: number;
  r: number;
  /** Start / end angles in radians, standard atan2 of board coordinates. */
  a0: number;
  a1: number;
  /** Signed sweep in radians; a1 = a0 + sweep. */
  sweep: number;
}

/** Centre, radius and angles of the bulge arc from (x1,y1) to (x2,y2). */
export function arcFromBulge(x1: number, y1: number, x2: number, y2: number, bulge: number): ArcInfo {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const c = Math.hypot(dx, dy);
  const sweep = 4 * Math.atan(bulge);
  const r = (c * (1 + bulge * bulge)) / (4 * Math.abs(bulge));
  // Distance from chord midpoint to centre, signed along the left normal.
  const h = (c / 2) * ((1 - bulge * bulge) / (2 * bulge));
  const cx = (x1 + x2) / 2 - (dy / c) * h;
  const cy = (y1 + y2) / 2 + (dx / c) * h;
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  return { cx, cy, r, a0, a1: a0 + sweep, sweep };
}

/** Points along a bulge edge, excluding the start point and including the end. */
export function tessellateBulge(x1: number, y1: number, x2: number, y2: number, bulge: number, maxErr = 0.01): number[] {
  if (!bulge || Math.abs(bulge) < 1e-9) return [x2, y2];
  const a = arcFromBulge(x1, y1, x2, y2, bulge);
  const step = 2 * Math.acos(Math.max(0, Math.min(1, 1 - maxErr / a.r)));
  const n = Math.max(2, Math.ceil(Math.abs(a.sweep) / Math.max(step, 0.02)));
  const out: number[] = [];
  for (let i = 1; i < n; i++) {
    const t = a.a0 + (a.sweep * i) / n;
    out.push(a.cx + a.r * Math.cos(t), a.cy + a.r * Math.sin(t));
  }
  out.push(x2, y2);
  return out;
}

/** Closed outline (with arcs) -> flat polygon. */
export function outlineToPoly(path: OutlinePath, maxErr = 0.01): number[] {
  const out: number[] = [];
  const n = path.pts.length;
  for (let i = 0; i < n; i++) {
    const a = path.pts[i];
    const b = path.pts[(i + 1) % n];
    if (i === 0) out.push(a.x, a.y);
    const seg = tessellateBulge(a.x, a.y, b.x, b.y, a.bulge ?? 0, maxErr);
    // The last edge returns to the first vertex, which is already in the list.
    if (i === n - 1) seg.length -= 2;
    out.push(...seg);
  }
  return out;
}

/** Circular arc (centre, radius, start/end degrees, CCW on screen) -> polyline. */
export function arcPolyline(cx: number, cy: number, r: number, a0: number, a1: number, maxErr = 0.01): number[] {
  let sweep = (((a1 - a0) % 360) + 360) % 360;
  if (sweep === 0) sweep = 360;
  const step = 2 * Math.acos(Math.max(0, Math.min(1, 1 - maxErr / Math.max(r, maxErr)))) / D2R;
  const n = Math.max(2, Math.ceil(sweep / Math.max(step, 1)));
  const out: number[] = [];
  for (let i = 0; i <= n; i++) {
    const p = rotatePt(r, 0, a0 + (sweep * i) / n);
    out.push(cx + p.x, cy + p.y);
  }
  return out;
}

// --------------------------------------------------------- outline makers

export function rectOutline(x: number, y: number, w: number, h: number, radius = 0): OutlinePath {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r < 1e-6) {
    return { pts: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] };
  }
  // Travelling clockwise on screen the outside is on the left, and a positive
  // bulge bends left, so convex corners use a positive bulge.
  const b = Math.tan(Math.PI / 8);
  return {
    pts: [
      { x: x + r, y },
      { x: x + w - r, y, bulge: b },
      { x: x + w, y: y + r },
      { x: x + w, y: y + h - r, bulge: b },
      { x: x + w - r, y: y + h },
      { x: x + r, y: y + h, bulge: b },
      { x, y: y + h - r },
      { x, y: y + r, bulge: b },
    ],
  };
}

export function circleOutline(cx: number, cy: number, r: number): OutlinePath {
  return { pts: [{ x: cx - r, y: cy, bulge: 1 }, { x: cx + r, y: cy, bulge: 1 }] };
}

/** Exact extent of an outline: vertices plus the outermost point of every arc. */
export function outlineBBox(path: OutlinePath): BBox {
  const b = emptyBBox();
  const n = path.pts.length;
  for (let i = 0; i < n; i++) {
    const a = path.pts[i];
    const c = path.pts[(i + 1) % n];
    growBBox(b, a.x, a.y);
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) < 1e-9 || (a.x === c.x && a.y === c.y)) continue;
    const arc = arcFromBulge(a.x, a.y, c.x, c.y, bulge);
    const lo = Math.min(arc.a0, arc.a1), hi = Math.max(arc.a0, arc.a1);
    // An arc reaches furthest where it crosses an axis direction (multiples of 90 degrees).
    for (let k = Math.ceil(lo / (Math.PI / 2)); k * (Math.PI / 2) <= hi; k++) {
      const t = k * (Math.PI / 2);
      growBBox(b, arc.cx + arc.r * Math.cos(t), arc.cy + arc.r * Math.sin(t));
    }
  }
  return b;
}

/** SVG path data for a closed outline. */
export function outlineSvgPath(path: OutlinePath): string {
  const n = path.pts.length;
  if (n === 0) return '';
  let d = `M${path.pts[0].x} ${path.pts[0].y}`;
  for (let i = 0; i < n; i++) {
    const a = path.pts[i];
    const b = path.pts[(i + 1) % n];
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) < 1e-9) {
      d += `L${b.x} ${b.y}`;
    } else {
      const arc = arcFromBulge(a.x, a.y, b.x, b.y, bulge);
      const large = Math.abs(arc.sweep) > Math.PI ? 1 : 0;
      const sweepFlag = arc.sweep > 0 ? 1 : 0;
      d += `A${arc.r} ${arc.r} 0 ${large} ${sweepFlag} ${b.x} ${b.y}`;
    }
  }
  return d + 'Z';
}

/** Constrain the vector from A to P to multiples of 45 degrees. */
export function snap45(ax: number, ay: number, px: number, py: number): Vec {
  const dx = px - ax;
  const dy = py - ay;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx > 2 * ady) return { x: px, y: ay };
  if (ady > 2 * adx) return { x: ax, y: py };
  const m = Math.min(adx, ady);
  return { x: ax + Math.sign(dx) * m, y: ay + Math.sign(dy) * m };
}
