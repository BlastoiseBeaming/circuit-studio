// Board -> Gerber layers. Every shape is produced in board coordinates with
// the shared geometry helpers (padPrim, fpToWorld, arcFromBulge, textStrokes)
// and converted to the fabrication frame at the last moment.
import type { BoardComponent, BoardGraphic, BoardLayer, CopperLayer, FootprintDef, FpGraphic, OutlinePath, Pad, Project, Side } from '../core/types';
import { arcFromBulge, fpRot, fpToWorld, polyArea, rotatePt } from '../core/geom';
import { type Prim, copperLayers, padHole, padLayers, padPrim, primOutline } from '../core/shapes';
import { placedGraphics } from '../core/labels';
import { strokeWidth, textStrokes } from '../core/strokeFont';
import { type FabFrame, outlineUsable } from './coords';
import { GerberWriter } from './gerberWriter';

/** Solder mask opening = pad grown by this much on every side. */
export const MASK_EXPANSION = 0.05;
/** Solder mask opening over an unplated hole = the hole (drill or slot) plus this on its width. */
export const NPTH_MASK_OVERSIZE = 0.1;
/** Pen used for the board outline. */
export const EDGE_WIDTH = 0.1;
/** Pen used when a graphic has no usable width of its own. */
const DEFAULT_SILK_WIDTH = 0.12;

const EPS = 1e-7;

/** A component together with its footprint definition. */
export interface Placed {
  comp: BoardComponent;
  fp: FootprintDef;
}

export interface FabContext {
  project: Project;
  frame: FabFrame;
  /** Components whose footprint definition was found. */
  placed: Placed[];
  warnings: string[];
}

export interface LayerSpec {
  layer: BoardLayer;
  /** Protel file extension. */
  ext: string;
  /** X2 .FileFunction value. */
  fileFunction: string;
  polarity: 'Positive' | 'Negative';
  description: string;
}

/** The Gerber files a board needs, in the order they are written. */
export function layerSpecs(layerCount: 2 | 4): LayerSpec[] {
  const copper: LayerSpec[] = copperLayers(layerCount).map((layer, i, all) => {
    const pos = i === 0 ? 'Top' : i === all.length - 1 ? 'Bot' : 'Inr';
    const ext = layer === 'F.Cu' ? 'gtl' : layer === 'B.Cu' ? 'gbl' : layer === 'In1.Cu' ? 'g2' : 'g3';
    const name = layer === 'F.Cu' ? 'Top copper' : layer === 'B.Cu' ? 'Bottom copper' : `Inner copper ${i}`;
    return { layer, ext, fileFunction: `Copper,L${i + 1},${pos}`, polarity: 'Positive', description: name };
  });
  return [
    ...copper,
    { layer: 'F.Mask', ext: 'gts', fileFunction: 'Soldermask,Top', polarity: 'Negative', description: 'Top solder mask openings' },
    { layer: 'B.Mask', ext: 'gbs', fileFunction: 'Soldermask,Bot', polarity: 'Negative', description: 'Bottom solder mask openings' },
    { layer: 'F.Paste', ext: 'gtp', fileFunction: 'Paste,Top', polarity: 'Positive', description: 'Top solder paste' },
    { layer: 'B.Paste', ext: 'gbp', fileFunction: 'Paste,Bot', polarity: 'Positive', description: 'Bottom solder paste' },
    { layer: 'F.SilkS', ext: 'gto', fileFunction: 'Legend,Top', polarity: 'Positive', description: 'Top silkscreen' },
    { layer: 'B.SilkS', ext: 'gbo', fileFunction: 'Legend,Bot', polarity: 'Positive', description: 'Bottom silkscreen' },
    { layer: 'Edge.Cuts', ext: 'gm1', fileFunction: 'Profile,NP', polarity: 'Positive', description: 'Board outline and cutouts' },
  ];
}

// ------------------------------------------------------------- primitives

/** Flat board-space polygon / polyline -> fabrication space. */
function toFab(f: FabFrame, pts: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) out.push(f.x(pts[i]), f.y(pts[i + 1]));
  return out;
}

const isRectangle = (p: [number, number][]): boolean => {
  const closes = Math.hypot(p[0][0] + p[2][0] - p[1][0] - p[3][0], p[0][1] + p[2][1] - p[1][1] - p[3][1]) < 1e-6;
  const dot = (p[1][0] - p[0][0]) * (p[3][0] - p[0][0]) + (p[1][1] - p[0][1]) * (p[3][1] - p[0][1]);
  return closes && Math.abs(dot) < 1e-6;
};

/**
 * Plot one copper primitive (board coordinates) as a flash: a standard
 * circle / rectangle / obround aperture when the shape is one, an aperture
 * macro for rounded rectangles and for shapes at an odd angle, and a filled
 * region for anything else.
 */
export function plotPrim(w: GerberWriter, f: FabFrame, prim: Prim): void {
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < prim.pts.length; i += 2) {
    const p: [number, number] = [f.x(prim.pts[i]), f.y(prim.pts[i + 1])];
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > EPS) pts.push(p);
  }
  if (pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= EPS) pts.pop();
  const n = pts.length;
  if (n === 0) return;
  const r = prim.r;
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p[0] / n;
    cy += p[1] / n;
  }

  if (n === 1) {
    if (r > EPS) w.flash(w.circle(2 * r), cx, cy);
    return;
  }
  if (n === 2) {
    if (r <= EPS) return;
    const dx = pts[1][0] - pts[0][0];
    const dy = pts[1][1] - pts[0][1];
    const len = Math.hypot(dx, dy);
    if (Math.abs(dy) < EPS) w.flash(w.obround(len + 2 * r, 2 * r), cx, cy);
    else if (Math.abs(dx) < EPS) w.flash(w.obround(2 * r, len + 2 * r), cx, cy);
    else w.flash(w.macro('HorizOval', [2 * r, pts[0][0] - cx, pts[0][1] - cy, pts[1][0] - cx, pts[1][1] - cy]), cx, cy);
    return;
  }
  if (n === 4 && isRectangle(pts)) {
    const ex = pts[1][0] - pts[0][0];
    const ey = pts[1][1] - pts[0][1];
    const len = Math.hypot(ex, ey);
    const wid = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
    if (r > EPS) {
      w.flash(w.macro('RoundRect', [r, ...pts.flatMap((p) => [p[0] - cx, p[1] - cy])]), cx, cy);
    } else if (Math.abs(ey) < EPS) {
      w.flash(w.rect(len, wid), cx, cy);
    } else if (Math.abs(ex) < EPS) {
      w.flash(w.rect(wid, len), cx, cy);
    } else {
      w.flash(w.macro('RotRect', [len, wid, (Math.atan2(ey, ex) * 180) / Math.PI]), cx, cy);
    }
    return;
  }
  w.region(toFab(f, primOutline(prim, 8)));
}

/** The pad as it opens in the solder mask: the same shape, `grow` bigger on every side. */
export function grownPad(pad: Pad, grow: number): Pad {
  const w = pad.w + 2 * grow;
  const h = pad.h + 2 * grow;
  if (pad.shape !== 'roundrect') return { ...pad, w, h };
  const radius = Math.min(pad.w, pad.h) * (pad.rratio ?? 0.25) + grow;
  return { ...pad, w, h, rratio: radius / Math.min(w, h) };
}

// ----------------------------------------------------------------- copper

function plotCopper(ctx: FabContext, layer: CopperLayer): GerberWriter {
  const { project, frame: f } = ctx;
  const board = project.board;
  const w = new GerberWriter();

  // Pours first. A hole is cut with clear polarity, which erases everything
  // drawn before it, so the polygons go from largest to smallest: an island
  // sitting inside another pour's hole is then drawn after that hole is cut.
  const pours: number[][][] = [];
  for (const z of board.zones) {
    if (z.layer !== layer) continue;
    for (const poly of z.filled ?? []) if (poly.length && poly[0].length >= 6) pours.push(poly);
  }
  pours.sort((a, b) => Math.abs(polyArea(b[0])) - Math.abs(polyArea(a[0])));
  for (const [outer, ...holes] of pours) {
    w.polarity(true);
    w.region(toFab(f, outer));
    for (const hole of holes) {
      if (hole.length < 6) continue;
      w.polarity(false);
      w.region(toFab(f, hole));
    }
  }
  w.polarity(true);

  for (const t of board.tracks) {
    if (t.layer !== layer || !(t.width > 0)) continue;
    w.line(w.circle(t.width), f.x(t.x1), f.y(t.y1), f.x(t.x2), f.y(t.y2));
  }
  for (const v of board.vias) {
    if (v.dia > 0) w.flash(w.circle(v.dia), f.x(v.x), f.y(v.y));
  }
  for (const { comp, fp } of ctx.placed) {
    for (const pad of fp.pads) {
      if (padLayers(comp, pad, board.copperLayers).includes(layer)) plotPrim(w, f, padPrim(comp, pad));
    }
  }
  return w;
}

// ------------------------------------------------------------ mask, paste

function plotMask(ctx: FabContext, side: Side): GerberWriter {
  const f = ctx.frame;
  const w = new GerberWriter();
  for (const { comp, fp } of ctx.placed) {
    for (const pad of fp.pads) {
      if (pad.type === 'npth') {
        // Unplated holes, round or slotted, are kept clear of mask on both sides.
        const hole = padHole(comp, pad);
        if (hole) plotPrim(w, f, { pts: hole.pts, r: hole.r + NPTH_MASK_OVERSIZE / 2 });
      } else if (pad.type === 'thru' || comp.side === side) {
        plotPrim(w, f, padPrim(comp, grownPad(pad, MASK_EXPANSION)));
      }
    }
  }
  // Vias are tented: no opening.
  return w;
}

/** Paste for every SMD pad on this side. DNP parts keep their paste (and copper); only the BOM and placement files skip them. */
function plotPaste(ctx: FabContext, side: Side): GerberWriter {
  const w = new GerberWriter();
  for (const { comp, fp } of ctx.placed) {
    if (comp.side !== side) continue;
    for (const pad of fp.pads) {
      if (pad.type === 'smd' && !pad.noPaste) plotPrim(w, ctx.frame, padPrim(comp, pad));
    }
  }
  return w;
}

// ------------------------------------------------------------------- silk

export interface TextStrokes {
  /** Polylines in board coordinates. */
  strokes: number[][];
  /** Pen width. */
  width: number;
}

/** Reference / value substituted into a footprint text. */
export const footprintText = (c: Pick<BoardComponent, 'ref' | 'value'>, text: string): string =>
  text.replace(/%R/g, () => c.ref).replace(/%V/g, () => c.value);

/**
 * A footprint text graphic as it is drawn once the component is placed, in
 * board coordinates. The silkscreen file contains exactly these strokes, so
 * an editor that draws them shows what will be printed (mirrored for
 * bottom-side parts).
 */
export function footprintTextStrokes(c: BoardComponent, g: Extract<FpGraphic, { kind: 'text' }>): TextStrokes {
  const p = fpToWorld(c, g.x, g.y);
  return {
    strokes: textStrokes(footprintText(c, g.text), p.x, p.y, { size: g.size, rot: fpRot(c, g.rot ?? 0), mirror: c.side === 'bottom' }),
    width: strokeWidth(g.size),
  };
}

/** A free board text as it is drawn. Text on B.SilkS is mirrored so it reads correctly from the bottom. */
export function boardTextStrokes(g: Extract<BoardGraphic, { kind: 'text' }>): TextStrokes {
  return {
    strokes: textStrokes(g.text, g.x, g.y, { size: g.size, rot: g.rot ?? 0, mirror: g.layer === 'B.SilkS' }),
    width: strokeWidth(g.size),
  };
}

const penWidth = (width: number): number => (width > 0 ? width : DEFAULT_SILK_WIDTH);

function plotFootprintSilk(w: GerberWriter, f: FabFrame, c: BoardComponent, g: FpGraphic): void {
  const at = (lx: number, ly: number): [number, number] => {
    const p = fpToWorld(c, lx, ly);
    return [f.x(p.x), f.y(p.y)];
  };
  if (g.kind === 'line') {
    w.line(w.circle(penWidth(g.width)), ...at(g.x1, g.y1), ...at(g.x2, g.y2));
  } else if (g.kind === 'circle') {
    const [x, y] = at(g.cx, g.cy);
    if (g.fill || g.r <= EPS) {
      // A disc: the radius plus half the pen that would have outlined it.
      const d = 2 * g.r + Math.max(0, g.width);
      if (d > EPS) w.flash(w.circle(d), x, y);
    } else {
      w.ring(w.circle(penWidth(g.width)), x, y, g.r);
    }
  } else if (g.kind === 'arc') {
    // a0 -> a1 runs counter-clockwise on screen; a bottom-side part is mirrored, which reverses it.
    const s = rotatePt(g.r, 0, g.a0);
    const e = rotatePt(g.r, 0, g.a1);
    let sweep = (((g.a1 - g.a0) % 360) + 360) % 360;
    if (sweep === 0) sweep = 360;
    w.arc(
      w.circle(penWidth(g.width)),
      ...at(g.cx + s.x, g.cy + s.y), ...at(g.cx + e.x, g.cy + e.y), ...at(g.cx, g.cy),
      c.side === 'bottom', (sweep * Math.PI) / 180,
    );
  } else if (g.kind === 'poly') {
    const pts: number[] = [];
    for (let i = 0; i + 1 < g.pts.length; i += 2) pts.push(...at(g.pts[i], g.pts[i + 1]));
    if (g.fill) w.region(pts);
    if (!g.fill || g.width > 0) w.polyline(w.circle(penWidth(g.width)), pts, true);
  } else {
    const t = footprintTextStrokes(c, g);
    if (!(t.width > 0)) return;
    const pen = w.circle(t.width);
    for (const s of t.strokes) w.polyline(pen, toFab(f, s));
  }
}

function plotSilk(ctx: FabContext, side: Side): GerberWriter {
  const f = ctx.frame;
  const w = new GerberWriter();
  for (const { comp, fp } of ctx.placed) {
    if (comp.side !== side) continue;
    // Only the silk layer is printed; fab and courtyard graphics are documentation.
    for (const g of placedGraphics(comp, fp)) if (g.layer === 'silk') plotFootprintSilk(w, f, comp, g);
  }
  const layer = side === 'top' ? 'F.SilkS' : 'B.SilkS';
  for (const g of ctx.project.board.graphics) {
    if (g.layer !== layer) continue;
    if (g.kind === 'line') {
      w.line(w.circle(penWidth(g.width)), f.x(g.x1), f.y(g.y1), f.x(g.x2), f.y(g.y2));
    } else if (g.kind === 'circle') {
      if (g.r <= EPS) w.flash(w.circle(penWidth(g.width)), f.x(g.cx), f.y(g.cy));
      else w.ring(w.circle(penWidth(g.width)), f.x(g.cx), f.y(g.cy), g.r);
    } else {
      const t = boardTextStrokes(g);
      if (!(t.width > 0)) continue;
      const pen = w.circle(t.width);
      for (const s of t.strokes) w.polyline(pen, toFab(f, s));
    }
  }
  return w;
}

// ---------------------------------------------------------------- outline

/** Stroke a closed outline, with true arcs for its bulge edges. */
function plotOutline(w: GerberWriter, f: FabFrame, pen: number, path: OutlinePath): void {
  const n = path.pts.length;
  for (let i = 0; i < n; i++) {
    const a = path.pts[i];
    const b = path.pts[(i + 1) % n];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-9) continue;
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) < 1e-9) {
      w.line(pen, f.x(a.x), f.y(a.y), f.x(b.x), f.y(b.y));
      continue;
    }
    const arc = arcFromBulge(a.x, a.y, b.x, b.y, bulge);
    // A positive sweep is an increasing atan2 angle in board numbers, which is
    // clockwise on screen (Y down). The fabrication frame shows the same
    // picture with Y up, so there it is a clockwise arc as well: G02.
    w.arc(pen, f.x(a.x), f.y(a.y), f.x(b.x), f.y(b.y), f.x(arc.cx), f.y(arc.cy), arc.sweep > 0, Math.abs(arc.sweep));
  }
}

function plotEdge(ctx: FabContext): GerberWriter {
  const board = ctx.project.board;
  const w = new GerberWriter();
  const pen = w.circle(EDGE_WIDTH);
  if (outlineUsable(board.outline)) plotOutline(w, ctx.frame, pen, board.outline);
  board.cutouts.forEach((cut, i) => {
    if (outlineUsable(cut)) plotOutline(w, ctx.frame, pen, cut);
    else ctx.warnings.push(`Cutout ${i + 1} does not enclose any area and was left out of Edge.Cuts.`);
  });
  return w;
}

// ------------------------------------------------------------------ files

export interface GerberLayer {
  spec: LayerSpec;
  content: string;
  /** Number of image objects on the layer; 0 means the file is empty. */
  objects: number;
}

export function plotLayer(ctx: FabContext, spec: LayerSpec): GerberLayer {
  let w: GerberWriter;
  switch (spec.layer) {
    case 'F.Cu':
    case 'In1.Cu':
    case 'In2.Cu':
    case 'B.Cu':
      w = plotCopper(ctx, spec.layer);
      break;
    case 'F.Mask':
      w = plotMask(ctx, 'top');
      break;
    case 'B.Mask':
      w = plotMask(ctx, 'bottom');
      break;
    case 'F.Paste':
      w = plotPaste(ctx, 'top');
      break;
    case 'B.Paste':
      w = plotPaste(ctx, 'bottom');
      break;
    case 'F.SilkS':
      w = plotSilk(ctx, 'top');
      break;
    case 'B.SilkS':
      w = plotSilk(ctx, 'bottom');
      break;
    case 'Edge.Cuts':
      w = plotEdge(ctx);
      break;
    default:
      w = new GerberWriter();
  }
  const content = w.toString({
    fileFunction: spec.fileFunction,
    polarity: spec.polarity,
    comment: `${spec.layer} - ${spec.description} - ${ctx.project.name}`,
  });
  return { spec, content, objects: w.objects };
}
