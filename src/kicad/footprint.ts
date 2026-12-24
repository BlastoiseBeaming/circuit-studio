// A KiCad footprint (a .kicad_mod file, or one placed in a board file) as a
// footprint of this program.
//
// What differs between the two programs:
//  - In a board file a pad's angle and a text's angle are absolute: the
//    footprint's angle is already in them. Here they are relative to the part.
//  - A part on the back is stored by KiCad flipped top to bottom (its local Y
//    negated) with its angle negated. Here a footprint is always described as
//    seen from the top, and a part on the back is mirrored left to right when
//    it is placed. The same copper comes out when the local Y is negated back
//    and the part is turned half a turn more.
import type { FootprintDef, FpGraphic, FpLayer, Pad, PadShape, Side, Solid } from '../core/types';
import { fpToWorld, normDeg, rotatePt } from '../core/geom';
import { bodySolids, padExtents } from '../library/custom';
import { flag, kid, kids, num, nums, points, str, type SxList } from './sexpr';
import { arcThrough, bezier, bulgeOf, drawnArc, type Edge, oldArc, tidy } from './shapes';

export interface Notes {
  /** Count one more of something that was left out or changed, to be said once at the end. */
  add(what: string, who?: string): void;
}

export interface ReadFootprint {
  /** KiCad's name for it, with its library: "Resistor_SMD:R_0603_1608Metric". */
  name: string;
  /** Without an id yet, and without the reference text: that is `refText`. */
  def: Omit<FootprintDef, 'id'>;
  ref: string;
  value: string;
  x: number;
  y: number;
  rot: number;
  side: Side;
  padNets: Record<string, string>;
  /** Where this part's reference is printed, in the footprint's own frame. Absent when it has none on the silkscreen. */
  refText?: { x: number; y: number; rot: number; size: number; hidden: boolean };
  /** Board edges drawn inside the footprint, already on the board. */
  edges: Edge[];
  dnp: boolean;
  locked: boolean;
  /** Everything else KiCad keeps as a named text: "LCSC", "MPN", ... */
  fields: Record<string, string>;
  /** What the schematic calls the pin of each pad, and what kind of pin it is, where the board says. */
  pinNames: Record<string, string>;
  pinTypes: Record<string, string>;
}

const layerOf = (l: string | undefined): FpLayer | 'edge' | null =>
  !l ? null : /\.(SilkS|Silkscreen)$/.test(l) ? 'silk' : /\.Fab$/.test(l) ? 'fab' : /\.(CrtYd|Courtyard)$/.test(l) ? 'courtyard' : l === 'Edge.Cuts' ? 'edge' : null;

const widthOf = (g: SxList, fallback = 0.12): number => {
  const w = num(kid(kid(g, 'stroke'), 'width'), 1, num(kid(g, 'width'), 1, fallback));
  return w > 0 ? w : fallback;
};

/** `(fill solid)`, `(fill yes)`; older polygons had no word and were filled. */
const filled = (g: SxList, fallback: boolean): boolean => {
  const f = kid(g, 'fill');
  if (!f) return fallback;
  const v = str(f, 1) ?? str(kid(f, 'type'), 1);
  return v === 'solid' || v === 'yes' || v === 'outline' || v === 'background';
};

const SHAPES: Record<string, PadShape> = { circle: 'circle', rect: 'rect', oval: 'oval', roundrect: 'roundrect', trapezoid: 'rect' };

/**
 * Read a footprint. `nets` turns the net numbers of a board file into names; without it (a
 * footprint file) pads have no nets. Coordinates of a placed footprint stay where the file has them.
 */
export function readFootprint(node: SxList, nets: Map<number, string> | null, notes: Notes): ReadFootprint {
  const name = str(node, 1) ?? 'footprint';
  const at = kid(node, 'at');
  const x = num(at, 1), y = num(at, 2), angle = num(at, 3);
  const bottom = (str(kid(node, 'layer'), 1) ?? 'F.Cu').startsWith('B.');
  const side: Side = bottom ? 'bottom' : 'top';
  const rot = normDeg(bottom ? angle + 180 : angle);
  const place = { x, y, rot, side };
  /** A point of the file, in this program's frame for the footprint. */
  const fx = (lx: number): number => tidy(lx);
  const fy = (ly: number): number => tidy(bottom ? -ly : ly);
  /** An angle of the file (absolute) as an angle within the footprint. */
  const local = (abs: number): number => tidy(normDeg(bottom ? angle - abs : abs - angle));

  const graphics: FpGraphic[] = [];
  const edges: Edge[] = [];
  const world = (px: number, py: number): { x: number; y: number } => fpToWorld(place, px, py);
  /** A run of straight pieces, on a drawing layer or as board edge. */
  const lines = (layer: FpLayer | 'edge', pts: number[], width: number, closed = false): void => {
    const n = pts.length / 2;
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const j = (i + 1) % n;
      const [x1, y1, x2, y2] = [pts[i * 2], pts[i * 2 + 1], pts[j * 2], pts[j * 2 + 1]];
      if (layer === 'edge') {
        const a = world(x1, y1), b = world(x2, y2);
        edges.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, bulge: 0 });
      } else graphics.push({ kind: 'line', layer, x1, y1, x2, y2, width });
    }
  };
  const mapped = (pts: number[]): number[] => pts.map((v, i) => (i % 2 ? fy(v) : fx(v)));

  let ref = '', value = '';
  let refText: ReadFootprint['refText'];
  const fields: Record<string, string> = {};
  const text = (t: SxList, kind: string, content: string): void => {
    const layer = layerOf(str(kid(t, 'layer'), 1));
    const fx_ = kid(t, 'effects');
    const hidden = flag(t, 'hide', 3) || flag(fx_, 'hide');
    const size = num(kid(kid(fx_, 'font'), 'size'), 1, 1) || 1;
    const p = kid(t, 'at');
    const g = { x: fx(num(p, 1)), y: fy(num(p, 2)), rot: local(num(p, 3)), size };
    if (kind === 'reference') {
      ref = content;
      if (layer === 'silk') refText = { ...g, hidden };
      else if (layer === 'fab' && !hidden) graphics.push({ kind: 'text', layer, text: '%R', x: g.x, y: g.y, size, ...(g.rot ? { rot: g.rot } : {}) });
      return;
    }
    if (kind === 'value') value = content;
    if (hidden || !layer || layer === 'edge') return;
    const shown = kind === 'value' ? '%V' : content.replace(/\$\{REFERENCE\}/g, '%R').replace(/\$\{VALUE\}/g, '%V');
    if (!shown.trim()) return;
    // The reference written a second time on the silkscreen would be taken for the part's label.
    if (layer === 'silk' && shown.includes('%R')) {
      refText ??= { ...g, hidden };
      return;
    }
    graphics.push({ kind: 'text', layer, text: shown, x: g.x, y: g.y, size, ...(g.rot ? { rot: g.rot } : {}) });
  };

  for (const g of node) {
    if (!Array.isArray(g)) continue;
    const kind = g[0];
    if (kind === 'fp_text') {
      text(g, str(g, 1) ?? 'user', str(g, 2) ?? '');
      continue;
    }
    if (kind === 'property') {
      const key = str(g, 1) ?? '', v = str(g, 2) ?? '';
      if (key === 'Reference') text(g, 'reference', v);
      else if (key === 'Value') text(g, 'value', v);
      else if (v && v !== '~' && !key.startsWith('ki_') && key !== 'Footprint' && key !== 'Datasheet' && key !== 'Description') fields[key] = v;
      continue;
    }
    if (typeof kind !== 'string' || !kind.startsWith('fp_')) continue;
    const layer = layerOf(str(kid(g, 'layer'), 1));
    if (!layer) continue;
    const width = widthOf(g);
    const s = kid(g, 'start'), e = kid(g, 'end'), c = kid(g, 'center'), m = kid(g, 'mid');
    if (kind === 'fp_line') {
      lines(layer, mapped([num(s, 1), num(s, 2), num(e, 1), num(e, 2)]), width);
    } else if (kind === 'fp_rect') {
      const [x1, y1, x2, y2] = mapped([num(s, 1), num(s, 2), num(e, 1), num(e, 2)]);
      const pts = [x1, y1, x2, y1, x2, y2, x1, y2];
      if (layer === 'edge') lines(layer, pts, width, true);
      else graphics.push({ kind: 'poly', layer, pts, width, ...(filled(g, false) ? { fill: true } : {}) });
    } else if (kind === 'fp_circle') {
      const [cx, cy, px, py] = mapped([num(c, 1), num(c, 2), num(e, 1), num(e, 2)]);
      const r = tidy(Math.hypot(px - cx, py - cy));
      if (layer === 'edge') {
        const a = world(cx - r, cy), b = world(cx + r, cy);
        edges.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, bulge: 1 }, { x1: b.x, y1: b.y, x2: a.x, y2: a.y, bulge: 1 });
      } else if (r > 0) graphics.push({ kind: 'circle', layer, cx, cy, r, width, ...(filled(g, false) ? { fill: true } : {}) });
    } else if (kind === 'fp_arc') {
      // Old files: `start` is the centre, `end` the point it begins at, and `angle` how far it turns.
      let p: number[];
      if (m) p = [num(s, 1), num(s, 2), num(m, 1), num(m, 2), num(e, 1), num(e, 2)];
      else {
        const o = oldArc(num(s, 1), num(s, 2), num(e, 1), num(e, 2), num(kid(g, 'angle'), 1));
        p = [num(e, 1), num(e, 2), o.mx, o.my, o.ex, o.ey];
      }
      // Not rounded before the arc is worked out: a middle point that is a hair off moves the centre.
      const [sx, sy, mx, my, ex, ey] = p.map((v, i) => (i % 2 && bottom ? -v : v));
      const arc = arcThrough(sx, sy, mx, my, ex, ey);
      if (!arc) lines(layer, [sx, sy, ex, ey].map(tidy), width);
      else if (layer === 'edge') {
        const a = world(sx, sy), b = world(ex, ey);
        // Seen on the board the arc turns the other way when the part is on the back.
        edges.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, bulge: bulgeOf(arc) * (bottom ? -1 : 1) });
      } else graphics.push({ kind: 'arc', layer, ...drawnArc(arc), width });
    } else if (kind === 'fp_poly') {
      const pts = mapped(points(g));
      if (pts.length < 4) continue;
      if (layer === 'edge') lines(layer, pts, width, true);
      else graphics.push({ kind: 'poly', layer, pts, width, ...(filled(g, true) ? { fill: true } : {}) });
    } else if (kind === 'fp_curve') {
      lines(layer, mapped(bezier(points(g))), width);
    }
  }

  const pads: Pad[] = [];
  const padNets: Record<string, string> = {};
  const pinNames: Record<string, string> = {}, pinTypes: Record<string, string> = {};
  for (const p of kids(node, 'pad')) {
    const pad = readPad(p, bottom, angle, local, fy, notes, name);
    if (!pad) continue;
    pads.push(pad);
    const called = str(kid(p, 'pinfunction'), 1), kindOf = str(kid(p, 'pintype'), 1);
    if (pad.number && called) pinNames[pad.number] ??= called;
    if (pad.number && kindOf) pinTypes[pad.number] ??= kindOf;
    const net = kid(p, 'net');
    if (!net || pad.type === 'npth' || !pad.number) continue;
    // (net 3 "GND"), or since KiCad 10 only the name.
    const named = str(net, 2) ?? (/^\d+$/.test(str(net, 1) ?? '') ? nets?.get(num(net, 1)) : str(net, 1));
    if (named) padNets[pad.number] = named;
  }
  if (kids(node, 'zone').length) notes.add('areas without copper drawn inside a footprint', name);

  const attr = kid(node, 'attr');
  const words = attr ? attr.slice(1).filter((w): w is string => typeof w === 'string') : [];
  const copper = pads.filter((p) => p.type !== 'npth');
  const smd = words.includes('smd') || (!words.includes('through_hole') && copper.length > 0 && copper.every((p) => p.type === 'smd'));
  const descr = str(kid(node, 'descr'), 1);
  const tags = str(kid(node, 'tags'), 1);
  const def: Omit<FootprintDef, 'id'> = {
    name: name.includes(':') ? name.slice(name.indexOf(':') + 1) : name,
    ...(descr ? { description: descr } : {}),
    ...(tags ? { keywords: tags.split(/\s+/).filter(Boolean).slice(0, 12) } : {}),
    pads,
    graphics,
    model: { solids: body(pads, graphics, smd) },
    smd,
    source: 'kicad',
  };
  return {
    name, def, ref, value, x, y, rot, side, padNets, refText, edges, fields, pinNames, pinTypes,
    dnp: words.includes('dnp') || flag(node, 'dnp'),
    locked: flag(node, 'locked'),
  };
}

function readPad(p: SxList, bottom: boolean, angle: number, local: (abs: number) => number, fy: (y: number) => number, notes: Notes, who: string): Pad | null {
  const kind = str(p, 2) ?? 'smd';
  const layers = (kid(p, 'layers') ?? []).slice(1).filter((l): l is string => typeof l === 'string');
  const onCopper = layers.some((l) => /(^|\.)Cu$/.test(l));
  // Openings in the paste stencil are written as pads without copper.
  if (!onCopper && kind !== 'np_thru_hole') return null;
  const type: Pad['type'] = kind === 'np_thru_hole' ? 'npth' : kind === 'thru_hole' ? 'thru' : 'smd';
  const at = kid(p, 'at');
  const size = nums(kid(p, 'size'));
  let w = size[0] ?? 1, h = size[1] ?? w;
  let shapeWord = str(p, 3) ?? 'rect';
  if (shapeWord === 'custom') {
    shapeWord = str(kid(kid(p, 'options'), 'anchor'), 1) === 'circle' ? 'circle' : 'rect';
    notes.add('pads with a drawn shape, taken as their basic shape', who);
  } else if (shapeWord === 'trapezoid') notes.add('trapezoid pads, taken as rectangles', who);
  const shape: PadShape = SHAPES[shapeWord] ?? 'rect';
  if (shape === 'circle') h = w = Math.min(w, h);
  let rot = local(num(at, 3));
  // KiCad places a pad by its hole; the copper may be set off from it, along the pad's own axes.
  const set = type === 'smd' ? undefined : kid(kid(p, 'drill'), 'offset');
  const shift = set ? rotatePt(num(set, 1), num(set, 2), num(at, 3) - angle) : { x: 0, y: 0 };
  const hole = { x: tidy(num(at, 1)), y: fy(num(at, 2)) };
  const pad: Pad = { number: str(p, 1) ?? '', type, shape, x: tidy(num(at, 1) + shift.x), y: fy(num(at, 2) + shift.y), w, h };
  if (type === 'smd') {
    if (!layers.some((l) => l === (bottom ? 'B.Cu' : 'F.Cu') || l === '*.Cu' || l === 'F&B.Cu')) notes.add('pads on the side opposite to their part, moved to the part\'s side', who);
    if (kind === 'connect' || !layers.some((l) => /Paste$/.test(l))) pad.noPaste = true;
  } else {
    const d = kid(p, 'drill');
    const dn = nums(d);
    let dw = dn[0] ?? 0, dh = dn[1] ?? dw;
    if (!(dw > 0)) dw = dh = type === 'npth' ? Math.min(w, h) : Math.min(w, h) * 0.6;
    if (Math.abs(dw - dh) > 1e-6) {
      // A slot. Here it has to run along the pad's longer side.
      const alongX = dw > dh;
      if (Math.abs(w - h) < 1e-6 && alongX) rot = tidy(normDeg(rot + 90));
      if (Math.abs(w - h) < 1e-6 || alongX === w > h) {
        pad.drill = Math.min(dw, dh);
        pad.slotLength = Math.max(dw, dh);
      } else {
        pad.drill = Math.min(dw, dh);
        notes.add('slots across the short side of their pad, taken as round holes', who);
      }
    } else pad.drill = dw;
  }
  if (shape === 'roundrect') pad.rratio = num(kid(p, 'roundrect_rratio'), 1, 0.25);
  // A pad looks the same turned half a turn; a round one at any angle.
  if (shape === 'circle' && !pad.slotLength) rot = 0;
  else if (rot >= 180) rot = tidy(rot - 180);
  if (rot) pad.rot = rot;
  // The hole as seen from the middle of the copper, in the pad's own frame as it is turned in the end.
  const off = rotatePt(hole.x - pad.x, hole.y - pad.y, -rot);
  if (Math.abs(off.x) > 1e-6) pad.holeX = tidy(off.x);
  if (Math.abs(off.y) > 1e-6) pad.holeY = tidy(off.y);
  return pad;
}

/** A plain body for the 3D view: as large as the part is drawn, as tall as such a part usually is. */
function body(pads: Pad[], graphics: FpGraphic[], smd: boolean): Solid[] {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const grow = (x: number, y: number): void => {
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  };
  const drawn = (layer: FpLayer): void => {
    for (const g of graphics) {
      if (g.layer !== layer) continue;
      if (g.kind === 'line') {
        grow(g.x1, g.y1);
        grow(g.x2, g.y2);
      } else if (g.kind === 'poly') for (let i = 0; i < g.pts.length; i += 2) grow(g.pts[i], g.pts[i + 1]);
      else if (g.kind === 'circle' || g.kind === 'arc') {
        grow(g.cx - g.r, g.cy - g.r);
        grow(g.cx + g.r, g.cy + g.r);
      }
    }
  };
  drawn('fab');
  if (!(x2 > x1 && y2 > y1)) {
    for (const p of pads) {
      const b = padExtents(p);
      grow(b.x1, b.y1);
      grow(b.x2, b.y2);
    }
  }
  if (!(x2 > x1 && y2 > y1)) return [];
  const w = tidy(x2 - x1), l = tidy(y2 - y1);
  // Chip parts are flat, larger ones taller; nothing here knows the real height.
  const h = tidy(Math.max(0.4, Math.min(smd ? 2.5 : 8, Math.min(w, l) * (smd ? 0.5 : 0.8))));
  const solids = bodySolids(pads, { w, l, h });
  if (solids[0]?.kind === 'box') solids[0] = { ...solids[0], x: tidy((x1 + x2) / 2), y: tidy((y1 + y2) / 2) };
  return solids;
}

