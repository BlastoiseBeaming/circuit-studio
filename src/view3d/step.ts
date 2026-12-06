// STEP (ISO 10303-21, AP214) export of the board assembly.
//
// The B-rep is written directly, with exact geometry: every straight profile
// edge becomes a PLANE face, every arc edge a CYLINDRICAL_SURFACE face bounded
// by CIRCLE edges, so mechanical CAD opens real solids rather than facets.
//
// Layout of the file: one root product (the assembly) and one product per
// part, linked by NEXT_ASSEMBLY_USAGE_OCCURRENCE with an identity placement.
// Each part holds one MANIFOLD_SOLID_BREP per solid, coloured by a STYLED_ITEM.
//
// Conventions used for every face (ISO 10303-42): the edge loops run
// counter-clockwise when seen from outside the solid, and the face's
// same_sense flag says whether the surface's own normal already points out.
import type { Assembly, PathVertex, Solid3 } from './assembly';
import { arcFromBulge, pointInPoly, segSegDist } from '../core/geom';

export interface StepOpts {
  author?: string;
  organization?: string;
}

export interface StepExport {
  step: string;
  /** Number of solids written. */
  solids: number;
  /** Human-readable notes about input that was skipped or simplified. */
  warnings: string[];
}

type V3 = [number, number, number];

/** Edges shorter than this are dropped (mm). */
const LEN_TOL = 1e-6;
/** Arcs flatter than this (sagitta, mm) are written as straight edges. */
const SAG_TOL = 1e-6;
/** Profiles with less area than this are skipped (mm^2). */
const AREA_TOL = 1e-8;
/** Holes closer than this to another boundary are dropped (mm). */
const HOLE_CLEARANCE = 1e-4;

// ---------------------------------------------------------------- vectors

const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul3 = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len3 = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const unit3 = (a: V3): V3 => mul3(a, 1 / len3(a));

/** Local frame of an extrusion: profile in (ex, ey), swept along ez. */
interface Frame {
  o: V3;
  ex: V3;
  ey: V3;
  ez: V3;
}

const WORLD: Frame = { o: [0, 0, 0], ex: [1, 0, 0], ey: [0, 1, 0], ez: [0, 0, 1] };

const at = (f: Frame, x: number, y: number, h: number): V3 => [
  f.o[0] + x * f.ex[0] + y * f.ey[0] + h * f.ez[0],
  f.o[1] + x * f.ex[1] + y * f.ey[1] + h * f.ez[1],
  f.o[2] + x * f.ex[2] + y * f.ey[2] + h * f.ez[2],
];
const along = (f: Frame, x: number, y: number): V3 => [
  x * f.ex[0] + y * f.ey[0],
  x * f.ex[1] + y * f.ey[1],
  x * f.ex[2] + y * f.ey[2],
];

// --------------------------------------------------------------- profiles

interface Edge2 {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Set for arc edges. `ccw` is the travel direction from (x0,y0) to (x1,y1). */
  arc: { cx: number; cy: number; r: number; ccw: boolean; sweep: number } | null;
}

interface Loop2 {
  edges: Edge2[];
  /** Signed area, arcs included exactly (positive = counter-clockwise). */
  area: number;
}

function reverseLoop(loop: Loop2): Loop2 {
  const edges: Edge2[] = [];
  for (let i = loop.edges.length - 1; i >= 0; i--) {
    const e = loop.edges[i];
    edges.push({
      x0: e.x1,
      y0: e.y1,
      x1: e.x0,
      y1: e.y0,
      arc: e.arc ? { cx: e.arc.cx, cy: e.arc.cy, r: e.arc.r, ccw: !e.arc.ccw, sweep: -e.arc.sweep } : null,
    });
  }
  return { edges, area: -loop.area };
}

/**
 * Turn a raw profile into clean edges with the requested winding, or null when
 * it does not enclose any area. Drops zero-length edges and flattens arcs that
 * are indistinguishable from their chord.
 */
function cleanLoop(path: readonly PathVertex[] | undefined, wantCcw: boolean): Loop2 | null {
  if (!Array.isArray(path) || path.length < 2) return null;
  let pts: { x: number; y: number; b: number }[] = [];
  for (const v of path) {
    if (!v || !Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
    pts.push({ x: v.x, y: v.y, b: Number.isFinite(v.bulge) ? (v.bulge as number) : 0 });
  }
  // A vertex whose edge to the next vertex has no length carries no geometry.
  for (;;) {
    const n = pts.length;
    const kept = pts.filter((p, i) => {
      const q = pts[(i + 1) % n];
      return Math.hypot(q.x - p.x, q.y - p.y) >= LEN_TOL;
    });
    if (kept.length === n) break;
    pts = kept;
    if (pts.length < 2) return null;
  }
  const n = pts.length;
  if (n < 2) return null;

  const edges: Edge2[] = [];
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const chord = Math.hypot(b.x - a.x, b.y - a.y);
    area += (a.x * b.y - b.x * a.y) / 2;
    let arc: Edge2['arc'] = null;
    if (Math.abs(a.b) >= 1e-9 && (Math.abs(a.b) * chord) / 2 >= SAG_TOL) {
      const info = arcFromBulge(a.x, a.y, b.x, b.y, a.b);
      if (!Number.isFinite(info.r) || !Number.isFinite(info.cx) || !Number.isFinite(info.cy)) return null;
      arc = { cx: info.cx, cy: info.cy, r: info.r, ccw: a.b > 0, sweep: info.sweep };
      // Circular segment between the chord and the arc.
      area += (info.r * info.r * (info.sweep - Math.sin(info.sweep))) / 2;
    }
    edges.push({ x0: a.x, y0: a.y, x1: b.x, y1: b.y, arc });
  }
  if (!Number.isFinite(area) || Math.abs(area) < AREA_TOL) return null;
  const loop: Loop2 = { edges, area };
  return area > 0 === wantCcw ? loop : reverseLoop(loop);
}

interface FlatLoop {
  /** x,y pairs, implicitly closed. */
  pts: number[];
  /** Largest distance between the polygon and the true profile. */
  err: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Polygon approximation of a loop, used only to test holes against each other. */
function flattenLoop(loop: Loop2): FlatLoop {
  const pts: number[] = [];
  let err = 0;
  for (const e of loop.edges) {
    pts.push(e.x0, e.y0);
    if (!e.arc) continue;
    const { cx, cy, r, sweep } = e.arc;
    const want = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - 2e-4 / r)));
    const n = Math.max(2, Math.min(256, Math.ceil(Math.abs(sweep) / Math.max(want, 1e-6))));
    err = Math.max(err, r * (1 - Math.cos(Math.abs(sweep) / (2 * n))));
    const a0 = Math.atan2(e.y0 - cy, e.x0 - cx);
    for (let k = 1; k < n; k++) {
      const t = a0 + (sweep * k) / n;
      pts.push(cx + r * Math.cos(t), cy + r * Math.sin(t));
    }
  }
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    if (pts[i] < x1) x1 = pts[i];
    if (pts[i] > x2) x2 = pts[i];
    if (pts[i + 1] < y1) y1 = pts[i + 1];
    if (pts[i + 1] > y2) y2 = pts[i + 1];
  }
  return { pts, err, x1, y1, x2, y2 };
}

/** True when the boundaries of two loops cross, touch or come within `tol`. */
function boundariesTouch(a: FlatLoop, b: FlatLoop, tol: number): boolean {
  if (a.x1 - tol > b.x2 || a.x2 + tol < b.x1 || a.y1 - tol > b.y2 || a.y2 + tol < b.y1) return false;
  const na = a.pts.length;
  const nb = b.pts.length;
  for (let i = 0; i < na; i += 2) {
    const ax = a.pts[i], ay = a.pts[i + 1];
    const bx = a.pts[(i + 2) % na], by = a.pts[(i + 3) % na];
    // Skip edges of `a` that are nowhere near `b`.
    if (Math.min(ax, bx) - tol > b.x2 || Math.max(ax, bx) + tol < b.x1) continue;
    if (Math.min(ay, by) - tol > b.y2 || Math.max(ay, by) + tol < b.y1) continue;
    for (let j = 0; j < nb; j += 2) {
      const cx = b.pts[j], cy = b.pts[j + 1];
      const dx = b.pts[(j + 2) % nb], dy = b.pts[(j + 3) % nb];
      if (segSegDist(ax, ay, bx, by, cx, cy, dx, dy) <= tol) return true;
    }
  }
  return false;
}

/**
 * Keep only the holes that leave a valid solid: strictly inside the outer
 * profile and clear of every other hole. A hole inside a larger hole is
 * redundant; one that crosses a boundary cannot be cut without boolean
 * operations, so it is left out rather than producing a broken solid.
 */
function usableHoles(outer: Loop2, holes: Loop2[]): { kept: Loop2[]; dropped: number } {
  if (!holes.length) return { kept: [], dropped: 0 };
  const flatOuter = flattenLoop(outer);
  // Largest first, so a hole lying inside a bigger one is the one that goes.
  const sorted = holes.map((loop) => ({ loop, flat: flattenLoop(loop) })).sort((p, q) => Math.abs(q.loop.area) - Math.abs(p.loop.area));
  const kept: { loop: Loop2; flat: FlatLoop }[] = [];
  let dropped = 0;
  for (const h of sorted) {
    const hx = h.flat.pts[0], hy = h.flat.pts[1];
    let ok = pointInPoly(hx, hy, flatOuter.pts) && !boundariesTouch(flatOuter, h.flat, flatOuter.err + h.flat.err + HOLE_CLEARANCE);
    for (let k = 0; ok && k < kept.length; k++) {
      const o = kept[k].flat;
      if (h.flat.x1 > o.x2 + 1e-3 || h.flat.x2 < o.x1 - 1e-3 || h.flat.y1 > o.y2 + 1e-3 || h.flat.y2 < o.y1 - 1e-3) continue;
      if (pointInPoly(hx, hy, o.pts) || boundariesTouch(o, h.flat, o.err + h.flat.err + HOLE_CLEARANCE)) ok = false;
    }
    if (ok) kept.push(h);
    else dropped++;
  }
  return { kept: kept.map((k) => k.loop), dropped };
}

// ----------------------------------------------------------------- writer

/** STEP real: always has a decimal point, never an exponent for board-sized values. */
function num(v: number, digits = 9): string {
  if (!Number.isFinite(v)) return '0.';
  if (Math.abs(v) >= 1e15) {
    const [mantissa, exponent] = v.toExponential(12).split('e');
    return `${mantissa.replace(/0+$/, '')}E${exponent.replace('+', '')}`;
  }
  let s = v.toFixed(digits);
  let end = s.length;
  while (s.charCodeAt(end - 1) === 48) end--;
  s = s.slice(0, end);
  return s === '-0.' ? '0.' : s;
}

/** STEP string literal; anything outside printable ASCII is \X2\ / \X4\ encoded. */
function str(text: string): string {
  let out = "'";
  let run = '';
  let wide = false;
  const flush = () => {
    if (run) out += (wide ? '\\X4\\' : '\\X2\\') + run + '\\X0\\';
    run = '';
  };
  for (const ch of String(text ?? '')) {
    const c = ch.codePointAt(0) as number;
    if (c >= 0x20 && c <= 0x7e) {
      flush();
      out += ch === "'" ? "''" : ch === '\\' ? '\\\\' : ch;
      continue;
    }
    const w = c > 0xffff;
    if (run && w !== wide) flush();
    wide = w;
    run += c.toString(16).toUpperCase().padStart(w ? 8 : 4, '0');
  }
  flush();
  return out + "'";
}

class Writer {
  private lines: string[] = [];
  /** Append an entity and return its id. */
  add(body: string): number {
    const id = this.lines.length + 1;
    this.lines.push(`#${id}=${body};`);
    return id;
  }
  /** Take an id now and fill the entity in later. */
  reserve(): number {
    this.lines.push('');
    return this.lines.length;
  }
  set(id: number, body: string): void {
    this.lines[id - 1] = `#${id}=${body};`;
  }
  text(): string {
    return this.lines.join('\n');
  }
}

/** Geometry helpers for one representation; points and directions are shared inside it. */
class Scope {
  private dirs = new Map<string, number>();
  private pts = new Map<string, number>();
  constructor(readonly w: Writer) {}

  dir(v: V3): number {
    const u = unit3(v);
    const key = `${num(u[0], 12)},${num(u[1], 12)},${num(u[2], 12)}`;
    let id = this.dirs.get(key);
    if (id === undefined) {
      id = this.w.add(`DIRECTION('',(${key}))`);
      this.dirs.set(key, id);
    }
    return id;
  }
  point(p: V3): number {
    const key = `${num(p[0])},${num(p[1])},${num(p[2])}`;
    let id = this.pts.get(key);
    if (id === undefined) {
      id = this.w.add(`CARTESIAN_POINT('',(${key}))`);
      this.pts.set(key, id);
    }
    return id;
  }
  axis(o: V3, z: V3, x: V3): number {
    return this.w.add(`AXIS2_PLACEMENT_3D('',#${this.point(o)},#${this.dir(z)},#${this.dir(x)})`);
  }
  line(pointId: number, d: V3): number {
    const v = this.w.add(`VECTOR('',#${this.dir(d)},1.)`);
    return this.w.add(`LINE('',#${pointId},#${v})`);
  }
}

// ----------------------------------------------------------------- solids

/**
 * Write the solid swept by `loops` (first = outer, counter-clockwise; the rest
 * holes, clockwise) from height h0 to h1 along the frame's ez. Returns the id
 * of the MANIFOLD_SOLID_BREP.
 */
function writeExtrusion(s: Scope, f: Frame, loops: Loop2[], h0: number, h1: number, name: string): number {
  const w = s.w;
  const down: V3 = mul3(f.ez, -1);
  const faces: number[] = [];
  const bottomBounds: number[] = [];
  const topBounds: number[] = [];

  loops.forEach((loop, li) => {
    const es = loop.edges;
    const n = es.length;
    const pb: number[] = [], pt: number[] = [], vb: number[] = [], vt: number[] = [];
    for (let i = 0; i < n; i++) {
      pb.push(s.point(at(f, es[i].x0, es[i].y0, h0)));
      pt.push(s.point(at(f, es[i].x0, es[i].y0, h1)));
      vb.push(w.add(`VERTEX_POINT('',#${pb[i]})`));
      vt.push(w.add(`VERTEX_POINT('',#${pt[i]})`));
    }
    // One edge up the side at every profile vertex.
    const up: number[] = [];
    for (let i = 0; i < n; i++) up.push(w.add(`EDGE_CURVE('',#${vb[i]},#${vt[i]},#${s.line(pb[i], f.ez)},.T.)`));

    // Profile edge at a given height, running from vertex i to vertex i+1.
    const ring = (h: number, points: number[], verts: number[]): number[] => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) {
        const e = es[i];
        const j = (i + 1) % n;
        let curve: number;
        if (e.arc) {
          // The circle's own direction is counter-clockwise about its axis, so a
          // clockwise arc gets a flipped axis. The reference direction points at
          // the start vertex, which keeps the arc clear of the parameter seam.
          const ax = s.axis(at(f, e.arc.cx, e.arc.cy, h), e.arc.ccw ? f.ez : down, along(f, e.x0 - e.arc.cx, e.y0 - e.arc.cy));
          curve = w.add(`CIRCLE('',#${ax},${num(e.arc.r)})`);
        } else {
          curve = s.line(points[i], along(f, e.x1 - e.x0, e.y1 - e.y0));
        }
        out.push(w.add(`EDGE_CURVE('',#${verts[i]},#${verts[j]},#${curve},.T.)`));
      }
      return out;
    };
    const bottom = ring(h0, pb, vb);
    const top = ring(h1, pt, vt);

    // Side faces. Seen from outside, each runs: bottom edge forward, up the far
    // side, top edge backward, down the near side.
    for (let i = 0; i < n; i++) {
      const e = es[i];
      const j = (i + 1) % n;
      const oe = [
        w.add(`ORIENTED_EDGE('',*,*,#${bottom[i]},.T.)`),
        w.add(`ORIENTED_EDGE('',*,*,#${up[j]},.T.)`),
        w.add(`ORIENTED_EDGE('',*,*,#${top[i]},.F.)`),
        w.add(`ORIENTED_EDGE('',*,*,#${up[i]},.F.)`),
      ];
      const el = w.add(`EDGE_LOOP('',(${oe.map((id) => '#' + id).join(',')}))`);
      const bound = w.add(`FACE_OUTER_BOUND('',#${el},.T.)`);
      if (e.arc) {
        // A cylinder's normal points away from its axis. That is outward for a
        // counter-clockwise arc (centre on the material side) and inward for a
        // clockwise one. The reference direction marks where the face starts.
        const fromX = e.arc.ccw ? e.x0 : e.x1;
        const fromY = e.arc.ccw ? e.y0 : e.y1;
        const ax = s.axis(at(f, e.arc.cx, e.arc.cy, h0), f.ez, along(f, fromX - e.arc.cx, fromY - e.arc.cy));
        const surf = w.add(`CYLINDRICAL_SURFACE('',#${ax},${num(e.arc.r)})`);
        faces.push(w.add(`ADVANCED_FACE('',(#${bound}),#${surf},${e.arc.ccw ? '.T.' : '.F.'})`));
      } else {
        // Material is on the left of the travel direction, so outside is on the right.
        const dx = e.x1 - e.x0, dy = e.y1 - e.y0;
        const ax = s.axis(at(f, e.x0, e.y0, h0), along(f, dy, -dx), along(f, dx, dy));
        const surf = w.add(`PLANE('',#${ax})`);
        faces.push(w.add(`ADVANCED_FACE('',(#${bound}),#${surf},.T.)`));
      }
    }

    // Caps: the top face sees the profile as drawn, the bottom face sees it mirrored.
    const kind = li === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND';
    const topEdges: string[] = [];
    const bottomEdges: string[] = [];
    for (let i = 0; i < n; i++) topEdges.push('#' + w.add(`ORIENTED_EDGE('',*,*,#${top[i]},.T.)`));
    for (let i = n - 1; i >= 0; i--) bottomEdges.push('#' + w.add(`ORIENTED_EDGE('',*,*,#${bottom[i]},.F.)`));
    topBounds.push(w.add(`${kind}('',#${w.add(`EDGE_LOOP('',(${topEdges.join(',')}))`)},.T.)`));
    bottomBounds.push(w.add(`${kind}('',#${w.add(`EDGE_LOOP('',(${bottomEdges.join(',')}))`)},.T.)`));
  });

  const first = loops[0].edges[0];
  const refs = (ids: number[]) => ids.map((id) => '#' + id).join(',');
  const bottomPlane = w.add(`PLANE('',#${s.axis(at(f, first.x0, first.y0, h0), down, f.ex)})`);
  faces.push(w.add(`ADVANCED_FACE('',(${refs(bottomBounds)}),#${bottomPlane},.T.)`));
  const topPlane = w.add(`PLANE('',#${s.axis(at(f, first.x0, first.y0, h1), f.ez, f.ex)})`);
  faces.push(w.add(`ADVANCED_FACE('',(${refs(topBounds)}),#${topPlane},.T.)`));

  const shell = w.add(`CLOSED_SHELL('',(${refs(faces)}))`);
  return w.add(`MANIFOLD_SOLID_BREP(${str(name)},#${shell})`);
}

const finite3 = (p: unknown): p is V3 => Array.isArray(p) && p.length >= 3 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);

/** Write one solid; returns the brep id, or a reason why there is nothing to write. */
function writeSolid(s: Scope, solid: Solid3, name: string, warnings: string[]): number | string {
  if (!solid || typeof solid !== 'object') return 'not a solid';
  if (solid.kind === 'cyl') {
    if (!finite3(solid.p0) || !finite3(solid.p1) || !Number.isFinite(solid.r)) return 'cylinder with invalid numbers';
    const axis = sub3(solid.p1, solid.p0);
    const length = len3(axis);
    if (length < LEN_TOL) return 'cylinder with no length';
    if (solid.r < LEN_TOL) return 'cylinder with no radius';
    const ez = unit3(axis);
    // Any direction square to the axis will do; start from the world axis least aligned with it.
    const ax = Math.abs(ez[0]), ay = Math.abs(ez[1]), az = Math.abs(ez[2]);
    const seed: V3 = az <= ax && az <= ay ? [0, 0, 1] : ay <= ax ? [0, 1, 0] : [1, 0, 0];
    const ex = unit3(cross3(seed, ez));
    const ey = cross3(ez, ex);
    const circle = cleanLoop([{ x: -solid.r, y: 0, bulge: 1 }, { x: solid.r, y: 0, bulge: 1 }], true);
    if (!circle) return 'cylinder with no radius';
    return writeExtrusion(s, { o: [solid.p0[0], solid.p0[1], solid.p0[2]], ex, ey, ez }, [circle], 0, length, name);
  }
  if (solid.kind === 'prism') {
    if (!Number.isFinite(solid.z0) || !Number.isFinite(solid.z1)) return 'prism with invalid heights';
    const h0 = Math.min(solid.z0, solid.z1);
    const h1 = Math.max(solid.z0, solid.z1);
    if (h1 - h0 < LEN_TOL) return 'prism with no height';
    const outer = cleanLoop(solid.outer, true);
    if (!outer) return 'prism whose profile has no area';
    const holes: Loop2[] = [];
    let bad = 0;
    for (const h of Array.isArray(solid.holes) ? solid.holes : []) {
      const loop = cleanLoop(h, false);
      if (loop) holes.push(loop);
      else bad++;
    }
    const { kept, dropped } = usableHoles(outer, holes);
    if (bad) warnings.push(`${name}: ${bad} hole(s) with no area ignored`);
    if (dropped) warnings.push(`${name}: ${dropped} hole(s) overlapping another hole or the outline left uncut`);
    return writeExtrusion(s, WORLD, [outer, ...kept], h0, h1, name);
  }
  return 'unknown solid kind';
}

// ----------------------------------------------------------------- colour

function parseColor(color: unknown): [number, number, number] {
  const m = typeof color === 'string' ? /^\s*#?([0-9a-f]{3,8})\s*$/i.exec(color) : null;
  let hex = m ? m[1] : '';
  if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
  if (hex.length !== 6 && hex.length !== 8) return [0.6, 0.6, 0.6];
  return [parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255];
}

// ------------------------------------------------------------------ export

/** Export the assembly and report what was skipped along the way. */
export function exportStep(assembly: Assembly, opts: StepOpts = {}): StepExport {
  const w = new Writer();
  const warnings: string[] = [];
  const rootName = (assembly?.name ?? '').trim() || 'Board';

  const appCtx = w.add("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
  w.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#${appCtx})`);
  const prodCtx = w.add(`PRODUCT_CONTEXT('',#${appCtx},'mechanical')`);
  const defCtx = w.add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${appCtx},'design')`);
  const mm = w.add('(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.))');
  const rad = w.add('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))');
  const sr = w.add('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())');
  const accuracy = w.add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),#${mm},'distance_accuracy_value','confusion accuracy')`);

  let contexts = 0;
  const geomContext = (): number =>
    w.add(
      `(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${accuracy})) ` +
        `GLOBAL_UNIT_ASSIGNED_CONTEXT((#${mm},#${rad},#${sr})) ` +
        `REPRESENTATION_CONTEXT('Context #${++contexts}','3D Context with UNIT and UNCERTAINTY'))`,
    );

  const usedIds = new Set<string>();
  /** PRODUCT ... PRODUCT_DEFINITION_SHAPE chain; returns the definition and its shape. */
  const product = (name: string, description: string): { def: number; shape: number } => {
    let id = name;
    for (let k = 2; usedIds.has(id); k++) id = `${name}_${k}`;
    usedIds.add(id);
    const prod = w.add(`PRODUCT(${str(id)},${str(name)},${str(description)},(#${prodCtx}))`);
    w.add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(#${prod}))`);
    const formation = w.add(`PRODUCT_DEFINITION_FORMATION('','',#${prod})`);
    const def = w.add(`PRODUCT_DEFINITION('design','',#${formation},#${defCtx})`);
    const shape = w.add(`PRODUCT_DEFINITION_SHAPE('','',#${def})`);
    return { def, shape };
  };

  // Colour styles are shared by every solid of the same colour.
  const styles = new Map<string, number>();
  const styleFor = (color: unknown): number => {
    const [r, g, b] = parseColor(color);
    const key = `${num(r, 6)},${num(g, 6)},${num(b, 6)}`;
    let id = styles.get(key);
    if (id === undefined) {
      const rgb = w.add(`COLOUR_RGB('',${key})`);
      const fillColour = w.add(`FILL_AREA_STYLE_COLOUR('',#${rgb})`);
      const fill = w.add(`FILL_AREA_STYLE('',(#${fillColour}))`);
      const area = w.add(`SURFACE_STYLE_FILL_AREA(#${fill})`);
      const side = w.add(`SURFACE_SIDE_STYLE('',(#${area}))`);
      const usage = w.add(`SURFACE_STYLE_USAGE(.BOTH.,#${side})`);
      id = w.add(`PRESENTATION_STYLE_ASSIGNMENT((#${usage}))`);
      styles.set(key, id);
    }
    return id;
  };

  // Root assembly product. Its representation lists one placement per part, known only at the end.
  const root = product(rootName, '');
  const rootScope = new Scope(w);
  const rootRep = w.reserve();
  const rootItems: number[] = [rootScope.axis([0, 0, 0], [0, 0, 1], [1, 0, 0])];
  const rootCtx = geomContext();
  w.add(`SHAPE_DEFINITION_REPRESENTATION(#${root.shape},#${rootRep})`);

  let solidCount = 0;
  let occurrence = 0;
  const parts = Array.isArray(assembly?.parts) ? assembly.parts : [];
  parts.forEach((part, pi) => {
    const partName = (part?.name ?? '').trim() || `Part${pi + 1}`;
    const solids = Array.isArray(part?.solids) ? part.solids : [];
    const scope = new Scope(w);
    const breps: { id: number; color: unknown }[] = [];
    solids.forEach((solid, si) => {
      const name = solids.length > 1 ? `${partName}_${si + 1}` : partName;
      const res = writeSolid(scope, solid, name, warnings);
      if (typeof res === 'number') breps.push({ id: res, color: solid.color });
      else warnings.push(`${name}: skipped ${res}`);
    });
    // A part with nothing solid in it would import as an empty component.
    if (!breps.length) {
      if (!solids.length) warnings.push(`${partName}: skipped part with no solids`);
      return;
    }
    solidCount += breps.length;

    const origin = scope.axis([0, 0, 0], [0, 0, 1], [1, 0, 0]);
    const ctx = geomContext();
    const rep = w.add(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(partName)},(#${origin},${breps.map((b) => '#' + b.id).join(',')}),#${ctx})`);
    const p = product(partName, part.label ?? '');
    w.add(`SHAPE_DEFINITION_REPRESENTATION(#${p.shape},#${rep})`);

    const styled = breps.map((b) => '#' + w.add(`STYLED_ITEM('color',(#${styleFor(b.color)}),#${b.id})`));
    w.add(`MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${styled.join(',')}),#${ctx})`);

    // Place the part in the assembly (identity: solids are already in world coordinates).
    const placement = rootScope.axis([0, 0, 0], [0, 0, 1], [1, 0, 0]);
    rootItems.push(placement);
    const usage = w.add(`NEXT_ASSEMBLY_USAGE_OCCURRENCE(${str(String(++occurrence))},${str(partName)},'',#${root.def},#${p.def},$)`);
    const usageShape = w.add(`PRODUCT_DEFINITION_SHAPE('Placement','Placement of an item',#${usage})`);
    const transform = w.add(`ITEM_DEFINED_TRANSFORMATION('','',#${origin},#${placement})`);
    const relation = w.add(
      `(REPRESENTATION_RELATIONSHIP('','',#${rep},#${rootRep}) REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#${transform}) SHAPE_REPRESENTATION_RELATIONSHIP())`,
    );
    w.add(`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#${relation},#${usageShape})`);
  });
  w.set(rootRep, `SHAPE_REPRESENTATION(${str(rootName)},(${rootItems.map((id) => '#' + id).join(',')}),#${rootCtx})`);

  const stamp = new Date().toISOString().slice(0, 19);
  const header = [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('Circuit Studio board assembly'),'2;1');",
    `FILE_NAME(${str(rootName + '.step')},'${stamp}',(${str(opts.author ?? '')}),(${str(opts.organization ?? '')}),'Circuit Studio STEP writer','Circuit Studio','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    'ENDSEC;',
    'DATA;',
  ].join('\n');
  return { step: `${header}\n${w.text()}\nENDSEC;\nEND-ISO-10303-21;\n`, solids: solidCount, warnings };
}

/** STEP file (AP214, millimetres) of the board and its parts as exact solids. */
export function assemblyToStep(assembly: Assembly, opts: StepOpts = {}): string {
  return exportStep(assembly, opts).step;
}
