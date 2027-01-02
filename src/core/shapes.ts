// Copper shapes reduced to one primitive: a core (point, segment or convex
// polygon) inflated by a radius. Circles, tracks, ovals, rectangles and
// rounded rectangles all fit, so clearance checks, hit tests, plotting and
// pours share the same few functions.
import type { BoardComponent, CopperLayer, FootprintDef, Pad, Track, Via } from './types';
import {
  type BBox, emptyBBox, fpRot, fpToWorld, growBBox, pointInPoly, pointSegDist, polyArea,
  reversePoly, rotatePt, segSegDist,
} from './geom';

export interface Prim {
  /** 1 point = circle, 2 points = capsule, 3+ = convex polygon (closed). */
  pts: number[];
  r: number;
}

export const COPPER_LAYERS_2: CopperLayer[] = ['F.Cu', 'B.Cu'];
export const COPPER_LAYERS_4: CopperLayer[] = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'];
export const copperLayers = (n: 2 | 4): CopperLayer[] => (n === 4 ? COPPER_LAYERS_4 : COPPER_LAYERS_2);

/** Copper layers a pad has copper on once its component is placed. */
export function padLayers(c: Pick<BoardComponent, 'side'>, pad: Pad, layerCount: 2 | 4 = 2): CopperLayer[] {
  if (pad.type === 'npth') return [];
  if (pad.type === 'thru') return copperLayers(layerCount);
  return [c.side === 'bottom' ? 'B.Cu' : 'F.Cu'];
}

/** Pad centre in board coordinates. */
export function padCenter(c: BoardComponent, pad: Pad): { x: number; y: number } {
  return fpToWorld(c, pad.x, pad.y);
}

/** Pad copper as a primitive in board coordinates, optionally grown by `inflate`. */
export function padPrim(c: BoardComponent, pad: Pad, inflate = 0): Prim {
  const ctr = fpToWorld(c, pad.x, pad.y);
  const rot = fpRot(c, pad.rot ?? 0);
  const local = (lx: number, ly: number): [number, number] => {
    const p = rotatePt(lx, ly, rot);
    return [ctr.x + p.x, ctr.y + p.y];
  };
  const w = pad.w;
  const h = pad.h;
  if (pad.shape === 'circle') return { pts: [ctr.x, ctr.y], r: Math.min(w, h) / 2 + inflate };
  if (pad.shape === 'oval') {
    if (Math.abs(w - h) < 1e-6) return { pts: [ctr.x, ctr.y], r: w / 2 + inflate };
    const r = Math.min(w, h) / 2;
    const half = Math.max(w, h) / 2 - r;
    const a = w > h ? local(-half, 0) : local(0, -half);
    const b = w > h ? local(half, 0) : local(0, half);
    return { pts: [...a, ...b], r: r + inflate };
  }
  const rr = pad.shape === 'roundrect' ? Math.min(w, h) * (pad.rratio ?? 0.25) : 0;
  const hw = w / 2 - rr;
  const hh = h / 2 - rr;
  // Clockwise on screen.
  return { pts: [...local(-hw, -hh), ...local(hw, -hh), ...local(hw, hh), ...local(-hw, hh)], r: rr + inflate };
}

/** True when the pad's hole is a slot rather than a round drill. */
export const isSlot = (pad: Pad): boolean => !!pad.drill && !!pad.slotLength && pad.slotLength > pad.drill + 1e-6;

/**
 * The pad's hole in board coordinates: a circle (one point) for a round
 * drill, a capsule (two points) for a slot. Null when the pad has no hole.
 */
export function padHole(c: BoardComponent, pad: Pad): Prim | null {
  if (!pad.drill || pad.type === 'smd') return null;
  // Most holes are in the middle of their pad; one that is not says how far off it is, in the pad's own frame.
  const off = pad.holeX || pad.holeY ? rotatePt(pad.holeX ?? 0, pad.holeY ?? 0, pad.rot ?? 0) : { x: 0, y: 0 };
  const ctr = fpToWorld(c, pad.x + off.x, pad.y + off.y);
  const r = pad.drill / 2;
  if (!isSlot(pad)) return { pts: [ctr.x, ctr.y], r };
  const half = (pad.slotLength! - pad.drill) / 2;
  const rot = fpRot(c, pad.rot ?? 0);
  // The slot runs along the pad's longer side.
  const d = pad.h >= pad.w ? rotatePt(0, half, rot) : rotatePt(half, 0, rot);
  return { pts: [ctr.x - d.x, ctr.y - d.y, ctr.x + d.x, ctr.y + d.y], r };
}

export const trackPrim = (t: Pick<Track, 'x1' | 'y1' | 'x2' | 'y2' | 'width'>, inflate = 0): Prim => ({
  pts: [t.x1, t.y1, t.x2, t.y2],
  r: t.width / 2 + inflate,
});

export const viaPrim = (v: Pick<Via, 'x' | 'y' | 'dia'>, inflate = 0): Prim => ({ pts: [v.x, v.y], r: v.dia / 2 + inflate });

export function primBBox(p: Prim): BBox {
  const b = emptyBBox();
  for (let i = 0; i < p.pts.length; i += 2) growBBox(b, p.pts[i], p.pts[i + 1], p.r);
  return b;
}

/** Distance between the cores of two primitives, ignoring their radii. */
function coreDist(a: number[], b: number[]): number {
  const na = a.length / 2;
  const nb = b.length / 2;
  if (na >= 3 && pointInPoly(b[0], b[1], a)) return 0;
  if (nb >= 3 && pointInPoly(a[0], a[1], b)) return 0;
  const edgesA = na === 1 ? 1 : na === 2 ? 1 : na;
  const edgesB = nb === 1 ? 1 : nb === 2 ? 1 : nb;
  let best = Infinity;
  for (let i = 0; i < edgesA; i++) {
    const i2 = na === 1 ? i : (i + 1) % na;
    const ax = a[i * 2], ay = a[i * 2 + 1], bx = a[i2 * 2], by = a[i2 * 2 + 1];
    for (let j = 0; j < edgesB; j++) {
      const j2 = nb === 1 ? j : (j + 1) % nb;
      const d = segSegDist(ax, ay, bx, by, b[j * 2], b[j * 2 + 1], b[j2 * 2], b[j2 * 2 + 1]);
      if (d < best) best = d;
      if (best === 0) return 0;
    }
  }
  return best;
}

/** Gap between two primitives; 0 or less means they touch or overlap. */
export function primGap(a: Prim, b: Prim): number {
  return coreDist(a.pts, b.pts) - a.r - b.r;
}

/** Distance from a point to the primitive's surface (negative inside). */
export function primPointGap(p: Prim, x: number, y: number): number {
  return coreDist(p.pts, [x, y]) - p.r;
}

/** The point on the middle line of a shape (its centre, its segment, its outline) that is nearest to a point. */
export function nearestOn(prim: Prim, x: number, y: number): [number, number] {
  const p = prim.pts;
  if (p.length === 2) return [p[0], p[1]];
  let best: [number, number] = [p[0], p[1]], least = Infinity;
  // A capsule is one piece from its first point to its second; a polygon comes round again.
  const n = p.length / 2, sides = n === 2 ? 1 : n;
  for (let i = 0; i < sides; i++) {
    const ax = p[2 * i], ay = p[2 * i + 1], bx = p[2 * ((i + 1) % n)], by = p[2 * ((i + 1) % n) + 1];
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
    const qx = ax + t * dx, qy = ay + t * dy, d = Math.hypot(x - qx, y - qy);
    if (d < least) [best, least] = [[qx, qy], d];
  }
  return best;
}

export const primContains = (p: Prim, x: number, y: number, tol = 0): boolean => primPointGap(p, x, y) <= tol;

/** Shortest distance from the primitive to segment AB, minus the radius. */
export function primSegGap(p: Prim, ax: number, ay: number, bx: number, by: number): number {
  return coreDist(p.pts, [ax, ay, bx, by]) - p.r;
}

/** Outline polygon approximating the primitive (clockwise on screen). */
export function primOutline(p: Prim, arcSteps = 8): number[] {
  const n = p.pts.length / 2;
  const out: number[] = [];
  if (n === 1) {
    const steps = arcSteps * 4;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      out.push(p.pts[0] + p.r * Math.cos(a), p.pts[1] + p.r * Math.sin(a));
    }
    return out;
  }
  let core = p.pts;
  if (n >= 3 && polyArea(core) < 0) core = reversePoly(core);
  if (p.r <= 1e-9) return n >= 3 ? core.slice() : [...core];
  // Walk the core clockwise; at each vertex sweep from the outward normal of
  // the incoming edge to the outward normal of the outgoing edge.
  for (let i = 0; i < n; i++) {
    const prev = (i - 1 + n) % n;
    const next = (i + 1) % n;
    const x = core[i * 2], y = core[i * 2 + 1];
    const inA = Math.atan2(y - core[prev * 2 + 1], x - core[prev * 2]);
    const outA = Math.atan2(core[next * 2 + 1] - y, core[next * 2] - x);
    // Outward normal of a clockwise (on screen) path is direction - 90deg.
    const a0 = inA - Math.PI / 2;
    let a1 = outA - Math.PI / 2;
    while (a1 < a0 - 1e-9) a1 += Math.PI * 2;
    const sweep = n === 2 ? Math.PI : a1 - a0;
    const steps = Math.max(1, Math.round((sweep / (Math.PI / 2)) * arcSteps));
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (sweep * k) / steps;
      out.push(x + p.r * Math.cos(a), y + p.r * Math.sin(a));
    }
  }
  return out;
}

/** Every pad of a placed component with its primitive, net and layers. */
export interface PlacedPad {
  comp: BoardComponent;
  pad: Pad;
  x: number;
  y: number;
  net: string;
  prim: Prim;
  layers: CopperLayer[];
}

export function placedPads(c: BoardComponent, fp: FootprintDef | undefined, layerCount: 2 | 4 = 2): PlacedPad[] {
  if (!fp) return [];
  return fp.pads.map((pad) => {
    const ctr = fpToWorld(c, pad.x, pad.y);
    return { comp: c, pad, x: ctr.x, y: ctr.y, net: c.padNets[pad.number] ?? '', prim: padPrim(c, pad), layers: padLayers(c, pad, layerCount) };
  });
}

/** Bounding box of a placed footprint (pads plus courtyard / fab graphics). */
export function footprintBBox(c: BoardComponent, fp: FootprintDef | undefined): BBox {
  const b = emptyBBox();
  if (!fp) return growBBox(b, c.x, c.y, 1);
  for (const pad of fp.pads) {
    const pb = primBBox(padPrim(c, pad));
    growBBox(b, pb.x1, pb.y1);
    growBBox(b, pb.x2, pb.y2);
  }
  for (const g of fp.graphics) {
    if (g.kind === 'line') {
      const p1 = fpToWorld(c, g.x1, g.y1);
      const p2 = fpToWorld(c, g.x2, g.y2);
      growBBox(b, p1.x, p1.y);
      growBBox(b, p2.x, p2.y);
    } else if (g.kind === 'circle' || g.kind === 'arc') {
      const p = fpToWorld(c, g.cx, g.cy);
      growBBox(b, p.x, p.y, g.r);
    } else if (g.kind === 'poly') {
      for (let i = 0; i < g.pts.length; i += 2) {
        const p = fpToWorld(c, g.pts[i], g.pts[i + 1]);
        growBBox(b, p.x, p.y);
      }
    }
  }
  if (b.x2 < b.x1) growBBox(b, c.x, c.y, 1);
  return b;
}

export { pointSegDist };

/**
 * The point of a track that is nearest to other copper, a via, a pad or a straight piece: where the two cross if
 * they do, else the nearest of the points that an end (a corner) of the one has nearest on the other.
 */
export function nearestTo(of: Prim, to: Prim): [number, number] {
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
