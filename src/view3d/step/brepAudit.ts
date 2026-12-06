// Independent audit of the solids in a STEP file, used by the exporter's tests.
//
// A CAD kernel "heals" what it imports: it will quietly flip inside-out faces
// and reorder loops, so a file can import fine and still be wrong. This reads
// the Part 21 text itself and checks every MANIFOLD_SOLID_BREP against the
// ISO 10303-42 rules, with no knowledge of how the exporter builds them:
//
//  - topology: loops close vertex to vertex, and every edge is used exactly
//    twice, once in each direction (a closed, consistently oriented shell);
//  - geometry: vertices lie on their edge curves, edges lie on their faces;
//  - orientation: each face's loops run counter-clockwise about the face
//    normal that its same_sense flag declares;
//  - volume: the flux of r/3 through the faces as written, which is positive
//    only if the normals point out of the material.
//
// It understands PLANE / CYLINDRICAL_SURFACE faces with LINE / CIRCLE edges,
// which is everything the exporter writes (and what Pro/ENGINEER writes for
// prismatic parts, which is how the audit itself was validated).

type V3 = [number, number, number];

export type StepValue = number | null | StepValue[] | { ref: number } | { str: string } | { en: string } | { type: string; args: StepValue[] };

export interface StepInstance {
  id: number;
  /** Entity name; empty for a complex instance, whose parts are in `parts`. */
  type: string;
  args: StepValue[];
  parts?: Record<string, StepValue[]>;
}

/** Parse the DATA section of a Part 21 file. */
export function parseStep(text: string): Map<number, StepInstance> {
  const out = new Map<number, StepInstance>();
  const n = text.length;
  let i = text.indexOf('DATA;');
  if (i < 0) throw new Error('no DATA section');
  i += 5;

  const fail = (what: string): never => {
    throw new Error(`STEP syntax: expected ${what} at offset ${i}: ${JSON.stringify(text.slice(i, i + 30))}`);
  };
  const ws = () => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else if (c === 47 && text.charCodeAt(i + 1) === 42) {
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
      } else return;
    }
  };
  const isNameChar = (c: number) => (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || (c >= 97 && c <= 122);
  const name = (): string => {
    const s = i;
    while (isNameChar(text.charCodeAt(i))) i++;
    if (i === s) fail('a name');
    return text.slice(s, i).toUpperCase();
  };
  const list = (): StepValue[] => {
    if (text[i] !== '(') fail('"("');
    i++;
    const items: StepValue[] = [];
    ws();
    if (text[i] === ')') {
      i++;
      return items;
    }
    for (;;) {
      ws();
      items.push(value());
      ws();
      if (text[i] === ',') i++;
      else if (text[i] === ')') {
        i++;
        return items;
      } else fail('"," or ")"');
    }
  };
  const value = (): StepValue => {
    const ch = text[i];
    if (ch === '#') {
      const s = ++i;
      while (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      return { ref: Number(text.slice(s, i)) };
    }
    if (ch === "'") {
      let s = '';
      i++;
      for (;;) {
        const q = text.indexOf("'", i);
        if (q < 0) fail('closing quote');
        s += text.slice(i, q);
        i = q + 1;
        if (text[i] === "'") {
          s += "'";
          i++;
        } else return { str: s };
      }
    }
    if (ch === '$' || ch === '*') {
      i++;
      return null;
    }
    if (ch === '(') return list();
    if (ch === '.' && !(text.charCodeAt(i + 1) >= 48 && text.charCodeAt(i + 1) <= 57)) {
      const end = text.indexOf('.', i + 1);
      const en = text.slice(i + 1, end);
      i = end + 1;
      return { en };
    }
    if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) {
      const s = i;
      while (/[0-9+\-.eE]/.test(text[i])) i++;
      return Number.parseFloat(text.slice(s, i));
    }
    const type = name();
    ws();
    return { type, args: list() };
  };

  for (;;) {
    ws();
    if (i >= n || text[i] !== '#') break;
    const s = ++i;
    while (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
    const id = Number(text.slice(s, i));
    ws();
    if (text[i] !== '=') fail('"="');
    i++;
    ws();
    if (text[i] === '(') {
      i++;
      const parts: Record<string, StepValue[]> = {};
      for (;;) {
        ws();
        if (text[i] === ')') {
          i++;
          break;
        }
        const t = name();
        ws();
        parts[t] = list();
      }
      out.set(id, { id, type: '', args: [], parts });
    } else {
      const type = name();
      ws();
      out.set(id, { id, type, args: list() });
    }
    ws();
    if (text[i] !== ';') fail('";"');
    i++;
  }
  return out;
}

/** Decode the \X2\....\X0\ and \X4\ escapes of a Part 21 string. */
export function decodeStepString(s: string): string {
  return s
    .replace(/\\X2\\([0-9A-F]+)\\X0\\/g, (_, hex: string) => (hex.match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join(''))
    .replace(/\\X4\\([0-9A-F]+)\\X0\\/g, (_, hex: string) => (hex.match(/.{8}/g) ?? []).map((h) => String.fromCodePoint(parseInt(h, 16))).join(''))
    .replace(/\\\\/g, '\\');
}

// ------------------------------------------------------------------ audit

export interface SolidAudit {
  id: number;
  name: string;
  faces: number;
  planes: number;
  cylinders: number;
  /** Faces on any other kind of surface (not audited). */
  otherSurfaces: number;
  edges: number;
  lines: number;
  circles: number;
  /** Edges on any other kind of curve (not audited). */
  otherCurves: number;
  vertices: number;
  /** Consecutive edges of every loop share a vertex. */
  loopsClosed: boolean;
  /** Every edge is used exactly twice, once in each direction. */
  manifold: boolean;
  /** Faces whose loops do not run counter-clockwise about their declared normal. */
  misoriented: number;
  /** Planar faces whose outer bound is not the positive loop or whose inner bounds are not negative. */
  badBounds: number;
  /** Largest distance of a vertex from its curve or of an edge from its face. */
  maxDeviation: number;
  /** Signed volume enclosed by the faces as written (positive = normals point outwards). */
  volume: number;
  /** Colour assigned through STYLED_ITEM, components 0..1. */
  color?: [number, number, number];
}

export interface ProductAudit {
  id: string;
  name: string;
  description: string;
  /** Names of the products placed inside this one. */
  children: string[];
  /** Names of the solids in this product's own shape representation. */
  solids: string[];
}

export interface StepAudit {
  schema: string;
  solids: SolidAudit[];
  products: ProductAudit[];
  /** Products that are not used inside another product. */
  roots: string[];
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const norm = (a: V3): V3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));

interface Placement {
  o: V3;
  x: V3;
  y: V3;
  z: V3;
}

const isRef = (v: StepValue | undefined): v is { ref: number } => typeof v === 'object' && v !== null && 'ref' in v;
const isStr = (v: StepValue | undefined): v is { str: string } => typeof v === 'object' && v !== null && 'str' in v;
const isEnum = (v: StepValue | undefined): v is { en: string } => typeof v === 'object' && v !== null && 'en' in v;

export function auditStep(text: string): StepAudit {
  const db = parseStep(text);
  const get = (v: StepValue | undefined): StepInstance => {
    if (!isRef(v)) throw new Error('expected a reference');
    const inst = db.get(v.ref);
    if (!inst) throw new Error(`dangling reference #${v.ref}`);
    return inst;
  };
  const flag = (v: StepValue | undefined): boolean => isEnum(v) && v.en === 'T';
  const text0 = (v: StepValue | undefined): string => (isStr(v) ? decodeStepString(v.str) : '');
  const triple = (v: StepValue | undefined): V3 => {
    const a = (v as number[]) ?? [];
    return [a[0] ?? 0, a[1] ?? 0, a[2] ?? 0];
  };
  const point = (v: StepValue | undefined): V3 => triple(get(v).args[1]);
  const placement = (v: StepValue | undefined): Placement => {
    const a = get(v).args;
    const z = norm(a[2] ? triple(get(a[2]).args[1]) : [0, 0, 1]);
    let ref: V3 = a[3] ? triple(get(a[3]).args[1]) : [1, 0, 0];
    let x = sub(ref, scale(z, dot(ref, z)));
    if (Math.hypot(...x) < 1e-9) {
      ref = [0, 1, 0];
      x = sub(ref, scale(z, dot(ref, z)));
    }
    x = norm(x);
    return { o: point(a[1]), x, y: cross(z, x), z };
  };

  // Sample points of an edge from its start vertex to its end vertex.
  interface EdgeGeom {
    pts: V3[];
    kind: 'line' | 'circle' | 'other';
    dev: number;
    v0: number;
    v1: number;
  }
  const edgeCache = new Map<number, EdgeGeom>();
  const edgeGeom = (edge: StepInstance): EdgeGeom => {
    const hit = edgeCache.get(edge.id);
    if (hit) return hit;
    const v0 = get(edge.args[1]);
    const v1 = get(edge.args[2]);
    const p0 = point(v0.args[1]);
    const p1 = point(v1.args[1]);
    let curve = get(edge.args[3]);
    if (curve.type === 'SURFACE_CURVE' || curve.type === 'SEAM_CURVE') curve = get(curve.args[1]);
    const same = flag(edge.args[4]);
    let g: EdgeGeom;
    if (curve.type === 'LINE') {
      const o = point(curve.args[1]);
      const d = norm(triple(get(get(curve.args[2]).args[1]).args[1]));
      const off = (p: V3) => Math.hypot(...cross(sub(p, o), d));
      g = { pts: [p0, p1], kind: 'line', dev: Math.max(off(p0), off(p1)), v0: v0.id, v1: v1.id };
    } else if (curve.type === 'CIRCLE') {
      const pl = placement(curve.args[1]);
      const r = curve.args[2] as number;
      const polar = (p: V3) => {
        const q = sub(p, pl.o);
        const px = dot(q, pl.x), py = dot(q, pl.y);
        return { a: Math.atan2(py, px), dev: Math.max(Math.abs(Math.hypot(px, py) - r), Math.abs(dot(q, pl.z))) };
      };
      const a0 = polar(p0), a1 = polar(p1);
      const TAU = 2 * Math.PI;
      // A circle runs counter-clockwise about its axis; same_sense = .F. walks it backwards.
      let sweep = (((same ? a1.a - a0.a : a0.a - a1.a) % TAU) + TAU) % TAU;
      if (v0.id === v1.id || sweep < 1e-12) sweep = TAU;
      if (!same) sweep = -sweep;
      const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 360)));
      const pts: V3[] = [];
      for (let k = 0; k <= steps; k++) {
        const t = a0.a + (sweep * k) / steps;
        const c = Math.cos(t) * r, s = Math.sin(t) * r;
        pts.push([pl.o[0] + c * pl.x[0] + s * pl.y[0], pl.o[1] + c * pl.x[1] + s * pl.y[1], pl.o[2] + c * pl.x[2] + s * pl.y[2]]);
      }
      // The sampled arc must end on the end vertex, or the trim is wrong.
      const endGap = Math.hypot(...sub(pts[steps], p1));
      g = { pts, kind: 'circle', dev: Math.max(a0.dev, a1.dev, endGap), v0: v0.id, v1: v1.id };
    } else {
      g = { pts: [p0, p1], kind: 'other', dev: 0, v0: v0.id, v1: v1.id };
    }
    edgeCache.set(edge.id, g);
    return g;
  };

  // Colours: STYLED_ITEM -> ... -> COLOUR_RGB, found by walking the references.
  const colors = new Map<number, [number, number, number]>();
  const findRgb = (v: StepValue, depth = 0): [number, number, number] | undefined => {
    if (depth > 40 || v === null || typeof v !== 'object') return undefined;
    if (Array.isArray(v)) {
      for (const item of v) {
        const c = findRgb(item, depth + 1);
        if (c) return c;
      }
      return undefined;
    }
    if (isRef(v)) {
      const inst = db.get(v.ref);
      if (!inst) return undefined;
      if (inst.type === 'COLOUR_RGB') return [inst.args[1] as number, inst.args[2] as number, inst.args[3] as number];
      return findRgb(inst.args, depth + 1);
    }
    return undefined;
  };
  for (const inst of db.values()) {
    if (inst.type !== 'STYLED_ITEM' || !isRef(inst.args[2])) continue;
    const c = findRgb(inst.args[1]);
    if (c) colors.set(inst.args[2].ref, c);
  }

  const solids: SolidAudit[] = [];
  for (const brep of db.values()) {
    if (brep.type !== 'MANIFOLD_SOLID_BREP') continue;
    const a: SolidAudit = {
      id: brep.id, name: text0(brep.args[0]), faces: 0, planes: 0, cylinders: 0, otherSurfaces: 0,
      edges: 0, lines: 0, circles: 0, otherCurves: 0, vertices: 0,
      loopsClosed: true, manifold: true, misoriented: 0, badBounds: 0, maxDeviation: 0, volume: 0,
      color: colors.get(brep.id),
    };
    const uses = new Map<number, { fwd: number; rev: number }>();
    const verts = new Set<number>();
    const shell = get(brep.args[1]);
    for (const faceRef of shell.args[1] as StepValue[]) {
      const face = get(faceRef);
      a.faces++;
      const surface = get(face.args[2]);
      const sameSense = flag(face.args[3]);
      // Loops as point lists, each running the way the face uses it.
      const loops: { pts: V3[]; outer: boolean }[] = [];
      for (const boundRef of face.args[1] as StepValue[]) {
        const bound = get(boundRef);
        const boundFwd = flag(bound.args[2]);
        const loop = get(bound.args[1]);
        if (loop.type !== 'EDGE_LOOP') continue;
        const walked: { g: EdgeGeom; fwd: boolean }[] = [];
        for (const oeRef of loop.args[1] as StepValue[]) {
          const oe = get(oeRef);
          const edge = get(oe.args[3]);
          const g = edgeGeom(edge);
          const fwd = flag(oe.args[4]);
          walked.push({ g, fwd });
          verts.add(g.v0).add(g.v1);
          // Direction in which the face actually runs along the edge.
          const used = fwd === boundFwd;
          const u = uses.get(edge.id) ?? { fwd: 0, rev: 0 };
          if (used) u.fwd++;
          else u.rev++;
          uses.set(edge.id, u);
          a.maxDeviation = Math.max(a.maxDeviation, g.dev);
        }
        // The loop as listed must chain end to start.
        for (let k = 0; k < walked.length; k++) {
          const cur = walked[k], nxt = walked[(k + 1) % walked.length];
          const end = cur.fwd ? cur.g.v1 : cur.g.v0;
          const start = nxt.fwd ? nxt.g.v0 : nxt.g.v1;
          if (end !== start) a.loopsClosed = false;
        }
        let pts: V3[] = [];
        for (const { g, fwd } of walked) {
          const seq = fwd ? g.pts : [...g.pts].reverse();
          pts.push(...seq.slice(0, -1));
        }
        if (!boundFwd) pts = pts.reverse();
        loops.push({ pts, outer: bound.type === 'FACE_OUTER_BOUND' });
      }

      if (surface.type === 'PLANE') {
        a.planes++;
        const pl = placement(surface.args[1]);
        let total = 0;
        for (const loop of loops) {
          let s: V3 = [0, 0, 0];
          const m = loop.pts.length;
          for (let k = 0; k < m; k++) {
            const c = cross(loop.pts[k], loop.pts[(k + 1) % m]);
            s = [s[0] + c[0] / 2, s[1] + c[1] / 2, s[2] + c[2] / 2];
            a.maxDeviation = Math.max(a.maxDeviation, Math.abs(dot(sub(loop.pts[k], pl.o), pl.z)));
          }
          // Area of this loop about the surface normal.
          const area = dot(s, pl.z);
          total += area;
          const aboutFaceNormal = sameSense ? area : -area;
          if (loops.length > 1 && (loop.outer ? aboutFaceNormal <= 0 : aboutFaceNormal >= 0)) a.badBounds++;
        }
        if (total > 0 !== sameSense) a.misoriented++;
        a.volume += (dot(pl.o, pl.z) * total) / 3;
      } else if (surface.type === 'CYLINDRICAL_SURFACE') {
        a.cylinders++;
        const pl = placement(surface.args[1]);
        const r = surface.args[2] as number;
        const cx = dot(pl.o, pl.x), cy = dot(pl.o, pl.y);
        // Antiderivative in the angle of (position . outward normal).
        const G = (t: number) => cx * Math.sin(t) - cy * Math.cos(t) + r * t;
        let area = 0;
        let flux = 0;
        for (const loop of loops) {
          const m = loop.pts.length;
          const th: number[] = [], hs: number[] = [];
          for (let k = 0; k <= m; k++) {
            const q = sub(loop.pts[k % m], pl.o);
            const px = dot(q, pl.x), py = dot(q, pl.y);
            a.maxDeviation = Math.max(a.maxDeviation, Math.abs(Math.hypot(px, py) - r));
            let t = Math.atan2(py, px);
            if (k > 0) {
              // Unwrap so the angle is continuous along the loop.
              const prev = th[k - 1];
              t = prev + Math.atan2(Math.sin(t - prev), Math.cos(t - prev));
            }
            th.push(t);
            hs.push(dot(q, pl.z));
          }
          for (let k = 0; k < m; k++) {
            const h = (hs[k] + hs[k + 1]) / 2;
            area -= h * (th[k + 1] - th[k]);
            flux -= h * (G(th[k + 1]) - G(th[k]));
          }
        }
        if (area > 0 !== sameSense) a.misoriented++;
        a.volume += (r * flux) / 3;
      } else {
        a.otherSurfaces++;
      }
    }
    for (const [edgeId, u] of uses) {
      a.edges++;
      const g = edgeCache.get(edgeId) as EdgeGeom;
      if (g.kind === 'line') a.lines++;
      else if (g.kind === 'circle') a.circles++;
      else a.otherCurves++;
      if (u.fwd !== 1 || u.rev !== 1) a.manifold = false;
    }
    a.vertices = verts.size;
    solids.push(a);
  }

  // Product structure.
  const solidName = new Map(solids.map((s) => [s.id, s.name]));
  const byDef = new Map<number, ProductAudit>();
  for (const def of db.values()) {
    if (def.type !== 'PRODUCT_DEFINITION') continue;
    const prod = get(get(def.args[2]).args[2]);
    byDef.set(def.id, { id: text0(prod.args[0]), name: text0(prod.args[1]), description: text0(prod.args[2]), children: [], solids: [] });
  }
  const used = new Set<number>();
  for (const inst of db.values()) {
    if (inst.type === 'NEXT_ASSEMBLY_USAGE_OCCURRENCE' && isRef(inst.args[3]) && isRef(inst.args[4])) {
      const parent = byDef.get(inst.args[3].ref);
      const child = byDef.get(inst.args[4].ref);
      if (parent && child) parent.children.push(child.name);
      used.add(inst.args[4].ref);
    }
    if (inst.type === 'SHAPE_DEFINITION_REPRESENTATION') {
      const shape = get(inst.args[0]);
      const owner = isRef(shape.args[2]) ? byDef.get(shape.args[2].ref) : undefined;
      const rep = get(inst.args[1]);
      if (!owner) continue;
      for (const item of rep.args[1] as StepValue[]) {
        if (isRef(item) && solidName.has(item.ref)) owner.solids.push(solidName.get(item.ref) as string);
      }
    }
  }
  const schema = /FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/.exec(text)?.[1] ?? '';
  return {
    schema,
    solids,
    products: [...byDef.values()],
    roots: [...byDef].filter(([id]) => !used.has(id)).map(([, p]) => p.name),
  };
}
