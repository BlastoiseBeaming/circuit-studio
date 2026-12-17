// Parts made by the person: a symbol from a list of pins, and a footprint from
// the dimensions in a datasheet or drawn pad by pad. Everything here is plain
// data in, plain data out; the dialog is ui/PartEditor.tsx and the shelf the
// finished parts stand on is ownParts.ts.
import type { BoardComponent, FootprintDef, FpGraphic, Pad, PartInfo, PinType, Rot, Solid, SymbolDef } from '../core/types';
import { rotatePt } from '../core/geom';
import { padPrim, primGap } from '../core/shapes';
import { boxSymbol, type BoxPin, builtinSymbols } from './symbols';
import { COLORS } from './footprints';

export type PinSide = 'left' | 'right' | 'top' | 'bottom';

export interface OwnPin {
  number: string;
  name: string;
  type: PinType;
  side: PinSide;
}

export interface Body {
  /** Extent in X, in Y, and height above the board, mm. */
  w: number;
  l: number;
  h: number;
}

export interface OwnPart {
  /** Also the id of its symbol and its footprint in a project. */
  id: string;
  /** What it is called in the library, and its value on the sheet. */
  name: string;
  refPrefix: string;
  description?: string;
  pins: OwnPin[];
  /** Drawn like this library symbol instead of as a box. Its pin numbers have to be the same. */
  drawnAs?: string;
  pads: Pad[];
  body: Body;
  /** Outlines of a footprint it was taken from. Absent: drawn from the body and the pads. */
  graphics?: FpGraphic[];
  /** The orderable part, if one was attached. */
  part?: PartInfo;
  changedAt: number;
}

export const OWN = 'own:';
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------- pins

/** The electrical type a pin most likely has, going by its name. The person can change it. */
export function guessPinType(name: string): PinType {
  const n = name.replace(/^~\{?|\}$/g, '').trim().toUpperCase();
  if (/^(NC|N\.C\.?|DNC|N\/C)$/.test(n)) return 'no_connect';
  if (/^(VOUT|VREG|VREF_?OUT|LDO_?OUT)\d*$/.test(n)) return 'power_out';
  if (/^([ADP]?GND|VSS|VEE|EP|EPAD|PAD|THERMAL)(?![A-Z])/.test(n) || /^([AD]?V(CC|DD|IN|BAT|BUS|SYS|S)|V\+|V-|VDDIO|VIO)(?![A-Z])/.test(n)) return 'power_in';
  if (/^(OUT|TX|TXD|DO|MISO|SDO|INT|IRQ|PG|PGOOD|DRDY)(?![A-Z])/.test(n)) return 'output';
  if (/^(IN|EN|CE|CS|SS|SCK|SCLK|CLK|RST|RESET|NRST|RX|RXD|DI|MOSI|SDI|SCL|FB|ADDR|SHDN|OE|WR|RD)(?![A-Z])/.test(n)) return 'input';
  if (/^(SDA|GPIO|IO|DQ|D\d|P[A-Z]?\d|DP|DM|D\+|D-)/.test(n)) return 'bidirectional';
  return 'passive';
}

const isGround = (name: string): boolean => /^([ADP]?GND|VSS|VEE|EP|EPAD|PAD|THERMAL)/i.test(name);

/** Sides for the pins of a box: what goes in on the left, what comes out on the right, as drawings are read. */
export function arrangePins(pins: OwnPin[]): OwnPin[] {
  if (pins.every((p) => p.type === 'passive' || p.type === 'unspecified')) {
    // Nothing is known about them: as on the part itself, down the left side and up the right.
    const half = Math.ceil(pins.length / 2);
    return [...pins.slice(0, half).map((p) => ({ ...p, side: 'left' as const })), ...pins.slice(half).reverse().map((p) => ({ ...p, side: 'right' as const }))];
  }
  const rank = (p: OwnPin): number => (p.type === 'power_in' ? (isGround(p.name) ? 3 : 0) : p.type === 'input' ? 1 : p.type === 'power_out' ? 0 : p.type === 'output' ? 1 : p.type === 'no_connect' ? 4 : 2);
  const left = pins.filter((p) => p.type === 'power_in' || p.type === 'input');
  const right = pins.filter((p) => p.type === 'power_out' || p.type === 'output');
  for (const p of pins) {
    if (left.includes(p) || right.includes(p)) continue;
    (right.length <= left.length ? right : left).push(p);
  }
  const order = (l: OwnPin[], side: PinSide): OwnPin[] => l.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(({ p }) => ({ ...p, side }));
  return [...order(left, 'left'), ...order(right, 'right')];
}

/**
 * Read a list of pins as it is copied from a datasheet: one pin per line, number and name in either
 * order, or names only, which are then numbered. "3, 6  GND" gives two pins.
 */
export function parsePinList(text: string): OwnPin[] {
  const out: OwnPin[] = [];
  const isNumber = (s: string): boolean => /^(\d{1,3}|[A-Z]{1,2}\d{1,2})$/.test(s);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const words = line.split(/[\s,;:|=]+/).filter(Boolean);
    const numbers: string[] = [];
    while (words.length && isNumber(words[0]) && (words.length > 1 || /^\d+$/.test(words[0]))) numbers.push(words.shift()!);
    let name = words.shift() ?? '';
    // "VCC 8": the number comes second.
    if (!numbers.length && words.length && /^\d{1,3}$/.test(words[0])) numbers.push(words.shift()!);
    if (!numbers.length) numbers.push(String(out.length + 1));
    if (!name) name = '~';
    const said = (words.join(' ').toLowerCase().match(/\b(input|output|bidirectional|passive|power)\b/) ?? [])[1];
    const type: PinType = said === 'power' ? 'power_in' : said ? (said as PinType) : guessPinType(name);
    for (const number of numbers) out.push({ number, name, type, side: 'left' });
  }
  return arrangePins(out);
}

// ------------------------------------------------------------------- pads

export interface PackageSpec {
  /** Two pads; two rows; four sides; or a grid of holes or pads. */
  layout: 'two' | 'dual' | 'quad' | 'grid';
  mount: 'smd' | 'thru';
  /** Pins in all, for `dual`. */
  pins: number;
  /** `quad`: pins on the left (and right), and at the bottom (and top). `grid`: rows and columns. */
  rows: number;
  cols: number;
  /** Distance between neighbouring pins. */
  pitch: number;
  /** Distance between the pad centres of opposite sides, in X and (for `quad`) in Y. */
  spanX: number;
  spanY: number;
  /** Pad size: along the pin, and across it. */
  padL: number;
  padW: number;
  drill: number;
  /** Heat pad in the middle; 0 for none. */
  epW: number;
  epL: number;
}

export const DEFAULT_SPEC: PackageSpec = { layout: 'dual', mount: 'smd', pins: 8, rows: 4, cols: 4, pitch: 1.27, spanX: 4.95, spanY: 4.95, padL: 1.95, padW: 0.6, drill: 0.8, epW: 0, epL: 0 };

/** What is wrong with the figures, in words; empty when pads can be made from them. */
export function specProblem(s: PackageSpec): string {
  const pos = (v: number, what: string): string => (v > 0 && Number.isFinite(v) ? '' : `${what} has to be larger than 0.`);
  const whole = (v: number, what: string, max: number): string => (Number.isInteger(v) && v > 0 && v <= max ? '' : `${what} has to be a whole number from 1 to ${max}.`);
  if (s.layout === 'dual' && (!Number.isInteger(s.pins) || s.pins < 2 || s.pins > 200 || s.pins % 2)) return 'The number of pins has to be even, from 2 to 200.';
  return (s.layout === 'quad' || s.layout === 'grid' ? whole(s.rows, s.layout === 'grid' ? 'Rows' : 'Pins at the left', 60) || whole(s.cols, s.layout === 'grid' ? 'Columns' : 'Pins at the bottom', 60) : '')
    || (s.layout !== 'two' ? pos(s.pitch, 'The pitch') : '')
    || (s.layout !== 'grid' ? pos(s.spanX, 'The distance between the rows') : '')
    || (s.layout === 'quad' ? pos(s.spanY, 'The distance between top and bottom') : '')
    || pos(s.padL, 'The pad length') || pos(s.padW, 'The pad width')
    || (s.mount === 'thru' ? pos(s.drill, 'The hole') || (s.drill >= Math.min(s.padL, s.padW) ? 'The hole has to be smaller than the pad.' : '') : '')
    || (s.epW < 0 || s.epL < 0 || !s.epW !== !s.epL ? 'The heat pad needs both a width and a length, or neither.' : '');
}

/** Pads from datasheet dimensions. Pin 1 is top-left and the numbers run counter-clockwise; a grid is numbered row by row. */
export function padsFor(s: PackageSpec): Pad[] {
  const pads: Pad[] = [];
  const add = (x: number, y: number, w: number, h: number): void => {
    const number = String(pads.length + 1);
    if (s.mount === 'thru') pads.push({ number, type: 'thru', shape: number === '1' ? 'rect' : w === h ? 'circle' : 'oval', x: r3(x), y: r3(y), w, h, drill: s.drill });
    else pads.push({ number, type: 'smd', shape: 'roundrect', rratio: 0.2, x: r3(x), y: r3(y), w, h });
  };
  const row = (n: number, i: number): number => (i - (n - 1) / 2) * s.pitch;
  if (s.layout === 'two') {
    add(-s.spanX / 2, 0, s.padL, s.padW);
    add(s.spanX / 2, 0, s.padL, s.padW);
  } else if (s.layout === 'dual') {
    const n = s.pins / 2;
    for (let i = 0; i < n; i++) add(-s.spanX / 2, row(n, i), s.padL, s.padW);
    for (let i = 0; i < n; i++) add(s.spanX / 2, -row(n, i), s.padL, s.padW);
  } else if (s.layout === 'quad') {
    for (let i = 0; i < s.rows; i++) add(-s.spanX / 2, row(s.rows, i), s.padL, s.padW);
    for (let i = 0; i < s.cols; i++) add(row(s.cols, i), s.spanY / 2, s.padW, s.padL);
    for (let i = 0; i < s.rows; i++) add(s.spanX / 2, -row(s.rows, i), s.padL, s.padW);
    for (let i = 0; i < s.cols; i++) add(-row(s.cols, i), -s.spanY / 2, s.padW, s.padL);
  } else {
    for (let r = 0; r < s.rows; r++) for (let c = 0; c < s.cols; c++) add(row(s.cols, c), row(s.rows, r), s.padL, s.padW);
  }
  if (s.epW > 0 && s.epL > 0) pads.push({ number: String(pads.length + 1), type: 'smd', shape: 'rect', x: 0, y: 0, w: s.epW, h: s.epL });
  return pads;
}

/** Extent of one pad, turned as it is. */
export function padExtents(p: Pad): { x1: number; y1: number; x2: number; y2: number } {
  const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => rotatePt((sx * p.w) / 2, (sy * p.h) / 2, p.rot ?? 0));
  return { x1: p.x + Math.min(...c.map((q) => q.x)), x2: p.x + Math.max(...c.map((q) => q.x)), y1: p.y + Math.min(...c.map((q) => q.y)), y2: p.y + Math.max(...c.map((q) => q.y)) };
}

/** A body that suits the pads, for when the person has not said. */
export function guessBody(pads: Pad[], h = 1): Body {
  if (!pads.length) return { w: 2, l: 2, h };
  const xs = pads.map((p) => p.x), ys = pads.map((p) => p.y), small = Math.min(...pads.map((p) => Math.min(p.w, p.h)));
  const w = Math.max(...xs) - Math.min(...xs), l = Math.max(...ys) - Math.min(...ys);
  return { w: r3(Math.max(w - small, w * 0.75, 1)), l: r3(Math.max(l + small, 1)), h };
}

const SILK = 0.12, GAP = 0.2;

/** Outlines from the body and the pads: printed lines that keep off the solder, a mark at pin 1, and the room the part takes. */
export function drawOutline(pads: Pad[], body: Body): FpGraphic[] {
  const hw = body.w / 2, hl = body.l / 2;
  const boxes = pads.map(padExtents);
  const out: FpGraphic[] = [];
  const line = (layer: FpGraphic['layer'], x1: number, y1: number, x2: number, y2: number, width: number): void => {
    out.push({ kind: 'line', layer, x1: r3(x1), y1: r3(y1), x2: r3(x2), y2: r3(y2), width });
  };
  // Each side of the body, less the stretches where it would run over a pad.
  const keep = GAP + SILK / 2;
  const side = (fixed: number, from: number, to: number, across: boolean): void => {
    const cuts = boxes.map((b) => (across ? [b.y1, b.y2, b.x1, b.x2] : [b.x1, b.x2, b.y1, b.y2])).filter(([a, b]) => a - keep < fixed && b + keep > fixed).map(([, , a, b]) => [a - keep, b + keep]).sort((a, b) => a[0] - b[0]);
    let at = from;
    for (const [a, b] of [...cuts, [to, to]]) {
      const end = Math.min(a, to);
      if (end - at > 0.2) {
        if (across) line('silk', at, fixed, end, fixed, SILK);
        else line('silk', fixed, at, fixed, end, SILK);
      }
      at = Math.max(at, b);
    }
  };
  const o = SILK / 2 + 0.05;
  side(-hl - o, -hw - o, hw + o, true);
  side(hl + o, -hw - o, hw + o, true);
  side(-hw - o, -hl - o, hl + o, false);
  side(hw + o, -hl - o, hl + o, false);
  const x1 = Math.min(-hw, ...boxes.map((b) => b.x1)), x2 = Math.max(hw, ...boxes.map((b) => b.x2)), y1 = Math.min(-hl, ...boxes.map((b) => b.y1)), y2 = Math.max(hl, ...boxes.map((b) => b.y2));
  const first = pads.findIndex((p) => p.number === '1' || p.number === 'A1');
  if (first >= 0 && pads.filter((p) => p.type !== 'npth').length > 2) {
    // Beside the first pad, on the side away from the body.
    const b = boxes[first], p = pads[first];
    const away = b.x2 - b.x1 >= b.y2 - b.y1 - 1e-6 ? { x: p.x <= 0 ? b.x1 - 0.35 : b.x2 + 0.35, y: p.y } : { x: p.x, y: p.y <= 0 ? b.y1 - 0.35 : b.y2 + 0.35 };
    out.push({ kind: 'circle', layer: 'silk', cx: r3(away.x), cy: r3(away.y), r: 0.12, width: 0.2, fill: true });
  }
  const rect = (layer: FpGraphic['layer'], a: number, b: number, c: number, d: number, w: number): void => {
    line(layer, a, b, c, b, w);
    line(layer, c, b, c, d, w);
    line(layer, c, d, a, d, w);
    line(layer, a, d, a, b, w);
  };
  rect('fab', -hw, -hl, hw, hl, 0.1);
  rect('courtyard', x1 - 0.25, y1 - 0.25, x2 + 0.25, y2 + 0.25, 0.05);
  const size = Math.min(1, Math.max(0.6, body.l / 4));
  out.push({ kind: 'text', layer: 'silk', x: 0, y: r3(y1 - 0.4 - size / 2), text: '%R', size }, { kind: 'text', layer: 'fab', x: 0, y: 0, text: '%V', size: r3(Math.min(0.8, Math.max(0.3, body.w / 6))) });
  return out;
}

/** A plain body with its leads, for the 3D view and the STEP file. */
export function bodySolids(pads: Pad[], body: Body): Solid[] {
  if (!(body.h > 0)) return [];
  const out: Solid[] = [{ kind: 'box', x: 0, y: 0, z: 0.05, w: body.w, l: body.l, h: r3(Math.max(0.05, body.h - 0.05)), color: COLORS.body }];
  for (const p of pads) {
    if (p.type === 'npth') continue;
    if (p.type === 'thru') {
      const d = Math.max(0.2, (p.drill ?? 0.8) * 0.7);
      out.push({ kind: 'cyl', x: p.x, y: p.y, z: -2.6, d: r3(d), h: 2.7, color: COLORS.lead });
      continue;
    }
    const b = padExtents(p);
    if (b.x1 >= -body.w / 2 && b.x2 <= body.w / 2 && b.y1 >= -body.l / 2 && b.y2 <= body.l / 2) continue;
    out.push({ kind: 'box', x: p.x, y: p.y, z: 0, w: r3((b.x2 - b.x1) * 0.8), l: r3((b.y2 - b.y1) * 0.8), h: 0.15, color: COLORS.lead });
  }
  return out;
}

// ------------------------------------------------------- whole part

export function partSymbol(p: OwnPart, like?: SymbolDef): SymbolDef {
  if (like && p.drawnAs) {
    const { defaultFootprint: _f, ...rest } = like;
    return { ...rest, id: p.id, name: p.name, refPrefix: p.refPrefix, defaultValue: p.name, description: p.description, source: 'custom' };
  }
  const on = (side: PinSide): BoxPin[] => p.pins.filter((k) => k.side === side).map((k) => [k.number, k.name || '~', k.type]);
  return boxSymbol({ id: p.id, name: p.name, refPrefix: p.refPrefix, value: p.name, description: p.description, left: on('left'), right: on('right'), top: on('top'), bottom: on('bottom'), source: 'custom' });
}

export function partFootprint(p: OwnPart): FootprintDef {
  return {
    id: p.id, name: p.name, description: p.description || `${p.name}, own footprint`, pads: p.pads,
    graphics: p.graphics ?? drawOutline(p.pads, p.body), model: { solids: bodySolids(p.pads, p.body) },
    smd: p.pads.some((k) => k.type === 'smd') && !p.pads.some((k) => k.type === 'thru' && k.drill), source: 'custom',
  };
}

const sideOf = (dir: Rot): PinSide => (dir === 0 ? 'left' : dir === 180 ? 'right' : dir === 270 ? 'top' : 'bottom');

/** An own part that starts as a copy of something in the library or in the design. */
export function partFrom(id: string, name: string, sym: SymbolDef | undefined, fp: FootprintDef | undefined, extra: Partial<OwnPart> = {}): OwnPart {
  const place = (p: { x: number; y: number; dir: Rot }): number => [0, 180, 270, 90].indexOf(p.dir) * 1e4 + (p.dir === 0 || p.dir === 180 ? p.y : p.x);
  const pins = [...(sym?.pins ?? [])].sort((a, b) => place(a) - place(b)).map((p): OwnPin => ({ number: p.number, name: p.name === '~' ? '' : p.name, type: p.type, side: sideOf(p.dir) }));
  // Which library drawing it has, if any. A box with named pins is drawn again from the pins.
  const numbers = (s: SymbolDef): string => s.pins.map((p) => p.number).sort().join();
  const look = !sym || (!sym.hidePinNames && sym.shapes[0]?.kind === 'rect') ? undefined
    : Object.values(builtinSymbols()).find((b) => !b.power && numbers(b) === numbers(sym) && JSON.stringify(b.shapes) === JSON.stringify(sym.shapes))?.id;
  const pads = (fp?.pads ?? []).map((p) => ({ ...p }));
  const solid = fp?.model?.solids.find((s) => s.kind === 'box');
  const fab = fp?.graphics.filter((g) => g.layer === 'fab' && g.kind === 'line') as Extract<FpGraphic, { kind: 'line' }>[] | undefined;
  const reach = (k: 'x' | 'y'): number => 2 * Math.max(...fab!.flatMap((g) => [Math.abs(g[`${k}1`]), Math.abs(g[`${k}2`])]));
  const body: Body = solid?.kind === 'box' && !solid.rot ? { w: r3(solid.w), l: r3(solid.l), h: r3(solid.z + solid.h) } : fab?.length ? { w: r3(reach('x')), l: r3(reach('y')), h: 1 } : guessBody(pads);
  return {
    id, name, refPrefix: sym?.refPrefix ?? 'U', description: sym?.description ?? fp?.description, pins, ...(look ? { drawnAs: look } : {}), pads, body,
    ...(fp?.graphics.length ? { graphics: fp.graphics } : {}), changedAt: 0, ...extra,
  };
}

/** A part lying at the origin, to measure its pads. */
const HERE = { x: 0, y: 0, rot: 0, side: 'top' } as BoardComponent;

export interface PartFault {
  severity: 'error' | 'warning';
  text: string;
}

/** Everything that would make the part wrong or useless, worst first. Errors keep it from being saved. */
export function checkPart(p: OwnPart): PartFault[] {
  const out: PartFault[] = [];
  const error = (text: string): void => void out.push({ severity: 'error', text });
  const warn = (text: string): void => void out.push({ severity: 'warning', text });
  const some = (l: string[]): string => `${l.slice(0, 6).join(', ')}${l.length > 6 ? ` and ${l.length - 6} more` : ''}`;
  if (!p.name.trim()) error('Give the part a name.');
  if (!/^[A-Za-z]{1,4}$/.test(p.refPrefix)) error('The reference has to be one to four letters, like U or Q.');
  const twice = (l: string[]): string[] => [...new Set(l.filter((n, i) => l.indexOf(n) !== i))];
  const numbers = p.pins.map((k) => k.number.trim());
  if (numbers.some((n) => !n)) error('Every pin needs a number.');
  const double = twice(numbers.filter(Boolean));
  if (double.length) error(`Pin ${some(double)} is there more than once.`);
  const bad = p.pads.filter((k) => !(k.w > 0) || !(k.h > 0) || ![k.x, k.y, k.w, k.h].every(Number.isFinite));
  if (bad.length) error(`Pad ${some(bad.map((k) => k.number || '(no number)'))} has no size.`);
  const thin = p.pads.filter((k) => k.type === 'thru' && !((k.drill ?? 0) > 0 && (k.drill ?? 0) < Math.min(k.w, k.h)));
  if (thin.length) error(`Pad ${some(thin.map((k) => k.number || '(no number)'))} needs a hole smaller than the pad.`);
  if (p.pads.some((k) => k.type === 'npth' && !((k.drill ?? 0) > 0))) error('A plain hole needs a diameter.');
  if (!p.pins.length && !p.pads.length) error('The part has neither pins nor pads yet.');
  const copper = p.pads.filter((k) => k.type !== 'npth');
  const nameless = copper.filter((k) => !k.number.trim());
  if (nameless.length) warn(`${nameless.length} pad${nameless.length === 1 ? ' has' : 's have'} no number and can never be connected.`);
  const padNumbers = new Set(copper.map((k) => k.number));
  if (p.pads.length) {
    const lost = numbers.filter((n) => n && !padNumbers.has(n));
    if (lost.length) error(`Pin ${some(lost)} has no pad, so it could not be connected on the board.`);
    const idle = [...padNumbers].filter((n) => n && !numbers.includes(n));
    if (idle.length) warn(`Pad ${some(idle)} has no pin, so nothing can be connected to it.`);
  } else if (p.pins.length) warn('Without pads the part can be drawn in the schematic but not put on a board.');
  // Pads of different pins that touch.
  for (let i = 0; i < copper.length; i++) {
    for (let j = i + 1; j < copper.length; j++) {
      const a = copper[i], b = copper[j];
      if (a.number === b.number) continue;
      const gap = primGap(padPrim(HERE, a), padPrim(HERE, b));
      if (gap < 1e-6) warn(`Pads ${a.number} and ${b.number} touch: the two pins would be joined.`);
      else if (gap < 0.1) warn(`Pads ${a.number} and ${b.number} are only ${gap.toFixed(2)} mm apart.`);
      if (out.length > 8) return out.sort((x, y) => Number(y.severity === 'error') - Number(x.severity === 'error'));
    }
  }
  return out.sort((x, y) => Number(y.severity === 'error') - Number(x.severity === 'error'));
}
