// The generated files are checked with tracespace's gerber-parser and
// gerber-plotter (see testkit.ts), which share no code with the writer. What
// they plot is compared, point by point, with the board model itself: the pad,
// track and via primitives from core/shapes and the transforms from core/geom.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import gerberToSvg from 'gerber-to-svg';
import { strFromU8, unzipSync } from 'fflate';
import type { BoardComponent, CopperLayer, FootprintDef, OutlinePath, Project, Side } from '../core/types';
import { arcFromBulge, circleOutline, fpRot, fpToWorld, pointInPoly, pointPolyEdgeDist, rectOutline, reversePoly } from '../core/geom';
import { type Prim, copperLayers, padHole, padPrim, placedPads, primBBox, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { textStrokes } from '../core/strokeFont';
import { boardHoles } from '../view3d/assembly';
import { findFootprint } from '../library';
import { type FabPackage, bomCsv, cplCsv, fabFrame, generateBom, generateCpl, generateFab, zipFab } from './index';
import { plotPrim } from './gerber';
import { GerberWriter } from './gerberWriter';
import { type Plot, covered, flashes, plotFile, strokeSegments } from './testkit';

// ---------------------------------------------------------------- helpers

/** The fabrication frame written out by hand: X = boardX - minX, Y = maxY - boardY. */
interface Frame {
  minX: number;
  maxY: number;
  w: number;
  h: number;
}
const toFab = (f: Frame, bx: number, by: number): [number, number] => [bx - f.minX, f.maxY - by];

const file = (pkg: FabPackage, suffix: string) => {
  const f = pkg.files.find((x) => x.name.endsWith(suffix));
  if (!f) throw new Error(`no file ending in ${suffix}; have ${pkg.files.map((x) => x.name).join(', ')}`);
  return f;
};
const hasFile = (pkg: FabPackage, suffix: string): boolean => pkg.files.some((x) => x.name.endsWith(suffix));
const gerberFiles = (pkg: FabPackage) => pkg.files.filter((f) => /\.(gtl|gbl|g2|g3|gts|gbs|gtp|gbp|gto|gbo|gm1)$/.test(f.name));
const drillFiles = (pkg: FabPackage) => pkg.files.filter((f) => f.name.endsWith('.drl'));

/** Plot a file and insist tracespace had nothing to complain about. */
async function cleanPlot(pkg: FabPackage, suffix: string): Promise<Plot> {
  const f = file(pkg, suffix);
  const plot = await plotFile(f.content, suffix.endsWith('.drl') ? 'drill' : 'gerber');
  expect(plot.warnings, `tracespace warnings for ${f.name}`).toEqual([]);
  return plot;
}

const EXT: Record<string, string> = {
  'F.Cu': 'gtl', 'In1.Cu': 'g2', 'In2.Cu': 'g3', 'B.Cu': 'gbl', 'F.Mask': 'gts', 'B.Mask': 'gbs',
  'F.Paste': 'gtp', 'B.Paste': 'gbp', 'F.SilkS': 'gto', 'B.SilkS': 'gbo', 'Edge.Cuts': 'gm1',
};

/** Signed distance from a board point to a primitive: negative inside. */
function signedGap(p: Prim, x: number, y: number): number {
  if (p.pts.length >= 6 && pointInPoly(x, y, p.pts)) return -(p.r + pointPolyEdgeDist(x, y, p.pts));
  return primPointGap(p, x, y);
}

/** Model of a layer: signed distance to the nearest shape (negative = image expected). */
type Model = (bx: number, by: number) => number;

function primsModel(prims: Prim[]): Model {
  const boxed = prims.map((p) => ({ p, b: primBBox(p) }));
  return (x, y) => {
    let best = 1;
    for (const { p, b } of boxed) {
      if (x < b.x1 - 0.2 || x > b.x2 + 0.2 || y < b.y1 - 0.2 || y > b.y2 + 0.2) continue;
      best = Math.min(best, signedGap(p, x, y));
    }
    return best;
  };
}

/** Filled zone polygons ([outer, hole, ...]) as a model. */
function poursModel(polys: number[][][]): Model {
  return (x, y) => {
    let best = 1;
    for (const [outer, ...holes] of polys) {
      let d = pointPolyEdgeDist(x, y, outer);
      for (const h of holes) d = Math.min(d, pointPolyEdgeDist(x, y, h));
      const inside = pointInPoly(x, y, outer) && !holes.some((h) => pointInPoly(x, y, h));
      best = Math.min(best, inside ? -d : d);
    }
    return best;
  };
}

const union = (...models: Model[]): Model => (x, y) => Math.min(...models.map((m) => m(x, y)));

function copperPrims(project: Project, layer: CopperLayer): Prim[] {
  const board = project.board;
  const prims: Prim[] = [];
  for (const c of board.components) {
    for (const pp of placedPads(c, findFootprint(project, c.footprintId), board.copperLayers)) {
      if (pp.layers.includes(layer)) prims.push(pp.prim);
    }
  }
  for (const t of board.tracks) if (t.layer === layer) prims.push(trackPrim(t));
  for (const v of board.vias) prims.push(viaPrim(v));
  return prims;
}

function copperModel(project: Project, layer: CopperLayer): Model {
  const pours = project.board.zones.filter((z) => z.layer === layer).flatMap((z) => z.filled ?? []);
  return union(primsModel(copperPrims(project, layer)), poursModel(pours));
}

/** What the brief asks of the mask: pad + 0.05 mm on its side(s), unplated hole (or slot) + 0.1 mm on both, vias tented. */
function maskPrims(project: Project, side: Side): Prim[] {
  const prims: Prim[] = [];
  for (const c of project.board.components) {
    for (const pad of findFootprint(project, c.footprintId)?.pads ?? []) {
      if (pad.type === 'npth') {
        const hole = padHole(c, pad)!;
        prims.push({ pts: hole.pts, r: hole.r + 0.05 });
      } else if (pad.type === 'thru' || c.side === side) {
        // A rectangle grows into a bigger rectangle; every other shape grows by a plain offset.
        prims.push(pad.shape === 'rect' ? padPrim(c, { ...pad, w: pad.w + 0.1, h: pad.h + 0.1 }) : padPrim(c, pad, 0.05));
      }
    }
  }
  return prims;
}

function pastePrims(project: Project, side: Side): Prim[] {
  const prims: Prim[] = [];
  for (const c of project.board.components) {
    if (c.side !== side) continue;
    for (const pad of findFootprint(project, c.footprintId)?.pads ?? []) {
      if (pad.type === 'smd' && !pad.noPaste) prims.push(padPrim(c, pad));
    }
  }
  return prims;
}

interface ImageStats {
  dark: number;
  clear: number;
}

/**
 * Sample the plotted image on a grid and compare every point with the model.
 * Points closer than `tol` to a model edge are skipped, everything else must agree.
 */
function expectImage(plot: Plot, model: Model, f: Frame, label: string, step = 0.1, tol = 0.004): ImageStats {
  const stats = { dark: 0, clear: 0 };
  const bad: string[] = [];
  for (let fy = -1.0137; fy < f.h + 1; fy += step) {
    for (let fx = -1.0071; fx < f.w + 1; fx += step) {
      const gap = model(fx + f.minX, f.maxY - fy);
      if (Math.abs(gap) < tol) continue;
      const want = gap < 0;
      if (want) stats.dark++;
      else stats.clear++;
      if (covered(plot, fx, fy) !== want && bad.length < 5) {
        bad.push(`${label} at fab (${fx.toFixed(3)}, ${fy.toFixed(3)}): model says ${want ? 'image' : 'nothing'}, the plot disagrees`);
      }
    }
  }
  expect(bad).toEqual([]);
  return stats;
}

/** Bounding box of a set of primitives in the fabrication frame. */
function primsBox(prims: Prim[], f: Frame): [number, number, number, number] {
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of prims) {
    const b = primBBox(p);
    const [x1, y2] = toFab(f, b.x1, b.y1);
    const [x2, y1] = toFab(f, b.x2, b.y2);
    box[0] = Math.min(box[0], x1);
    box[1] = Math.min(box[1], y1);
    box[2] = Math.max(box[2], x2);
    box[3] = Math.max(box[3], y2);
  }
  return box;
}

function expectBox(actual: number[], expected: number[], label: string, digits = 4): void {
  for (let i = 0; i < 4; i++) expect(actual[i], `${label} box[${i}]`).toBeCloseTo(expected[i], digits);
}

/** Compare copper, mask and paste of every layer with the model; returns the per-layer statistics. */
async function expectBoardImages(project: Project, pkg: FabPackage, f: Frame, step = 0.1): Promise<Record<string, ImageStats>> {
  const out: Record<string, ImageStats> = {};
  for (const layer of copperLayers(project.board.copperLayers)) {
    const plot = await cleanPlot(pkg, `.${EXT[layer]}`);
    out[layer] = expectImage(plot, copperModel(project, layer), f, layer, step);
    const prims = copperPrims(project, layer);
    const pours = project.board.zones.some((z) => z.layer === layer && z.filled?.length);
    if (prims.length && !pours) expectBox(plot.box, primsBox(prims, f), layer);
    expect(plot.empty, `${layer} empty`).toBe(prims.length === 0 && !pours);
  }
  for (const side of ['top', 'bottom'] as Side[]) {
    const mask = side === 'top' ? 'F.Mask' : 'B.Mask';
    const paste = side === 'top' ? 'F.Paste' : 'B.Paste';
    const maskPlot = await cleanPlot(pkg, `.${EXT[mask]}`);
    out[mask] = expectImage(maskPlot, primsModel(maskPrims(project, side)), f, mask, step);
    if (!maskPlot.empty) expectBox(maskPlot.box, primsBox(maskPrims(project, side), f), mask);
    const pastePlot = await cleanPlot(pkg, `.${EXT[paste]}`);
    out[paste] = expectImage(pastePlot, primsModel(pastePrims(project, side)), f, paste, step);
    expect(pastePlot.empty, `${paste} empty`).toBe(pastePrims(project, side).length === 0);
    if (!pastePlot.empty) expectBox(pastePlot.box, primsBox(pastePrims(project, side), f), paste);
  }
  return out;
}

interface Hit {
  x: number;
  y: number;
  d: number;
  plated: boolean;
  /** Far end of a slot. */
  x2?: number;
  y2?: number;
}

/** Drill hits (round holes and slots) of all drill files against view3d's list of holes. */
async function expectDrills(project: Project, pkg: FabPackage, f: Frame): Promise<void> {
  const want: Hit[] = boardHoles(project).map((h) => {
    const [x, y] = toFab(f, h.x, h.y);
    if (h.x2 === undefined || h.y2 === undefined) return { x, y, d: h.d, plated: h.plated };
    const [x2, y2] = toFab(f, h.x2, h.y2);
    return { x, y, d: h.d, plated: h.plated, x2, y2 };
  });
  const got: Hit[] = [];
  for (const df of drillFiles(pkg)) {
    const plot = await plotFile(df.content, 'drill');
    expect(plot.warnings, `tracespace warnings for ${df.name}`).toEqual([]);
    expect(plot.attributeWarnings).toEqual([]);
    expect(plot.units).toBe('mm');
    const plated = df.name.endsWith('-PTH.drl');
    expect(plated || df.name.endsWith('-NPTH.drl')).toBe(true);
    // A round hole plots as a flash; a slot (G85) as one straight stroke as wide as its tool.
    expect(plot.objects.filter((o) => o.type === 'fill')).toEqual([]);
    for (const h of flashes(plot)) got.push({ x: h.x, y: h.y, d: h.d, plated });
    for (const s of strokeSegments(plot)) {
      expect(s.type).toBe('line');
      got.push({ x: s.start[0], y: s.start[1], d: s.width, plated, x2: s.end[0], y2: s.end[1] });
    }
  }
  expect(got.length).toBe(boardHoles(project).length);
  const pt = (x: number, y: number) => `${x.toFixed(3)},${y.toFixed(3)}`;
  const key = (h: Hit) => {
    // A slot is the same slot from either end.
    const ends = h.x2 === undefined ? [pt(h.x, h.y)] : [pt(h.x, h.y), pt(h.x2, h.y2!)].sort();
    return `${h.plated ? 'P' : 'N'} ${h.d.toFixed(3)} ${ends.join(' -> ')}`;
  };
  expect(got.map(key).sort()).toEqual(want.map(key).sort());
  expect(hasFile(pkg, '-PTH.drl')).toBe(want.some((h) => h.plated));
  expect(hasFile(pkg, '-NPTH.drl')).toBe(want.some((h) => !h.plated));
}

/** Every Gerber and drill file parses and plots in millimetres without complaint. */
async function expectAllClean(pkg: FabPackage): Promise<void> {
  for (const f of gerberFiles(pkg)) {
    const plot = await plotFile(f.content, 'gerber');
    expect(plot.warnings, `tracespace warnings for ${f.name}`).toEqual([]);
    // The only thing tracespace 4 may remark on is the X2 file attributes it predates.
    expect(plot.attributeWarnings.length, `attribute blocks in ${f.name}`).toBe((f.content.match(/^%TF\./gm) ?? []).length);
    expect(plot.units, f.name).toBe('mm');
    expect(plot.places, f.name).toEqual([4, 6]);
    // The same file with the attribute lines removed plots identically and in total silence.
    const bare = await plotFile(f.content.replace(/^%TF\..*\n/gm, ''), 'gerber');
    expect(bare.warnings).toEqual([]);
    expect(bare.attributeWarnings).toEqual([]);
    expect(bare.objects).toEqual(plot.objects);
  }
  for (const f of drillFiles(pkg)) {
    const plot = await plotFile(f.content, 'drill');
    expect(plot.warnings, `tracespace warnings for ${f.name}`).toEqual([]);
    expect(plot.attributeWarnings).toEqual([]);
    expect(plot.units, f.name).toBe('mm');
  }
}

const comp = (ref: string, footprintId: string, x: number, y: number, rot = 0, side: Side = 'top', extra: Partial<BoardComponent> = {}): BoardComponent =>
  ({ id: `bc-${ref}`, ref, value: `${ref}v`, footprintId, x, y, rot, side, padNets: {}, ...extra });

/** Empty project with the given outline and no schematic parts. */
function bare(name: string, outline: OutlinePath, edit?: (p: Project) => void): Project {
  return produce(newProject(name), (d) => {
    d.board.outline = outline;
    edit?.(d);
  });
}

/** Minimal RFC 4180 reader for checking the CSV writers. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

/**
 * A footprint with one pad of every kind and one silkscreen graphic of every
 * kind. Nothing in it is symmetric: the mirror image of a pad or a graphic
 * never lands on another one.
 */
const ZOO: FootprintDef = {
  id: 'Zoo',
  name: 'Zoo_Test',
  smd: true,
  pads: [
    { number: '1', type: 'smd', shape: 'rect', x: -3, y: -2, w: 1.6, h: 0.8 },
    { number: '2', type: 'smd', shape: 'roundrect', x: 0.5, y: -2, w: 1.6, h: 0.9, rratio: 0.25 },
    { number: '3', type: 'smd', shape: 'oval', x: 3.4, y: -0.4, w: 1.8, h: 0.8 },
    { number: '4', type: 'smd', shape: 'circle', x: -3, y: 1, w: 1.0, h: 1.0 },
    { number: '5', type: 'thru', shape: 'oval', x: 0, y: 1.5, w: 1.2, h: 2.0, drill: 0.7, slotLength: 1.4 },
    { number: '6', type: 'smd', shape: 'rect', x: 3, y: 1.6, w: 0.9, h: 1.4, rot: 30, noPaste: true },
    { number: '', type: 'npth', shape: 'circle', x: 3, y: 3.5, w: 1.1, h: 1.1, drill: 1.1 },
    { number: '', type: 'npth', shape: 'oval', x: -1.5, y: 5.2, w: 2.0, h: 0.8, drill: 0.8, slotLength: 2.0 },
  ],
  graphics: [
    { kind: 'line', layer: 'silk', x1: -4.5, y1: -3.5, x2: 4.5, y2: -3.5, width: 0.15 },
    { kind: 'circle', layer: 'silk', cx: -3, cy: 3.5, r: 0.8, width: 0.12 },
    { kind: 'circle', layer: 'silk', cx: -0.5, cy: 3.8, r: 0.3, width: 0.1, fill: true },
    { kind: 'arc', layer: 'silk', cx: 1.2, cy: 4.2, r: 0.9, a0: 0, a1: 90, width: 0.12 },
    { kind: 'poly', layer: 'silk', pts: [-5.5, -1, -4.5, -1, -5, 0.2], width: 0.1, fill: true },
    { kind: 'poly', layer: 'silk', pts: [-5.5, 1, -4.5, 1, -5, 2.6], width: 0.1 },
    { kind: 'text', layer: 'silk', x: 0, y: -4.8, text: '%R', size: 1 },
    { kind: 'text', layer: 'silk', x: 5.6, y: 0, text: '%V', size: 0.8, rot: 90 },
    { kind: 'line', layer: 'fab', x1: -4.5, y1: 5.6, x2: 4.5, y2: 5.6, width: 0.1 },
    { kind: 'circle', layer: 'courtyard', cx: 0, cy: 0, r: 6.5, width: 0.05 },
    { kind: 'text', layer: 'fab', x: 0, y: 6.3, text: '%V', size: 0.6 },
  ],
};

/** A 30 x 26 board whose corner is NOT at the origin, with one Zoo part in the middle. */
const ZOO_FRAME: Frame = { minX: 5, maxY: 33, w: 30, h: 26 };
function zooBoard(rot: number, side: Side, edit?: (p: Project) => void): Project {
  return bare(`zoo ${rot} ${side}`, rectOutline(5, 7, 30, 26), (d) => {
    d.footprints.Zoo = ZOO;
    d.board.components.push(comp('LP3', 'Zoo', 20, 20, rot, side));
    edit?.(d);
  });
}

/** Three points on every segment of a set of polylines (board coordinates). */
function midpoints(strokes: number[][]): [number, number][] {
  const out: [number, number][] = [];
  for (const s of strokes) {
    for (let i = 0; i + 3 < s.length; i += 2) {
      for (const t of [0.25, 0.5, 0.75]) out.push([s[i] + (s[i + 2] - s[i]) * t, s[i + 1] + (s[i + 3] - s[i + 1]) * t]);
    }
  }
  return out;
}

// ---------------------------------------------------------- sample project

describe('sample project', () => {
  const project = sampleProject();
  const pkg = generateFab(project);
  // The sample outline is rectOutline(0, 0, 40, 30, 2).
  const F: Frame = { minX: 0, maxY: 30, w: 40, h: 30 };

  it('writes one file per layer with Protel extensions, a drill file, a BOM and a CPL', () => {
    expect(pkg.files.map((f) => f.name)).toEqual([
      '555_LED_blinker-F_Cu.gtl',
      '555_LED_blinker-B_Cu.gbl',
      '555_LED_blinker-F_Mask.gts',
      '555_LED_blinker-B_Mask.gbs',
      '555_LED_blinker-F_Paste.gtp',
      '555_LED_blinker-B_Paste.gbp',
      '555_LED_blinker-F_SilkS.gto',
      '555_LED_blinker-B_SilkS.gbo',
      '555_LED_blinker-Edge_Cuts.gm1',
      '555_LED_blinker-PTH.drl',
      '555_LED_blinker-BOM.csv',
      '555_LED_blinker-CPL.csv',
    ]);
    for (const f of pkg.files) {
      expect(f.description.length).toBeGreaterThan(5);
      expect(f.content.length).toBeGreaterThan(20);
    }
    // No unplated holes on this board: the file is left out and the user is told.
    expect(pkg.warnings.filter((w) => w.includes('NPTH.drl'))).toHaveLength(1);
    expect(pkg.warnings.some((w) => /outline|is empty|footprint|not on the board/i.test(w))).toBe(false);
  });

  it('writes RS-274X in mm, format 4.6, with X2 file attributes', () => {
    const fn: Record<string, [string, string]> = {
      gtl: ['Copper,L1,Top', 'Positive'], gbl: ['Copper,L2,Bot', 'Positive'],
      gts: ['Soldermask,Top', 'Negative'], gbs: ['Soldermask,Bot', 'Negative'],
      gtp: ['Paste,Top', 'Positive'], gbp: ['Paste,Bot', 'Positive'],
      gto: ['Legend,Top', 'Positive'], gbo: ['Legend,Bot', 'Positive'],
      gm1: ['Profile,NP', 'Positive'],
    };
    expect(gerberFiles(pkg)).toHaveLength(9);
    for (const f of gerberFiles(pkg)) {
      const [func, pol] = fn[f.name.split('.').pop()!];
      const lines = f.content.split('\n');
      expect(lines[0]).toMatch(/^%TF\.GenerationSoftware,[^*]+\*%$/);
      expect(f.content).toContain('%TF.SameCoordinates,Original*%');
      expect(f.content).toContain(`%TF.FileFunction,${func}*%`);
      expect(f.content).toContain(`%TF.FilePolarity,${pol}*%`);
      expect(f.content).toContain('%FSLAX46Y46*%');
      expect(f.content).toContain('%MOMM*%');
      expect(f.content).toContain('G75*');
      expect(f.content.trimEnd().endsWith('M02*')).toBe(true);
      // Attributes and format come before any aperture or drawing command.
      const firstDraw = lines.findIndex((l) => /^(%ADD|D\d+\*|X-?\d+)/.test(l));
      const lastHeader = Math.max(...['%TF.', '%FSLA', '%MOMM'].map((p) => lines.findIndex((l) => l.startsWith(p))));
      if (firstDraw >= 0) expect(lastHeader).toBeLessThan(firstDraw);
      // Plain ASCII, no negative coordinates on a board whose content is inside the outline.
      expect(/^[\x0a\x20-\x7e]*$/.test(f.content)).toBe(true);
      expect(f.content).not.toMatch(/[XY]-\d+[XYIJD]/);
    }
  });

  it('parses and plots cleanly in tracespace', async () => {
    await expectAllClean(pkg);
  });

  it('draws the outline as a 40 x 30 rounded rectangle with true arcs', async () => {
    const plot = await cleanPlot(pkg, '.gm1');
    // 0.1 mm pen centred on the outline.
    expectBox(plot.box, [-0.05, -0.05, 40.05, 30.05], 'Edge.Cuts');
    const segs = strokeSegments(plot);
    expect(segs.every((s) => Math.abs(s.width - 0.1) < 1e-9)).toBe(true);
    const arcs = segs.filter((s) => s.type === 'arc');
    const lines = segs.filter((s) => s.type === 'line');
    expect(arcs).toHaveLength(4);
    expect(lines).toHaveLength(4);
    const centres = arcs.map((a) => `${a.center![0].toFixed(3)},${a.center![1].toFixed(3)}`).sort();
    expect(centres).toEqual(['2.000,2.000', '2.000,28.000', '38.000,2.000', '38.000,28.000']);
    for (const a of arcs) {
      expect(a.radius).toBeCloseTo(2, 5);
      expect(a.sweep).toBeCloseTo(Math.PI / 2, 5);
      // The outline runs clockwise, so its convex corners are clockwise arcs.
      expect(a.dir).toBe('cw');
    }
    // One continuous closed path: a single move, then eight draws.
    expect((file(pkg, '.gm1').content.match(/D02\*/g) ?? []).length).toBe(1);
    expect((file(pkg, '.gm1').content.match(/D01\*/g) ?? []).length).toBe(8);
    for (let i = 0; i < segs.length; i++) {
      const next = segs[(i + 1) % segs.length];
      expect(Math.hypot(segs[i].end[0] - next.start[0], segs[i].end[1] - next.start[1])).toBeLessThan(1e-6);
    }
    // On the rounded corner, not on the square one.
    const k = 2 - Math.SQRT2;
    for (const [x, y] of [[k, k], [40 - k, k], [40 - k, 30 - k], [k, 30 - k]]) expect(covered(plot, x, y)).toBe(true);
    for (const [x, y] of [[0, 0], [40, 0], [40, 30], [0, 30], [20, 15]]) expect(covered(plot, x, y)).toBe(false);
    for (const [x, y] of [[20, 0], [20, 30], [0, 15], [40, 15]]) expect(covered(plot, x, y)).toBe(true);
  });

  it('plots copper, mask and paste exactly where the board model has them', async () => {
    const stats = await expectBoardImages(project, pkg, F);
    // The comparison actually saw image on the layers that have some.
    expect(stats['F.Cu'].dark).toBeGreaterThan(1500);
    expect(stats['B.Cu'].dark).toBeGreaterThan(400);
    expect(stats['F.Mask'].dark).toBeGreaterThan(1500);
    expect(stats['B.Mask'].dark).toBeGreaterThan(300);
    expect(stats['F.Paste'].dark).toBeGreaterThan(1000);
    expect(stats['B.Paste'].dark).toBe(0);
    // Copper lies inside the 40 x 30 outline.
    for (const ext of ['.gtl', '.gbl']) {
      const plot = await cleanPlot(pkg, ext);
      expect(plot.box[0]).toBeGreaterThan(0);
      expect(plot.box[1]).toBeGreaterThan(0);
      expect(plot.box[2]).toBeLessThan(40);
      expect(plot.box[3]).toBeLessThan(30);
    }
  });

  it('puts things where the fabrication frame says: origin bottom-left, Y up', async () => {
    const top = await cleanPlot(pkg, '.gtl');
    const bottom = await cleanPlot(pkg, '.gbl');
    const mask = await cleanPlot(pkg, '.gts');
    const paste = await cleanPlot(pkg, '.gtp');
    // U1 (SOIC-8) is at board (20, 15); pad 1 is its top-left pad at (-2.475, -1.905).
    const pad1 = { x: 20 - 2.475, y: 30 - (15 - 1.905) };
    expect(covered(top, pad1.x, pad1.y)).toBe(true);
    expect(covered(paste, pad1.x, pad1.y)).toBe(true);
    expect(covered(mask, pad1.x, pad1.y)).toBe(true);
    expect(covered(bottom, pad1.x, pad1.y)).toBe(false);
    // R3 is at board (28, 10), in the upper half of the screen: its pad 1 is at fab (27.175, 20).
    expect(covered(top, 27.175, 20)).toBe(true);
    // With Y not flipped it would be at (27.175, 10), where there is nothing.
    expect(covered(top, 27.175, 10)).toBe(false);
    // The via sits 2 mm left of that pad, on both copper layers, and is tented.
    const via = project.board.vias[0];
    expect(via.x).toBeCloseTo(pad1.x - 2);
    for (const plot of [top, bottom]) {
      expect(flashes(plot).some((h) => Math.abs(h.x - via.x) < 1e-6 && Math.abs(h.y - (30 - via.y)) < 1e-6 && Math.abs(h.d - via.dia) < 1e-6)).toBe(true);
    }
    expect(covered(mask, via.x, 30 - via.y)).toBe(false);
    expect(covered(await cleanPlot(pkg, '.gbs'), via.x, 30 - via.y)).toBe(false);
    // J1 is through-hole: copper and mask on both sides, no paste.
    const j1 = project.board.components.find((c) => c.ref === 'J1')!;
    const j1pad = fpToWorld(j1, findFootprint(project, j1.footprintId)!.pads[0].x, findFootprint(project, j1.footprintId)!.pads[0].y);
    for (const ext of ['.gtl', '.gbl', '.gts', '.gbs']) expect(covered(await cleanPlot(pkg, ext), j1pad.x, 30 - j1pad.y), ext).toBe(true);
    expect(covered(paste, j1pad.x, 30 - j1pad.y)).toBe(false);
    // Tracks are drawn with round apertures of their own width.
    const widths = new Set(strokeSegments(top).map((s) => s.width.toFixed(3)));
    expect([...widths].sort()).toEqual(['0.250', '0.300']);
    expect(strokeSegments(top).filter((s) => s.type === 'line')).toHaveLength(project.board.tracks.filter((t) => t.layer === 'F.Cu').length);
    expect(strokeSegments(bottom)).toHaveLength(project.board.tracks.filter((t) => t.layer === 'B.Cu').length);
  });

  it('drills one hole for every entry of boardHoles()', async () => {
    expect(boardHoles(project).length).toBe(5);
    await expectDrills(project, pkg, F);
    const drl = file(pkg, '-PTH.drl').content;
    expect(drl).toMatch(/^M48\n/);
    expect(drl).toContain('\nMETRIC\n');
    expect(drl).toContain('TF.FileFunction,Plated,1,2,PTH');
    expect(drl.trimEnd().endsWith('M30')).toBe(true);
    // Explicit decimal points, millimetres, tools smallest first.
    const coords = drl.split('\n').filter((l) => l.startsWith('X'));
    expect(coords.length).toBe(5);
    for (const l of coords) expect(l).toMatch(/^X\d+\.\d{3}Y\d+\.\d{3}$/);
    expect(drl.split('\n').filter((l) => /^T\d+C/.test(l))).toEqual(['T1C0.300', 'T2C0.800', 'T3C1.000']);
  });

  it('prints only the silk layer, with reference text drawn in strokes', async () => {
    const silk = await cleanPlot(pkg, '.gto');
    const back = await cleanPlot(pkg, '.gbo');
    expect(back.empty).toBe(true);
    expect(silk.empty).toBe(false);
    expect(silk.objects.some((o) => o.type === 'fill')).toBe(false);
    for (const c of project.board.components) {
      const fp = findFootprint(project, c.footprintId)!;
      for (const g of fp.graphics) {
        if (g.kind === 'text') {
          const text = g.text.replace('%R', c.ref).replace('%V', c.value);
          const p = fpToWorld(c, g.x, g.y);
          const strokes = textStrokes(text, p.x, p.y, { size: g.size, rot: fpRot(c, g.rot ?? 0) });
          const pts = midpoints(strokes);
          expect(pts.length).toBeGreaterThan(2);
          // Silk text is on the layer; the value text on the fab layer is not.
          const on = pts.filter(([x, y]) => covered(silk, x, 30 - y)).length;
          if (g.layer === 'silk') expect(on, `${c.ref} silk text`).toBe(pts.length);
          else expect(on, `${c.ref} ${g.layer} text`).toBeLessThan(pts.length);
        } else if (g.kind === 'line') {
          const a = fpToWorld(c, g.x1, g.y1);
          const b = fpToWorld(c, g.x2, g.y2);
          if (g.layer === 'silk') expect(covered(silk, (a.x + b.x) / 2, 30 - (a.y + b.y) / 2), `${c.ref} silk line`).toBe(true);
        }
      }
    }
    // U1's courtyard and fab outline are not printed: check a corner of each.
    const u1 = project.board.components.find((c) => c.ref === 'U1')!;
    const fab = fpToWorld(u1, 3.9 / 2, 4.9 / 2);
    expect(covered(silk, fab.x, 30 - fab.y)).toBe(false);
    const cy = findFootprint(project, 'SOIC-8')!.graphics.find((g) => g.kind === 'line' && g.layer === 'courtyard') as { x1: number; y1: number };
    const cyw = fpToWorld(u1, cy.x1, cy.y1);
    expect(covered(silk, cyw.x, 30 - cyw.y)).toBe(false);
  });

  it('renders through gerber-to-svg as well', async () => {
    for (const suffix of ['.gtl', '.gto', '.gm1', '-PTH.drl']) {
      const f = file(pkg, suffix);
      const result = await new Promise<{ svg: string; viewBox: number[]; units: string; warnings: string[] }>((resolve, reject) => {
        const warnings: string[] = [];
        const conv: gerberToSvg.Converter<string> = gerberToSvg(f.content, { id: 'layer' }, (err: Error | null, svg: string) => {
          if (err) reject(err);
          else resolve({ svg, viewBox: conv.viewBox, units: conv.units, warnings });
        });
        conv.on('warning', (w: { message: string }) => {
          if (!/^block "%TF\./.test(w.message)) warnings.push(w.message);
        });
      });
      expect(result.warnings, f.name).toEqual([]);
      expect(result.units).toBe('mm');
      expect(result.svg).toContain('<svg');
      expect(result.svg).toMatch(/<(path|use|circle|rect)/);
      if (suffix === '.gm1') {
        // viewBox is in 1/1000 mm: x, y, width, height.
        expect(result.viewBox.map((v) => Math.round(v))).toEqual([-50, -50, 40100, 30100]);
      }
    }
  });

  it('lists the populated parts in the BOM and the SMD parts in the CPL', () => {
    const bom = generateBom(project);
    // 10n and 100n are different values; all three resistors differ too.
    expect(bom.map((r) => r.designators.join(' '))).toEqual(['C1', 'C2', 'C3', 'D1', 'J1', 'R1', 'R2', 'R3', 'U1']);
    expect(bom.reduce((n, r) => n + r.qty, 0)).toBe(project.board.components.length);
    const cpl = generateCpl(project);
    // J1 (pin header) and C1 (radial electrolytic) are through-hole.
    expect(cpl.map((r) => r.designator)).toEqual(['C2', 'C3', 'D1', 'R1', 'R2', 'R3', 'U1']);
    const d1 = cpl.find((r) => r.designator === 'D1')!;
    expect(d1).toMatchObject({ x: 34, y: 15, rotation: 90, layer: 'top', value: 'Red' });
    const r1 = cpl.find((r) => r.designator === 'R1')!;
    expect(r1).toMatchObject({ x: 14, y: 22, rotation: 0, layer: 'top' });
    expect(file(pkg, '-BOM.csv').content).toBe(bomCsv(bom));
    expect(file(pkg, '-CPL.csv').content).toBe(cplCsv(cpl));
  });

  it('zips to a flat archive with the same files', () => {
    const zip = zipFab(pkg);
    expect(zip).toBeInstanceOf(Uint8Array);
    const back = unzipSync(zip);
    expect(Object.keys(back).sort()).toEqual(pkg.files.map((f) => f.name).sort());
    for (const f of pkg.files) expect(strFromU8(back[f.name])).toBe(f.content);
  });
});

// ------------------------------------------------- rotation, side, shapes

describe('pad shapes, rotation and board side', () => {
  it('uses standard apertures for pads at right angles', () => {
    const at0 = file(generateFab(zooBoard(0, 'top')), '.gtl').content;
    expect(at0).toContain('R,1.600000X0.800000*%');
    expect(at0).toContain('O,1.800000X0.800000*%');
    expect(at0).toContain('O,1.200000X2.000000*%');
    expect(at0).toContain('C,1.000000*%');
    // Rounded rectangles and the pad turned 30 degrees need macros.
    expect(at0).toContain('%AMRoundRect*');
    expect(at0).toContain('%AMRotRect*');
    expect(at0).not.toContain('%AMHorizOval*');
    const at90 = file(generateFab(zooBoard(90, 'top')), '.gtl').content;
    expect(at90).toContain('R,0.800000X1.600000*%');
    expect(at90).toContain('O,0.800000X1.800000*%');
    expect(at90).toContain('O,2.000000X1.200000*%');
    const at45 = file(generateFab(zooBoard(45, 'top')), '.gtl').content;
    expect(at45).not.toMatch(/%ADD\d+[RO],/);
    expect(at45).toContain('%AMHorizOval*');
    expect(at45).toContain('%AMRotRect*');
    expect(at45).toContain('%AMRoundRect*');
    // Every pad is a flash, never a drawn outline.
    expect(at45).not.toContain('G36*');
    expect((at45.match(/D03\*/g) ?? []).length).toBe(6);
  });

  it('grows mask openings by 0.05 mm and opens unplated holes by drill + 0.1 mm', () => {
    const pkg = generateFab(zooBoard(0, 'top'));
    const mask = file(pkg, '.gts').content;
    expect(mask).toContain('R,1.700000X0.900000*%'); // 1.6 x 0.8 rectangle
    expect(mask).toContain('O,1.900000X0.900000*%'); // 1.8 x 0.8 oval
    expect(mask).toContain('O,1.300000X2.100000*%'); // 1.2 x 2.0 through-hole oval
    expect(mask).toContain('C,1.100000*%'); // 1.0 circle
    expect(mask).toContain('C,1.200000*%'); // 1.1 unplated hole
    expect(mask).toContain('O,2.100000X0.900000*%'); // 2.0 x 0.8 unplated slot
    const back = file(pkg, '.gbs').content;
    // Bottom of a top-side part: only the through-hole pad, the unplated hole and the unplated slot.
    expect((back.match(/D03\*/g) ?? []).length).toBe(3);
    expect(back).toContain('O,1.300000X2.100000*%');
    expect(back).toContain('C,1.200000*%');
    expect(back).toContain('O,2.100000X0.900000*%');
  });

  for (const side of ['top', 'bottom'] as Side[]) {
    for (const rot of [0, 45, 90, 222.5]) {
      it(`plots a ${side}-side part rotated ${rot} degrees exactly as the model places it`, async () => {
        const project = zooBoard(rot, side);
        const pkg = generateFab(project);
        await expectAllClean(pkg);
        const stats = await expectBoardImages(project, pkg, ZOO_FRAME, 0.05);
        const own = side === 'top' ? 'F' : 'B';
        const other = side === 'top' ? 'B' : 'F';
        // Six copper pads on the part's side, only the through-hole pad on the other.
        expect(stats[`${own}.Cu`].dark).toBeGreaterThan(2500);
        expect(stats[`${other}.Cu`].dark).toBeGreaterThan(600);
        expect(stats[`${other}.Cu`].dark).toBeLessThan(900);
        expect(stats[`${own}.Paste`].dark).toBeGreaterThan(1500);
        expect(stats[`${other}.Paste`].dark).toBe(0);
        expect(stats[`${own}.Mask`].dark).toBeGreaterThan(stats[`${own}.Cu`].dark);
        await expectDrills(project, pkg, ZOO_FRAME);
      });
    }
  }

  it('mirrors a bottom-side part in X and puts it on the bottom layers', async () => {
    // Part at board (20, 20). Pad 1 is at footprint (-3, -2).
    //   top,    rot 0:  board (17, 18)            -> fab (12, 15)
    //   bottom, rot 0:  mirrored to (+3, -2), board (23, 18) -> fab (18, 15)
    //   bottom, rot 90: (+3, -2) turned CCW on screen is (-2, -3), board (18, 17) -> fab (13, 16);
    //                   without the mirror it would be (-2, +3), board (18, 23) -> fab (13, 10)
    const cases: { side: Side; rot: number; at: [number, number]; not: [number, number] }[] = [
      { side: 'top', rot: 0, at: [12, 15], not: [18, 15] },
      { side: 'bottom', rot: 0, at: [18, 15], not: [12, 15] },
      { side: 'bottom', rot: 90, at: [13, 16], not: [13, 10] },
    ];
    for (const c of cases) {
      const pkg = generateFab(zooBoard(c.rot, c.side));
      const own = c.side === 'top' ? ['.gtl', '.gts', '.gtp'] : ['.gbl', '.gbs', '.gbp'];
      const other = c.side === 'top' ? ['.gbl', '.gbs', '.gbp'] : ['.gtl', '.gts', '.gtp'];
      for (const ext of own) {
        const plot = await cleanPlot(pkg, ext);
        expect(covered(plot, ...c.at), `${c.side} ${c.rot} ${ext}`).toBe(true);
        expect(covered(plot, ...c.not), `${c.side} ${c.rot} ${ext} mirror image`).toBe(false);
      }
      for (const ext of other) expect(covered(await cleanPlot(pkg, ext), ...c.at), `${c.side} ${c.rot} ${ext}`).toBe(false);
    }
    // The through-hole pad (5) is on every copper layer and open in both masks.
    const pkg = generateFab(zooBoard(0, 'bottom'));
    for (const ext of ['.gtl', '.gbl', '.gts', '.gbs']) expect(covered(await cleanPlot(pkg, ext), 15, 11.5), ext).toBe(true);
    for (const ext of ['.gtp', '.gbp']) expect(covered(await cleanPlot(pkg, ext), 15, 11.5), ext).toBe(false);
    // Pad 6 has noPaste; the unplated hole has neither copper nor paste.
    const pad6 = toFab(ZOO_FRAME, 20 - 3, 20 + 1.6);
    expect(covered(await cleanPlot(pkg, '.gbl'), ...pad6)).toBe(true);
    expect(covered(await cleanPlot(pkg, '.gbp'), ...pad6)).toBe(false);
    const hole = toFab(ZOO_FRAME, 20 - 3, 20 + 3.5);
    for (const ext of ['.gtl', '.gbl', '.gtp', '.gbp']) expect(covered(await cleanPlot(pkg, ext), ...hole), ext).toBe(false);
    for (const ext of ['.gts', '.gbs']) {
      const plot = await cleanPlot(pkg, ext);
      expect(flashes(plot).some((h) => Math.abs(h.x - hole[0]) < 1e-6 && Math.abs(h.y - hole[1]) < 1e-6 && Math.abs(h.d - 1.2) < 1e-6), ext).toBe(true);
    }
  });

  for (const side of ['top', 'bottom'] as Side[]) {
    for (const rot of [0, 45, 90, 222.5]) {
      it(`draws the silkscreen of a ${side}-side part rotated ${rot} degrees`, async () => {
        const project = zooBoard(rot, side);
        const pkg = generateFab(project);
        const c = project.board.components[0];
        const own = await cleanPlot(pkg, side === 'top' ? '.gto' : '.gbo');
        const other = await cleanPlot(pkg, side === 'top' ? '.gbo' : '.gto');
        expect(other.empty).toBe(true);
        /** Is the silk dark at this footprint-local point? */
        const ink = (lx: number, ly: number): boolean => {
          const p = fpToWorld(c, lx, ly);
          return covered(own, ...toFab(ZOO_FRAME, p.x, p.y));
        };
        const D = Math.SQRT1_2;
        // Line.
        expect(ink(0, -3.5)).toBe(true);
        expect(ink(-4.5, -3.5)).toBe(true);
        expect(ink(0, -3.2)).toBe(false);
        // Circle outline: on the ring all the way round, hollow inside.
        for (let a = 0; a < 360; a += 30) expect(ink(-3 + 0.8 * Math.cos(a), 3.5 + 0.8 * Math.sin(a))).toBe(true);
        expect(ink(-3, 3.5)).toBe(false);
        expect(ink(-3 + 0.6, 3.5)).toBe(false);
        // Filled circle: radius plus half the pen.
        expect(ink(-0.5, 3.8)).toBe(true);
        expect(ink(-0.5 + 0.33, 3.8)).toBe(true);
        expect(ink(-0.5 + 0.4, 3.8)).toBe(false);
        // Arc from 0 to 90 degrees, counter-clockwise on screen: from +X to "up" (-Y).
        expect(ink(1.2 + 0.9, 4.2)).toBe(true);
        expect(ink(1.2, 4.2 - 0.9)).toBe(true);
        expect(ink(1.2 + 0.9 * D, 4.2 - 0.9 * D)).toBe(true);
        // The other three quadrants stay empty (a reversed arc would fill them instead).
        expect(ink(1.2 - 0.9 * D, 4.2 - 0.9 * D)).toBe(false);
        expect(ink(1.2 - 0.9 * D, 4.2 + 0.9 * D)).toBe(false);
        expect(ink(1.2 + 0.9 * D, 4.2 + 0.9 * D)).toBe(false);
        // Filled polygon and outlined polygon (closed).
        expect(ink(-5, -0.6)).toBe(true);
        expect(ink(-5, 1.53)).toBe(false);
        expect(ink(-5, 1)).toBe(true);
        expect(ink(-5.25, 1.8)).toBe(true);
        expect(ink(-4.75, 1.8)).toBe(true);
        // Fab and courtyard graphics are not printed.
        expect(ink(0, 5.6)).toBe(false);
        expect(ink(3, 5.6)).toBe(false);
        expect(ink(6.5 * Math.cos(3.5), 6.5 * Math.sin(3.5))).toBe(false);
        expect(ink(0, 6.3)).toBe(false);
        // Text: %R is the reference, %V the value (turned 90 degrees), placed with fpToWorld / fpRot.
        for (const [text, g] of [['LP3', ZOO.graphics[6]], ['LP3v', ZOO.graphics[7]]] as const) {
          if (g.kind !== 'text') throw new Error('expected a text graphic');
          const p = fpToWorld(c, g.x, g.y);
          const opts = { size: g.size, rot: fpRot(c, g.rot ?? 0) };
          const right = midpoints(textStrokes(text, p.x, p.y, { ...opts, mirror: side === 'bottom' }));
          const wrong = midpoints(textStrokes(text, p.x, p.y, { ...opts, mirror: side !== 'bottom' }));
          const hit = (pts: [number, number][]) => pts.filter(([x, y]) => covered(own, ...toFab(ZOO_FRAME, x, y))).length;
          expect(hit(right), `${text} strokes`).toBe(right.length);
          // Bottom-side text is mirrored (and top-side text is not): the other reading does not fit.
          expect(hit(wrong), `${text} mirrored the wrong way`).toBeLessThan(wrong.length * 0.6);
          // The pen is 15% of the text size.
          expect(strokeSegments(own).some((s) => Math.abs(s.width - g.size * 0.15) < 1e-6)).toBe(true);
        }
      });
    }
  }

  it('plots board graphics on their silkscreen layer, mirroring text on the bottom', async () => {
    const project = bare('graphics', rectOutline(5, 7, 30, 26), (d) => {
      d.board.graphics.push(
        { id: 'g1', kind: 'line', layer: 'F.SilkS', x1: 8, y1: 10, x2: 20, y2: 10, width: 0.2 },
        { id: 'g2', kind: 'circle', layer: 'F.SilkS', cx: 28, cy: 14, r: 2, width: 0.15 },
        { id: 'g3', kind: 'text', layer: 'F.SilkS', x: 20, y: 20, text: 'REV A1', size: 1.5 },
        { id: 'g4', kind: 'text', layer: 'B.SilkS', x: 20, y: 26, text: 'BACK 2', size: 1.2, rot: 30 },
        { id: 'g5', kind: 'line', layer: 'B.SilkS', x1: 8, y1: 30, x2: 20, y2: 31, width: 0.2 },
      );
    });
    const pkg = generateFab(project);
    await expectAllClean(pkg);
    const front = await cleanPlot(pkg, '.gto');
    const back = await cleanPlot(pkg, '.gbo');
    const at = (plot: Plot, bx: number, by: number) => covered(plot, ...toFab(ZOO_FRAME, bx, by));
    expect(at(front, 14, 10)).toBe(true);
    expect(at(back, 14, 10)).toBe(false);
    expect(at(back, 14, 30.5)).toBe(true);
    expect(at(front, 14, 30.5)).toBe(false);
    for (let a = 0; a < 6.2; a += 0.4) expect(at(front, 28 + 2 * Math.cos(a), 14 + 2 * Math.sin(a))).toBe(true);
    expect(at(front, 28, 14)).toBe(false);
    const frontText = midpoints(textStrokes('REV A1', 20, 20, { size: 1.5 }));
    expect(frontText.every(([x, y]) => at(front, x, y))).toBe(true);
    expect(frontText.some(([x, y]) => at(back, x, y))).toBe(false);
    const backText = midpoints(textStrokes('BACK 2', 20, 26, { size: 1.2, rot: 30, mirror: true }));
    expect(backText.every(([x, y]) => at(back, x, y))).toBe(true);
    const unmirrored = midpoints(textStrokes('BACK 2', 20, 26, { size: 1.2, rot: 30 }));
    expect(unmirrored.filter(([x, y]) => at(back, x, y)).length).toBeLessThan(unmirrored.length * 0.6);
  });
});

// ---------------------------------------------------------------- outlines

describe('outlines', () => {
  /** Check every edge of every path: lines by their midpoint, arcs by their apex and (for short arcs) the far side. */
  function expectEdges(plot: Plot, paths: OutlinePath[], f: Frame): { arcs: number; lines: number } {
    let arcs = 0;
    let lines = 0;
    for (const path of paths) {
      const n = path.pts.length;
      for (let i = 0; i < n; i++) {
        const a = path.pts[i];
        const b = path.pts[(i + 1) % n];
        const bulge = a.bulge ?? 0;
        expect(covered(plot, ...toFab(f, a.x, a.y)), 'vertex').toBe(true);
        if (!bulge) {
          lines++;
          expect(covered(plot, ...toFab(f, (a.x + b.x) / 2, (a.y + b.y) / 2)), 'line midpoint').toBe(true);
          continue;
        }
        arcs++;
        const arc = arcFromBulge(a.x, a.y, b.x, b.y, bulge);
        const mid = arc.a0 + arc.sweep / 2;
        const apex: [number, number] = [arc.cx + arc.r * Math.cos(mid), arc.cy + arc.r * Math.sin(mid)];
        expect(covered(plot, ...toFab(f, ...apex)), `apex of arc ${i}`).toBe(true);
        // A few more points along the arc.
        for (const t of [0.1, 0.3, 0.7, 0.9]) {
          const ang = arc.a0 + arc.sweep * t;
          expect(covered(plot, ...toFab(f, arc.cx + arc.r * Math.cos(ang), arc.cy + arc.r * Math.sin(ang))), `arc ${i} at ${t}`).toBe(true);
        }
        // An arc drawn the wrong way round would pass through the point opposite the apex.
        if (Math.abs(arc.sweep) < Math.PI - 0.01) {
          expect(covered(plot, ...toFab(f, 2 * arc.cx - apex[0], 2 * arc.cy - apex[1])), `far side of arc ${i}`).toBe(false);
        }
        // The chord midpoint is off the curve (unless the path's other edge is that very chord).
        const chordIsEdge = n === 2 && !(b.bulge ?? 0);
        if (!chordIsEdge && arc.r - Math.hypot((a.x + b.x) / 2 - arc.cx, (a.y + b.y) / 2 - arc.cy) > 0.1) {
          expect(covered(plot, ...toFab(f, (a.x + b.x) / 2, (a.y + b.y) / 2)), `chord of arc ${i}`).toBe(false);
        }
      }
    }
    return { arcs, lines };
  }

  it('draws a circular outline as two true arcs', async () => {
    const project = bare('round', circleOutline(25, 20, 10));
    const pkg = generateFab(project);
    await expectAllClean(pkg);
    // Bounding box 15..35 x 10..30, so the centre is at fab (10, 10).
    const f: Frame = { minX: 15, maxY: 30, w: 20, h: 20 };
    const frame = fabFrame(project);
    expect([frame.box.x1, frame.box.y1, frame.box.x2, frame.box.y2]).toEqual([15, 10, 35, 30]);
    const plot = await cleanPlot(pkg, '.gm1');
    expectBox(plot.box, [-0.05, -0.05, 20.05, 20.05], 'Edge.Cuts');
    const segs = strokeSegments(plot);
    expect(segs).toHaveLength(2);
    for (const s of segs) {
      expect(s.type).toBe('arc');
      expect(s.radius).toBeCloseTo(10, 5);
      expect(s.sweep).toBeCloseTo(Math.PI, 5);
      expect(s.center![0]).toBeCloseTo(10, 5);
      expect(s.center![1]).toBeCloseTo(10, 5);
    }
    // Both halves turn the same way, so together they make the whole circle.
    expect(segs[0].dir).toBe(segs[1].dir);
    for (let a = 0; a < 360; a += 10) {
      const r = (a * Math.PI) / 180;
      expect(covered(plot, 10 + 10 * Math.cos(r), 10 + 10 * Math.sin(r)), `at ${a} degrees`).toBe(true);
      expect(covered(plot, 10 + 9.8 * Math.cos(r), 10 + 9.8 * Math.sin(r))).toBe(false);
    }
    expect(covered(plot, 10, 10)).toBe(false);
    expect(covered(plot, 0.5, 0.5)).toBe(false);
    expect(file(pkg, '.gm1').content).toMatch(/G0[23]\*\nX\d+Y\d+I-?\d+J-?\d+D01\*/);
    expectEdges(plot, [project.board.outline], f);
  });

  it('draws a rounded rectangle with rounded, circular and D-shaped cutouts', async () => {
    const dShape: OutlinePath = { pts: [{ x: 14, y: 26, bulge: 1 }, { x: 14, y: 30 }] };
    const project = bare('cutouts', rectOutline(10, 20, 40, 30, 3), (d) => {
      d.board.cutouts.push(rectOutline(20, 30, 8, 6, 1), circleOutline(40, 35, 2.5), dShape, { pts: [{ x: 30, y: 45 }, { x: 34, y: 45 }] });
    });
    const pkg = generateFab(project);
    await expectAllClean(pkg);
    const f: Frame = { minX: 10, maxY: 50, w: 40, h: 30 };
    const plot = await cleanPlot(pkg, '.gm1');
    expectBox(plot.box, [-0.05, -0.05, 40.05, 30.05], 'Edge.Cuts');
    const count = expectEdges(plot, [project.board.outline, ...project.board.cutouts.slice(0, 3)], f);
    expect(count).toEqual({ arcs: 4 + 4 + 2 + 1, lines: 4 + 4 + 1 });
    const segs = strokeSegments(plot);
    expect(segs.filter((s) => s.type === 'arc')).toHaveLength(11);
    expect(segs.filter((s) => s.type === 'line')).toHaveLength(9);
    // Four closed paths, each started with one move.
    expect((file(pkg, '.gm1').content.match(/D02\*/g) ?? []).length).toBe(4);
    const radii = segs.filter((s) => s.type === 'arc').map((s) => s.radius!.toFixed(3)).sort();
    expect(radii).toEqual(['1.000', '1.000', '1.000', '1.000', '2.000', '2.500', '2.500', '3.000', '3.000', '3.000', '3.000']);
    // The two-point cutout with no arc encloses nothing: left out, with a warning.
    expect(pkg.warnings.some((w) => /Cutout 4/.test(w))).toBe(true);
    expect(covered(plot, ...toFab(f, 32, 45))).toBe(false);
  });

  it('follows arcs that bulge either way', async () => {
    // Clockwise rectangle 40 x 30 whose top edge has a 10 mm wide semicircle:
    // positive bulge bends left of travel (a bump above the edge), negative bends right (a notch).
    for (const bulge of [1, -1, 0.4, -0.4]) {
      const outline: OutlinePath = { pts: [{ x: 0, y: 0 }, { x: 15, y: 0, bulge }, { x: 25, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }] };
      const project = bare(`bulge ${bulge}`, outline);
      const pkg = generateFab(project);
      await expectAllClean(pkg);
      const arc = arcFromBulge(15, 0, 25, 0, bulge);
      const apexY = arc.cy + arc.r * Math.sin(arc.a0 + arc.sweep / 2);
      // The sagitta is bulge * chord / 2. The bump sticks out above y = 0 and moves the frame; the notch does not.
      expect(apexY).toBeCloseTo(-5 * bulge, 6);
      const top = Math.min(0, apexY);
      const f: Frame = { minX: 0, maxY: 30, w: 40, h: 30 - top };
      const frame = fabFrame(project);
      expect(frame.box.y1).toBeCloseTo(top, 6);
      expect(frame.height).toBeCloseTo(30 - top, 6);
      const plot = await cleanPlot(pkg, '.gm1');
      expectBox(plot.box, [-0.05, -0.05, 40.05, 30 - top + 0.05], `bulge ${bulge}`);
      expectEdges(plot, [outline], f);
      expect(covered(plot, 20, 30 - apexY)).toBe(true);
      const a = strokeSegments(plot).filter((s) => s.type === 'arc');
      expect(a).toHaveLength(1);
      expect(a[0].radius).toBeCloseTo(arc.r, 5);
      // Travelling right along the top edge, a bump is a clockwise arc and a notch a counter-clockwise one.
      expect(a[0].dir).toBe(bulge > 0 ? 'cw' : 'ccw');
    }
  });

  it('warns when there is no outline and still produces consistent files', async () => {
    const project = bare('no outline', { pts: [] }, (d) => {
      d.footprints.Zoo = ZOO;
      d.board.components.push(comp('F7', 'Zoo', 20, 20));
    });
    const pkg = generateFab(project);
    expect(pkg.warnings.some((w) => /no closed outline/i.test(w))).toBe(true);
    await expectAllClean(pkg);
    expect((await cleanPlot(pkg, '.gm1')).empty).toBe(true);
    // The frame falls back to the extent of what is on the board, so nothing goes negative.
    const frame = fabFrame(project);
    expect(frame.fromOutline).toBe(false);
    const f: Frame = { minX: frame.box.x1, maxY: frame.box.y2, w: frame.width, h: frame.height };
    await expectBoardImages(project, pkg, f, 0.1);
    await expectDrills(project, pkg, f);
    const top = await cleanPlot(pkg, '.gtl');
    expect(top.box[0]).toBeGreaterThanOrEqual(0);
    expect(top.box[1]).toBeGreaterThanOrEqual(0);
  });
});

// ------------------------------------------------------- layers and zones

describe('copper layers and zones', () => {
  it('writes inner layers for a 4-layer board', async () => {
    const project = bare('four', rectOutline(5, 7, 30, 26), (d) => {
      d.footprints.Zoo = ZOO;
      d.board.copperLayers = 4;
      d.board.components.push(comp('F7', 'Zoo', 20, 20, 15), comp('F8', 'Zoo', 12, 12, 0, 'bottom'));
      d.board.vias.push({ id: 'v1', net: 'A', x: 28, y: 12, dia: 0.8, drill: 0.4 }, { id: 'v2', net: 'A', x: 30, y: 28, dia: 0.6, drill: 0.3 });
      d.board.tracks.push(
        { id: 't1', net: 'A', layer: 'F.Cu', width: 0.25, x1: 28, y1: 12, x2: 30, y2: 14 },
        { id: 't2', net: 'A', layer: 'In1.Cu', width: 0.4, x1: 28, y1: 12, x2: 30, y2: 28 },
        { id: 't3', net: 'A', layer: 'In2.Cu', width: 0.2, x1: 8, y1: 30, x2: 30, y2: 28 },
        { id: 't4', net: 'A', layer: 'B.Cu', width: 0.3, x1: 30, y1: 28, x2: 32, y2: 30 },
      );
    });
    const pkg = generateFab(project);
    expect(gerberFiles(pkg).map((f) => f.name)).toEqual([
      'four-F_Cu.gtl', 'four-In1_Cu.g2', 'four-In2_Cu.g3', 'four-B_Cu.gbl', 'four-F_Mask.gts', 'four-B_Mask.gbs',
      'four-F_Paste.gtp', 'four-B_Paste.gbp', 'four-F_SilkS.gto', 'four-B_SilkS.gbo', 'four-Edge_Cuts.gm1',
    ]);
    expect(file(pkg, '.gtl').content).toContain('%TF.FileFunction,Copper,L1,Top*%');
    expect(file(pkg, '.g2').content).toContain('%TF.FileFunction,Copper,L2,Inr*%');
    expect(file(pkg, '.g3').content).toContain('%TF.FileFunction,Copper,L3,Inr*%');
    expect(file(pkg, '.gbl').content).toContain('%TF.FileFunction,Copper,L4,Bot*%');
    expect(file(pkg, '-PTH.drl').content).toContain('TF.FileFunction,Plated,1,4,PTH');
    expect(file(pkg, '-NPTH.drl').content).toContain('TF.FileFunction,NonPlated,1,4,NPTH');
    await expectAllClean(pkg);
    const stats = await expectBoardImages(project, pkg, ZOO_FRAME, 0.05);
    for (const layer of ['In1.Cu', 'In2.Cu']) expect(stats[layer].dark).toBeGreaterThan(1000);
    await expectDrills(project, pkg, ZOO_FRAME);
    for (const ext of ['.gtl', '.g2', '.g3', '.gbl']) {
      const plot = await cleanPlot(pkg, ext);
      // Both vias and both through-hole pads on every copper layer.
      for (const v of project.board.vias) expect(covered(plot, ...toFab(ZOO_FRAME, v.x, v.y)), `via on ${ext}`).toBe(true);
      expect(flashes(plot).filter((h) => Math.abs(h.d - 0.8) < 1e-6 || Math.abs(h.d - 0.6) < 1e-6)).toHaveLength(2);
      // Each layer has exactly its own track.
      expect(strokeSegments(plot)).toHaveLength(1);
    }
    expect(strokeSegments(await cleanPlot(pkg, '.g2'))[0].width).toBeCloseTo(0.4);
    expect(strokeSegments(await cleanPlot(pkg, '.g3'))[0].width).toBeCloseTo(0.2);
    // SMD pads stay off the inner layers.
    const smd = fpToWorld(project.board.components[0], -3, -2);
    expect(covered(await cleanPlot(pkg, '.gtl'), ...toFab(ZOO_FRAME, smd.x, smd.y))).toBe(true);
    expect(covered(await cleanPlot(pkg, '.g2'), ...toFab(ZOO_FRAME, smd.x, smd.y))).toBe(false);
  });

  it('ignores inner-layer copper on a 2-layer board and says so', async () => {
    const project = bare('two', rectOutline(0, 0, 20, 20), (d) => {
      d.board.tracks.push(
        { id: 't1', net: 'A', layer: 'F.Cu', width: 0.25, x1: 2, y1: 2, x2: 8, y2: 2 },
        { id: 't2', net: 'A', layer: 'In1.Cu', width: 0.25, x1: 2, y1: 4, x2: 8, y2: 4 },
      );
    });
    const pkg = generateFab(project);
    expect(gerberFiles(pkg)).toHaveLength(9);
    expect(hasFile(pkg, '.g2')).toBe(false);
    expect(pkg.warnings.some((w) => /inner layers/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^B\.Cu is empty/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^F\.Cu is empty/.test(w))).toBe(false);
  });

  const rect = (x1: number, y1: number, x2: number, y2: number): number[] => [x1, y1, x2, y1, x2, y2, x1, y2];

  it('plots filled zones as regions and cuts their holes', async () => {
    // A pour with a rectangular hole and a five-sided hole; inside the first
    // hole sits an island (another zone) that has a hole of its own.
    const big = [rect(7, 9, 33, 31), rect(12, 13, 22, 23), [25, 14, 30, 14, 31, 18, 27.5, 21, 24, 18]];
    const island = [rect(14, 15, 20, 21), rect(16, 17, 18, 19)];
    const make = (order: 'big first' | 'island first') => bare(`zones ${order}`, rectOutline(5, 7, 30, 26), (d) => {
      const zBig = { id: 'z1', net: 'GND', layer: 'F.Cu' as const, pts: big[0], filled: [big] };
      // Wound the other way round on purpose: orientation must not matter.
      const zIsland = { id: 'z2', net: 'VCC', layer: 'F.Cu' as const, pts: island[0], filled: [island.map(reversePoly)] };
      d.board.zones.push(...(order === 'big first' ? [zBig, zIsland] : [zIsland, zBig]));
      d.board.zones.push({ id: 'z3', net: 'GND', layer: 'B.Cu', pts: rect(7, 9, 33, 31), filled: [[rect(7, 9, 33, 31)]] });
      // A track and a via inside the holes are drawn after the holes are cut.
      d.board.tracks.push({ id: 't1', net: 'SIG', layer: 'F.Cu', width: 0.3, x1: 26, y1: 16, x2: 29, y2: 17 });
      d.board.vias.push({ id: 'v1', net: 'SIG', x: 17, y: 18, dia: 0.8, drill: 0.4 });
    });
    for (const order of ['big first', 'island first'] as const) {
      const project = make(order);
      const pkg = generateFab(project);
      await expectAllClean(pkg);
      const text = file(pkg, '.gtl').content;
      expect((text.match(/G36\*/g) ?? []).length).toBe(5);
      expect((text.match(/G37\*/g) ?? []).length).toBe(5);
      expect(text).toContain('%LPC*%');
      // Dark polarity is restored before the tracks and pads.
      expect(text.lastIndexOf('%LPD*%')).toBeGreaterThan(text.lastIndexOf('%LPC*%'));
      expect(text.lastIndexOf('%LPD*%')).toBeLessThan(text.indexOf('D03*'));
      const plot = await cleanPlot(pkg, '.gtl');
      expect(plot.objects.filter((o) => o.type === 'fill')).toHaveLength(5);
      const at = (bx: number, by: number) => covered(plot, ...toFab(ZOO_FRAME, bx, by));
      expect(at(9, 11), `${order}: pour`).toBe(true);
      expect(at(13, 14), `${order}: inside the first hole`).toBe(false);
      expect(at(15, 16), `${order}: island`).toBe(true);
      expect(at(16.5, 17.3), `${order}: hole in the island`).toBe(false);
      expect(at(17, 18), `${order}: via in the island's hole`).toBe(true);
      expect(at(27.5, 19.5), `${order}: five-sided hole`).toBe(false);
      expect(at(27.5, 16.5), `${order}: track through the hole`).toBe(true);
      expect(at(6, 8), `${order}: outside the pour`).toBe(false);
      const stats = await expectBoardImages(project, pkg, ZOO_FRAME, 0.1);
      expect(stats['F.Cu'].dark).toBeGreaterThan(30000);
      expect(stats['F.Cu'].clear).toBeGreaterThan(20000);
      expectBox(plot.box, [2, 2, 28, 24], 'F.Cu pour');
      // The plain pour on the back is one region.
      const back = await cleanPlot(pkg, '.gbl');
      expect(back.objects.filter((o) => o.type === 'fill')).toHaveLength(1);
      expect(pkg.warnings.filter((w) => /copper zone/i.test(w))).toEqual([]);
    }
  });

  it('warns about a zone that has not been filled', () => {
    const project = bare('unfilled', rectOutline(0, 0, 20, 20), (d) => {
      d.board.zones.push({ id: 'z1', net: 'GND', layer: 'F.Cu', pts: rect(1, 1, 19, 19) });
    });
    const pkg = generateFab(project);
    expect(pkg.warnings.some((w) => /zone on F\.Cu \(net GND\) has not been filled/i.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^F\.Cu is empty/.test(w))).toBe(true);
  });
});

// ------------------------------------------------------------ BOM and CPL

describe('BOM and CPL', () => {
  const tht: FootprintDef = { id: 'THT', name: 'THT_2pin', smd: false, pads: [
    { number: '1', type: 'thru', shape: 'circle', x: -1.27, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
    { number: '2', type: 'thru', shape: 'circle', x: 1.27, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
  ], graphics: [] };
  const lcsc = { supplier: 'LCSC', sku: 'C25804', mpn: '0603WAF1002T5E', manufacturer: 'UNI-ROYAL(Uniroyal Elec)' };
  const project = bare('bom', rectOutline(10, 20, 60, 40), (d) => {
    d.footprints.THT = tht;
    d.board.components.push(
      comp('R10', 'R_0603', 20, 30, 0, 'top', { value: '10k', part: lcsc }),
      comp('R2', 'R_0603', 24, 30, 90, 'top', { value: '10k', part: { supplier: 'lcsc', sku: 'C25804' } }),
      comp('R1', 'R_0603', 28, 30, 45, 'bottom', { value: '10k', part: lcsc }),
      comp('R3', 'R_0603', 32, 30, 0, 'top', { value: '10k' }),
      comp('R4', 'R_0805', 36, 30, 0, 'top', { value: '10k', part: lcsc }),
      comp('R5', 'R_0603', 40, 30, 0, 'top', { value: '10k', part: lcsc, dnp: true }),
      comp('C1', 'C_0603', 20, 40, 180, 'top', { value: '100n, 50V "X7R"', part: { supplier: 'Digi-Key', sku: '399-1096-1-ND', mpn: 'C0603C104K5RACTU', manufacturer: 'KEMET' } }),
      comp('C2', 'C_0603', 24, 40, 270, 'bottom', { value: '100n, 50V "X7R"', part: { supplier: 'Digi-Key', sku: '399-1096-1-ND' } }),
      comp('J1', 'THT', 30, 50, 0, 'top', { value: 'Conn', part: { sku: 'C124378' } }),
      comp('U1', 'SOIC-8', 50, 40, 330, 'bottom', { value: ' NE555\nSMD', part: { supplier: 'Mouser', sku: 'C123' } }),
      comp('X1', 'Nope', 60, 50, 0, 'top', { value: 'mystery' }),
    );
  });

  it('groups by value, footprint and SKU, sorts naturally and leaves DNP parts out', () => {
    const rows = generateBom(project);
    expect(rows.map((r) => [r.designators.join(','), r.qty])).toEqual([
      ['C1,C2', 2], ['J1', 1], ['R1,R2,R10', 3], ['R3', 1], ['R4', 1], ['U1', 1], ['X1', 1],
    ]);
    const r = rows.find((x) => x.designators[0] === 'R1')!;
    expect(r).toEqual({
      comment: '10k', designators: ['R1', 'R2', 'R10'], footprint: 'R_0603_1608Metric', sku: 'C25804',
      mpn: '0603WAF1002T5E', manufacturer: 'UNI-ROYAL(Uniroyal Elec)', qty: 3, supplier: 'LCSC',
    });
    // Same value and footprint but no SKU, or another footprint, is a different line.
    expect(rows.find((x) => x.designators[0] === 'R3')).toMatchObject({ sku: '', mpn: '', footprint: 'R_0603_1608Metric' });
    expect(rows.find((x) => x.designators[0] === 'R4')).toMatchObject({ sku: 'C25804', footprint: 'R_0805_2012Metric' });
    expect(rows.some((x) => x.designators.includes('R5'))).toBe(false);
    // Through-hole parts are in the BOM; a part whose footprint is unknown keeps its footprint id.
    expect(rows.find((x) => x.designators[0] === 'J1')).toMatchObject({ footprint: 'THT_2pin', sku: 'C124378', supplier: '' });
    expect(rows.find((x) => x.designators[0] === 'X1')).toMatchObject({ footprint: 'Nope' });
    // Details missing on one part of a group come from another.
    expect(rows.find((x) => x.designators[0] === 'C1')).toMatchObject({ mpn: 'C0603C104K5RACTU', manufacturer: 'KEMET', supplier: 'Digi-Key' });
  });

  it('writes the BOM as properly quoted CSV in JLCPCB column order', () => {
    const csv = bomCsv(generateBom(project));
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('Comment,Designator,Footprint,LCSC Part #,MPN,Manufacturer,Qty,Supplier,Supplier Part #');
    expect(csv.endsWith('\r\n')).toBe(true);
    // Raw text: comma, quote and line break all force quoting, quotes are doubled.
    expect(csv).toContain('"100n, 50V ""X7R""","C1,C2",C_0603_1608Metric,,C0603C104K5RACTU,KEMET,2,Digi-Key,399-1096-1-ND\r\n');
    expect(csv).toContain('10k,"R1,R2,R10",R_0603_1608Metric,C25804,0603WAF1002T5E,UNI-ROYAL(Uniroyal Elec),3,LCSC,C25804\r\n');
    expect(csv).toContain('" NE555\nSMD",U1,SOIC-8,,,,1,Mouser,C123\r\n');
    // Read back with a CSV parser: every field survives.
    const table = parseCsv(csv);
    expect(table).toHaveLength(8);
    expect(table.every((row) => row.length === 9)).toBe(true);
    const byRef = (ref: string) => table.find((row) => row[1].split(',').includes(ref))!;
    expect(byRef('C1')[0]).toBe('100n, 50V "X7R"');
    expect(byRef('C1')[1]).toBe('C1,C2');
    expect(byRef('U1')[0]).toBe(' NE555\nSMD');
    // The LCSC column only ever holds LCSC numbers.
    expect(byRef('R10')[3]).toBe('C25804');
    expect(byRef('C1')[3]).toBe(''); // Digi-Key SKU
    expect(byRef('U1')[3]).toBe(''); // Mouser SKU that merely looks like an LCSC number
    expect(byRef('J1')[3]).toBe('C124378'); // no supplier named, LCSC-style number
    expect(byRef('R3')[3]).toBe('');
    // Other suppliers keep their SKU in the last two columns.
    expect(byRef('C1').slice(7)).toEqual(['Digi-Key', '399-1096-1-ND']);
  });

  it('lists SMD parts in the CPL in the fabrication frame', () => {
    const rows = generateCpl(project);
    // No through-hole (J1), DNP (R5) or footprint-less (X1) parts.
    expect(rows.map((r) => r.designator)).toEqual(['C1', 'C2', 'R1', 'R2', 'R3', 'R4', 'R10', 'U1']);
    // Outline is 10..70 x 20..60: X = x - 10, Y = 60 - y. Not mirrored for the bottom.
    expect(rows.find((r) => r.designator === 'R10')).toEqual({ designator: 'R10', value: '10k', footprint: 'R_0603_1608Metric', x: 10, y: 30, rotation: 0, layer: 'top' });
    expect(rows.find((r) => r.designator === 'R2')).toMatchObject({ x: 14, y: 30, rotation: 90, layer: 'top' });
    expect(rows.find((r) => r.designator === 'C1')).toMatchObject({ x: 10, y: 20, rotation: 180, layer: 'top' });
    // Bottom side: same position, rotation as seen from the bottom = (360 - rot) mod 360.
    expect(rows.find((r) => r.designator === 'R1')).toMatchObject({ x: 18, y: 30, rotation: 315, layer: 'bottom' });
    expect(rows.find((r) => r.designator === 'C2')).toMatchObject({ x: 14, y: 20, rotation: 90, layer: 'bottom' });
    // A SOIC is also a quarter-turn from the way JLCPCB's library draws it: 30 - 90 = 300.
    expect(rows.find((r) => r.designator === 'U1')).toMatchObject({ x: 40, y: 20, rotation: 300, layer: 'bottom' });
  });

  it('keeps the CPL origin on the component origin for any rotation and normalises angles', () => {
    const p = bare('cpl', rectOutline(-5, -5, 30, 30), (d) => {
      d.board.components.push(
        comp('R1', 'R_0603', 0, 0, 405),
        comp('R2', 'R_0603', 12.34567, 7.00004, -90),
        comp('R3', 'R_0603', 3, 4, 0, 'bottom'),
        comp('R4', 'R_0603', 3, 8, 360, 'bottom'),
        comp('R5', 'R_0603', 3, 12, -90, 'bottom'),
        comp('R6', 'R_0603', 3, 16, 22.5, 'bottom'),
      );
    });
    const rows = generateCpl(p);
    expect(rows.map((r) => [r.designator, r.x, r.y, r.rotation, r.layer])).toEqual([
      ['R1', 5, 25, 45, 'top'],
      ['R2', 17.3457, 18, 270, 'top'],
      ['R3', 8, 21, 0, 'bottom'],
      ['R4', 8, 17, 0, 'bottom'],
      ['R5', 8, 13, 90, 'bottom'],
      ['R6', 8, 9, 337.5, 'bottom'],
    ]);
    // The CPL position is where the Gerber has the part: midway between an 0603's two pads.
    for (const c of p.board.components) {
      const pads = placedPads(c, findFootprint(p, c.footprintId));
      const row = rows.find((r) => r.designator === c.ref)!;
      expect(row.x).toBeCloseTo((pads[0].x + pads[1].x) / 2 + 5, 3);
      expect(row.y).toBeCloseTo(25 - (pads[0].y + pads[1].y) / 2, 3);
    }
  });

  it('writes the CPL as CSV in JLCPCB column order', () => {
    const csv = cplCsv(generateCpl(project));
    const table = parseCsv(csv);
    expect(table[0]).toEqual(['Designator', 'Val', 'Package', 'Mid X', 'Mid Y', 'Rotation', 'Layer']);
    expect(table).toHaveLength(9);
    expect(table.every((row) => row.length === 7)).toBe(true);
    expect(csv).toContain('R10,10k,R_0603_1608Metric,10.0000,30.0000,0,Top\r\n');
    expect(csv).toContain('R1,10k,R_0603_1608Metric,18.0000,30.0000,315,Bottom\r\n');
    expect(csv).toContain('C1,"100n, 50V ""X7R""",C_0603_1608Metric,10.0000,20.0000,180,Top\r\n');
    expect(table.find((row) => row[0] === 'U1')).toEqual(['U1', ' NE555\nSMD', 'SOIC-8', '40.0000', '20.0000', '300', 'Bottom']);
  });

  it('puts both files in the package and flags what the user should know', async () => {
    const pkg = generateFab(project);
    expect(file(pkg, '-BOM.csv').content).toBe(bomCsv(generateBom(project)));
    expect(file(pkg, '-CPL.csv').content).toBe(cplCsv(generateCpl(project)));
    // X1's footprint does not exist.
    expect(pkg.warnings.some((w) => w.startsWith('X1: footprint "Nope" has no definition'))).toBe(true);
    // Some BOM lines cannot be ordered from LCSC.
    expect(pkg.warnings.some((w) => /4 of 7 BOM line\(s\) have no LCSC part number/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /NPTH\.drl was not written/.test(w))).toBe(true);
    // DNP parts still get their copper, mask and holes; only assembly files skip them.
    const top = await cleanPlot(pkg, '.gtl');
    const r5 = project.board.components.find((c) => c.ref === 'R5')!;
    for (const pp of placedPads(r5, findFootprint(project, r5.footprintId))) expect(covered(top, pp.x - 10, 60 - pp.y)).toBe(true);
    await expectAllClean(pkg);
    await expectDrills(project, pkg, { minX: 10, maxY: 60, w: 60, h: 40 });
  });
});

// ---------------------------------------------------------------- warnings

describe('warnings and edge cases', () => {
  it('leaves out empty drill files and reports empty copper', () => {
    const pkg = generateFab(bare('empty', rectOutline(0, 0, 10, 10)));
    expect(drillFiles(pkg)).toEqual([]);
    expect(pkg.warnings.filter((w) => /\.drl was not written/.test(w))).toHaveLength(2);
    expect(pkg.warnings.some((w) => /^F\.Cu is empty/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^B\.Cu is empty/.test(w))).toBe(true);
    expect(gerberFiles(pkg)).toHaveLength(9);
    expect(generateBom(bare('empty', rectOutline(0, 0, 10, 10)))).toEqual([]);
    expect(bomCsv([])).toBe('Comment,Designator,Footprint,LCSC Part #,MPN,Manufacturer,Qty,Supplier,Supplier Part #\r\n');
    expect(cplCsv([])).toBe('Designator,Val,Package,Mid X,Mid Y,Rotation,Layer\r\n');
  });

  it('writes an NPTH file for mounting holes', async () => {
    const project = bare('holes', rectOutline(0, 0, 30, 20), (d) => {
      d.board.components.push(comp('H1', 'MountingHole_3.2mm_M3', 4, 4), comp('H2', 'MountingHole_2.2mm_M2', 26, 16, 0, 'bottom'), comp('H3', 'MountingHole_3.2mm_M3', 26, 4));
    });
    const pkg = generateFab(project);
    const f: Frame = { minX: 0, maxY: 20, w: 30, h: 20 };
    expect(hasFile(pkg, '-NPTH.drl')).toBe(true);
    expect(hasFile(pkg, '-PTH.drl')).toBe(false);
    expect(pkg.warnings.filter((w) => /-PTH\.drl was not written/.test(w))).toHaveLength(1);
    await expectAllClean(pkg);
    await expectDrills(project, pkg, f);
    await expectBoardImages(project, pkg, f);
    const drl = file(pkg, '-NPTH.drl').content;
    expect(drl.split('\n').filter((l) => /^T\d+C/.test(l))).toEqual(['T1C2.200', 'T2C3.200']);
    expect(drl).toContain('X26.000Y4.000');
    // Mask is open by drill + 0.1 on both sides; there is no copper and no paste.
    for (const ext of ['.gts', '.gbs']) {
      const hits = flashes(await cleanPlot(pkg, ext));
      expect(hits.map((h) => `${h.x},${h.y},${h.d.toFixed(2)}`).sort()).toEqual(['26,16,3.30', '26,4,2.30', '4,16,3.30']);
    }
    for (const ext of ['.gtl', '.gbl', '.gtp', '.gbp']) expect((await cleanPlot(pkg, ext)).empty).toBe(true);
    // Mechanical parts are not placed by a machine.
    expect(generateCpl(project)).toEqual([]);
  });

  it('reports parts and copper left outside the outline, duplicates and unsynced schematic parts', () => {
    const project = produce(sampleProject(), (d) => {
      const r1 = d.board.components.find((c) => c.ref === 'R1')!;
      r1.x = 46; // parked beside the board, as syncBoard leaves new parts
      d.board.components.push({ ...d.board.components.find((c) => c.ref === 'R2')!, id: 'dup', x: 10, y: 26 });
      d.board.tracks.push({ id: 'tx', net: 'X', layer: 'F.Cu', width: 0.25, x1: 38, y1: 5, x2: 44, y2: 5 });
      d.board.components = d.board.components.filter((c) => c.ref !== 'C3');
    });
    const pkg = generateFab(project);
    expect(pkg.warnings.some((w) => /^Outside the board outline.*: R1\.$/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^1 track\(s\) and 0 via\(s\) reach outside/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^Duplicate reference designators on the board: R2\.$/.test(w))).toBe(true);
    expect(pkg.warnings.some((w) => /^In the schematic but not on the board.*: C3\.$/.test(w))).toBe(true);
    // The untouched sample has none of these.
    expect(generateFab(sampleProject()).warnings.some((w) => /Outside|Duplicate|schematic/.test(w))).toBe(false);
  });

  it('sanitises the project name for file names', () => {
    const names = (name: string) => generateFab(bare(name, rectOutline(0, 0, 10, 10))).files.map((f) => f.name);
    expect(names('My Board: rev/2 (final)')[0]).toBe('My_Board_rev_2_final-F_Cu.gtl');
    expect(names('  ')[0]).toBe('board-F_Cu.gtl');
    expect(names('café Ω')[0]).toBe('caf-F_Cu.gtl');
    // Odd characters in the name never reach the Gerber body unescaped.
    const pkg = generateFab(bare('50% *off*\nnow', rectOutline(0, 0, 10, 10)));
    for (const f of gerberFiles(pkg)) expect(f.content).not.toMatch(/^G04 .*[%*].*\*$/m);
  });

  it('fills a shape that no aperture can describe as a region', async () => {
    const frame = fabFrame(bare('tri', rectOutline(0, 0, 10, 10)));
    const prim: Prim = { pts: [2, 2, 7, 3, 4, 8], r: 0.4 };
    const w = new GerberWriter();
    plotPrim(w, frame, prim);
    const text = w.toString({ fileFunction: 'Copper,L1,Top', polarity: 'Positive' });
    expect(text).toContain('G36*');
    expect(text).not.toContain('D03*');
    const plot = await plotFile(text, 'gerber');
    expect(plot.warnings).toEqual([]);
    // The rounded corners are tessellated, so allow a little more at the edge.
    const stats = expectImage(plot, primsModel([prim]), { minX: 0, maxY: 10, w: 10, h: 10 }, 'triangle', 0.05, 0.01);
    expect(stats.dark).toBeGreaterThan(5000);
  });

  it('never turns a very short arc into a full circle', async () => {
    const w = new GerberWriter();
    const pen = w.circle(0.2);
    // An arc of radius 1 whose ends fall on the same nanometre: identical end points would mean 360 degrees.
    w.arc(pen, 5, 5, 5, 5 + 1e-8, 4, 5, false, 1e-8);
    // A real full circle next to it, for contrast.
    w.ring(pen, 8, 5, 1);
    const text = w.toString({ fileFunction: 'Legend,Top', polarity: 'Positive' });
    const plot = await plotFile(text, 'gerber');
    expect(plot.warnings).toEqual([]);
    expect(covered(plot, 5, 5)).toBe(true); // the dot
    for (const [x, y] of [[3, 5], [4, 6], [4, 4]]) expect(covered(plot, x, y)).toBe(false); // no circle about (4, 5)
    for (const [x, y] of [[9, 5], [7, 5], [8, 6], [8, 4]]) expect(covered(plot, x, y)).toBe(true); // the ring about (8, 5)
    expect(covered(plot, 8, 5)).toBe(false);
    expectBox(plot.box, [4.9, 3.9, 9.1, 6.1], 'dot and ring');
  });

  it('handles pads that degenerate into simpler shapes', async () => {
    const odd: FootprintDef = { id: 'Odd', name: 'Odd', smd: true, graphics: [], pads: [
      { number: '1', type: 'smd', shape: 'roundrect', x: -3, y: 0, w: 1.2, h: 1.2, rratio: 0.5 }, // a circle
      { number: '2', type: 'smd', shape: 'roundrect', x: 0, y: 0, w: 2, h: 1, rratio: 0.5 }, // an obround
      { number: '3', type: 'smd', shape: 'oval', x: 3, y: 0, w: 1.1, h: 1.1 }, // a circle
      { number: '4', type: 'smd', shape: 'oval', x: 0, y: 3, w: 0.8, h: 2.2, rot: 90 }, // lying down
      { number: '5', type: 'smd', shape: 'roundrect', x: -3, y: 3, w: 1.5, h: 1.0, rratio: 0.1, rot: 10 },
    ] };
    for (const rot of [0, 30]) {
      const project = bare(`odd ${rot}`, rectOutline(5, 7, 30, 26), (d) => {
        d.footprints.Odd = odd;
        d.board.components.push(comp('P1', 'Odd', 20, 20, rot));
      });
      const pkg = generateFab(project);
      await expectAllClean(pkg);
      const stats = await expectBoardImages(project, pkg, ZOO_FRAME, 0.05);
      expect(stats['F.Cu'].dark).toBeGreaterThan(2000);
      if (rot === 0) {
        const text = file(pkg, '.gtl').content;
        expect(text).toContain('C,1.200000*%');
        expect(text).toContain('O,2.000000X1.000000*%');
        expect(text).toContain('C,1.100000*%');
        expect(text).toContain('O,2.200000X0.800000*%');
      }
    }
  });
});

// ------------------------------------------------------------------ slots

describe('slotted holes', () => {
  it('routes a slot between its two end centres with a tool of the slot width', async () => {
    const { produce } = await import('immer');
    const { newProject } = await import('../core/project');
    const { rectOutline } = await import('../core/geom');
    const { boardHoles } = await import('../view3d/assembly');
    const { drillHoles, excellon } = await import('./drill');
    const { fabFrame } = await import('./coords');
    const project = produce(newProject('slots'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 20, 0);
      d.footprints.SLOT = {
        id: 'SLOT', name: 'SLOT', smd: false, graphics: [],
        pads: [
          // Tall pad: the slot runs along Y.
          { number: '1', type: 'thru', shape: 'oval', x: 0, y: 0, w: 1.2, h: 2.0, drill: 0.8, slotLength: 1.5 },
          // Wide pad: the slot runs along X.
          { number: '2', type: 'thru', shape: 'oval', x: 5, y: 0, w: 2.4, h: 1.4, drill: 0.9, slotLength: 1.8 },
          // Ordinary round hole.
          { number: '3', type: 'thru', shape: 'circle', x: -5, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
        ],
      };
      d.board.components.push({ id: 'c1', ref: 'J1', value: 'slot', footprintId: 'SLOT', x: 10, y: 10, rot: 0, side: 'top', padNets: {} });
      d.board.components.push({ id: 'c2', ref: 'J2', value: 'slot', footprintId: 'SLOT', x: 20, y: 10, rot: 90, side: 'top', padNets: {} });
    });
    const holes = boardHoles(project);
    expect(holes).toHaveLength(6);
    const slots = holes.filter((h) => h.x2 !== undefined);
    expect(slots).toHaveLength(4);
    // J1 pad 1 at (10, 10): 0.8 wide, 1.5 long along Y -> end centres 0.35 above and below.
    const s1 = slots.find((h) => Math.abs(h.x - 10) < 1e-6 && Math.abs(h.x2! - 10) < 1e-6)!;
    expect(Math.abs(s1.y2! - s1.y)).toBeCloseTo(0.7, 6);
    expect((s1.y + s1.y2!) / 2).toBeCloseTo(10, 6);
    // J1 pad 2 at (15, 10): slot along X, 0.9 wide, 1.8 long.
    const s2 = slots.find((h) => Math.abs((h.x + h.x2!) / 2 - 15) < 1e-6)!;
    expect(Math.abs(s2.x2! - s2.x)).toBeCloseTo(0.9, 6);
    expect(s2.y).toBeCloseTo(10, 6);
    // J2 is turned 90 degrees, so its pad 1 slot now runs along X.
    const s3 = slots.find((h) => Math.abs((h.x + h.x2!) / 2 - 20) < 1e-6 && Math.abs((h.y + h.y2!) / 2 - 10) < 1e-6)!;
    expect(Math.abs(s3.x2! - s3.x)).toBeCloseTo(0.7, 6);
    expect(Math.abs(s3.y2! - s3.y)).toBeCloseTo(0, 6);

    const ctx = { project, frame: fabFrame(project), placed: project.board.components.map((comp) => ({ comp, fp: project.footprints.SLOT })), warnings: [] as string[] };
    const text = excellon(drillHoles(ctx), true, 2, 'slots')!;
    const g85 = text.split('\n').filter((l) => l.includes('G85'));
    expect(g85).toHaveLength(4);
    // Fab frame: Y is flipped about the 20 mm tall board, so the slot centred on y = 10 stays centred there.
    expect(g85.some((l) => l === 'X10.000Y9.650G85X10.000Y10.350' || l === 'X10.000Y10.350G85X10.000Y9.650')).toBe(true);
    // Two tools: 0.8 (round holes and narrow slots) and 0.9.
    expect(text).toMatch(/T1C0\.800/);
    expect(text).toMatch(/T2C0\.900/);
    expect(text.split('\n').filter((l) => /^X/.test(l))).toHaveLength(6);

    // The independent parser must read the slots too: no warnings, and the routed
    // slots show up as strokes of the slot width with the right length.
    const { plotFile, flashes, strokeSegments } = await import('./testkit');
    const plot = await plotFile(text, 'drill');
    expect(plot.warnings).toEqual([]);
    expect(flashes(plot)).toHaveLength(2);
    const strokes = strokeSegments(plot);
    expect(strokes).toHaveLength(4);
    const lengths = strokes.map((s) => Math.hypot(s.end[0] - s.start[0], s.end[1] - s.start[1])).sort((a, b) => a - b);
    expect(lengths[0]).toBeCloseTo(0.7, 3);
    expect(lengths[3]).toBeCloseTo(0.9, 3);
    expect(strokes.map((s) => s.width).sort((a, b) => a - b).map((w) => Math.round(w * 1000) / 1000)).toEqual([0.8, 0.8, 0.9, 0.9]);
  });
});
