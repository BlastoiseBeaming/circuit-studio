// The board and its parts as plain 3D solids. This one description feeds the
// 3D view (as meshes) and the STEP export (as exact solids), so both always
// agree.
//
// World frame (right-handed): X = board X, Y = MINUS board Y, Z up through the
// top of the board. The board's bottom face is at z = 0 and its top face at
// z = thickness. Lengths are millimetres.
import type { BoardComponent, OutlinePath, Project, Solid } from '../core/types';
import { fpToWorld, outlineToPoly, polyArea, rotatePt } from '../core/geom';
import { padHole } from '../core/shapes';
import { findFootprint } from '../library';

/** Vertex of a closed profile in world XY. `bulge` is DXF style (tan(sweep/4), positive = counter-clockwise arc) for the edge to the next vertex. */
export interface PathVertex {
  x: number;
  y: number;
  bulge?: number;
}

/** Profile (with holes) swept straight up from z0 to z1. `outer` is counter-clockwise, `holes` are clockwise. */
export interface Prism {
  kind: 'prism';
  color: string;
  outer: PathVertex[];
  holes: PathVertex[][];
  z0: number;
  z1: number;
}

/** Solid cylinder between two points on its axis. */
export interface Cyl {
  kind: 'cyl';
  color: string;
  p0: [number, number, number];
  p1: [number, number, number];
  r: number;
}

export type Solid3 = Prism | Cyl;

export interface Part3 {
  /** "PCB" for the bare board, otherwise the reference designator. */
  name: string;
  /** Part value / description, for labelling in CAD. */
  label?: string;
  solids: Solid3[];
}

export interface Assembly {
  name: string;
  parts: Part3[];
  /** Board thickness, so consumers know where the top face is. */
  thickness: number;
}

export const BOARD_COLOR = '#1f6b3a';

/** Signed area of a profile in world XY (positive = counter-clockwise). */
function pathArea(path: PathVertex[]): number {
  const poly: number[] = [];
  const n = path.length;
  for (let i = 0; i < n; i++) {
    const a = path[i];
    const b = path[(i + 1) % n];
    poly.push(a.x, a.y);
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) > 1e-9) {
      // Sample the arc midpoint so curved two-vertex profiles (circles) have area.
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dx = b.x - a.x, dy = b.y - a.y;
      poly.push(mx + (dy * bulge) / 2, my - (dx * bulge) / 2);
    }
  }
  // polyArea is positive for clockwise-on-screen, i.e. counter-clockwise in a Y-up frame.
  return polyArea(poly);
}

export function reversePath(path: PathVertex[]): PathVertex[] {
  const n = path.length;
  const out: PathVertex[] = [];
  for (let j = 0; j < n; j++) {
    const v = path[n - 1 - j];
    const prevEdge = path[(n - 2 - j + n) % n];
    const bulge = prevEdge.bulge ? -prevEdge.bulge : 0;
    out.push(bulge ? { x: v.x, y: v.y, bulge } : { x: v.x, y: v.y });
  }
  return out;
}

const ccw = (p: PathVertex[]): PathVertex[] => (pathArea(p) < 0 ? reversePath(p) : p);
const cw = (p: PathVertex[]): PathVertex[] => (pathArea(p) > 0 ? reversePath(p) : p);

/** Board-space outline (Y down) -> world profile (Y up). Flipping Y reverses arc direction. */
export function outlineToWorld(o: OutlinePath): PathVertex[] {
  return o.pts.map((v) => (v.bulge ? { x: v.x, y: -v.y, bulge: -v.bulge } : { x: v.x, y: -v.y }));
}

export const circlePath = (cx: number, cy: number, r: number): PathVertex[] => [
  { x: cx - r, y: cy, bulge: 1 },
  { x: cx + r, y: cy, bulge: 1 },
];

/** A drilled hole in board coordinates. A slot also has the centre of its far end. */
export interface BoardHole {
  x: number;
  y: number;
  /** Hole diameter, or slot width. */
  d: number;
  plated: boolean;
  /** Present for slots: (x, y) and (x2, y2) are the centres of the two rounded ends. */
  x2?: number;
  y2?: number;
}

/** Every drilled hole on the board: plated pads, vias and unplated holes. */
export function boardHoles(project: Project): BoardHole[] {
  const holes: BoardHole[] = [];
  for (const c of project.board.components) {
    const fp = findFootprint(project, c.footprintId);
    if (!fp) continue;
    for (const pad of fp.pads) {
      const hole = padHole(c, pad);
      if (!hole) continue;
      const h: BoardHole = { x: hole.pts[0], y: hole.pts[1], d: pad.drill!, plated: pad.type === 'thru' };
      if (hole.pts.length === 4) {
        h.x2 = hole.pts[2];
        h.y2 = hole.pts[3];
      }
      holes.push(h);
    }
  }
  for (const v of project.board.vias) holes.push({ x: v.x, y: v.y, d: v.drill, plated: true });
  return holes;
}

/** Outline of a slot between two end centres (world XY), as a path with two half-circle ends. */
export function slotPath(ax: number, ay: number, bx: number, by: number, r: number): PathVertex[] {
  const len = Math.hypot(bx - ax, by - ay);
  if (len < 1e-9) return circlePath(ax, ay, r);
  // Unit normal to the left of the direction a -> b (Y-up frame).
  const nx = (-(by - ay) / len) * r, ny = ((bx - ax) / len) * r;
  // Travel a-right -> b-right, round b counter-clockwise, b-left -> a-left, round a.
  return [
    { x: ax - nx, y: ay - ny },
    { x: bx - nx, y: by - ny, bulge: 1 },
    { x: bx + nx, y: by + ny },
    { x: ax + nx, y: ay + ny, bulge: 1 },
  ];
}

function placeSolid(c: BoardComponent, s: Solid, thickness: number): Solid3 {
  const top = c.side !== 'bottom';
  // Height above the part's own board face -> world Z.
  const z = (h: number) => (top ? thickness + h : -h);
  const zr = (a: number, b: number): [number, number] => (top ? [z(a), z(b)] : [z(b), z(a)]);
  const pt = (lx: number, ly: number): PathVertex => {
    const p = fpToWorld(c, lx, ly);
    return { x: p.x, y: -p.y };
  };
  if (s.kind === 'box') {
    const corners: PathVertex[] = [];
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const r = rotatePt((sx * s.w) / 2, (sy * s.l) / 2, s.rot ?? 0);
      corners.push(pt(s.x + r.x, s.y + r.y));
    }
    const [z0, z1] = zr(s.z, s.z + s.h);
    return { kind: 'prism', color: s.color, outer: ccw(corners), holes: [], z0, z1 };
  }
  if (s.kind === 'extrude') {
    const pts: PathVertex[] = [];
    for (let i = 0; i < s.pts.length; i += 2) pts.push(pt(s.pts[i], s.pts[i + 1]));
    const [z0, z1] = zr(s.z, s.z + s.h);
    return { kind: 'prism', color: s.color, outer: ccw(pts), holes: [], z0, z1 };
  }
  const axis = s.axis ?? 'z';
  if (axis === 'z') {
    const p = pt(s.x, s.y);
    const [z0, z1] = zr(s.z, s.z + s.h);
    return { kind: 'cyl', color: s.color, p0: [p.x, p.y, z0], p1: [p.x, p.y, z1], r: s.d / 2 };
  }
  const half = s.h / 2;
  const a = axis === 'x' ? pt(s.x - half, s.y) : pt(s.x, s.y - half);
  const b = axis === 'x' ? pt(s.x + half, s.y) : pt(s.x, s.y + half);
  const zc = z(s.z + s.d / 2);
  return { kind: 'cyl', color: s.color, p0: [a.x, a.y, zc], p1: [b.x, b.y, zc], r: s.d / 2 };
}

export interface AssemblyOpts {
  /** Leave the parts out and return only the bare board. */
  boardOnly?: boolean;
}

export function buildAssembly(project: Project, opts: AssemblyOpts = {}): Assembly {
  const board = project.board;
  const t = board.thickness;
  const holes: PathVertex[][] = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => cw(outlineToWorld(c)));
  for (const h of boardHoles(project)) {
    holes.push(cw(h.x2 === undefined ? circlePath(h.x, -h.y, h.d / 2) : slotPath(h.x, -h.y, h.x2, -h.y2!, h.d / 2)));
  }
  const parts: Part3[] = [];
  if (board.outline.pts.length >= 2) {
    parts.push({
      name: 'PCB',
      label: project.name,
      solids: [{ kind: 'prism', color: BOARD_COLOR, outer: ccw(outlineToWorld(board.outline)), holes, z0: 0, z1: t }],
    });
  }
  if (!opts.boardOnly) {
    for (const c of board.components) {
      const fp = findFootprint(project, c.footprintId);
      const solids = (fp?.model?.solids ?? []).map((s) => placeSolid(c, s, t));
      if (solids.length) parts.push({ name: c.ref, label: c.value, solids });
    }
  }
  return { name: project.name, parts, thickness: t };
}

/** Tessellate a world profile into a flat polygon (x,y pairs). */
export function pathToPoly(path: PathVertex[], maxErr = 0.02): number[] {
  return outlineToPoly({ pts: path }, maxErr);
}
