// The STEP exporter is checked two independent ways, because neither is enough alone:
//
//  1. OpenCascade (occt-import-js, WASM) imports the file and meshes every solid.
//     The mesh must be closed and its volume must match the analytic volume
//     within 1%. This proves the geometry: right surfaces, radii, trims.
//
//  2. OpenCascade heals what it reads (a file with every face flipped inside out
//     imports with the same positive volume, see "why the audit exists"), so the
//     orientation is checked by reading the STEP text itself: step/brepAudit.ts
//     verifies topology, loop direction against each face's same_sense flag, and
//     the signed volume enclosed by the faces exactly as written.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { assemblyToStep, exportStep } from './step';
import { auditStep, type SolidAudit } from './step/brepAudit';
import { BOARD_COLOR, buildAssembly, circlePath, reversePath, type Assembly, type Cyl, type PathVertex, type Prism, type Solid3 } from './assembly';
import { sampleProject } from '../core/sample';

// ---------------------------------------------------------------- importer

interface OcctMesh {
  name: string;
  color?: [number, number, number];
  attributes: { position: { array: number[] } };
  index: { array: number[] };
}
interface OcctNode {
  name: string;
  meshes: number[];
  children: OcctNode[];
}
interface OcctResult {
  success: boolean;
  root: OcctNode;
  meshes: OcctMesh[];
}
interface Occt {
  ReadStepFile(content: Uint8Array, params: object | null): OcctResult;
}

/**
 * Tessellation used for every import: 2 µm chord error and 0.05 rad between
 * facets. The importer's defaults (0.1% of the bounding box, 0.5 rad) leave a
 * small cylinder about 0.8% short of its true volume, too close to the 1%
 * limit to tell a real error from faceting.
 */
const FINE = { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.002, angularDeflection: 0.05 };

let occt: Occt;
beforeAll(async () => {
  occt = await createRequire(import.meta.url)('occt-import-js')();
});

const readStep = (step: string, params: object | null = FINE): OcctResult => occt.ReadStepFile(new TextEncoder().encode(step), params);

/** Volume by the divergence theorem, and whether the triangles form a closed, consistently oriented surface. */
function meshStats(mesh: OcctMesh): { volume: number; closed: boolean; triangles: number } {
  const p = mesh.attributes.position.array;
  const ix = mesh.index.array;
  let volume = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    volume +=
      p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
      p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
      p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  // Each face is meshed with its own vertices, so weld the ones that coincide.
  const q = 1e-5;
  const cells = new Map<string, number>();
  const weld: number[] = [];
  let count = 0;
  for (let v = 0; v < p.length; v += 3) {
    const cx = Math.round(p[v] / q), cy = Math.round(p[v + 1] / q), cz = Math.round(p[v + 2] / q);
    let id: number | undefined;
    for (let dx = -1; dx <= 1 && id === undefined; dx++)
      for (let dy = -1; dy <= 1 && id === undefined; dy++)
        for (let dz = -1; dz <= 1 && id === undefined; dz++) id = cells.get(`${cx + dx},${cy + dy},${cz + dz}`);
    if (id === undefined) {
      id = count++;
      cells.set(`${cx},${cy},${cz}`, id);
    }
    weld.push(id);
  }
  // Closed and oriented: every edge is walked exactly once in each direction.
  const edges = new Map<number, number>();
  for (let t = 0; t < ix.length; t += 3) {
    const tri = [weld[ix[t]], weld[ix[t + 1]], weld[ix[t + 2]]];
    if (tri[0] === tri[1] || tri[1] === tri[2] || tri[2] === tri[0]) continue;
    for (let k = 0; k < 3; k++) {
      const key = tri[k] * count + tri[(k + 1) % 3];
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  let closed = edges.size > 0;
  for (const [key, n] of edges) {
    const from = Math.floor(key / count), to = key % count;
    if (n !== 1 || edges.get(to * count + from) !== 1) closed = false;
  }
  return { volume: volume / 6, closed, triangles: ix.length / 3 };
}

// ---------------------------------------------------------------- analytic

/** Area between a bulge arc and its chord, signed like the bulge. */
function segmentArea(chord: number, bulge: number): number {
  if (!bulge) return 0;
  const theta = 4 * Math.atan(bulge);
  const r = (chord * (1 + bulge * bulge)) / (4 * Math.abs(bulge));
  return (r * r * (theta - Math.sin(theta))) / 2;
}

/** Exact signed area of a profile (positive = counter-clockwise). */
function pathArea(path: PathVertex[]): number {
  let area = 0;
  for (let i = 0; i < path.length; i++) {
    const a = path[i], b = path[(i + 1) % path.length];
    area += (a.x * b.y - b.x * a.y) / 2 + segmentArea(Math.hypot(b.x - a.x, b.y - a.y), a.bulge ?? 0);
  }
  return area;
}

function analyticVolume(s: Solid3): number {
  if (s.kind === 'cyl') return Math.PI * s.r * s.r * Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1], s.p1[2] - s.p0[2]);
  return (Math.abs(pathArea(s.outer)) - s.holes.reduce((sum, h) => sum + Math.abs(pathArea(h)), 0)) * Math.abs(s.z1 - s.z0);
}

// ----------------------------------------------------------------- helpers

const rect = (x: number, y: number, w: number, h: number): PathVertex[] => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
/** Clockwise circle, the way assembly.ts cuts drilled holes. */
const hole = (cx: number, cy: number, r: number): PathVertex[] => reversePath(circlePath(cx, cy, r));
const prism = (outer: PathVertex[], holes: PathVertex[][], z0: number, z1: number, color = '#808080'): Prism => ({ kind: 'prism', color, outer, holes, z0, z1 });
const cyl = (p0: [number, number, number], p1: [number, number, number], r: number, color = '#808080'): Cyl => ({ kind: 'cyl', color, p0, p1, r });
const single = (solid: Solid3, name = 'S'): Assembly => ({ name: 'Test', thickness: 1.6, parts: [{ name, solids: [solid] }] });

const report: string[] = [];

interface Expect {
  /** Analytic volume of every solid that should come out, in order. */
  volumes: number[];
  /** Expected face counts per solid: [planes, cylinders]. */
  faces?: [number, number][];
}

/** Export, audit the B-rep text, import with OpenCascade, and compare everything with the analytic volumes. */
function verify(label: string, assembly: Assembly, want: Expect): { step: string; audit: SolidAudit[]; result: OcctResult; warnings: string[] } {
  const out = exportStep(assembly);
  expect(out.solids, `${label}: solids written`).toBe(want.volumes.length);

  const audit = auditStep(out.step);
  expect(audit.solids.length, `${label}: solids in file`).toBe(want.volumes.length);
  audit.solids.forEach((s, i) => {
    const tag = `${label} / ${s.name}`;
    expect(s.loopsClosed, `${tag}: loops closed`).toBe(true);
    expect(s.manifold, `${tag}: each edge used once each way`).toBe(true);
    expect(s.misoriented, `${tag}: faces whose loops disagree with same_sense`).toBe(0);
    expect(s.badBounds, `${tag}: outer / inner bounds`).toBe(0);
    expect(s.otherSurfaces + s.otherCurves, `${tag}: only planes, cylinders, lines, circles`).toBe(0);
    expect(s.maxDeviation, `${tag}: vertices on curves, edges on faces`).toBeLessThan(1e-6);
    // Positive, and exact up to the audit's own arc sampling.
    expect(Math.abs(s.volume - want.volumes[i]) / want.volumes[i], `${tag}: B-rep volume ${s.volume} vs ${want.volumes[i]}`).toBeLessThan(1e-4);
    if (want.faces) expect([s.planes, s.cylinders], `${tag}: [planes, cylinders]`).toEqual(want.faces[i]);
  });

  const result = readStep(out.step);
  expect(result.success, `${label}: import succeeds`).toBe(true);
  expect(result.meshes.length, `${label}: imported solids`).toBe(want.volumes.length);
  result.meshes.forEach((mesh, i) => {
    const m = meshStats(mesh);
    const err = (m.volume - want.volumes[i]) / want.volumes[i];
    report.push(
      `${label.padEnd(26)} ${audit.solids[i].name.padEnd(8)} analytic ${want.volumes[i].toFixed(4).padStart(10)}  occt ${m.volume.toFixed(4).padStart(10)} (${(err * 100).toFixed(3).padStart(7)}%)` +
        `  brep ${audit.solids[i].volume.toFixed(4).padStart(10)}  closed ${m.closed}  tris ${m.triangles}`,
    );
    expect(m.closed, `${label} / mesh ${i}: closed mesh`).toBe(true);
    expect(Math.abs(err), `${label} / mesh ${i}: volume ${m.volume} vs ${want.volumes[i]}`).toBeLessThan(0.01);
  });
  return { step: out.step, audit: audit.solids, result, warnings: out.warnings };
}

afterAll(() => {
  // Shown with `vitest run --silent=false`.
  console.log(['measured vs analytic volume (mm^3)', ...report].join('\n'));
});

// ------------------------------------------------------------------- cases

describe('analytic reference', () => {
  it('computes exact profile areas', () => {
    expect(pathArea(rect(0, 0, 40, 30))).toBeCloseTo(1200, 9);
    expect(pathArea(circlePath(3, -2, 5))).toBeCloseTo(Math.PI * 25, 9);
    expect(pathArea(hole(3, -2, 5))).toBeCloseTo(-Math.PI * 25, 9);
    // Quarter-circle corner: bulge tan(pi/8) over a chord of r*sqrt(2).
    expect(segmentArea(2 * Math.SQRT2, Math.tan(Math.PI / 8))).toBeCloseTo(Math.PI - 2, 9);
  });
});

describe('prisms', () => {
  it('rectangular plate', () => {
    verify('rectangular plate', single(prism(rect(0, 0, 40, 30), [], 0, 1.6)), { volumes: [40 * 30 * 1.6], faces: [[6, 0]] });
  });

  it('plate with round holes', () => {
    const p = prism(rect(0, 0, 40, 30), [hole(5, 5, 1.5), hole(20, 15, 0.5), hole(30, 20, 2)], 0, 1.6);
    const volume = (1200 - Math.PI * (1.5 ** 2 + 0.5 ** 2 + 2 ** 2)) * 1.6;
    const { audit } = verify('plate with round holes', single(p), { volumes: [volume], faces: [[6, 6]] });
    // Two half-cylinders per hole, trimmed by true circles.
    expect(audit[0].circles).toBe(12);
  });

  it('rounded rectangle (bulge corners)', () => {
    const w = 40, h = 30, r = 2, b = Math.tan(Math.PI / 8);
    const outer: PathVertex[] = [
      { x: r, y: 0 }, { x: w - r, y: 0, bulge: b }, { x: w, y: r }, { x: w, y: h - r, bulge: b },
      { x: w - r, y: h }, { x: r, y: h, bulge: b }, { x: 0, y: h - r }, { x: 0, y: r, bulge: b },
    ];
    verify('rounded rectangle', single(prism(outer, [], 0, 1.6)), { volumes: [(w * h - (4 - Math.PI) * r * r) * 1.6], faces: [[6, 4]] });
  });

  it('disc (2-vertex circle)', () => {
    verify('disc', single(prism(circlePath(3, -2, 5), [], 1, 3)), { volumes: [Math.PI * 25 * 2], faces: [[2, 2]] });
  });

  it('half disc (2-vertex profile, one arc and one chord)', () => {
    verify('half disc', single(prism([{ x: -5, y: 0, bulge: 1 }, { x: 5, y: 0 }], [], 0, 2)), { volumes: [(Math.PI * 25) / 2 * 2], faces: [[3, 1]] });
  });

  it('ring (disc with a circular hole)', () => {
    verify('ring', single(prism(circlePath(0, 0, 5), [hole(0, 0, 2)], 0, 2)), { volumes: [Math.PI * (25 - 4) * 2], faces: [[2, 4]] });
  });

  it('concave L-shape', () => {
    const outer: PathVertex[] = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 15 }, { x: 0, y: 15 }];
    verify('L-shape', single(prism(outer, [], 0, 3)), { volumes: [(20 * 5 + 5 * 10) * 3], faces: [[8, 0]] });
  });

  it('plate with polygonal holes', () => {
    const square = reversePath(rect(3, 3, 5, 7));
    const triangle: PathVertex[] = [{ x: 12, y: 4 }, { x: 14, y: 16 }, { x: 18, y: 4 }]; // clockwise
    verify('plate with polygon holes', single(prism(rect(0, 0, 20, 20), [square, triangle], 0, 2)), { volumes: [(400 - 35 - 36) * 2], faces: [[13, 0]] });
  });

  it('concave and convex arcs on one outline', () => {
    // Counter-clockwise square with a semicircular notch (bulge -1) in the bottom edge, a shallower
    // notch (bulge -0.5) in the top edge and a bump (bulge +0.3) on the right edge.
    const outer: PathVertex[] = [
      { x: 0, y: 0 }, { x: 3, y: 0, bulge: -1 }, { x: 7, y: 0 }, { x: 10, y: 0 },
      { x: 10, y: 3, bulge: 0.3 }, { x: 10, y: 7 }, { x: 10, y: 10 },
      { x: 8, y: 10, bulge: -0.5 }, { x: 2, y: 10 }, { x: 0, y: 10 },
    ];
    const area = 100 - (Math.PI * 4) / 2 - segmentArea(6, 0.5) + segmentArea(4, 0.3);
    expect(pathArea(outer)).toBeCloseTo(area, 9);
    verify('concave + convex arcs', single(prism(outer, [], 0, 2.5)), { volumes: [area * 2.5], faces: [[9, 3]] });
  });

  it('prism below the board (negative z)', () => {
    verify('prism below board', single(prism(rect(2, 2, 3, 4), [], -1.5, 0)), { volumes: [3 * 4 * 1.5], faces: [[6, 0]] });
  });
});

describe('cylinders', () => {
  it('vertical', () => {
    verify('vertical cylinder', single(cyl([5, 5, 1.6], [5, 5, 6.6], 2.5)), { volumes: [Math.PI * 2.5 ** 2 * 5], faces: [[2, 2]] });
  });
  it('vertical, pointing down', () => {
    verify('downward cylinder', single(cyl([5, 5, 0], [5, 5, -3], 1)), { volumes: [Math.PI * 3], faces: [[2, 2]] });
  });
  it('horizontal', () => {
    verify('horizontal cylinder (x)', single(cyl([0, 0, 3], [12, 0, 3], 1.5)), { volumes: [Math.PI * 1.5 ** 2 * 12], faces: [[2, 2]] });
    verify('horizontal cylinder (y)', single(cyl([4, 9, 2], [4, -1, 2], 0.4)), { volumes: [Math.PI * 0.4 ** 2 * 10], faces: [[2, 2]] });
  });
  it('slanted', () => {
    verify('slanted cylinder', single(cyl([1, 2, 3], [7, -4, 9], 2)), { volumes: [Math.PI * 4 * Math.sqrt(108)], faces: [[2, 2]] });
    verify('slanted cylinder 2', single(cyl([-3, 0.5, 10], [2.25, 8, 9.5], 0.75)), { volumes: [Math.PI * 0.75 ** 2 * Math.hypot(5.25, 7.5, 0.5)], faces: [[2, 2]] });
  });
});

describe('degenerate input', () => {
  const NaNv = Number.NaN;
  const skipped: Solid3[] = [
    prism(rect(0, 0, 5, 5), [], 2, 2), // zero height
    prism(rect(0, 0, 5, 5), [], 2, 2 + 1e-9),
    prism([], [], 0, 1), // no vertices
    prism([{ x: 1, y: 1 }], [], 0, 1), // one vertex
    prism([{ x: 0, y: 0 }, { x: 5, y: 0 }], [], 0, 1), // two vertices, straight both ways
    prism([{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 9, y: 0 }], [], 0, 1), // collinear
    prism([{ x: 1, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 1 }], [], 0, 1), // all one point
    prism([{ x: 0, y: 0, bulge: 0.5 }, { x: 5, y: 0, bulge: -0.5 }], [], 0, 1), // arc out and back along itself
    prism([{ x: 0, y: 0 }, { x: NaNv, y: 0 }, { x: 5, y: 5 }], [], 0, 1),
    prism(rect(0, 0, 5, 5), [], 0, NaNv),
    cyl([1, 1, 1], [1, 1, 1], 2), // zero length
    cyl([0, 0, 0], [0, 0, 5], 0), // zero radius
    cyl([0, 0, 0], [0, 0, 5], -1),
    cyl([0, 0, 0], [0, NaNv, 5], 1),
  ];

  it('skips solids with no volume and still writes a valid file', () => {
    const good = prism(rect(0, 0, 4, 4), [], 0, 1);
    const assembly: Assembly = {
      name: 'Degenerate',
      thickness: 1.6,
      parts: [
        { name: 'MIX', solids: [skipped[0], good, ...skipped.slice(1)] },
        { name: 'NOTHING', solids: skipped },
        { name: 'EMPTY', solids: [] },
        { name: 'OK', solids: [cyl([10, 0, 0], [10, 0, 2], 1)] },
      ],
    };
    const { result, warnings } = verify('degenerate mix', assembly, { volumes: [16, Math.PI * 2] });
    // Parts with nothing left in them are not written at all.
    expect(result.root.children[0].children.map((c) => c.name)).toEqual(['MIX', 'OK']);
    expect(warnings.filter((w) => /skipped/.test(w)).length).toBe(skipped.length * 2 + 1);
  });

  it('writes a valid, empty file when nothing is solid', () => {
    for (const assembly of [
      { name: 'Empty', thickness: 1.6, parts: [] },
      { name: '', thickness: 1.6, parts: [{ name: 'X', solids: skipped }] },
    ] as Assembly[]) {
      const out = exportStep(assembly);
      expect(out.solids).toBe(0);
      expect(auditStep(out.step).solids).toEqual([]);
      const r = readStep(out.step);
      expect(r.success).toBe(true);
      expect(r.meshes.length).toBe(0);
    }
  });

  it('drops zero-length edges', () => {
    const outer: PathVertex[] = [
      { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 1e-9 }, { x: 10, y: 5, bulge: 0.7 }, { x: 10, y: 5 }, { x: 0, y: 5 }, { x: 1e-8, y: 5 }, { x: 0, y: 0 },
    ];
    verify('zero-length edges', single(prism(outer, [], 0, 2)), { volumes: [100], faces: [[6, 0]] });
  });

  it('treats near-zero bulges as straight edges', () => {
    const outer: PathVertex[] = [{ x: 0, y: 0, bulge: 1e-12 }, { x: 10, y: 0, bulge: -1e-8 }, { x: 10, y: 5, bulge: 0 }, { x: 0, y: 5, bulge: 1e-10 }];
    verify('near-zero bulges', single(prism(outer, [], 0, 2)), { volumes: [100], faces: [[6, 0]] });
  });

  it('accepts either winding and swapped heights', () => {
    const outer = reversePath(rect(0, 0, 10, 5)); // clockwise outer
    const ccwHole = circlePath(5, 2.5, 1); // counter-clockwise hole
    verify('wrong winding', single(prism(outer, [ccwHole], 3, 1)), { volumes: [(50 - Math.PI) * 2], faces: [[6, 2]] });
  });

  it('leaves out holes that would break the solid', () => {
    const holes = [
      hole(10, 10, 2), // fine
      hole(10, 10, 0.5), // inside the first one: redundant
      hole(12.5, 10, 1), // overlaps the first one
      hole(30, 10, 1.5), // fine
      hole(31.5, 11.5, 1), // overlaps the previous one, and is smaller
      hole(39.5, 15, 1), // crosses the outline
      hole(60, 60, 1), // outside the outline
      hole(20, 28, 2), // touches the outline exactly
      [{ x: 5, y: 5 }, { x: 6, y: 5 }], // no area
      [], // nothing
    ];
    const { warnings } = verify('unusable holes', single(prism(rect(0, 0, 40, 30), holes, 0, 1.6), 'PCB'), {
      volumes: [(1200 - Math.PI * (4 + 2.25)) * 1.6],
      faces: [[6, 4]],
    });
    expect(warnings).toEqual(['PCB: 2 hole(s) with no area ignored', 'PCB: 6 hole(s) overlapping another hole or the outline left uncut']);
  });

  it('keeps holes that are merely close together', () => {
    const p = prism(rect(0, 0, 10, 10), [hole(3, 5, 1), hole(5.05, 5, 1), hole(5, 8.5, 0.4)], 0, 1);
    const { warnings } = verify('close holes', single(p), { volumes: [100 - Math.PI * 2.16], faces: [[6, 6]] });
    expect(warnings).toEqual([]);
  });
});

describe('structure, names and colours', () => {
  const assembly: Assembly = {
    name: 'Placa "é ü" 板 d\'essai \\ 1',
    thickness: 1.6,
    parts: [
      { name: 'PCB', label: 'bare board', solids: [prism(rect(0, 0, 40, 30), [hole(10, 10, 2)], 0, 1.6, BOARD_COLOR)] },
      { name: 'U1', label: "NE555 'timer'", solids: [prism(rect(5, 5, 4, 4), [], 1.6, 3, '#ff0000'), cyl([20, 20, 1.6], [20, 20, 6], 2, '#0000FF')] },
      { name: 'C1', solids: [cyl([30, 20, 1.6], [30, 20, 4], 1, '#abc')] },
      { name: 'C1', solids: [cyl([34, 20, 1.6], [34, 20, 4], 1, 'not a colour')] },
    ],
  };
  const volumes = [(1200 - Math.PI * 4) * 1.6, 4 * 4 * 1.4, Math.PI * 4 * 4.4, Math.PI * 2.4, Math.PI * 2.4];
  /** OpenCascade reports colours in linear RGB. */
  const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

  it('is an assembly: one product per part under a root product', () => {
    const { step, result } = verify('assembly tree', assembly, { volumes });
    const audit = auditStep(step);
    expect(audit.schema).toMatch(/^AUTOMOTIVE_DESIGN/);
    expect(audit.roots).toEqual([assembly.name]);
    expect(audit.products.map((p) => [p.name, p.description, p.solids])).toEqual([
      [assembly.name, '', []],
      ['PCB', 'bare board', ['PCB']],
      ['U1', "NE555 'timer'", ['U1_1', 'U1_2']],
      ['C1', '', ['C1']],
      ['C1', '', ['C1']],
    ]);
    expect(audit.products[0].children).toEqual(['PCB', 'U1', 'C1', 'C1']);
    // Product ids stay unique even when two parts share a name.
    expect(new Set(audit.products.map((p) => p.id)).size).toBe(audit.products.length);

    // The same tree as OpenCascade sees it, names included (non-ASCII survives the \X2\ encoding).
    expect(result.root.children.length).toBe(1);
    const top = result.root.children[0];
    expect(top.name).toBe(assembly.name);
    expect(top.children.map((c) => [c.name, c.meshes])).toEqual([['PCB', [0]], ['U1', [1, 2]], ['C1', [3]], ['C1', [4]]]);
  });

  it('colours every solid', () => {
    const step = assemblyToStep(assembly);
    const want = [[0x1f, 0x6b, 0x3a], [255, 0, 0], [0, 0, 255], [0xaa, 0xbb, 0xcc], [153, 153, 153]].map((c) => c.map((v) => v / 255));
    // In the file: STYLED_ITEM -> ... -> COLOUR_RGB on each MANIFOLD_SOLID_BREP.
    const audit = auditStep(step).solids;
    audit.forEach((s, i) => (s.color as number[]).forEach((v, k) => expect(v).toBeCloseTo(want[i][k], 5)));

    // Through OpenCascade. occt-import-js only resolves a mesh colour when the solid is the whole
    // part, so the two-solid part U1 comes back uncoloured through the assembly...
    const meshes = readStep(step).meshes;
    for (const i of [0, 3, 4]) (meshes[i].color as number[]).forEach((v, k) => expect(toSrgb(v)).toBeCloseTo(want[i][k], 3));
    // ...but the same solids with the assembly links removed show that it does read their styles.
    const loose = step.split('\n').filter((l) => !/NEXT_ASSEMBLY_USAGE_OCCURRENCE|Placement of an item|ITEM_DEFINED_TRANSFORMATION|REPRESENTATION_RELATIONSHIP|CONTEXT_DEPENDENT_SHAPE_REPRESENTATION/.test(l)).join('\n');
    const flat = readStep(loose);
    expect(flat.success).toBe(true);
    expect(flat.meshes.length).toBe(5);
    flat.meshes.forEach((m, i) => (m.color as number[]).forEach((v, k) => expect(toSrgb(v)).toBeCloseTo(want[i][k], 3)));
  });

  it('writes a well-formed header in millimetres', () => {
    const step = assemblyToStep(assembly, { author: "Ana d'Ávila", organization: 'ACME' });
    const lines = step.split('\n');
    expect(lines[0]).toBe('ISO-10303-21;');
    expect(lines[1]).toBe('HEADER;');
    expect(step).toContain("FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));");
    expect(step).toContain("('Ana d''\\X2\\00C1\\X0\\vila'),('ACME')");
    expect(step).toContain('SI_UNIT(.MILLI.,.METRE.)');
    expect(step.endsWith('ENDSEC;\nEND-ISO-10303-21;\n')).toBe(true);
    // Plain ASCII only, as Part 21 requires, and nothing that is not a number.
    expect(/[^\x20-\x7e\n]/.test(step)).toBe(false);
    expect(/NaN|Infinity|undefined/.test(step)).toBe(false);
    expect(readStep(step).success).toBe(true);
  });
});

describe('why the audit exists', () => {
  it('OpenCascade heals inside-out faces, the audit does not', () => {
    const step = assemblyToStep(single(prism(rect(0, 0, 40, 30), [hole(10, 10, 2)], 0, 1.6)));
    const flip = (all: string, head: string, f: string) => `${head},.${f === 'T' ? 'F' : 'T'}.);`;
    const insideOut = step.replace(/(ADVANCED_FACE\(.*),\.([TF])\.\);/g, flip);
    let n = 0;
    const oneBad = step.replace(/(ADVANCED_FACE\(.*),\.([TF])\.\);/g, (all, head, f) => (n++ === 2 ? flip(all, head, f) : all));
    const volume = (1200 - Math.PI * 4) * 1.6;
    for (const [broken, faces] of [[insideOut, 8], [oneBad, 1]] as const) {
      const mesh = meshStats(readStep(broken).meshes[0]);
      expect(mesh.volume).toBeGreaterThan(volume * 0.99); // imports as if nothing were wrong
      expect(auditStep(broken).solids[0].misoriented).toBe(faces);
    }
    expect(auditStep(step).solids[0].misoriented).toBe(0);
  });
});

describe('sample board', () => {
  it('exports buildAssembly(sampleProject()) as exact, closed, coloured solids', () => {
    const assembly = buildAssembly(sampleProject());
    const solids = assembly.parts.flatMap((p) => p.solids);
    expect(assembly.parts[0].name).toBe('PCB');
    expect(assembly.parts.length).toBeGreaterThan(5);

    exportStep(assembly); // warm up
    const t0 = performance.now();
    const timed = exportStep(assembly);
    const ms = performance.now() - t0;
    report.push(`sample board: ${timed.solids} solids, ${(timed.step.length / 1024).toFixed(0)} kB, exported in ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(250);
    expect(timed.warnings).toEqual([]);

    const { step, audit, result } = verify('sample board', assembly, { volumes: solids.map(analyticVolume) });

    // Tree: project -> PCB, then one node per component, each with all of its solids.
    const top = result.root.children[0];
    expect(top.name).toBe(assembly.name);
    expect(top.children.map((c) => c.name)).toEqual(assembly.parts.map((p) => p.name));
    expect(top.children.map((c) => c.meshes.length)).toEqual(assembly.parts.map((p) => p.solids.length));
    const products = auditStep(step).products;
    expect(products.slice(1).map((p) => [p.name, p.description])).toEqual(assembly.parts.map((p) => [p.name, p.label ?? '']));

    // The board: four rounded corners and two half-cylinders per drilled hole, nothing faceted.
    const board = assembly.parts[0].solids[0] as Prism;
    expect(board.holes.length).toBeGreaterThan(0);
    expect(audit[0].cylinders).toBe(4 + 2 * board.holes.length);
    expect(audit[0].planes).toBe(4 + 2);

    // Colours, as written and (for the board, the only single-solid part) as imported.
    const rgb = (hex: string) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16) / 255);
    audit.forEach((s, i) => (s.color as number[]).forEach((v, k) => expect(v).toBeCloseTo(rgb(solids[i].color)[k], 5)));
    const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
    expect(result.meshes[0].name).toBe('PCB');
    (result.meshes[0].color as number[]).forEach((v, k) => expect(toSrgb(v)).toBeCloseTo(rgb(BOARD_COLOR)[k], 3));
  });

  it('stays fast on a board with a thousand holes', () => {
    const holes: PathVertex[][] = [];
    for (let i = 0; i < 40; i++) for (let j = 0; j < 25; j++) holes.push(hole(2 + i * 2.4, 2 + j * 2.4, 0.3 + ((i + j) % 3) * 0.2));
    const board = prism(rect(0, 0, 100, 64), holes, 0, 1.6, BOARD_COLOR);
    const t0 = performance.now();
    const out = exportStep(single(board, 'PCB'));
    const ms = performance.now() - t0;
    report.push(`1000-hole board: ${(out.step.length / 1024).toFixed(0)} kB, exported in ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(1000);
    expect(out.warnings).toEqual([]);
    const s = auditStep(out.step).solids[0];
    expect([s.planes, s.cylinders, s.manifold, s.loopsClosed, s.misoriented, s.badBounds]).toEqual([6, 2000, true, true, 0, 0]);
    expect(Math.abs(s.volume - analyticVolume(board)) / analyticVolume(board)).toBeLessThan(1e-4);
  });
});
