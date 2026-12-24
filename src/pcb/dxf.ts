// Reads a board outline from an ASCII DXF drawing, the usual way a shape comes
// out of mechanical CAD. Lines, arcs, circles and polylines are joined into
// closed loops; the largest loop becomes the board edge and loops inside it
// become cutouts. Arcs stay true arcs.
import type { OutlinePath, OutlineVertex } from '../core/types';
import { outlineBBox, outlineToPoly, pointInPoly, polyArea } from '../core/geom';

export interface DxfOutline {
  outline: OutlinePath;
  cutouts: OutlinePath[];
  width: number;
  height: number;
  warnings: string[];
}

/** One edge between two points; bulge is DXF style (positive = counter-clockwise, Y up). */
export interface Edge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  bulge: number;
}

interface Entity {
  type: string;
  /** Group code -> values, in file order. */
  codes: Map<number, string[]>;
  /** Group codes in the order they appear, needed to pair polyline bulges with vertices. */
  order: number[];
}

function parseEntities(text: string): { entities: Entity[]; insunits: number | null } {
  const lines = text.split(/\r?\n/);
  const pairs: [number, string][] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    if (lines[i].trim() === '' || !Number.isInteger(code)) throw new Error('This does not look like a text (ASCII) DXF file.');
    pairs.push([code, lines[i + 1].trim()]);
  }
  let insunits: number | null = null;
  const entities: Entity[] = [];
  let section = '';
  let current: Entity | null = null;
  for (let i = 0; i < pairs.length; i++) {
    const [code, value] = pairs[i];
    if (code === 0 && value === 'SECTION') {
      section = pairs[i + 1]?.[1] ?? '';
      continue;
    }
    if (code === 0 && value === 'ENDSEC') {
      section = '';
      current = null;
      continue;
    }
    if (section === 'HEADER' && code === 9 && value === '$INSUNITS') insunits = Number(pairs[i + 1]?.[1]);
    if (section !== 'ENTITIES') continue;
    if (code === 0) {
      current = { type: value.toUpperCase(), codes: new Map(), order: [] };
      entities.push(current);
    } else if (current) {
      current.order.push(code);
      const list = current.codes.get(code);
      if (list) list.push(value);
      else current.codes.set(code, [value]);
    }
  }
  return { entities, insunits };
}

const num = (e: Entity, code: number, index = 0, fallback = 0): number => {
  const v = Number(e.codes.get(code)?.[index]);
  return Number.isFinite(v) ? v : fallback;
};

const D2R = Math.PI / 180;

/** DXF units code -> millimetres per unit. Unitless drawings are taken as millimetres. */
function unitScale(insunits: number | null): { scale: number; name: string } {
  switch (insunits) {
    case 1: return { scale: 25.4, name: 'inches' };
    case 2: return { scale: 304.8, name: 'feet' };
    case 5: return { scale: 10, name: 'centimetres' };
    case 6: return { scale: 1000, name: 'metres' };
    case 8: return { scale: 0.0000254, name: 'microinches' };
    case 9: return { scale: 0.0254, name: 'mils' };
    case 13: return { scale: 0.001, name: 'microns' };
    default: return { scale: 1, name: 'millimetres' };
  }
}

function collectEdges(entities: Entity[], warnings: string[]): { edges: Edge[]; closed: Edge[][] } {
  const edges: Edge[] = [];
  const closed: Edge[][] = [];
  const skipped = new Map<string, number>();
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (e.type === 'LINE') {
      edges.push({ x1: num(e, 10), y1: num(e, 20), x2: num(e, 11), y2: num(e, 21), bulge: 0 });
    } else if (e.type === 'ARC') {
      const cx = num(e, 10), cy = num(e, 20), r = num(e, 40);
      const a0 = num(e, 50), a1 = num(e, 51);
      let sweep = (((a1 - a0) % 360) + 360) % 360;
      if (sweep === 0) sweep = 360;
      edges.push({
        x1: cx + r * Math.cos(a0 * D2R), y1: cy + r * Math.sin(a0 * D2R),
        x2: cx + r * Math.cos(a1 * D2R), y2: cy + r * Math.sin(a1 * D2R),
        bulge: Math.tan((sweep * D2R) / 4),
      });
    } else if (e.type === 'CIRCLE') {
      const cx = num(e, 10), cy = num(e, 20), r = num(e, 40);
      if (r > 0) closed.push([{ x1: cx - r, y1: cy, x2: cx + r, y2: cy, bulge: 1 }, { x1: cx + r, y1: cy, x2: cx - r, y2: cy, bulge: 1 }]);
    } else if (e.type === 'LWPOLYLINE') {
      const xs = e.codes.get(10) ?? [];
      const n = xs.length;
      // Bulges are optional per vertex and follow the vertex they belong to, so walk the raw order.
      const verts: { x: number; y: number; bulge: number }[] = [];
      for (let k = 0; k < n; k++) verts.push({ x: num(e, 10, k), y: num(e, 20, k), bulge: 0 });
      assignBulges(e, verts);
      const isClosed = (num(e, 70) & 1) === 1;
      const chain = vertsToEdges(verts, isClosed);
      if (isClosed && chain.length) closed.push(chain);
      else edges.push(...chain);
    } else if (e.type === 'POLYLINE') {
      const isClosed = (num(e, 70) & 1) === 1;
      const verts: { x: number; y: number; bulge: number }[] = [];
      while (i + 1 < entities.length && entities[i + 1].type === 'VERTEX') {
        const v = entities[++i];
        verts.push({ x: num(v, 10), y: num(v, 20), bulge: num(v, 42) });
      }
      if (i + 1 < entities.length && entities[i + 1].type === 'SEQEND') i++;
      const chain = vertsToEdges(verts, isClosed);
      if (isClosed && chain.length) closed.push(chain);
      else edges.push(...chain);
    } else if (e.type !== 'SEQEND' && e.type !== 'VERTEX') {
      skipped.set(e.type, (skipped.get(e.type) ?? 0) + 1);
    }
  }
  if (skipped.size) warnings.push(`Ignored ${[...skipped].map(([t, c]) => `${c} ${t}`).join(', ')}: only lines, arcs, circles and polylines are read.`);
  return { edges, closed };
}

/**
 * LWPOLYLINE stores a 10/20 pair per vertex with an optional 42 (bulge) after
 * the vertex it applies to, so the pairing is rebuilt from the order of codes.
 */
function assignBulges(e: Entity, verts: { bulge: number }[]): void {
  const bulges = e.codes.get(42) ?? [];
  if (!bulges.length) return;
  let v = -1, b = 0;
  for (const code of e.order) {
    if (code === 10) v++;
    else if (code === 42 && v >= 0 && v < verts.length) verts[v].bulge = Number(bulges[b++]) || 0;
  }
}

function vertsToEdges(verts: { x: number; y: number; bulge: number }[], closed: boolean): Edge[] {
  const out: Edge[] = [];
  const n = verts.length;
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const a = verts[i], b = verts[(i + 1) % n];
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-9) continue;
    out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, bulge: a.bulge });
  }
  return out;
}

/** Join loose edges end to end into closed loops. Turning an edge round negates its bulge, whichever way the axes point. */
export function chainLoops(edges: Edge[], tol: number, warnings: string[]): Edge[][] {
  const loops: Edge[][] = [];
  const left = edges.filter((e) => Math.hypot(e.x2 - e.x1, e.y2 - e.y1) > tol / 10);
  let open = 0;
  while (left.length) {
    const loop: Edge[] = [left.shift()!];
    let closed = false;
    for (;;) {
      const tail = loop[loop.length - 1];
      if (loop.length >= 2 && Math.hypot(tail.x2 - loop[0].x1, tail.y2 - loop[0].y1) <= tol) {
        closed = true;
        break;
      }
      // The nearest remaining edge that starts (or, turned round, ends) where the chain stops.
      let found = -1, flip = false, best = tol;
      for (let i = 0; i < left.length; i++) {
        const d1 = Math.hypot(left[i].x1 - tail.x2, left[i].y1 - tail.y2);
        const d2 = Math.hypot(left[i].x2 - tail.x2, left[i].y2 - tail.y2);
        if (d1 <= best) {
          best = d1;
          found = i;
          flip = false;
        }
        if (d2 < best) {
          best = d2;
          found = i;
          flip = true;
        }
      }
      if (found < 0) break;
      const e = left.splice(found, 1)[0];
      loop.push(flip ? { x1: e.x2, y1: e.y2, x2: e.x1, y2: e.y1, bulge: -e.bulge } : e);
    }
    if (closed) loops.push(loop);
    else open++;
  }
  if (open) warnings.push(`${open} line run${open === 1 ? ' does' : 's do'} not close into a loop and ${open === 1 ? 'was' : 'were'} ignored. Outlines must be closed shapes.`);
  return loops;
}

/** Loop of edges (DXF space, Y up) -> outline path in board space (Y down), scaled to mm. */
function toPath(loop: Edge[], scale: number): OutlinePath {
  const pts: OutlineVertex[] = loop.map((e) => {
    const v: OutlineVertex = { x: e.x1 * scale, y: -e.y1 * scale };
    // Flipping Y turns a counter-clockwise arc into a clockwise one.
    if (Math.abs(e.bulge) > 1e-9) v.bulge = -e.bulge;
    return v;
  });
  return { pts };
}

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;

export function parseDxfOutline(text: string): DxfOutline {
  const warnings: string[] = [];
  const { entities, insunits } = parseEntities(text);
  if (!entities.length) throw new Error('The DXF file has no drawing entities.');
  const unit = unitScale(insunits);
  if (unit.scale !== 1) warnings.push(`The drawing is in ${unit.name}; converted to millimetres.`);
  const { edges, closed } = collectEdges(entities, warnings);
  // Joining tolerance in drawing units, equal to 0.01 mm.
  const loops = [...closed, ...chainLoops(edges, 0.01 / unit.scale, warnings)];
  if (!loops.length) throw new Error('No closed shape was found in the DXF file. The board outline must be a closed loop of lines and arcs.');
  const paths = loops.map((l) => toPath(l, unit.scale));
  const measured = paths.map((p) => ({ p, poly: outlineToPoly(p, 0.01) })).map((m) => ({ ...m, area: Math.abs(polyArea(m.poly)) }));
  measured.sort((a, b) => b.area - a.area);
  const outer = measured[0];
  if (outer.area < 1e-6) throw new Error('The shapes in the DXF file have no area.');
  const cutouts: OutlinePath[] = [];
  let outside = 0;
  for (const m of measured.slice(1)) {
    if (m.area < 1e-6) continue;
    if (pointInPoly(m.poly[0], m.poly[1], outer.poly)) cutouts.push(m.p);
    else outside++;
  }
  if (outside) warnings.push(`${outside} closed shape${outside === 1 ? '' : 's'} outside the largest outline ${outside === 1 ? 'was' : 'were'} ignored.`);
  // Put the outline's top-left corner at the origin.
  const bb = outlineBBox(outer.p);
  const shift = (p: OutlinePath): OutlinePath => ({
    pts: p.pts.map((v) => (v.bulge ? { x: r4(v.x - bb.x1), y: r4(v.y - bb.y1), bulge: v.bulge } : { x: r4(v.x - bb.x1), y: r4(v.y - bb.y1) })),
  });
  return { outline: shift(outer.p), cutouts: cutouts.map(shift), width: r4(bb.x2 - bb.x1), height: r4(bb.y2 - bb.y1), warnings };
}
