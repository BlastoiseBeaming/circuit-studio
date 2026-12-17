// LCSC part -> schematic symbol + PCB footprint, from the EasyEDA component
// library (the endpoint the open-source easyeda2kicad project uses):
//
//   GET https://easyeda.com/api/products/<LCSC id>/components?version=6.4.19.5
//   -> { success, code, result: { title, description, lcsc, dataStr, packageDetail, ... } }
//
// `result.dataStr` is the symbol and `result.packageDetail.dataStr` the
// footprint. Both hold `head` (origin x / y, `c_para` attributes) and `shape`,
// a list of "~"-separated strings. What was learnt from real responses:
//
//  - Lengths are in units of 10 mil (0.254 mm); Y points down; coordinates are
//    offset by head.x / head.y, which is the part's own origin.
//  - Symbol pin "P~show~<elec>~<spice no>~x~y~<rot>~id~lock^^x~y^^<path>~col^^
//    <name seg>^^<number seg>^^<dot seg>^^<clock seg>". (x, y) is the outer
//    connection point and the path ("M x y h -10") runs from it to the body.
//    The rotation field is sometimes empty, so direction comes from the path.
//  - Footprint pad "PAD~shape~cx~cy~w~h~layer~net~number~holeRadius~points~
//    rot~id~holeLength~holePoints~plated~lock~pasteExp~maskExp~...". Layer 1
//    is top copper, 11 is all layers (through hole). w / h are in the pad's own
//    frame; `rot` is counter-clockwise on screen, the same sense as ours.
//  - Layer 3 is top silkscreen, 99 the component body, 100 lead shapes, 101
//    the polarity mark, 12 / 13 documentation / assembly, 5 paste, 19 the 3D
//    outline (an SVGNODE whose attrs.uuid names the mesh on modules.easyeda.com).
//  - Footprints keep EasyEDA's own origin and zero-rotation orientation, which
//    are the ones JLCPCB's assembly data refers to. Pin 1 is therefore not
//    always top-left as it is in the built-in library.
//
// Everything in a response is untrusted: every field is type-checked and
// number-checked before use, and nothing is evaluated.
import type {
  FootprintDef, FpGraphic, FpLayer, Pad, PartInfo, PinType, Rot, Solid, SymbolDef, SymFill, SymPin, SymShape,
} from '../core/types';
import { antennaArea } from '../core/keepout';
import { COLORS } from '../library/footprints';
import type { CadPart } from './types';
import { fetchJson, HttpError } from './net';

/** One EasyEDA length unit (10 mil) in mm. */
export const EASYEDA_UNIT = 0.254;
/** Schematic snap grid (core/build.ts SCH_GRID); every pin must land on it. */
export const SYMBOL_GRID = 1.27;

const U = EASYEDA_UNIT;
const GRID_UNITS = SYMBOL_GRID / U; // 5

const SILK_MIN_W = 0.1;
const FAB_W = 0.1;
const CRT_W = 0.05;
const CRT_MARGIN = 0.25;

const MAX_SHAPES = 20_000;
const MAX_POINTS = 4_000;

// ------------------------------------------------------------------ basics

type Rec = Record<string, unknown>;
type Warn = (message: string) => void;

const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** Finite number from a field, or NaN. */
function num(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e7 ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const t = v.trim();
  if (!t || !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return NaN;
  const n = Number(t);
  return Number.isFinite(n) && Math.abs(n) < 1e7 ? n : NaN;
}

/** Round to 0.1 µm and avoid -0. */
const r4 = (v: number): number => {
  const r = Math.round(v * 1e4) / 1e4;
  return r === 0 ? 0 : r;
};
const r2 = (v: number): number => {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
};
const mod = (a: number, n: number): number => ((a % n) + n) % n;
const normDeg = (a: number): number => mod(a, 360);

function shapeList(dataStr: unknown): string[] {
  if (!isRecord(dataStr) || !Array.isArray(dataStr.shape)) return [];
  const out: string[] = [];
  for (const s of dataStr.shape) {
    if (typeof s === 'string' && out.length < MAX_SHAPES) out.push(s);
  }
  return out;
}

function headOf(dataStr: unknown): { x: number; y: number; para: Rec } {
  const head = isRecord(dataStr) && isRecord(dataStr.head) ? dataStr.head : {};
  const x = num(head.x);
  const y = num(head.y);
  return { x: Number.isFinite(x) ? x : NaN, y: Number.isFinite(y) ? y : NaN, para: isRecord(head.c_para) ? head.c_para : {} };
}

/**
 * The `result` object, from any of: the EasyEDA response, its bare `result`,
 * or the jlcsearch cache wrapper ({ easyeda_component_details: { easyeda_json } }).
 */
export function easyedaResult(json: unknown): Rec {
  if (!isRecord(json)) throw new Error('EasyEDA component data is not an object');
  if (isRecord(json.easyeda_component_details)) {
    const inner = json.easyeda_component_details.easyeda_json;
    if (!isRecord(inner)) throw new Error('Component not found in the EasyEDA library');
    return easyedaResult(inner);
  }
  if (isRecord(json.result)) return json.result;
  if (json.success === false) throw new Error(`EasyEDA: ${str(json.message) || 'component not found'}`);
  if (isRecord(json.dataStr) || isRecord(json.packageDetail)) return json;
  throw new Error('EasyEDA component data has no symbol or footprint');
}

// ---------------------------------------------------------------- SVG paths

const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;

class Scanner {
  private i = 0;
  constructor(private readonly s: string) {}
  private skip(): void {
    while (this.i < this.s.length && /[\s,]/.test(this.s[this.i])) this.i++;
  }
  done(): boolean {
    this.skip();
    return this.i >= this.s.length;
  }
  /** Next command letter, or null when a number follows (implicit repeat). */
  command(): string | null {
    this.skip();
    const c = this.s[this.i];
    if (c && /[a-zA-Z]/.test(c)) {
      this.i++;
      return c;
    }
    return null;
  }
  number(): number {
    this.skip();
    NUM_RE.lastIndex = this.i;
    const m = NUM_RE.exec(this.s);
    if (!m) return NaN;
    this.i = NUM_RE.lastIndex;
    const n = Number(m[0]);
    return Number.isFinite(n) && Math.abs(n) < 1e7 ? n : NaN;
  }
  /** Arc flags are single digits and may be written without separators. */
  flag(): number {
    this.skip();
    const c = this.s[this.i];
    if (c === '0' || c === '1') {
      this.i++;
      return Number(c);
    }
    return NaN;
  }
}

interface ArcGeom {
  cx: number; cy: number; rx: number; ry: number;
  /** Ellipse rotation, radians. */
  phi: number;
  /** Start angle and signed sweep in SVG's sense: positive = clockwise on screen (Y down). */
  theta: number; dtheta: number;
}

/** SVG endpoint arc -> centre form (SVG 1.1 appendix F.6.5). Null when it degenerates to a line. */
function arcGeom(x1: number, y1: number, rxIn: number, ryIn: number, phiDeg: number, large: number, sweep: number, x2: number, y2: number): ArcGeom | null {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9) return null;
  if (Math.abs(x1 - x2) < 1e-9 && Math.abs(y1 - y2) < 1e-9) return null;
  const phi = (phiDeg * Math.PI) / 180;
  const c = Math.cos(phi);
  const s = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = c * dx + s * dy;
  const y1p = -s * dx + c * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const k = Math.sqrt(lambda);
    rx *= k;
    ry *= k;
  }
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const coef = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const cx = c * cxp - s * cyp + (x1 + x2) / 2;
  const cy = s * cxp + c * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number): number => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const theta = ang(1, 0, ux, uy);
  let dtheta = ang(ux, uy, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI;
  else if (sweep && dtheta < 0) dtheta += 2 * Math.PI;
  return { cx, cy, rx, ry, phi, theta, dtheta };
}

function arcPoints(g: ArcGeom, tol: number): number[] {
  const r = Math.max(g.rx, g.ry);
  const step = Math.min(Math.PI / 9, Math.max(Math.PI / 60, 2 * Math.acos(Math.max(0, Math.min(1, 1 - tol / r)))));
  const n = Math.max(2, Math.ceil(Math.abs(g.dtheta) / step));
  const c = Math.cos(g.phi);
  const s = Math.sin(g.phi);
  const out: number[] = [];
  for (let i = 1; i <= n; i++) {
    const t = g.theta + (g.dtheta * i) / n;
    const ex = g.rx * Math.cos(t);
    const ey = g.ry * Math.sin(t);
    out.push(g.cx + c * ex - s * ey, g.cy + s * ex + c * ey);
  }
  return out;
}

interface Subpath {
  /** Flat x,y list. A closed subpath does not repeat its first point. */
  pts: number[];
  closed: boolean;
}

interface FlatPath {
  subpaths: Subpath[];
  /** False when part of the path could not be read. */
  ok: boolean;
  /** Set when the whole path is one "M ... A ..." arc. */
  arc?: ArcGeom;
}

/** Flatten SVG path data to polylines: M L H V Z A C S Q T, absolute and relative. */
function flattenPath(d: string, tol: number): FlatPath {
  const sc = new Scanner(d.slice(0, 200_000));
  const subpaths: Subpath[] = [];
  let cur: Subpath | null = null;
  let x = 0, y = 0, sx = 0, sy = 0;
  let px = 0, py = 0; // previous control point, for S / T
  let prev = '';
  let cmd = '';
  let count = 0;
  let segs = 0;
  let arc: ArcGeom | undefined;
  const fail = (): FlatPath => ({ subpaths: subpaths.filter((s) => s.pts.length >= 4), ok: false });
  const start = (): Subpath => {
    if (!cur) {
      cur = { pts: [x, y], closed: false };
      subpaths.push(cur);
    }
    return cur;
  };
  const lineTo = (nx: number, ny: number): void => {
    start().pts.push(nx, ny);
    x = nx;
    y = ny;
    count++;
  };
  const bezier = (p: number[]): void => {
    // p = control points after the current point: 2 (quadratic) or 3 (cubic) pairs.
    const sp = start();
    const x0 = x, y0 = y;
    const N = 16;
    for (let i = 1; i <= N; i++) {
      const t = i / N;
      const m = 1 - t;
      if (p.length === 4) sp.pts.push(m * m * x0 + 2 * m * t * p[0] + t * t * p[2], m * m * y0 + 2 * m * t * p[1] + t * t * p[3]);
      else sp.pts.push(m * m * m * x0 + 3 * m * m * t * p[0] + 3 * m * t * t * p[2] + t * t * t * p[4], m * m * m * y0 + 3 * m * m * t * p[1] + 3 * m * t * t * p[3] + t * t * t * p[5]);
    }
    x = p[p.length - 2];
    y = p[p.length - 1];
    count += N;
  };
  while (!sc.done()) {
    if (count > MAX_POINTS) return fail();
    const c = sc.command();
    if (c) cmd = c;
    else if (!cmd) return fail();
    else if (cmd === 'M') cmd = 'L';
    else if (cmd === 'm') cmd = 'l';
    else if (cmd === 'Z' || cmd === 'z') return fail();
    const rel = cmd === cmd.toLowerCase();
    const bx = rel ? x : 0;
    const by = rel ? y : 0;
    const up = cmd.toUpperCase();
    segs++;
    if (up === 'M') {
      const nx = sc.number(), ny = sc.number();
      if (Number.isNaN(nx) || Number.isNaN(ny)) return fail();
      x = bx + nx;
      y = by + ny;
      sx = x;
      sy = y;
      cur = null;
      segs--;
    } else if (up === 'L') {
      const nx = sc.number(), ny = sc.number();
      if (Number.isNaN(nx) || Number.isNaN(ny)) return fail();
      lineTo(bx + nx, by + ny);
    } else if (up === 'H') {
      const nx = sc.number();
      if (Number.isNaN(nx)) return fail();
      lineTo(bx + nx, y);
    } else if (up === 'V') {
      const ny = sc.number();
      if (Number.isNaN(ny)) return fail();
      lineTo(x, by + ny);
    } else if (up === 'Z') {
      if (cur) (cur as Subpath).closed = true;
      x = sx;
      y = sy;
      cur = null;
    } else if (up === 'A') {
      const rx = sc.number(), ry = sc.number(), rot = sc.number();
      const large = sc.flag(), sweep = sc.flag();
      const nx = sc.number(), ny = sc.number();
      if ([rx, ry, rot, large, sweep, nx, ny].some(Number.isNaN)) return fail();
      const ex = bx + nx, ey = by + ny;
      const g = arcGeom(x, y, rx, ry, rot, large, sweep, ex, ey);
      if (!g) lineTo(ex, ey);
      else {
        const sp = start();
        const pts = arcPoints(g, tol);
        // End exactly on the stated end point.
        pts[pts.length - 2] = ex;
        pts[pts.length - 1] = ey;
        sp.pts.push(...pts);
        count += pts.length / 2;
        x = ex;
        y = ey;
        if (segs === 1) arc = g;
      }
    } else if (up === 'C') {
      const p = [sc.number(), sc.number(), sc.number(), sc.number(), sc.number(), sc.number()];
      if (p.some(Number.isNaN)) return fail();
      const q = p.map((v, i) => v + (i % 2 ? by : bx));
      px = q[2];
      py = q[3];
      bezier(q);
    } else if (up === 'S') {
      const p = [sc.number(), sc.number(), sc.number(), sc.number()];
      if (p.some(Number.isNaN)) return fail();
      const q = p.map((v, i) => v + (i % 2 ? by : bx));
      const c1x = /[CS]/i.test(prev) ? 2 * x - px : x;
      const c1y = /[CS]/i.test(prev) ? 2 * y - py : y;
      px = q[0];
      py = q[1];
      bezier([c1x, c1y, ...q]);
    } else if (up === 'Q') {
      const p = [sc.number(), sc.number(), sc.number(), sc.number()];
      if (p.some(Number.isNaN)) return fail();
      const q = p.map((v, i) => v + (i % 2 ? by : bx));
      px = q[0];
      py = q[1];
      bezier(q);
    } else if (up === 'T') {
      const nx = sc.number(), ny = sc.number();
      if (Number.isNaN(nx) || Number.isNaN(ny)) return fail();
      const c1x = /[QT]/i.test(prev) ? 2 * x - px : x;
      const c1y = /[QT]/i.test(prev) ? 2 * y - py : y;
      px = c1x;
      py = c1y;
      bezier([c1x, c1y, bx + nx, by + ny]);
    } else {
      return fail();
    }
    prev = cmd;
  }
  const good = subpaths.filter((s) => s.pts.length >= 4);
  return { subpaths: good, ok: true, arc: segs === 1 && good.length === 1 ? arc : undefined };
}

/** "x y x y ..." or "x,y x,y" -> flat number list (EasyEDA units). */
function pointList(s: string): number[] {
  const out: number[] = [];
  const parts = s.trim().split(/[\s,]+/);
  if (parts.length > MAX_POINTS * 2) return out;
  for (const p of parts) {
    if (!p) continue;
    const n = num(p);
    if (Number.isNaN(n)) return [];
    out.push(n);
  }
  if (out.length % 2) out.pop();
  return out;
}

/** Circular arc in our convention (degrees, counter-clockwise on screen from a0 to a1), from SVG centre form. */
function toOurArc(g: ArcGeom): { a0: number; a1: number } {
  const start = normDeg((-g.theta * 180) / Math.PI);
  const end = normDeg((-(g.theta + g.dtheta) * 180) / Math.PI);
  // A positive SVG sweep runs clockwise on screen, so our arc runs the other way.
  return g.dtheta > 0 ? { a0: end, a1: start } : { a0: start, a1: end };
}

// ------------------------------------------------------------------ symbol

const PIN_TYPES: Record<string, PinType> = {
  '0': 'unspecified', '1': 'input', '2': 'output', '3': 'bidirectional', '4': 'power_in',
};

/**
 * Reference prefixes of parts whose pins have no direction. EasyEDA marks many
 * of these "input" (resistors, capacitors), which would only cause false
 * "nothing drives this net" reports, so they are imported as passive.
 */
const PASSIVE_PREFIX = /^(R|RN|RP|VR|C|L|FB|F|D|LED|Y|X|XTAL|SW|S|K|J|P|H|CN|CON|USB\w*|TP|BT|ANT)$/i;

function colorLuma(c: string): number | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split('').map((ch) => ch + ch).join('') : m[1];
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function fillOf(fill: string): SymFill {
  const f = fill.trim().toLowerCase();
  if (!f || f === 'none' || f === 'transparent') return 'none';
  const luma = colorLuma(f);
  return luma !== null && luma > 0.7 ? 'body' : 'solid';
}

interface RawPin {
  number: string;
  name: string;
  /** Connection point and inner end, EasyEDA units. */
  x: number; y: number;
  dir: Rot;
  length: number;
  type: PinType;
  hidden: boolean;
  nameShown: boolean;
  numberShown: boolean;
  dot?: { x: number; y: number };
  clock?: string;
}

/** Pad numbers as written in a footprint, read straight from its PAD strings. */
function rawPadNumbers(dataStr: unknown): Set<string> {
  const out = new Set<string>();
  for (const s of shapeList(dataStr)) {
    if (s.startsWith('PAD~')) out.add((s.split('~')[8] ?? '').replace(/\s+/g, ''));
  }
  return out;
}

function parsePin(s: string, warn: Warn, padNumbers: Set<string>): RawPin | null {
  const seg = s.split('^^');
  const cfg = seg[0].split('~');
  const dot = (seg[1] ?? '').split('~');
  let x = num(dot[0]);
  let y = num(dot[1]);
  if (Number.isNaN(x) || Number.isNaN(y)) {
    x = num(cfg[4]);
    y = num(cfg[5]);
  }
  if (Number.isNaN(x) || Number.isNaN(y)) {
    warn('A symbol pin could not be read and was dropped');
    return null;
  }

  // Segment text may itself contain "~"; the four fields after it are fixed.
  const textOf = (f: string[]): string => (f.length > 9 ? f.slice(4, f.length - 4).join('~') : f[4] ?? '').trim().slice(0, 64);
  const nameF = (seg[3] ?? '').split('~');
  const numF = (seg[4] ?? '').split('~');
  // A pin carries two numbers: the one drawn beside it, which is the pad it
  // connects to, and a "spice pin number" for simulation. They are normally equal.
  const spice = (cfg[3] ?? '').replace(/\s+/g, '').slice(0, 24);
  const shown = textOf(numF).replace(/\s+/g, '').slice(0, 24);
  let number = shown || spice;
  if (!number) {
    warn('A symbol pin without a number was dropped');
    return null;
  }
  if (shown && spice && shown !== spice) {
    if (padNumbers.size && !padNumbers.has(shown) && padNumbers.has(spice)) {
      // Only the other number exists on the footprint, so that is the one meant.
      number = spice;
      warn(`Pin drawn as "${shown}" has no pad of that number; its other number "${spice}" does, and is used`);
    } else warn(`Pin "${shown}" has a different simulation pin number ("${spice}"); the displayed number is used`);
  }

  // Direction and length from the drawn path, which starts at the connection point.
  let dir: Rot | null = null;
  let length = 0;
  const flat = flattenPath((seg[2] ?? '').split('~')[0] ?? '', 0.05);
  const sp = flat.subpaths[0];
  if (sp) {
    let ax = sp.pts[0], ay = sp.pts[1];
    let bx = sp.pts[sp.pts.length - 2], by = sp.pts[sp.pts.length - 1];
    if (Math.hypot(bx - x, by - y) < Math.hypot(ax - x, ay - y)) [ax, ay, bx, by] = [bx, by, ax, ay];
    const dx = bx - ax, dy = by - ay;
    length = Math.hypot(dx, dy);
    if (length > 1e-6) dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 0 : 180) : dy > 0 ? 270 : 90;
  }
  if (dir === null) {
    // No usable path: EasyEDA rotation 0 means the body is to the left of the pin.
    const rot = num(cfg[6]);
    dir = (Number.isNaN(rot) ? 180 : normDeg(Math.round(rot / 90) * 90 + 180)) as Rot;
    length = 10;
  }

  const dotF = (seg[5] ?? '').split('~');
  const clkF = (seg[6] ?? '').split('~');
  const pin: RawPin = {
    number,
    name: textOf(nameF) || number,
    x, y, dir, length,
    type: PIN_TYPES[(cfg[2] ?? '').trim()] ?? 'unspecified',
    hidden: (cfg[1] ?? 'show').trim() !== 'show',
    nameShown: nameF[0] === '1',
    numberShown: numF[0] === '1',
  };
  if (dotF[0] === '1' && !Number.isNaN(num(dotF[1])) && !Number.isNaN(num(dotF[2]))) pin.dot = { x: num(dotF[1]), y: num(dotF[2]) };
  if (clkF[0] === '1' && clkF[1]) pin.clock = clkF[1];
  return pin;
}

interface SymbolBody {
  pins: SymPin[];
  shapes: SymShape[];
  anyNameShown: boolean;
  anyNumberShown: boolean;
}

/** Pick the translation (EasyEDA units) that puts the most pins on the grid. */
function gridShift(values: number[]): number {
  const counts = new Map<number, number>();
  for (const v of values) {
    const res = Math.round(mod(v, GRID_UNITS) * 1000) / 1000;
    const key = res >= GRID_UNITS ? 0 : res;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best = 0, bestN = -1;
  for (const [res, n] of counts) {
    if (n > bestN || (n === bestN && Math.min(res, GRID_UNITS - res) < Math.min(best, GRID_UNITS - best))) {
      best = res;
      bestN = n;
    }
  }
  // Shift by the smaller of the two ways to reach the grid.
  return best > GRID_UNITS / 2 ? GRID_UNITS - best : -best;
}

function convertSymbolBody(dataStr: unknown, unit: number | undefined, warn: Warn, padNumbers: Set<string>): SymbolBody {
  const head = headOf(dataStr);
  const raw: RawPin[] = [];
  const others: string[] = [];
  for (const s of shapeList(dataStr)) {
    if (s.startsWith('P~')) {
      const p = parsePin(s, warn, padNumbers);
      if (p) raw.push(p);
    } else others.push(s);
  }

  // Origin: EasyEDA's own, nudged so the pins land on the schematic grid.
  let ox = head.x, oy = head.y;
  if (Number.isNaN(ox) || Number.isNaN(oy)) {
    const xs = raw.map((p) => p.x), ys = raw.map((p) => p.y);
    ox = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : 0;
    oy = ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : 0;
  }
  ox -= gridShift(raw.map((p) => p.x - ox));
  oy -= gridShift(raw.map((p) => p.y - oy));
  const X = (v: number): number => r4((v - ox) * U);
  const Y = (v: number): number => r4((v - oy) * U);
  const tag = <T extends object>(o: T): T => (unit ? { ...o, unit } : o);

  const pins: SymPin[] = [];
  let moved = 0, maxMove = 0;
  for (const p of raw) {
    const ux = p.x - ox, uy = p.y - oy;
    const gx = Math.round(ux / GRID_UNITS) * GRID_UNITS;
    const gy = Math.round(uy / GRID_UNITS) * GRID_UNITS;
    const dx = gx - ux, dy = gy - uy;
    let length = p.length;
    if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) {
      // Off-grid pin: move the connection point, keep the inner end where it was.
      moved++;
      maxMove = Math.max(maxMove, Math.hypot(dx, dy) * U);
      if (p.dir === 0) length -= dx;
      else if (p.dir === 180) length += dx;
      else if (p.dir === 270) length -= dy;
      else length += dy;
      length = Math.max(0, length);
    }
    const pin: SymPin = {
      number: p.number,
      name: p.name,
      x: r4(Math.round(gx / GRID_UNITS) * SYMBOL_GRID),
      y: r4(Math.round(gy / GRID_UNITS) * SYMBOL_GRID),
      length: r4(length * U),
      dir: p.dir,
      type: p.type,
    };
    if (p.hidden) pin.hidden = true;
    pins.push(tag(pin));
  }
  if (moved) warn(`${moved} symbol pin${moved > 1 ? 's were' : ' was'} off the ${SYMBOL_GRID} mm grid and moved by up to ${r4(maxMove)} mm`);

  const shapes: SymShape[] = [];
  const dropped = new Map<string, number>();
  const drop = (what: string): void => void dropped.set(what, (dropped.get(what) ?? 0) + 1);
  const widthOf = (v: string | undefined): { width?: number } => {
    const w = num(v);
    return Number.isNaN(w) || w <= 0 || Math.abs(w - 1) < 1e-6 ? {} : { width: r4(w * U) };
  };
  const scalePts = (pts: number[]): number[] => pts.map((v, i) => (i % 2 ? Y(v) : X(v)));
  const addPath = (d: string, fill: SymFill, extra: { width?: number }, forceClose: boolean, what: string): void => {
    const flat = flattenPath(d, 0.05);
    if (!flat.ok) drop(`${what} with unsupported path data`);
    for (const sp of flat.subpaths) {
      const pts = scalePts(sp.pts);
      const closed = sp.closed || forceClose;
      if (closed) pts.push(pts[0], pts[1]);
      shapes.push(tag({ kind: 'line', pts, ...(closed && fill !== 'none' ? { fill } : {}), ...extra }));
    }
  };

  for (const p of raw) {
    if (p.dot) shapes.push(tag({ kind: 'circle', cx: X(p.dot.x), cy: Y(p.dot.y), r: r4(3 * U), fill: 'body' as SymFill }));
    if (p.clock) addPath(p.clock, 'none', {}, false, 'clock mark');
  }

  for (const s of others) {
    const f = s.split('~');
    const kind = f[0];
    if (kind === 'R') {
      const x = num(f[1]), y = num(f[2]), w = num(f[5]), h = num(f[6]);
      if ([x, y, w, h].some(Number.isNaN)) drop('rectangle');
      else shapes.push(tag({ kind: 'rect', x: X(Math.min(x, x + w)), y: Y(Math.min(y, y + h)), w: r4(Math.abs(w) * U), h: r4(Math.abs(h) * U), fill: fillOf(f[10] ?? ''), ...widthOf(f[8]) }));
    } else if (kind === 'E' || kind === 'C') {
      const cx = num(f[1]), cy = num(f[2]), rx = num(f[3]);
      const ry = kind === 'E' ? num(f[4]) : rx;
      const o = kind === 'E' ? 5 : 4; // stroke colour index
      if ([cx, cy, rx, ry].some(Number.isNaN) || rx <= 0 || ry <= 0) drop(kind === 'E' ? 'ellipse' : 'circle');
      else if (Math.abs(rx - ry) <= 0.02 * Math.max(rx, ry)) {
        shapes.push(tag({ kind: 'circle', cx: X(cx), cy: Y(cy), r: r4(((rx + ry) / 2) * U), fill: fillOf(f[o + 3] ?? ''), ...widthOf(f[o + 1]) }));
      } else {
        const pts: number[] = [];
        for (let i = 0; i <= 32; i++) pts.push(X(cx + rx * Math.cos((i * Math.PI) / 16)), Y(cy + ry * Math.sin((i * Math.PI) / 16)));
        const fill = fillOf(f[o + 3] ?? '');
        shapes.push(tag({ kind: 'line', pts, ...(fill !== 'none' ? { fill } : {}), ...widthOf(f[o + 1]) }));
      }
    } else if (kind === 'L') {
      const p = [num(f[1]), num(f[2]), num(f[3]), num(f[4])];
      if (p.some(Number.isNaN)) drop('line');
      else shapes.push(tag({ kind: 'line', pts: scalePts(p), ...widthOf(f[6]) }));
    } else if (kind === 'PL' || kind === 'PG') {
      const pts = scalePts(pointList(f[1] ?? ''));
      if (pts.length < 4) drop(kind === 'PL' ? 'polyline' : 'polygon');
      else {
        const fill = fillOf(f[5] ?? '');
        const closed = kind === 'PG';
        if (closed) pts.push(pts[0], pts[1]);
        shapes.push(tag({ kind: 'line', pts, ...(closed && fill !== 'none' ? { fill } : {}), ...widthOf(f[3]) }));
      }
    } else if (kind === 'PT') {
      addPath(f[1] ?? '', fillOf(f[5] ?? ''), widthOf(f[3]), false, 'path');
    } else if (kind === 'A' || kind === 'PI') {
      const flat = flattenPath(f[1] ?? '', 0.05);
      const g = flat.arc;
      if (kind === 'A' && g && Math.abs(g.rx - g.ry) <= 0.02 * Math.max(g.rx, g.ry) && Math.abs(g.dtheta) < 2 * Math.PI - 1e-6) {
        shapes.push(tag({ kind: 'arc', cx: X(g.cx), cy: Y(g.cy), r: r4(((g.rx + g.ry) / 2) * U), ...roundArc(toOurArc(g)), ...widthOf(f[4]) }));
      } else if (flat.subpaths.length) {
        addPath(f[1] ?? '', fillOf(f[6] ?? ''), widthOf(f[4]), kind === 'PI', kind === 'A' ? 'arc' : 'pie');
      } else drop(kind === 'A' ? 'arc' : 'pie');
    } else if (kind === 'T') {
      // T~mark~x~y~rot~colour~font~size~weight~style~baseline~type~text~visible~anchor~id~locked
      const mark = f[1];
      const x = num(f[2]), y = num(f[3]);
      const text = (f[12] ?? '').trim().slice(0, 200);
      if (mark === 'N' || mark === 'P' || f[13] === '0' || !text) continue; // reference / value placeholders, hidden text
      if (Number.isNaN(x) || Number.isNaN(y)) {
        drop('text');
        continue;
      }
      const pt = parseFloat(f[7] ?? '');
      const size = r4((Number.isFinite(pt) && pt > 0 && pt < 200 ? pt : 7) * (4 / 3) * U);
      const anchor = f[14] === 'start' || f[14] === 'end' || f[14] === 'middle' ? f[14] : undefined;
      shapes.push(tag({ kind: 'text', x: X(x), y: Y(y), text, size, ...(anchor ? { anchor } : {}) }));
    } else if (kind === 'AR') {
      // Arrowhead: the path is the first field that looks like path data.
      const d = f.find((v, i) => i > 0 && /^\s*M/i.test(v));
      if (d) addPath(d, 'solid', {}, true, 'arrowhead');
      else drop('arrowhead');
    } else if (kind) {
      drop(`"${kind}" shape`);
    }
  }
  if (dropped.size) warn(`Symbol graphics dropped: ${[...dropped].map(([k, n]) => (n > 1 ? `${n} x ${k}` : k)).join(', ')}`);

  return { pins, shapes, anyNameShown: raw.some((p) => p.nameShown), anyNumberShown: raw.some((p) => p.numberShown) };
}

const roundArc = (a: { a0: number; a1: number }): { a0: number; a1: number } => ({ a0: r2(a.a0), a1: r2(a.a1) });

/** Manufacturer names come as "TI(德州仪器)"; keep the part before the alias. */
function cleanManufacturer(s: string): string {
  const m = /^([^(（]+?)\s*[(（][^)）]*[)）]\s*$/.exec(s);
  return (m ? m[1] : s).trim();
}

function lcscIdOf(result: Rec, para: Rec): string {
  const lcsc = isRecord(result.lcsc) ? str(result.lcsc.number) : '';
  const cands = [lcsc, str(para['Supplier Part']), isRecord(result.szlcsc) ? str(result.szlcsc.number) : ''];
  for (const c of cands) {
    if (/^C\d{1,12}$/i.test(c)) return c.toUpperCase();
  }
  return '';
}

function packageNameOf(result: Rec): string {
  const pd = isRecord(result.packageDetail) ? result.packageDetail : {};
  const fromPkg = str(pd.title) || str(headOf(pd.dataStr).para.package);
  return (fromPkg || str(headOf(result.dataStr).para.package)).slice(0, 120);
}

const footprintIdOf = (pkg: string): string => `easyeda:${pkg || 'unknown'}`;

/**
 * Convert the symbol of an EasyEDA component response. Things that had to be
 * approximated or dropped are appended to `warnings`.
 */
export function convertEasyedaSymbol(json: unknown, warnings: string[] = []): SymbolDef {
  const result = easyedaResult(json);
  const warn: Warn = (m) => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  const head = headOf(result.dataStr);
  const para = head.para;
  const lcscId = lcscIdOf(result, para);
  const mpn = str(para['Manufacturer Part']) || str(result.title) || str(para.name) || lcscId;
  const prefix = (str(para.pre).replace(/\?.*$/, '').replace(/[^A-Za-z#]/g, '') || 'U').slice(0, 8);
  const pkg = packageNameOf(result);

  const padNumbers = rawPadNumbers(isRecord(result.packageDetail) ? result.packageDetail.dataStr : null);
  let body = convertSymbolBody(result.dataStr, undefined, warn, padNumbers);
  let units = 1;
  if (body.pins.length === 0 && Array.isArray(result.subparts) && result.subparts.length) {
    // Multi-part symbol with no combined drawing: one unit per sub-part.
    const merged: SymbolBody = { pins: [], shapes: [], anyNameShown: false, anyNumberShown: false };
    const parts = result.subparts.slice(0, 64);
    parts.forEach((sp, i) => {
      if (!isRecord(sp)) return;
      const b = convertSymbolBody(sp.dataStr, i + 1, warn, padNumbers);
      merged.pins.push(...b.pins);
      merged.shapes.push(...b.shapes);
      merged.anyNameShown ||= b.anyNameShown;
      merged.anyNumberShown ||= b.anyNumberShown;
    });
    body = merged;
    units = parts.length;
  }
  if (body.pins.length === 0) warn('The symbol has no pins');

  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const p of body.pins) {
    if (seen.has(p.number)) dup.add(p.number);
    seen.add(p.number);
  }
  if (dup.size) warn(`Symbol pin number${dup.size > 1 ? 's' : ''} used more than once: ${[...dup].join(', ')}`);

  let pins = body.pins;
  if (PASSIVE_PREFIX.test(prefix)) pins = pins.map((p) => ({ ...p, type: 'passive' as PinType }));

  if (/^(D|LED)$/i.test(prefix)) {
    const one = pins.find((p) => p.number === '1');
    if (one && /^(A|\+|AN|ANODE)$/i.test(one.name)) {
      warn('Pin 1 of this diode is the anode (built-in diodes use pin 1 = cathode); use the symbol only with its own footprint');
    }
  }

  const description = [str(result.description), pkg, lcscId ? `LCSC ${lcscId}` : ''].filter(Boolean).join(', ');
  const keywords = [mpn, lcscId, cleanManufacturer(str(para.Manufacturer)), pkg, ...(Array.isArray(result.tags) ? result.tags.map((t) => str(t, 60)) : [])]
    .map((k) => k.toLowerCase())
    .filter((k, i, a) => k && a.indexOf(k) === i)
    .slice(0, 12);

  const sym: SymbolDef = {
    id: `lcsc:${lcscId || mpn}`,
    name: mpn,
    refPrefix: prefix,
    pins,
    shapes: body.shapes,
    defaultValue: mpn,
    defaultFootprint: footprintIdOf(pkg),
    source: 'easyeda',
  };
  if (description) sym.description = description;
  if (keywords.length) sym.keywords = keywords;
  if (units > 1) sym.units = units;
  if (pins.length && !body.anyNameShown) sym.hidePinNames = true;
  if (pins.length && !body.anyNumberShown) sym.hidePinNumbers = true;
  return sym;
}

// --------------------------------------------------------------- footprint

/** Axis-aligned extent in footprint mm. */
export interface Box { x1: number; y1: number; x2: number; y2: number }
const emptyBox = (): Box => ({ x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
const boxValid = (b: Box): boolean => b.x2 >= b.x1 && b.y2 >= b.y1;
function grow(b: Box, x: number, y: number, pad = 0): void {
  if (x - pad < b.x1) b.x1 = x - pad;
  if (y - pad < b.y1) b.y1 = y - pad;
  if (x + pad > b.x2) b.x2 = x + pad;
  if (y + pad > b.y2) b.y2 = y + pad;
}
function growBox(b: Box, o: Box): void {
  if (!boxValid(o)) return;
  grow(b, o.x1, o.y1);
  grow(b, o.x2, o.y2);
}
function ptsBox(pts: number[]): Box {
  const b = emptyBox();
  for (let i = 0; i + 1 < pts.length; i += 2) grow(b, pts[i], pts[i + 1]);
  return b;
}
function polyArea(pts: number[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i += 2) {
    const j = (i + 2) % pts.length;
    a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
  }
  return Math.abs(a) / 2;
}

/** Axis-aligned extent of a pad's copper. */
export function padBox(p: Pad): Box {
  const a = ((p.rot ?? 0) * Math.PI) / 180;
  const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  if (p.shape === 'circle') {
    const r = Math.min(p.w, p.h) / 2;
    return { x1: p.x - r, y1: p.y - r, x2: p.x + r, y2: p.y + r };
  }
  if (p.shape === 'oval') {
    const r = Math.min(p.w, p.h) / 2;
    const half = Math.max(p.w, p.h) / 2 - r;
    const ex = (p.w >= p.h ? c : s) * half + r;
    const ey = (p.w >= p.h ? s : c) * half + r;
    return { x1: p.x - ex, y1: p.y - ey, x2: p.x + ex, y2: p.y + ey };
  }
  const ex = (p.w / 2) * c + (p.h / 2) * s;
  const ey = (p.w / 2) * s + (p.h / 2) * c;
  return { x1: p.x - ex, y1: p.y - ey, x2: p.x + ex, y2: p.y + ey };
}

/** Extent of an arc given in our convention (degrees, counter-clockwise on screen from a0 to a1). */
function arcBox(cx: number, cy: number, r: number, a0: number, a1: number): Box {
  const b = emptyBox();
  let sweep = normDeg(a1 - a0);
  if (sweep < 1e-9) sweep = 360;
  const at = (deg: number): void => grow(b, cx + r * Math.cos((deg * Math.PI) / 180), cy - r * Math.sin((deg * Math.PI) / 180));
  at(a0);
  at(a0 + sweep);
  // The extreme points lie on the axes.
  for (let q = Math.ceil(a0 / 90) * 90; q < a0 + sweep; q += 90) at(q);
  return b;
}

/** Screen-counter-clockwise angle (degrees) of the vector (dx, dy) in Y-down space. */
const angleOf = (dx: number, dy: number): number => normDeg((Math.atan2(-dy, dx) * 180) / Math.PI);

/** What a component response says about its 3D model. */
export interface Model3dInfo {
  /** Mesh id: OBJ at https://modules.easyeda.com/3dmodel/<uuid>. */
  uuid?: string;
  title: string;
  /** Extent of the 3D outline drawn on the footprint, footprint mm. */
  box?: Box;
  /** Model rotation about x, y, z in degrees as stored by EasyEDA (c_rotation). */
  rotation: [number, number, number];
  /** Model origin in footprint mm (c_origin; not always meaningful) and z offset in mm. */
  origin?: { x: number; y: number };
  z: number;
}

function parse3d(shapes: string[], hx: number, hy: number): Model3dInfo | null {
  for (const s of shapes) {
    if (!s.startsWith('SVGNODE~')) continue;
    let node: unknown;
    try {
      node = JSON.parse(s.slice('SVGNODE~'.length));
    } catch {
      continue;
    }
    if (!isRecord(node) || !isRecord(node.attrs)) continue;
    const a = node.attrs;
    if (str(a.c_etype) !== 'outline3D' && !('uuid' in a)) continue;
    const uuid = str(a.uuid);
    const info: Model3dInfo = { title: str(a.title, 120), rotation: [0, 0, 0], z: 0 };
    if (/^[0-9a-f]{32}$/i.test(uuid)) info.uuid = uuid.toLowerCase();
    const rot = str(a.c_rotation).split(',').map(num);
    if (rot.length === 3 && !rot.some(Number.isNaN)) info.rotation = [rot[0], rot[1], rot[2]];
    const org = str(a.c_origin).split(',').map(num);
    if (org.length === 2 && !org.some(Number.isNaN)) info.origin = { x: r4((org[0] - hx) * U), y: r4((org[1] - hy) * U) };
    const z = num(a.z);
    if (!Number.isNaN(z)) info.z = r4(z * U);
    const box = emptyBox();
    if (Array.isArray(node.childNodes)) {
      for (const ch of node.childNodes.slice(0, 200)) {
        if (!isRecord(ch) || !isRecord(ch.attrs) || typeof ch.attrs.points !== 'string') continue;
        const pts = pointList(ch.attrs.points.slice(0, 400_000));
        for (let i = 0; i + 1 < pts.length; i += 2) grow(box, (pts[i] - hx) * U, (pts[i + 1] - hy) * U);
      }
    }
    if (boxValid(box)) info.box = box;
    return info;
  }
  return null;
}

/** 3D model reference and placement data carried by a component response, if any. */
export function easyeda3dInfo(json: unknown): Model3dInfo | null {
  const result = easyedaResult(json);
  const pd = isRecord(result.packageDetail) ? result.packageDetail : {};
  const head = headOf(pd.dataStr);
  return parse3d(shapeList(pd.dataStr), Number.isNaN(head.x) ? 0 : head.x, Number.isNaN(head.y) ? 0 : head.y);
}

const CHIP_HEIGHT: Record<string, number> = { '0201': 0.3, '0402': 0.4, '0603': 0.5, '0805': 0.6, '1206': 0.65, '1210': 0.9, '1812': 1.0, '2010': 0.6, '2512': 0.65 };

/** Typical body heights (mm) by package family, matched against the start of the package name. */
const FAMILY_HEIGHT: [RegExp, number][] = [
  [/^[A-Z]{0,3}(QFN|DFN|SON|LGA)/i, 0.85],
  [/^[A-Z]{0,2}BGA/i, 1.2],
  [/^(LQFP|QFP)/i, 1.4],
  [/^TQFP/i, 1.0],
  [/^(TSSOP|MSOP|VSSOP|SSOP)/i, 1.1],
  [/^(SOIC|SOP|SO-)/i, 1.6],
  [/^SOT-223/i, 1.6],
  [/^SOT-89/i, 1.5],
  [/^(SOT|SC-70|TSOT)/i, 1.0],
  [/^TO-252/i, 2.3],
  [/^TO-263/i, 4.5],
  [/^SOD-123/i, 1.1],
  [/^SOD-[35]23/i, 0.9],
  [/^SM[ABC](?![A-Z0-9])/i, 2.3],
  [/^USB-C/i, 3.2],
  [/^(WIFIM|WIRELM|BLEM|COMM)/i, 3.2],
  [/^(CRYSTAL|OSC)-SMD/i, 0.8],
];

/**
 * Body height. The EasyEDA data has no z size, so: the height stated in the
 * package / model name ("...-H1.7-...") when there is one, else a typical
 * value for the package family, else a guess from the body's footprint.
 */
function bodyHeight(names: string[], w: number, l: number, smd: boolean): number {
  for (const n of names) {
    const m = /(?:^|[-_])H(\d+(?:\.\d+)?)(?=$|[-_])/.exec(n);
    if (m) {
      const h = Number(m[1]);
      if (h >= 0.1 && h <= 60) return h;
    }
  }
  for (const n of names) {
    const m = /^[RCLF]B?(\d{4})$/.exec(n);
    if (m && CHIP_HEIGHT[m[1]]) return CHIP_HEIGHT[m[1]];
    // Radial electrolytic: "CAP-TH_BD6.3-..." is the can diameter; cans are roughly 1.75 x as tall.
    const can = /^CAP-TH_BD(\d+(?:\.\d+)?)/i.exec(n);
    if (can) return r2(Math.min(40, Math.max(5, Number(can[1]) * 1.75)));
    for (const [re, h] of FAMILY_HEIGHT) {
      if (re.test(n)) return h;
    }
  }
  const small = Math.min(w, l);
  return r2(smd ? Math.min(4, Math.max(0.4, small * 0.5)) : Math.min(12, Math.max(1.5, small)));
}

/**
 * Convert the footprint of an EasyEDA component response. Things that had to
 * be approximated or dropped are appended to `warnings`.
 */
export function convertEasyedaFootprint(json: unknown, warnings: string[] = []): FootprintDef {
  const result = easyedaResult(json);
  const warn: Warn = (m) => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  const pd = isRecord(result.packageDetail) ? result.packageDetail : null;
  if (!pd || !isRecord(pd.dataStr)) throw new Error('This part has no footprint in the EasyEDA library');
  const pkg = packageNameOf(result);
  const shapes = shapeList(pd.dataStr);
  const head = headOf(pd.dataStr);

  // Origin: EasyEDA's own. Without one, the centre of the pads is used.
  let hx = head.x, hy = head.y;
  if (Number.isNaN(hx) || Number.isNaN(hy)) {
    const b = emptyBox();
    for (const s of shapes) {
      if (!s.startsWith('PAD~')) continue;
      const f = s.split('~');
      const x = num(f[2]), y = num(f[3]);
      if (!Number.isNaN(x) && !Number.isNaN(y)) grow(b, x, y);
    }
    hx = boxValid(b) ? (b.x1 + b.x2) / 2 : 0;
    hy = boxValid(b) ? (b.y1 + b.y2) / 2 : 0;
    warn('The footprint has no origin; the centre of its pads is used');
  }
  const X = (v: number): number => r4((v - hx) * U);
  const Y = (v: number): number => r4((v - hy) * U);
  const L = (v: number): number => r4(v * U);
  const xy = (pts: number[]): number[] => pts.map((v, i) => (i % 2 ? Y(v) : X(v)));

  const pads: Pad[] = [];
  const graphics: FpGraphic[] = [];
  const seenGfx = new Set<string>();
  const addGfx = (g: FpGraphic): void => {
    const key = JSON.stringify(g);
    if (seenGfx.has(key)) return;
    seenGfx.add(key);
    graphics.push(g);
  };
  const bodyBox = emptyBox();
  const pasteRegions: Box[] = [];
  const noted = new Map<string, string[]>();
  const note = (what: string, who = ''): void => {
    const list = noted.get(what) ?? [];
    list.push(who);
    noted.set(what, list);
  };
  /** Pads whose own paste opening is switched off, with their index in `pads`. */
  const pasteOff: number[] = [];
  let hasFabOutline = false;

  const layerOf = (id: string | undefined): FpLayer | 'paste' | 'body' | 'ignore' | 'copper' | 'outline' | 'other' => {
    switch ((id ?? '').trim()) {
      case '3': return 'silk';
      case '12': case '13': case '15': case '101': return 'fab';
      case '99': return 'body';
      case '5': return 'paste';
      case '100': case '19': case '6': case '7': case '8': case '14': return 'ignore';
      case '1': case '2': case '11': return 'copper';
      case '10': return 'outline';
      default: return 'other';
    }
  };
  const dropLayer = (kind: string, layer: string | undefined, what: ReturnType<typeof layerOf>): void => {
    if (what === 'copper') note('copper drawn outside the pads (not supported, dropped)', kind);
    else if (what === 'outline') note('board cut-outs / outline drawn in the footprint (not supported, dropped)', kind);
    else if (what === 'other') note(`graphics on unsupported layer ${str(layer, 12) || '?'} (dropped)`, kind);
  };
  const strokeW = (v: string | undefined, layer: FpLayer): number => {
    const w = num(v);
    const mm = Number.isNaN(w) || w <= 0 ? 0 : w * U;
    return r4(layer === 'silk' ? Math.max(SILK_MIN_W, mm) : mm > 0 ? mm : FAB_W);
  };
  const addPolyline = (layer: FpLayer, pts: number[], width: number): void => {
    for (let i = 0; i + 3 < pts.length; i += 2) {
      if (Math.abs(pts[i] - pts[i + 2]) < 1e-6 && Math.abs(pts[i + 1] - pts[i + 3]) < 1e-6) continue;
      addGfx({ kind: 'line', layer, x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3], width });
    }
  };

  for (const s of shapes) {
    const f = s.split('~');
    const kind = f[0];

    if (kind === 'PAD') {
      const shape = (f[1] ?? '').trim().toUpperCase();
      const cx = num(f[2]), cy = num(f[3]);
      let w = num(f[4]), h = num(f[5]);
      const layer = (f[6] ?? '').trim();
      const number = (f[8] ?? '').replace(/\s+/g, '').slice(0, 24);
      const label = number || '(unnumbered)';
      const holeR = num(f[9]);
      const pts = pointList(f[10] ?? '');
      const rotField = num(f[11]);
      const holeLen = num(f[13]);
      const plated = (f[15] ?? 'Y').trim().toUpperCase() !== 'N';
      const pasteExp = num(f[17]);
      if ([cx, cy, w, h].some(Number.isNaN) || w <= 0 || h <= 0) {
        note('pads that could not be read (dropped)', label);
        continue;
      }
      const hasHole = !Number.isNaN(holeR) && holeR > 0;
      if (layer === '2' && !hasHole) {
        note('pads on the bottom side of a top-side part (not supported, dropped)', label);
        continue;
      }

      let px = cx, py = cy;
      let rot = Number.isNaN(rotField) ? 0 : rotField;
      let outShape: Pad['shape'];
      if (shape === 'RECT') {
        outShape = 'rect';
        if (pts.length === 8) {
          // The four corners are given; take the orientation from them.
          const a = angleOf(pts[2] - pts[0], pts[3] - pts[1]);
          const lw = Math.hypot(pts[2] - pts[0], pts[3] - pts[1]);
          const lh = Math.hypot(pts[4] - pts[2], pts[5] - pts[3]);
          if (Math.abs(lw - w) < 0.02 && Math.abs(lh - h) < 0.02) rot = a;
          else if (Math.abs(lw - h) < 0.02 && Math.abs(lh - w) < 0.02) rot = a + 90;
          else note('rectangular pads whose corner list disagrees with their size (size fields used)', label);
        }
      } else if (shape === 'OVAL' || shape === 'ELLIPSE') {
        if (Math.abs(w - h) < 1e-6) outShape = 'circle';
        else {
          outShape = 'oval';
          if (shape === 'ELLIPSE') note('elliptical pads approximated by ovals', label);
          if (shape === 'OVAL' && pts.length === 4 && Math.hypot(pts[2] - pts[0], pts[3] - pts[1]) > 1e-6) {
            // The two points are the ends of the long axis.
            const world = angleOf(pts[2] - pts[0], pts[3] - pts[1]);
            rot = world - (h > w ? 90 : 0);
          }
        }
      } else if (shape === 'POLYGON') {
        outShape = 'rect';
        const b = ptsBox(pts);
        if (pts.length >= 6 && boxValid(b)) {
          px = (b.x1 + b.x2) / 2;
          py = (b.y1 + b.y2) / 2;
          w = b.x2 - b.x1;
          h = b.y2 - b.y1;
          rot = 0;
          const cover = w > 0 && h > 0 ? polyArea(pts) / (w * h) : 1;
          note('polygon pads approximated by their bounding rectangle', `${label} (${Math.round(cover * 100)}% filled)`);
        } else note('polygon pads without an outline, drawn as rectangles', label);
        if (w <= 0 || h <= 0) {
          note('pads that could not be read (dropped)', label);
          continue;
        }
      } else {
        outShape = 'rect';
        note(`pads of unknown shape "${shape.slice(0, 12)}" drawn as rectangles`, label);
      }

      // Normalise the rotation: these shapes repeat every 180 degrees.
      rot = mod(rot, 180);
      if (Math.abs(rot - 180) < 0.01) rot = 0;
      if (Math.abs(rot - 90) < 0.01) {
        [w, h] = [h, w];
        rot = 0;
      }
      if (Math.abs(rot) < 0.01 || outShape === 'circle') rot = 0;

      const pad: Pad = { number, type: 'smd', shape: outShape, x: X(px), y: Y(py), w: L(w), h: L(h) };
      if (rot) pad.rot = r2(rot);
      if (hasHole) {
        pad.type = plated ? 'thru' : 'npth';
        const dia = holeR * 2;
        if (!Number.isNaN(holeLen) && holeLen > 0 && Math.abs(holeLen - dia) > 1e-3) {
          // Slot: the narrow dimension is the tool width, the long one runs along the pad's longer side.
          const long = Math.max(dia, holeLen), short = Math.min(dia, holeLen);
          pad.drill = L(short);
          pad.slotLength = L(long);
          if (pad.slotLength > Math.max(pad.w, pad.h) + 1e-6) note('slots longer than their pad (check before ordering)', label);
          // The source gives the two ends of the slot's centre line. Check that it
          // really runs along the pad's longer side, which is where we will draw it.
          const ends = pointList(f[14] ?? '');
          if (ends.length === 4 && Math.hypot(ends[2] - ends[0], ends[3] - ends[1]) > 1e-6) {
            const slotDir = mod(angleOf(ends[2] - ends[0], ends[3] - ends[1]), 180);
            const padDir = mod((pad.h >= pad.w ? 90 : 0) + (pad.rot ?? 0), 180);
            const off = Math.min(mod(slotDir - padDir, 180), mod(padDir - slotDir, 180));
            if (off > 1) {
              if (pad.shape === 'circle' || (Math.abs(pad.w - pad.h) < 1e-6 && Math.abs(off - 90) < 1)) {
                // A round or square pad has no longer side: turn it to follow the slot.
                const turned = mod(slotDir - 90, 180);
                if (turned < 0.01 || turned > 179.99) delete pad.rot;
                else pad.rot = r2(turned);
              } else note('slots that do not run along their pad (drawn along it; check before ordering)', label);
            }
            const mx = (ends[0] + ends[2]) / 2, my = (ends[1] + ends[3]) / 2;
            if (Math.hypot(mx - px, my - py) * U > 0.02) note('slots that are off-centre in their pad (drawn centred; check before ordering)', label);
          }
        } else {
          pad.drill = L(dia);
          // The last field is the hole's centre; our holes sit at the pad centre.
          const hc = pointList(f[19] ?? '');
          if (hc.length === 2 && Math.hypot(hc[0] - px, hc[1] - py) * U > 0.02) note('holes that are off-centre in their pad (drawn centred; check before ordering)', label);
        }
        if (pad.drill !== undefined && pad.drill >= Math.min(pad.w, pad.h) - 1e-6 && pad.type === 'thru') {
          note('plated holes as wide as their pad (no copper ring left on two sides; check before ordering)', label);
        }
      } else if (!Number.isNaN(pasteExp) && pasteExp < 0 && -pasteExp * 2 >= Math.min(w, h)) {
        pasteOff.push(pads.length);
      }
      pads.push(pad);
      continue;
    }

    if (kind === 'HOLE') {
      const cx = num(f[1]), cy = num(f[2]), r = num(f[3]);
      if ([cx, cy, r].some(Number.isNaN) || r <= 0) note('holes that could not be read (dropped)');
      else pads.push({ number: '', type: 'npth', shape: 'circle', x: X(cx), y: Y(cy), w: L(r * 2), h: L(r * 2), drill: L(r * 2) });
      continue;
    }

    if (kind === 'VIA') {
      note('vias inside the footprint (not supported, dropped)');
      continue;
    }

    if (kind === 'TRACK') {
      const what = layerOf(f[2]);
      const pts = xy(pointList(f[4] ?? ''));
      if (what === 'silk' || what === 'fab') {
        if (pts.length < 4) note('graphics that could not be read (dropped)', kind);
        else addPolyline(what, pts, strokeW(f[1], what));
      } else if (what === 'body') {
        if (pts.length >= 4) {
          addPolyline('fab', pts, FAB_W);
          growBox(bodyBox, ptsBox(pts));
          hasFabOutline = true;
        }
      } else dropLayer(kind, f[2], what);
      continue;
    }

    if (kind === 'ARC') {
      const what = layerOf(f[2]);
      if (what !== 'silk' && what !== 'fab') {
        dropLayer(kind, f[2], what);
        continue;
      }
      const flat = flattenPath(f[4] ?? '', 0.02);
      const g = flat.arc;
      const width = strokeW(f[1], what);
      if (g && Math.abs(g.rx - g.ry) <= 0.01 * Math.max(g.rx, g.ry) && Math.abs(g.dtheta) < 2 * Math.PI - 1e-6) {
        addGfx({ kind: 'arc', layer: what, cx: X(g.cx), cy: Y(g.cy), r: L((g.rx + g.ry) / 2), ...roundArc(toOurArc(g)), width });
      } else if (flat.subpaths.length) {
        for (const sp of flat.subpaths) addPolyline(what, xy(sp.closed ? [...sp.pts, sp.pts[0], sp.pts[1]] : sp.pts), width);
      } else note('graphics that could not be read (dropped)', kind);
      continue;
    }

    if (kind === 'CIRCLE') {
      const what = layerOf(f[5]);
      const cx = num(f[1]), cy = num(f[2]), r = num(f[3]);
      if (what !== 'silk' && what !== 'fab') {
        dropLayer(kind, f[5], what);
        continue;
      }
      if ([cx, cy, r].some(Number.isNaN) || r <= 0) note('graphics that could not be read (dropped)', kind);
      else addGfx({ kind: 'circle', layer: what, cx: X(cx), cy: Y(cy), r: L(r), width: strokeW(f[4], what) });
      continue;
    }

    if (kind === 'RECT') {
      // RECT~x~y~w~h~layer~id~locked~strokeWidth~fill
      const what = layerOf(f[5]);
      const x = num(f[1]), y = num(f[2]), w = num(f[3]), h = num(f[4]);
      if (what !== 'silk' && what !== 'fab' && what !== 'body') {
        dropLayer(kind, f[5], what);
        continue;
      }
      if ([x, y, w, h].some(Number.isNaN)) {
        note('graphics that could not be read (dropped)', kind);
        continue;
      }
      const pts = [X(x), Y(y), X(x + w), Y(y), X(x + w), Y(y + h), X(x), Y(y + h)];
      const layer: FpLayer = what === 'body' ? 'fab' : what;
      const filled = (f[9] ?? 'none').trim().toLowerCase() !== 'none' && (f[9] ?? '').trim() !== '';
      if (filled && what !== 'body') addGfx({ kind: 'poly', layer, pts, width: 0, fill: true });
      else addPolyline(layer, [...pts, pts[0], pts[1]], what === 'body' ? FAB_W : strokeW(f[8], layer));
      if (what === 'body') {
        growBox(bodyBox, ptsBox(pts));
        hasFabOutline = true;
      }
      continue;
    }

    if (kind === 'SOLIDREGION') {
      // SOLIDREGION~layer~net~path~type~id
      const what = layerOf(f[1]);
      const type = (f[4] ?? 'solid').trim().toLowerCase();
      if (what === 'ignore') continue;
      if (type === 'npth') {
        note('board cut-outs / outline drawn in the footprint (not supported, dropped)', kind);
        continue;
      }
      if (what === 'copper' || what === 'outline' || what === 'other') {
        dropLayer(kind, f[1], what);
        continue;
      }
      const flat = flattenPath(f[3] ?? '', 0.02);
      if (!flat.subpaths.length) {
        note('graphics that could not be read (dropped)', kind);
        continue;
      }
      for (const sp of flat.subpaths) {
        if (sp.pts.length < 6) continue;
        const pts = xy(sp.pts);
        if (what === 'paste') pasteRegions.push(ptsBox(pts));
        else if (type !== 'solid') continue; // cut-outs inside silk / fab fills are not drawn
        else if (what === 'body') {
          addGfx({ kind: 'poly', layer: 'fab', pts, width: FAB_W });
          growBox(bodyBox, ptsBox(pts));
          hasFabOutline = true;
        } else addGfx({ kind: 'poly', layer: what, pts, width: 0, fill: true });
      }
      continue;
    }

    if (kind === 'TEXT') {
      // TEXT~type~x~y~strokeWidth~rot~mirror~layer~net~fontSize~text~path~display~id
      const what = layerOf(f[7]);
      const type = (f[1] ?? '').trim();
      if (type === 'P' || type === 'N' || (f[12] ?? '').trim() === 'none') continue; // reference / value placeholders
      if (what !== 'silk' && what !== 'fab') {
        dropLayer(kind, f[7], what);
        continue;
      }
      // The text comes with its strokes as a path; draw those.
      const flat = flattenPath(f[11] ?? '', 0.02);
      if (!flat.subpaths.length) note('text that could not be read (dropped)', (f[10] ?? '').slice(0, 20));
      for (const sp of flat.subpaths) addPolyline(what, xy(sp.closed ? [...sp.pts, sp.pts[0], sp.pts[1]] : sp.pts), strokeW(f[4], what));
      continue;
    }

    if (kind === 'SVGNODE' || kind === '') continue;
    note(`"${kind.slice(0, 16)}" shapes (not supported, dropped)`);
  }

  // Paste: a pad with its own opening switched off either has a custom opening
  // drawn over it (which we replace by the plain pad-sized one) or really has none.
  const customPaste: string[] = [];
  for (const i of pasteOff) {
    const pad = pads[i];
    const b = padBox(pad);
    const covered = pasteRegions.some((r) => r.x1 < b.x2 && r.x2 > b.x1 && r.y1 < b.y2 && r.y2 > b.y1);
    if (!covered) pad.noPaste = true;
    else {
      const same = pasteRegions.some((r) => Math.abs(r.x1 - b.x1) < 0.02 && Math.abs(r.x2 - b.x2) < 0.02 && Math.abs(r.y1 - b.y1) < 0.02 && Math.abs(r.y2 - b.y2) < 0.02);
      if (!same) customPaste.push(pad.number || '(unnumbered)');
    }
  }
  if (customPaste.length) note('custom solder-paste openings replaced by pad-sized ones', customPaste.join(', '));

  if (!pads.some((p) => p.type !== 'npth')) warn('The footprint has no pads');
  // Any surface-mount pad makes it a part the assembler places by machine,
  // even when it also has through-hole legs (connectors with shell pegs).
  const smd = pads.some((p) => p.type === 'smd');

  // Extents.
  const padExt = emptyBox();
  for (const p of pads) growBox(padExt, padBox(p));
  const silkExt = emptyBox();
  for (const g of graphics) {
    if (g.layer !== 'silk') continue;
    if (g.kind === 'line') {
      grow(silkExt, g.x1, g.y1, g.width / 2);
      grow(silkExt, g.x2, g.y2, g.width / 2);
    } else if (g.kind === 'circle') grow(silkExt, g.cx, g.cy, g.r + g.width / 2);
    else if (g.kind === 'arc') {
      const b = arcBox(g.cx, g.cy, g.r, g.a0, g.a1);
      grow(silkExt, b.x1, b.y1, g.width / 2);
      grow(silkExt, b.x2, b.y2, g.width / 2);
    } else if (g.kind === 'poly') growBox(silkExt, ptsBox(g.pts));
  }
  const model = parse3d(shapes, hx, hy);
  if (!boxValid(bodyBox) && model?.box) growBox(bodyBox, model.box);
  if (!boxValid(bodyBox)) {
    growBox(bodyBox, padExt);
    growBox(bodyBox, silkExt);
  }
  const all = emptyBox();
  growBox(all, padExt);
  growBox(all, silkExt);
  growBox(all, bodyBox);
  if (!boxValid(all)) grow(all, 0, 0, 0.5);
  if (!boxValid(bodyBox)) growBox(bodyBox, all);

  const rect = (layer: FpLayer, b: Box, width: number): void => {
    addPolyline(layer, [b.x1, b.y1, b.x2, b.y1, b.x2, b.y2, b.x1, b.y2, b.x1, b.y1], width);
  };
  const rb = (b: Box, m = 0): Box => ({ x1: r2(b.x1 - m), y1: r2(b.y1 - m), x2: r2(b.x2 + m), y2: r2(b.y2 + m) });
  if (!hasFabOutline && boxValid(bodyBox)) rect('fab', rb(bodyBox), FAB_W);
  rect('courtyard', rb(all, CRT_MARGIN), CRT_W);
  const cxAll = r2((all.x1 + all.x2) / 2);
  addGfx({ kind: 'text', layer: 'silk', x: cxAll, y: r2(all.y1 - 0.9), text: '%R', size: smd ? 0.8 : 1 });
  const bw = bodyBox.x2 - bodyBox.x1, bl = bodyBox.y2 - bodyBox.y1;
  addGfx({ kind: 'text', layer: 'fab', x: r2((bodyBox.x1 + bodyBox.x2) / 2), y: r2((bodyBox.y1 + bodyBox.y2) / 2), text: '%V', size: r2(Math.min(0.6, Math.max(0.3, Math.min(bw, bl) * 0.4))) });

  for (const [what, who] of noted) {
    const names = who.filter(Boolean);
    const shown = names.slice(0, 12).join(', ') + (names.length > 12 ? `, ... (${names.length} in all)` : '');
    warn(`Footprint: ${what}${shown ? `: ${shown}` : who.length > 1 ? ` (${who.length})` : ''}`);
  }

  const para = head.para;
  const names = [model?.title ?? '', str(para['3DModel']), pkg];
  const height = bodyHeight(names, bw, bl, smd);
  const solids: Solid[] = boxValid(bodyBox) && bw > 0 && bl > 0
    ? [{ kind: 'box', x: r4((bodyBox.x1 + bodyBox.x2) / 2), y: r4((bodyBox.y1 + bodyBox.y2) / 2), z: 0, w: r4(bw), l: r4(bl), h: height, color: COLORS.body }]
    : [];

  const fp: FootprintDef = {
    id: footprintIdOf(pkg),
    name: pkg || 'unknown',
    description: `${pkg || 'Footprint'} (EasyEDA / LCSC library)`,
    keywords: [pkg.toLowerCase(), smd ? 'smd' : 'through hole', 'easyeda', 'lcsc'].filter(Boolean),
    pads,
    graphics,
    model: model?.uuid
      ? {
          solids,
          meshRef: {
            provider: 'easyeda',
            uuid: model.uuid,
            ...(model.rotation.some((v) => v !== 0) ? { rot: model.rotation } : {}),
            ...(model.box && boxValid(model.box) ? { cx: r4((model.box.x1 + model.box.x2) / 2), cy: r4((model.box.y1 + model.box.y2) / 2) } : {}),
          },
        }
      : { solids },
    smd,
    source: 'easyeda',
  };
  const antenna = antennaArea(fp);
  if (antenna) fp.keepouts = [antenna];
  return fp;
}

// -------------------------------------------------------------------- part

const httpsUrl = (v: unknown, hostPattern: RegExp): string => {
  const s = str(v, 500);
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && hostPattern.test(u.hostname) ? u.toString() : '';
  } catch {
    return '';
  }
};

/** Supplier information carried by a component response. */
export function easyedaPartInfo(json: unknown): PartInfo {
  const result = easyedaResult(json);
  const para = headOf(result.dataStr).para;
  const id = lcscIdOf(result, para);
  const part: PartInfo = { supplier: 'LCSC' };
  const mpn = str(para['Manufacturer Part']) || str(result.title);
  if (mpn) part.mpn = mpn;
  const mfr = cleanManufacturer(str(para.Manufacturer));
  if (mfr) part.manufacturer = mfr;
  if (id) part.sku = id;
  const pkg = packageNameOf(result);
  if (pkg) part.package = pkg;
  const description = str(result.description);
  if (description) part.description = description;
  const url = (isRecord(result.lcsc) ? httpsUrl(result.lcsc.url, /(^|\.)lcsc\.com$/i) : '') || (id ? `https://www.lcsc.com/product-detail/${id}.html` : '');
  if (url) part.url = url;
  if (id) part.datasheet = `https://www.lcsc.com/datasheet/${id}.pdf`;
  const cls = str(para['JLCPCB Part Class']);
  if (cls) part.basic = /^basic/i.test(cls);
  return part;
}

/** Symbol + footprint + supplier data from one component response. Pure; no network. */
export function convertEasyedaPart(json: unknown): CadPart {
  const warnings: string[] = [];
  const symbol = convertEasyedaSymbol(json, warnings);
  const footprint = convertEasyedaFootprint(json, warnings);
  const part = easyedaPartInfo(json);

  // A pin without a pad cannot be routed; a pad without a pin stays unconnected.
  const padNumbers = new Set(footprint.pads.filter((p) => p.type !== 'npth').map((p) => p.number));
  const pinNumbers = new Set(symbol.pins.map((p) => p.number));
  const noPad = [...pinNumbers].filter((n) => !padNumbers.has(n));
  const noPin = [...padNumbers].filter((n) => n && !pinNumbers.has(n));
  if (noPad.length) warnings.push(`Symbol pin${noPad.length > 1 ? 's' : ''} without a footprint pad: ${noPad.slice(0, 20).join(', ')}`);
  if (noPin.length) warnings.push(`Footprint pad${noPin.length > 1 ? 's' : ''} without a symbol pin (left unconnected): ${noPin.slice(0, 20).join(', ')}`);

  return warnings.length ? { symbol, footprint, part, warnings } : { symbol, footprint, part };
}

// ----------------------------------------------------------------- network

const EASYEDA_URL = (id: string): string => `https://easyeda.com/api/products/${id}/components?version=6.4.19.5`;
/** jlcsearch keeps a shared cache of the same responses; used when EasyEDA refuses a request. */
const CACHE_URL = (id: string): string => `https://jlcsearch.tscircuit.com/api/easyeda_components/${id}`;

/** "c25804" / "25804" / " C25804 " -> "C25804". Throws on anything else. */
export function normalizeLcscId(lcscId: string): string {
  const m = /^C?([1-9]\d{0,11})$/i.exec(String(lcscId).trim());
  if (!m) throw new Error(`"${String(lcscId).slice(0, 40)}" is not an LCSC part number (expected something like C25804)`);
  return `C${m[1]}`;
}

const cache = new Map<string, Promise<unknown>>();

/** Raw component data for an LCSC part, from EasyEDA or, failing that, the jlcsearch cache. */
export function fetchEasyedaComponent(lcscId: string): Promise<unknown> {
  const id = normalizeLcscId(lcscId);
  const hit = cache.get(id);
  if (hit) return hit;
  const load = async (): Promise<unknown> => {
    let primary: unknown;
    try {
      primary = await fetchJson<unknown>(EASYEDA_URL(id));
    } catch (err) {
      // EasyEDA sometimes answers 403 "request blocked" for a while; try the shared cache.
      try {
        const cached = await fetchJson<unknown>(CACHE_URL(id));
        easyedaResult(cached);
        return cached;
      } catch (err2) {
        if (err2 instanceof HttpError && err2.status === 404) throw new Error(`${id} was not found in the EasyEDA library`);
        throw err;
      }
    }
    if (isRecord(primary) && primary.success === false) {
      throw new Error(num(primary.code) === 404 ? `${id} was not found in the EasyEDA library` : `EasyEDA: ${str(primary.message) || 'request failed'}`);
    }
    easyedaResult(primary);
    return primary;
  };
  const p = load();
  cache.set(id, p);
  p.catch(() => cache.delete(id));
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return p;
}

/** Fetch an LCSC part's symbol and footprint and convert them to library definitions. */
export async function fetchLcscPart(lcscId: string): Promise<CadPart> {
  const id = normalizeLcscId(lcscId);
  const cad = convertEasyedaPart(await fetchEasyedaComponent(id));
  if (cad.part.sku && cad.part.sku !== id) {
    cad.warnings = [...(cad.warnings ?? []), `Asked for ${id} but the library returned ${cad.part.sku}`];
  }
  return cad;
}
