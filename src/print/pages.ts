// Lays a project out on paper: one page per schematic sheet, the board from
// above and below for putting parts on by hand, and the list of parts.
import type { BoardComponent, FpGraphic, NetLabel, Project, SchComponent, Sheet, Side, SymbolDef, SymShape } from '../core/types';
import { bboxValid, fpRot, fpToWorld, outlineBBox, outlineToPoly, rotatePt, schDir, schToWorld } from '../core/geom';
import { placedGraphics } from '../core/labels';
import { junctionDots } from '../core/netlist';
import { sheetIsEmpty } from '../core/project';
import { padHole, padPrim, primOutline } from '../core/shapes';
import { strokeWidth, textStrokes } from '../core/strokeFont';
import { findFootprint, findSymbol } from '../library';
import { dirText, dirVec, fieldPositions, symbolBBox, toWorldBBox } from '../schematic/schgeom';
import { frameLook, NOTE_SIZE, sheetExtent, TITLE_SIZE } from '../schematic/frames';
import { generateBom } from '../fab/bom';
import { arc, circle, clip, line, type Page, poly, rect, type Seg, textWidth } from './pdf';

export type Paper = 'A4' | 'Letter' | 'A3' | 'Tabloid';
/** Landscape, mm. */
export const PAPERS: Record<Paper, { w: number; h: number; name: string }> = {
  A4: { w: 297, h: 210, name: 'A4' },
  Letter: { w: 279.4, h: 215.9, name: 'Letter' },
  A3: { w: 420, h: 297, name: 'A3 (twice A4)' },
  Tabloid: { w: 431.8, h: 279.4, name: 'Tabloid (twice Letter)' },
};

export interface PrintOptions {
  paper: Paper;
  schematic: boolean;
  board: boolean;
  parts: boolean;
  /** Everything in black, for a printer without colour. */
  black?: boolean;
  date?: Date;
}

const MARGIN = 10, TITLE_H = 12;
const COLORS = { wire: '#00703c', symbol: '#8c2f1f', body: '#fff6e6', pin: '#444444', name: '#005f73', number: '#666666', label: '#8a5a00', text: '#333333', mark: '#1f4fbf', ink: '#000000', frame: '#777777', pad: '#c9ccd1', silk: '#222222' };
type Palette = typeof COLORS;
const BLACK: Palette = { ...Object.fromEntries(Object.keys(COLORS).map((k) => [k, '#000000'])) as Palette, body: '#ffffff', pad: '#cccccc' };

// --------------------------------------------------------------------- frame

interface Area { x: number; y: number; w: number; h: number }

/** The page with its border and title block, and the room left for the drawing. */
function blank(paper: Paper, o: PrintOptions, project: Project, title: string, c: Palette): { page: Page; area: Area } {
  const { w, h } = PAPERS[paper];
  const page: Page = { w, h, title, items: [] };
  const frame = (d: Seg[]): void => void page.items.push({ kind: 'path', d, stroke: c.frame, width: 0.25 });
  frame(rect(MARGIN, MARGIN, w - MARGIN * 2, h - MARGIN * 2));
  const y = h - MARGIN - TITLE_H;
  frame(line(MARGIN, y, w - MARGIN, y));
  const text = (x: number, t: string, size: number, bold = false, anchor: 'start' | 'end' = 'start'): void => void page.items.push({ kind: 'text', x, y: y + TITLE_H / 2, text: t, size, font: bold ? 'bold' : 'sans', color: c.ink, anchor });
  const room = w - MARGIN * 2;
  text(MARGIN + 4, clip(project.name, 4.6, room * 0.4, 'bold'), 4.6, true);
  text(MARGIN + room * 0.45, clip(title, 3.8, room * 0.3), 3.8);
  text(w - MARGIN - 34, (o.date ?? new Date()).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }), 3.4, false, 'end');
  return { page, area: { x: MARGIN + 4, y: MARGIN + 4, w: w - MARGIN * 2 - 8, h: h - MARGIN * 2 - TITLE_H - 8 } };
}

function number(pages: Page[], c: Palette): void {
  pages.forEach((p, i) => p.items.push({ kind: 'text', x: p.w - MARGIN - 4, y: p.h - MARGIN - TITLE_H / 2, text: `Page ${i + 1} of ${pages.length}`, size: 3.4, color: c.ink, anchor: 'end' }));
}

/** Draws in other units somewhere on the page: scaled, then moved. */
class Plot {
  constructor(private page: Page, private k: number, private x: number, private y: number, private flip = false) {}
  px = (x: number): number => (this.flip ? -x : x) * this.k + this.x;
  py = (y: number): number => y * this.k + this.y;
  path(d: Seg[], o: { stroke?: string; width?: number; fill?: string; dash?: [number, number] }): void {
    const at = (s: Seg): Seg => (s[0] === 'Z' ? s : [s[0], ...(s.slice(1) as number[]).map((v, i) => (i % 2 ? this.py(v) : this.px(v)))] as Seg);
    // Thin lines stay visible however small the drawing gets.
    this.page.items.push({ kind: 'path', d: d.map(at), ...o, ...(o.stroke ? { width: Math.max(0.1, (o.width ?? 0.2) * this.k) } : {}) });
  }
  text(x: number, y: number, text: string, size: number, color: string, o: { anchor?: 'start' | 'middle' | 'end'; rot?: number; overline?: boolean; bold?: boolean } = {}): void {
    this.page.items.push({ kind: 'text', x: this.px(x), y: this.py(y), text, size: size * this.k, color, anchor: o.anchor, rot: o.rot, overline: o.overline, font: o.bold ? 'bold' : 'sans' });
  }
}

// ----------------------------------------------------------------- schematic

const at = (c: Pick<SchComponent, 'x' | 'y' | 'rot' | 'mirror'>, pts: number[]): number[] => {
  const out: number[] = [];
  for (let i = 0; i < pts.length; i += 2) {
    const p = rotatePt(c.mirror ? -pts[i] : pts[i], pts[i + 1], c.rot);
    out.push(c.x + p.x, c.y + p.y);
  }
  return out;
};

function drawShape(g: Plot, c: SchComponent, s: SymShape, color: string, body: string): void {
  const fill = s.kind === 'arc' || s.kind === 'text' ? undefined : s.fill === 'solid' ? color : s.fill === 'body' ? body : undefined;
  const pen = { stroke: color, width: s.width ?? 0.18, ...(fill ? { fill } : {}) };
  if (s.kind === 'line') g.path(poly(at(c, s.pts), !!fill), pen);
  else if (s.kind === 'rect') g.path(poly(at(c, [s.x, s.y, s.x + s.w, s.y, s.x + s.w, s.y + s.h, s.x, s.y + s.h]), true), pen);
  else if (s.kind === 'circle') {
    const [x, y] = at(c, [s.cx, s.cy]);
    g.path(circle(x, y, s.r), pen);
  } else if (s.kind === 'arc') {
    const [x, y] = at(c, [s.cx, s.cy]);
    const [a0, a1] = c.mirror ? [180 - s.a1, 180 - s.a0] : [s.a0, s.a1];
    g.path(arc(x, y, s.r, a0 + c.rot, a1 + c.rot), pen);
  } else {
    const [x, y] = at(c, [s.x, s.y]);
    const flip = c.mirror && s.anchor && s.anchor !== 'middle' ? (s.anchor === 'start' ? 'end' : 'start') : s.anchor ?? 'middle';
    g.text(x, y, s.text, s.size, color, { anchor: flip });
  }
}

/** "~{CS}" names carry a bar. */
const barred = (name: string): { text: string; bar: boolean } => {
  const m = /^~\{([^}]*)\}(.*)$/.exec(name);
  return m ? { text: m[1] + m[2], bar: true } : { text: name, bar: false };
};

function drawPart(g: Plot, c: SchComponent, sym: SymbolDef, p: Palette): void {
  const unit = c.unit ?? 1, main = sym.power ? p.label : p.symbol;
  for (const s of sym.shapes) if (s.unit === undefined || s.unit === unit) drawShape(g, c, s, main, p.body);
  for (const pin of sym.pins) {
    if ((pin.unit !== undefined && pin.unit !== unit) || pin.length <= 0) continue;
    const a = schToWorld(c, pin.x, pin.y), dir = schDir(c, pin.dir), d = dirVec(dir);
    g.path(line(a.x, a.y, a.x + d.x * pin.length, a.y + d.y * pin.length), { stroke: sym.power ? main : p.pin, width: 0.15 });
    if (pin.hidden) continue;
    if (!sym.hidePinNames && pin.name && pin.name !== '~') {
      const t = dirText(dir), name = barred(pin.name);
      g.text(a.x + d.x * (pin.length + 0.55), a.y + d.y * (pin.length + 0.55), name.text, 1.1, p.name, { anchor: t.anchor, rot: -t.rotate, overline: name.bar });
    }
    if (!sym.hidePinNumbers && pin.length >= 1.2) {
      const mx = a.x + (d.x * pin.length) / 2, my = a.y + (d.y * pin.length) / 2;
      const flat = dir === 0 || dir === 180;
      g.text(flat ? mx : mx - 0.62, flat ? my - 0.62 : my, pin.number, 0.9, p.number, { anchor: 'middle', rot: flat ? 0 : 90 });
    }
  }
  const f = fieldPositions(c, sym);
  if (!sym.power) g.text(f.ref.x, f.ref.y, c.ref, 1.3, p.ink, { anchor: f.ref.anchor, bold: true });
  g.text(f.value.x, f.value.y, c.value, 1.2, sym.power ? p.label : p.ink, { anchor: f.value.anchor });
  if (c.dnp) {
    const b = toWorldBBox(c, symbolBBox(sym, unit));
    g.path([...line(b.x1, b.y1, b.x2, b.y2), ...line(b.x1, b.y2, b.x2, b.y1)], { stroke: p.mark, width: 0.2 });
  }
}

function drawLabel(g: Plot, l: NetLabel, p: Palette): void {
  const t = dirText(l.rot), d = dirVec(l.rot), over = l.over && l.rot === 0;
  if (!over) g.path(circle(l.x, l.y, 0.22), { fill: p.label });
  g.text(over ? l.x + 0.2 : l.x + d.x * 0.7, over ? l.y - 0.95 : l.y + d.y * 0.7, l.name, 1.3, p.label, { anchor: t.anchor, rot: -t.rotate });
}

function schematicPage(project: Project, sheet: Sheet, o: PrintOptions, p: Palette): Page {
  const { page, area } = blank(o.paper, o, project, project.sheets.length > 1 ? sheet.name : 'Schematic', p);
  const b = sheetExtent(project, sheet);
  if (!bboxValid(b)) return page;
  const w = Math.max(1, b.x2 - b.x1), h = Math.max(1, b.y2 - b.y1);
  // Large enough to read, but a small circuit does not have to fill the page.
  const k = Math.min(area.w / w, area.h / h, 2);
  const g = new Plot(page, k, area.x + (area.w - w * k) / 2 - b.x1 * k, area.y + (area.h - h * k) / 2 - b.y1 * k);
  // Frames lie under everything: a dashed box, its title above it, what the section does below.
  for (const f of sheet.frames) {
    const { box, title, note } = frameLook(project, sheet, f);
    g.path(rect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1), { stroke: p.frame, width: 0.15, dash: [1.4 * k, 0.9 * k] });
    if (f.title) g.text(title.x, title.y - TITLE_SIZE * 0.36, f.title, TITLE_SIZE, p.ink, { bold: true });
    note.lines.forEach((text, i) => g.text(note.x, note.y + i * NOTE_SIZE * 1.25 - NOTE_SIZE * 0.36, text, NOTE_SIZE, p.text));
  }
  for (const s of sheet.wires) g.path(line(s.x1, s.y1, s.x2, s.y2), { stroke: p.wire, width: 0.2 });
  for (const d of [...junctionDots(project, sheet), ...sheet.junctions]) g.path(circle(d.x, d.y, 0.42), { fill: p.wire });
  for (const c of sheet.components) {
    const sym = findSymbol(project, c.symbolId);
    if (sym) drawPart(g, c, sym, p);
    else g.text(c.x, c.y, `${c.ref} ?`, 1.2, p.ink, { anchor: 'middle' });
  }
  for (const l of sheet.labels) drawLabel(g, l, p);
  for (const m of sheet.noConnects) g.path([...line(m.x - 0.6, m.y - 0.6, m.x + 0.6, m.y + 0.6), ...line(m.x - 0.6, m.y + 0.6, m.x + 0.6, m.y - 0.6)], { stroke: p.mark, width: 0.18 });
  // Notes sit on their baseline, unlike everything else.
  for (const t of sheet.texts) g.text(t.x, t.y - t.size * 0.36, t.text, t.size, p.text);
  return page;
}

// --------------------------------------------------------------------- board

/** Scales a drawing may have, largest first: a ruler can be laid on the print. */
const SCALES = [10, 8, 6, 5, 4, 3, 2, 1.5, 1, 0.5, 0.25];

function drawFootprint(g: Plot, project: Project, c: BoardComponent, p: Palette, pads: boolean): void {
  const fp = findFootprint(project, c.footprintId);
  if (!fp) return;
  const world = (x: number, y: number): number[] => {
    const q = fpToWorld(c, x, y);
    return [q.x, q.y];
  };
  if (pads) {
    for (const pad of fp.pads) {
      if (pad.type !== 'npth') g.path(poly(primOutline(padPrim(c, pad), 5), true), { fill: p.pad });
      const hole = padHole(c, pad);
      if (hole) g.path(poly(primOutline(hole, 5), true), { fill: '#ffffff', stroke: p.frame, width: 0.05 });
    }
    return;
  }
  const draw = (s: FpGraphic): void => {
    if (s.layer === 'courtyard') return;
    const fab = s.layer === 'fab', pen = { stroke: fab ? p.frame : p.silk, width: fab ? 0.06 : Math.min(0.12, s.kind === 'text' ? 0.12 : s.width) };
    if (s.kind === 'line') g.path(poly([...world(s.x1, s.y1), ...world(s.x2, s.y2)]), pen);
    else if (s.kind === 'poly') g.path(poly(Array.from({ length: s.pts.length / 2 }, (_, i) => world(s.pts[i * 2], s.pts[i * 2 + 1])).flat(), true), { ...pen, ...(s.fill ? { fill: pen.stroke } : {}) });
    else if (s.kind === 'circle') {
      const [x, y] = world(s.cx, s.cy);
      g.path(circle(x, y, s.r), { ...pen, ...(s.fill ? { fill: pen.stroke } : {}) });
    } else if (s.kind === 'arc') {
      const sweep = (((s.a1 - s.a0) % 360) + 360) % 360 || 360;
      const pts: number[] = [];
      for (let k = 0; k <= 24; k++) {
        const q = rotatePt(s.r, 0, s.a0 + (sweep * k) / 24);
        pts.push(...world(s.cx + q.x, s.cy + q.y));
      }
      g.path(poly(pts), pen);
    }
  };
  for (const s of placedGraphics(c, fp)) draw(s);
  if (c.dnp) {
    const r = Math.max(0.5, ...fp.pads.map((k) => Math.hypot(k.x, k.y)));
    g.path([...line(c.x - r, c.y - r, c.x + r, c.y + r), ...line(c.x - r, c.y + r, c.x + r, c.y - r)], { stroke: p.mark, width: 0.12 });
  }
}

/** The name of a part in the middle of it, upright, as large as the part allows. */
function partName(g: Plot, project: Project, c: BoardComponent, p: Palette): void {
  const fp = findFootprint(project, c.footprintId);
  const fab = fp?.graphics.filter((s) => s.layer === 'fab' && s.kind === 'line') as Extract<FpGraphic, { kind: 'line' }>[] | undefined;
  const reach = (k: 'x' | 'y'): number => (fab?.length ? Math.max(...fab.flatMap((s) => [Math.abs(s[`${k}1`]), Math.abs(s[`${k}2`])])) : Math.max(0.5, ...(fp?.pads.map((q) => Math.abs(q[k]) + 0.4) ?? [])));
  const turned = Math.abs((fpRot(c) % 180) - 90) < 45;
  const [w, h] = turned ? [reach('y') * 2, reach('x') * 2] : [reach('x') * 2, reach('y') * 2];
  const unit = textWidth(c.ref, 1, 'bold');
  // Read along the longer side.
  const along = h > w * 1.2;
  const size = Math.max(0.5, Math.min(2.2, ((along ? h : w) * 0.9) / unit, (along ? w : h) * 0.8));
  g.text(c.x, c.y, c.ref, size, p.ink, { anchor: 'middle', rot: along ? 90 : 0, bold: true });
}

function boardPage(project: Project, side: Side, o: PrintOptions, p: Palette): Page {
  const { board } = project, b = outlineBBox(board.outline), bottom = side === 'bottom';
  const w = b.x2 - b.x1, h = b.y2 - b.y1;
  const { area } = blank(o.paper, o, project, '', p);
  const k = SCALES.find((s) => w * s <= area.w && h * s <= area.h - 8) ?? SCALES[SCALES.length - 1];
  const scale = k >= 1 ? `${k} : 1` : `1 : ${1 / k}`;
  const { page } = blank(o.paper, o, project, `Board, ${bottom ? 'seen from below' : 'seen from above'}, ${scale}`, p);
  const cx = area.x + area.w / 2, cy = area.y + (area.h - 8) / 2;
  const mx = (b.x1 + b.x2) / 2, my = (b.y1 + b.y2) / 2;
  const g = new Plot(page, k, cx + (bottom ? mx : -mx) * k, cy - my * k, bottom);
  for (const path of [board.outline, ...board.cutouts]) if (path.pts.length > 1) g.path(poly(outlineToPoly(path), true), { stroke: p.ink, width: 0.15 });
  const here = board.components.filter((c) => c.side === side);
  // Holes go right through, so those of parts on the other side show as well.
  for (const c of board.components) if (c.side === side || findFootprint(project, c.footprintId)?.pads.some((q) => q.type !== 'smd')) drawFootprint(g, project, c, p, true);
  for (const c of here) drawFootprint(g, project, c, p, false);
  for (const s of board.graphics) {
    if ((s.layer === 'B.SilkS') !== bottom) continue;
    if (s.kind === 'line') g.path(line(s.x1, s.y1, s.x2, s.y2), { stroke: p.silk, width: s.width });
    else if (s.kind === 'circle') g.path(circle(s.cx, s.cy, s.r), { stroke: p.silk, width: s.width });
    else for (const l of textStrokes(s.text, s.x, s.y, { size: s.size, rot: s.rot ?? 0, mirror: bottom })) g.path(poly(l), { stroke: p.silk, width: strokeWidth(s.size) });
  }
  for (const c of here) if (!/^MountingHole/.test(c.footprintId)) partName(g, project, c, p);
  page.items.push({ kind: 'text', x: cx, y: area.y + area.h - 3, text: `${w.toFixed(1)} x ${h.toFixed(1)} mm, ${here.length} part${here.length === 1 ? '' : 's'} on this side. Print without "fit to page" to keep the scale.`, size: 3, color: p.text, anchor: 'middle' });
  return page;
}

// --------------------------------------------------------------------- parts

function partsPages(project: Project, o: PrintOptions, p: Palette): Page[] {
  // Before there is a board the schematic says what is needed.
  const from: Project = project.board.components.length ? project : {
    ...project, board: { ...project.board, components: project.sheets.flatMap((s) => s.components).filter((c) => !findSymbol(project, c.symbolId)?.power).map((c): BoardComponent => ({ id: c.id, ref: c.ref, value: c.value, footprintId: c.footprintId ?? '', x: 0, y: 0, rot: 0, side: 'top', padNets: {}, part: c.part, dnp: c.dnp })) },
  };
  const rows = generateBom(from);
  if (!rows.length) return [];
  const pages: Page[] = [];
  const SIZE = 3.2, LINE = 4.4;
  const cols = [{ name: 'Qty', share: 0.05 }, { name: 'Value', share: 0.16 }, { name: 'References', share: 0.28 }, { name: 'Footprint', share: 0.2 }, { name: 'Part', share: 0.2 }, { name: 'Order no.', share: 0.11 }];
  let page: Page | null = null, area: Area | null = null, y = 0;
  const write = (cells: string[], line_: number, bold = false): void => {
    let x = area!.x;
    cells.forEach((t, i) => {
      const w = cols[i].share * area!.w;
      page!.items.push({ kind: 'text', x, y: line_, text: clip(t, SIZE, w - 2, bold ? 'bold' : 'sans'), size: SIZE, color: p.ink, font: bold ? 'bold' : 'sans' });
      x += w;
    });
  };
  const fresh = (): void => {
    ({ page, area } = blank(o.paper, o, project, 'Parts list', p));
    pages.push(page);
    y = area.y + 3;
    write(cols.map((c) => c.name), y, true);
    page.items.push({ kind: 'path', d: line(area.x, y + 3, area.x + area.w, y + 3), stroke: p.frame, width: 0.25 });
    y += 6.5;
  };
  fresh();
  for (const r of rows) {
    // Long lists of references go over several lines.
    const room = cols[2].share * area!.w - 2, refs: string[] = [''];
    for (const d of r.designators) {
      const next = refs[refs.length - 1] ? `${refs[refs.length - 1]}, ${d}` : d;
      if (textWidth(next, SIZE) > room && refs[refs.length - 1]) refs.push(d);
      else refs[refs.length - 1] = next;
    }
    if (y + refs.length * LINE > area!.y + area!.h) fresh();
    write([String(r.qty), r.comment, refs[0], r.footprint, [r.mpn, r.manufacturer].filter(Boolean).join(', '), r.sku], y);
    for (const more of refs.slice(1)) {
      y += LINE;
      write(['', '', more, '', '', ''], y);
    }
    page!.items.push({ kind: 'path', d: line(area!.x, y + LINE / 2, area!.x + area!.w, y + LINE / 2), stroke: p.frame, width: 0.06 });
    y += LINE + 0.8;
  }
  return pages;
}

// ---------------------------------------------------------------------- all

export function projectPages(project: Project, o: PrintOptions): Page[] {
  const p = o.black ? BLACK : COLORS;
  const pages: Page[] = [];
  if (o.schematic) for (const s of project.sheets) if (!sheetIsEmpty(s)) pages.push(schematicPage(project, s, o, p));
  if (o.board && project.board.components.length) {
    pages.push(boardPage(project, 'top', o, p));
    if (project.board.components.some((c) => c.side === 'bottom')) pages.push(boardPage(project, 'bottom', o, p));
  }
  if (o.parts) pages.push(...partsPages(project, o, p));
  number(pages, p);
  return pages;
}

/** The paper people in this country have in their printer. */
export const homePaper = (language: string): Paper => (/[-_](US|CA|MX|CO|CL|VE|PH|PR|GT|CR|PA|DO|SV|HN|NI)\b/i.test(language) ? 'Letter' : 'A4');
