// Reference labels (R1, C3, U2) on the silkscreen: where each one is, and an
// automatic tidy-up that moves them clear of pads, parts and each other.
//
// Every footprint brings a default label position, which is fine for a part on
// its own but not on a full board. A part can therefore carry its own label
// (BoardComponent.label), kept in the footprint's frame so that it travels with
// the part. Everything that draws a placed footprint (editor, Gerber, 3D view,
// KiCad export) takes its graphics from placedGraphics, so they all agree.
import type { BoardComponent, FootprintDef, FpGraphic, Project } from './types';
import { type BBox, bboxOverlap, fpRot, fpToWorld, normDeg, outlineToPoly, pointInPoly, rotatePt, worldToFp } from './geom';
import { courtyardBBox } from './board';
import { placedPads, type Prim, primGap, viaPrim } from './shapes';
import { strokeWidth, textWidth } from './strokeFont';
import { findFootprint } from '../library';

type TextGraphic = Extract<FpGraphic, { kind: 'text' }>;
const isRefText = (g: FpGraphic): g is TextGraphic => g.kind === 'text' && g.layer === 'silk' && g.text.includes('%R');

/** The footprint's drawings with this part's own label position, or without the label when it is hidden. */
export function placedGraphics(c: Pick<BoardComponent, 'label'>, fp: FootprintDef): FpGraphic[] {
  const own = c.label;
  if (!own) return fp.graphics;
  const rest = fp.graphics.filter((g) => !isRefText(g));
  if (own.hidden) return rest;
  const std = fp.graphics.find(isRefText);
  return [...rest, { kind: 'text', layer: 'silk', text: '%R', x: own.x ?? std?.x ?? 0, y: own.y ?? std?.y ?? 0, size: own.size ?? std?.size ?? 0.8, rot: own.rot ?? std?.rot ?? 0 }];
}

export interface PlacedLabel {
  /** Centre, on the board. */
  x: number;
  y: number;
  /** Angle as read on the board, degrees. */
  rot: number;
  size: number;
  /** The area the letters cover: a box turned by `rot`. */
  prim: Prim;
  bbox: BBox;
}

function labelArea(text: string, x: number, y: number, rot: number, size: number): { prim: Prim; bbox: BBox } {
  const hw = (textWidth(text, size) + strokeWidth(size)) / 2, hh = (size + strokeWidth(size)) / 2;
  const pts = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].flatMap(([px, py]) => {
    const p = rotatePt(px, py, rot);
    return [x + p.x, y + p.y];
  });
  const xs = pts.filter((_, i) => i % 2 === 0), ys = pts.filter((_, i) => i % 2 === 1);
  return { prim: { pts, r: 0 }, bbox: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) } };
}

/** Where a part's label is on the board, or null when it has none or it is hidden. */
export function placedLabel(c: BoardComponent, fp: FootprintDef | undefined): PlacedLabel | null {
  const g = fp && placedGraphics(c, fp).find(isRefText);
  if (!g) return null;
  const p = fpToWorld(c, g.x, g.y);
  const rot = fpRot(c, g.rot ?? 0);
  return { x: p.x, y: p.y, rot, size: g.size, ...labelArea(c.ref, p.x, p.y, rot, g.size) };
}

/** The label settings that put a part's label at a point on the board, reading at the given angle. */
export function labelAt(c: BoardComponent, x: number, y: number, rot: number, size?: number): NonNullable<BoardComponent['label']> {
  const p = worldToFp(c, x, y);
  const r3 = (v: number): number => Math.round(v * 1000) / 1000;
  return { x: r3(p.x), y: r3(p.y), rot: normDeg(c.side === 'bottom' ? c.rot - rot : rot - c.rot), ...(size === undefined ? {} : { size }) };
}

export interface TidyResult {
  /** New label settings, by reference. */
  labels: Map<string, NonNullable<BoardComponent['label']>>;
  /** Parts whose label found no free spot and was hidden. */
  hidden: string[];
}

/** Gap kept between letters and bare metal, mm. */
const PAD_GAP = 0.15;
const LABEL_GAP = 0.1;

/**
 * Find a readable place for every label: upright or turned a quarter to the
 * left, beside its own part, never on a pad, a hole or another label, and off
 * other parts (which would cover it) where possible. Labels the person placed
 * (`label.fixed`) stay. A label with nowhere to go is hidden rather than printed
 * as a smudge; the returned list says which. `only` limits it to some parts.
 */
export function tidyLabels(project: Project, only?: string[]): TidyResult {
  const result: TidyResult = { labels: new Map(), hidden: [] };
  const board = project.board;
  const outline = outlineToPoly(board.outline, 0.05);
  const cutouts = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => outlineToPoly(c, 0.05));
  for (const side of ['top', 'bottom'] as const) {
    const parts = board.components.map((c) => ({ c, fp: findFootprint(project, c.footprintId) })).filter((p): p is { c: BoardComponent; fp: FootprintDef } => !!p.fp);
    // Bare metal and holes on this side, from either side's parts when they go through.
    const metal: { prim: Prim; bbox: BBox }[] = [];
    const grown = (prim: Prim): BBox => {
      const xs = prim.pts.filter((_, i) => i % 2 === 0), ys = prim.pts.filter((_, i) => i % 2 === 1);
      return { x1: Math.min(...xs) - prim.r, y1: Math.min(...ys) - prim.r, x2: Math.max(...xs) + prim.r, y2: Math.max(...ys) + prim.r };
    };
    for (const { c, fp } of parts) {
      for (const p of placedPads(c, fp)) {
        if (p.pad.type === 'smd' && c.side !== side) continue;
        metal.push({ prim: p.prim, bbox: grown(p.prim) });
      }
    }
    const vias = board.vias.map((v) => ({ prim: viaPrim(v), bbox: grown(viaPrim(v)) }));
    const here = parts.filter((p) => p.c.side === side);
    const bodies = here.map((p) => ({ ref: p.c.ref, box: courtyardBBox(p.c, p.fp) }));
    const layer = side === 'top' ? 'F.SilkS' : 'B.SilkS';
    const taken = new Map<string, { prim: Prim; bbox: BBox }>();
    board.graphics.forEach((g, i) => {
      if (g.kind === 'text' && g.layer === layer) taken.set(`text ${i}`, labelArea(g.text, g.x, g.y, g.rot ?? 0, g.size));
    });
    const movable = here.filter(({ c, fp }) => fp.graphics.some(isRefText) && !c.label?.fixed && (!only || only.includes(c.ref)));
    for (const { c, fp } of here) {
      if (movable.some((m) => m.c === c)) continue;
      const l = placedLabel(c, fp);
      if (l) taken.set(c.ref, l);
    }

    interface Spot { x: number; y: number; rot: number; prim: Prim; bbox: BBox; cost: number }
    const spotsOf = ({ c, fp }: (typeof movable)[number]): Spot[] => {
      const std = fp.graphics.find(isRefText)!;
      const size = c.label?.size ?? std.size;
      const body = courtyardBBox(c, fp);
      const w = textWidth(c.ref, size) + strokeWidth(size), h = size + strokeWidth(size);
      const mx = (body.x1 + body.x2) / 2, my = (body.y1 + body.y2) / 2;
      const out: Spot[] = [];
      const consider = (x: number, y: number, rot: number, base: number): void => {
        const area = labelArea(c.ref, x, y, rot, size);
        for (let i = 0; i < 8; i += 2) {
          if (!pointInPoly(area.prim.pts[i], area.prim.pts[i + 1], outline) || cutouts.some((k) => pointInPoly(area.prim.pts[i], area.prim.pts[i + 1], k))) return;
        }
        if (metal.some((m) => bboxOverlap(m.bbox, area.bbox, PAD_GAP) && primGap(m.prim, area.prim) < PAD_GAP)) return;
        let cost = base;
        // Ink over a via is legible but broken up; ink under another part cannot be read once it is fitted.
        for (const v of vias) if (bboxOverlap(v.bbox, area.bbox, 0) && primGap(v.prim, area.prim) < 0) cost += 1.5;
        for (const b of bodies) {
          if (b.ref === c.ref) continue;
          const ox = Math.min(b.box.x2, area.bbox.x2) - Math.max(b.box.x1, area.bbox.x1), oy = Math.min(b.box.y2, area.bbox.y2) - Math.max(b.box.y1, area.bbox.y1);
          if (ox > 0.02 && oy > 0.02) cost += 4 + (8 * ox * oy) / (w * h);
        }
        out.push({ x, y, rot, ...area, cost });
      };
      for (const rot of [0, 90]) {
        const tw = rot ? h : w, th = rot ? w : h;
        // Reading along the long side of the part looks best.
        const turned = rot ? 0.6 + (body.y2 - body.y1 > (body.x2 - body.x1) * 1.3 ? -0.5 : 0.4) : 0;
        for (const gap of [0.05, 0.4, 0.8, 1.3]) {
          for (const slide of [0, -0.5, 0.5, -1, 1]) {
            const sx = slide * Math.max(0, (body.x2 - body.x1 + tw) / 2 - 0.2), sy = slide * Math.max(0, (body.y2 - body.y1 + th) / 2 - 0.2);
            const base = turned + gap + Math.abs(slide) * 0.8;
            consider(mx + sx, body.y1 - gap - th / 2, rot, base);
            consider(mx + sx, body.y2 + gap + th / 2, rot, base + 0.1);
            consider(body.x1 - gap - tw / 2, my + sy, rot, base + 0.2);
            consider(body.x2 + gap + tw / 2, my + sy, rot, base + 0.2);
          }
        }
      }
      return out.sort((a, b) => a.cost - b.cost);
    };
    const options = movable.map((m) => ({ ...m, spots: spotsOf(m) }));
    const choose = (o: (typeof options)[number]): Spot | undefined =>
      o.spots.find((s) => ![...taken].some(([ref, t]) => ref !== o.c.ref && bboxOverlap(t.bbox, s.bbox, LABEL_GAP) && primGap(t.prim, s.prim) < LABEL_GAP));
    // The label with the fewest places to go picks first; then everyone gets two chances to do better.
    options.sort((a, b) => a.spots.length - b.spots.length || a.c.ref.localeCompare(b.c.ref, undefined, { numeric: true }));
    const chosen = new Map<string, Spot>();
    for (let pass = 0; pass < 3; pass++) {
      for (const o of options) {
        const s = choose(o);
        if (!s) continue;
        chosen.set(o.c.ref, s);
        taken.set(o.c.ref, s);
      }
    }
    for (const o of options) {
      const s = chosen.get(o.c.ref);
      const size = o.c.label?.size;
      if (s) result.labels.set(o.c.ref, labelAt(o.c, s.x, s.y, s.rot, size));
      else {
        result.labels.set(o.c.ref, { hidden: true, ...(size === undefined ? {} : { size }) });
        result.hidden.push(o.c.ref);
      }
    }
  }
  return result;
}

/** Write tidied labels into the project. Call inside `doc.update`. */
export function applyLabels(draft: Project, r: TidyResult): void {
  for (const c of draft.board.components) {
    const l = r.labels.get(c.ref);
    if (l) c.label = l;
  }
}
