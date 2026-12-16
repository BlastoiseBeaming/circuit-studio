// Paints what a finished board face looks like (solder mask, copper showing
// through it, exposed pads, silkscreen) onto a canvas, used as the texture of
// the board's top and bottom faces in the 3D view.
import type { BoardComponent, FootprintDef, FpGraphic, Project, Side } from '../core/types';
import { outlineBBox, rotatePt } from '../core/geom';
import { padPrim, primOutline, trackPrim, viaPrim } from '../core/shapes';
import { placedGraphics } from '../core/labels';
import { strokeWidth, textStrokes } from '../core/strokeFont';
import { findFootprint } from '../library';

export interface MaskStyle {
  id: string;
  label: string;
  mask: string;
  /** Mask colour where copper lies underneath. */
  maskOverCopper: string;
  silk: string;
}

export const MASK_STYLES: MaskStyle[] = [
  { id: 'green', label: 'Green', mask: '#14592f', maskOverCopper: '#1f7a43', silk: '#f2f2ec' },
  { id: 'black', label: 'Black', mask: '#141516', maskOverCopper: '#232527', silk: '#f2f2ec' },
  { id: 'blue', label: 'Blue', mask: '#123a78', maskOverCopper: '#1b55a8', silk: '#f2f2ec' },
  { id: 'red', label: 'Red', mask: '#8a1a1a', maskOverCopper: '#b52a26', silk: '#f2f2ec' },
  { id: 'purple', label: 'Purple', mask: '#3d1d66', maskOverCopper: '#59309a', silk: '#f2f2ec' },
  { id: 'white', label: 'White', mask: '#dcdcd6', maskOverCopper: '#eeeee8', silk: '#161616' },
];

export const FINISH_COLOR = '#d9b65a';

export interface BoardTexture {
  canvas: HTMLCanvasElement;
  /** Board-space rectangle the canvas covers. */
  x: number;
  y: number;
  w: number;
  h: number;
}

function poly(ctx: CanvasRenderingContext2D, pts: number[]): void {
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath();
}

function drawGraphic(ctx: CanvasRenderingContext2D, g: FpGraphic, c: BoardComponent): void {
  switch (g.kind) {
    case 'line':
      ctx.lineWidth = g.width;
      ctx.beginPath();
      ctx.moveTo(g.x1, g.y1);
      ctx.lineTo(g.x2, g.y2);
      ctx.stroke();
      break;
    case 'circle':
      ctx.lineWidth = g.width;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, g.r, 0, Math.PI * 2);
      if (g.fill) ctx.fill();
      ctx.stroke();
      break;
    case 'arc': {
      ctx.lineWidth = g.width;
      let sweep = (((g.a1 - g.a0) % 360) + 360) % 360;
      if (sweep === 0) sweep = 360;
      ctx.beginPath();
      const n = Math.max(4, Math.ceil(sweep / 8));
      for (let i = 0; i <= n; i++) {
        const p = rotatePt(g.r, 0, g.a0 + (sweep * i) / n);
        if (i === 0) ctx.moveTo(g.cx + p.x, g.cy + p.y);
        else ctx.lineTo(g.cx + p.x, g.cy + p.y);
      }
      ctx.stroke();
      break;
    }
    case 'poly':
      ctx.lineWidth = g.width;
      poly(ctx, g.pts);
      if (g.fill) ctx.fill();
      ctx.stroke();
      break;
    case 'text': {
      const text = g.text.replace(/%R/g, () => c.ref).replace(/%V/g, () => c.value);
      strokeText(ctx, text, g.x, g.y, g.size, g.rot ?? 0, false);
      break;
    }
  }
}

/** Text in the same single-stroke font the Gerber export uses. */
function strokeText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, rot: number, mirror: boolean): void {
  ctx.lineWidth = strokeWidth(size);
  ctx.beginPath();
  for (const pl of textStrokes(text, x, y, { size, rot, mirror })) {
    ctx.moveTo(pl[0], pl[1]);
    for (let i = 2; i < pl.length; i += 2) ctx.lineTo(pl[i], pl[i + 1]);
  }
  ctx.stroke();
}

/** Draw one face of the board as seen from the TOP (the bottom face is not mirrored here). */
export function paintBoardFace(project: Project, side: Side, style: MaskStyle, maxPx = 4096): BoardTexture {
  const board = project.board;
  const bb = outlineBBox(board.outline);
  const w = Math.max(bb.x2 - bb.x1, 1);
  const h = Math.max(bb.y2 - bb.y1, 1);
  const scale = Math.max(4, Math.min(48, maxPx / Math.max(w, h)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(w * scale));
  canvas.height = Math.max(2, Math.round(h * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.scale(canvas.width / w, canvas.height / h);
  ctx.translate(-bb.x1, -bb.y1);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  ctx.fillStyle = style.mask;
  ctx.fillRect(bb.x1, bb.y1, w, h);

  const layer = side === 'top' ? 'F.Cu' : 'B.Cu';
  const placed: { c: BoardComponent; fp: FootprintDef }[] = [];
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    if (fp) placed.push({ c, fp });
  }
  const onThisSide = (c: BoardComponent) => (c.side === 'bottom' ? 'bottom' : 'top') === side;

  // Copper under the mask.
  ctx.fillStyle = style.maskOverCopper;
  ctx.strokeStyle = style.maskOverCopper;
  for (const z of board.zones) {
    if (z.layer !== layer) continue;
    for (const region of z.filled ?? []) {
      ctx.beginPath();
      for (const ring of region) {
        ctx.moveTo(ring[0], ring[1]);
        for (let i = 2; i < ring.length; i += 2) ctx.lineTo(ring[i], ring[i + 1]);
        ctx.closePath();
      }
      ctx.fill('evenodd');
    }
  }
  for (const t of board.tracks) {
    if (t.layer !== layer) continue;
    poly(ctx, primOutline(trackPrim(t), 6));
    ctx.fill();
  }
  for (const v of board.vias) {
    poly(ctx, primOutline(viaPrim(v), 6));
    ctx.fill();
  }

  // Exposed pads (mask openings) in the surface-finish colour.
  ctx.fillStyle = FINISH_COLOR;
  for (const { c, fp } of placed) {
    for (const pad of fp.pads) {
      if (pad.type === 'npth') continue;
      if (pad.type === 'smd' && !onThisSide(c)) continue;
      poly(ctx, primOutline(padPrim(c, pad), 6));
      ctx.fill();
    }
  }

  // Silkscreen.
  ctx.fillStyle = style.silk;
  ctx.strokeStyle = style.silk;
  for (const { c, fp } of placed) {
    if (!onThisSide(c)) continue;
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate((-c.rot * Math.PI) / 180);
    if (c.side === 'bottom') ctx.scale(-1, 1);
    for (const g of placedGraphics(c, fp)) if (g.layer === 'silk') drawGraphic(ctx, g, c);
    ctx.restore();
  }
  const silkLayer = side === 'top' ? 'F.SilkS' : 'B.SilkS';
  for (const g of board.graphics) {
    if (g.layer !== silkLayer) continue;
    if (g.kind === 'line') {
      ctx.lineWidth = g.width;
      ctx.beginPath();
      ctx.moveTo(g.x1, g.y1);
      ctx.lineTo(g.x2, g.y2);
      ctx.stroke();
    } else if (g.kind === 'circle') {
      ctx.lineWidth = g.width;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, g.r, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      strokeText(ctx, g.text, g.x, g.y, g.size, g.rot ?? 0, side === 'bottom');
    }
  }
  return { canvas, x: bb.x1, y: bb.y1, w, h };
}
