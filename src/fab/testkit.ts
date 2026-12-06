// Test support only (nothing in the app imports this): run a generated file
// through tracespace's gerber-parser + gerber-plotter, which know nothing about
// our writer, and answer "is there image at this point?" from what they plot.
import gerberParser from 'gerber-parser';
import gerberPlotter from 'gerber-plotter';

export type Box = [number, number, number, number];

/** One object from gerber-plotter's output stream (see its API.md). */
export interface PlotObject {
  type: 'shape' | 'pad' | 'stroke' | 'fill' | 'polarity' | 'repeat' | 'size';
  [key: string]: any;
}

export interface Segment {
  type: 'line' | 'arc';
  start: number[];
  end: number[];
  center?: [number, number];
  sweep?: number;
  radius?: number;
  dir?: 'cw' | 'ccw';
}

export interface Plot {
  objects: PlotObject[];
  /** Bounding box of the image; meaningless when `empty`. */
  box: Box;
  empty: boolean;
  units: string;
  /** Coordinate format the parser settled on. */
  places: [number, number] | null;
  /** Every parser / plotter warning except the ones in `attributeWarnings`. */
  warnings: string[];
  /**
   * tracespace 4 predates X2 file attributes and reports each `%TF...*%` block
   * as "not recognized and was ignored". Those are collected here so tests can
   * insist that they are the only thing it had to say.
   */
  attributeWarnings: string[];
}

const TF_WARNING = /^block "%TF\.[^"]*" was not recognized and was ignored$/;

export function plotFile(content: string, filetype: 'gerber' | 'drill'): Promise<Plot> {
  return new Promise((resolve, reject) => {
    const parser = gerberParser({ filetype });
    const plotter = gerberPlotter({});
    const objects: PlotObject[] = [];
    const warnings: string[] = [];
    const attributeWarnings: string[] = [];
    parser.on('warning', (w: { message: string; line: number }) => {
      if (TF_WARNING.test(w.message)) attributeWarnings.push(w.message);
      else warnings.push(`parser line ${w.line}: ${w.message}`);
    });
    plotter.on('warning', (w: { message: string; line: number }) => warnings.push(`plotter line ${w.line}: ${w.message}`));
    parser.on('error', reject);
    plotter.on('error', reject);
    plotter.on('data', (o: PlotObject) => objects.push(o));
    plotter.on('end', () => {
      const size = objects.find((o) => o.type === 'size');
      const box = (size?.box ?? [Infinity, Infinity, -Infinity, -Infinity]) as Box;
      resolve({
        objects,
        box,
        empty: !box.every(Number.isFinite),
        units: size?.units ?? plotter.format.units,
        places: (parser.format.places as [number, number] | null) ?? null,
        warnings,
        attributeWarnings,
      });
    });
    parser.pipe(plotter);
    parser.end(content);
  });
}

// ------------------------------------------------------------ point tests

function inPolygon(x: number, y: number, pts: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segDist(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

const TWO_PI = Math.PI * 2;
const turn = (a: number): number => ((a % TWO_PI) + TWO_PI) % TWO_PI;

/** Distance from a point to an arc segment as the plotter describes it. */
function arcDist(x: number, y: number, s: Segment): number {
  const [cx, cy] = s.center!;
  const r = s.radius!;
  const a = Math.atan2(y - cy, x - cx);
  const a0 = Math.atan2(s.start[1] - cy, s.start[0] - cx);
  const along = s.dir === 'cw' ? turn(a0 - a) : turn(a - a0);
  if (along <= s.sweep! + 1e-12) return Math.abs(Math.hypot(x - cx, y - cy) - r);
  return Math.min(Math.hypot(x - s.start[0], y - s.start[1]), Math.hypot(x - s.end[0], y - s.end[1]));
}

/** Points along an arc segment, start excluded and end included. */
function arcPoints(s: Segment): number[][] {
  const [cx, cy] = s.center!;
  const a0 = Math.atan2(s.start[1] - cy, s.start[0] - cx);
  const n = Math.max(2, Math.ceil(s.sweep! / 0.02));
  const out: number[][] = [];
  for (let i = 1; i <= n; i++) {
    const a = a0 + ((s.dir === 'cw' ? -1 : 1) * s.sweep! * i) / n;
    out.push([cx + s.radius! * Math.cos(a), cy + s.radius! * Math.sin(a)]);
  }
  return out;
}

const contourCache = new WeakMap<object, number[][][]>();

/** A fill's path as closed contours (a new one starts wherever the path jumps). */
function contours(path: Segment[]): number[][][] {
  let out = contourCache.get(path);
  if (out) return out;
  out = [];
  let cur: number[][] | null = null;
  for (const s of path) {
    const last = cur?.[cur.length - 1];
    if (!cur || !last || Math.hypot(last[0] - s.start[0], last[1] - s.start[1]) > 1e-9) {
      cur = [[s.start[0], s.start[1]]];
      out.push(cur);
    }
    if (s.type === 'arc') cur.push(...arcPoints(s));
    else cur.push([s.end[0], s.end[1]]);
  }
  contourCache.set(path, out);
  return out;
}

function shapeCovers(shape: any[], x: number, y: number): boolean {
  let on = false;
  let dark = true;
  for (const s of shape) {
    let inside: boolean;
    if (s.type === 'layer') {
      dark = s.polarity === 'dark';
      continue;
    } else if (s.type === 'circle') {
      inside = Math.hypot(x - s.cx, y - s.cy) <= s.r;
    } else if (s.type === 'rect') {
      const qx = Math.abs(x - s.cx) - (s.width / 2 - s.r);
      const qy = Math.abs(y - s.cy) - (s.height / 2 - s.r);
      inside = qx <= s.r && qy <= s.r && (qx <= 0 || qy <= 0 || Math.hypot(qx, qy) <= s.r);
    } else if (s.type === 'poly') {
      inside = inPolygon(x, y, s.points);
    } else {
      throw new Error(`testkit: unsupported pad primitive "${s.type}"`);
    }
    if (inside) on = dark;
  }
  return on;
}

interface Item {
  dark: boolean;
  /** Quick reject box. */
  box: Box;
  hit(x: number, y: number): boolean;
}

const itemCache = new WeakMap<Plot, Item[]>();

function shapeBox(shape: any[]): Box {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number, r = 0): void => {
    b[0] = Math.min(b[0], x - r);
    b[1] = Math.min(b[1], y - r);
    b[2] = Math.max(b[2], x + r);
    b[3] = Math.max(b[3], y + r);
  };
  for (const s of shape) {
    if (s.type === 'circle') add(s.cx, s.cy, s.r);
    else if (s.type === 'rect') {
      add(s.cx - s.width / 2, s.cy - s.height / 2);
      add(s.cx + s.width / 2, s.cy + s.height / 2);
    } else if (s.type === 'poly') for (const p of s.points) add(p[0], p[1]);
  }
  return b;
}

/** The plotter's object stream as a drawing list: what each object covers and with which polarity. */
function items(plot: Plot): Item[] {
  let list = itemCache.get(plot);
  if (list) return list;
  list = [];
  const tools = new Map<string, any[]>();
  let dark = true;
  for (const o of plot.objects) {
    if (o.type === 'shape') {
      tools.set(o.tool, o.shape);
    } else if (o.type === 'polarity') {
      dark = o.polarity === 'dark';
    } else if (o.type === 'pad') {
      const shape = tools.get(o.tool) ?? [];
      const sb = shapeBox(shape);
      const { x: px, y: py } = o;
      list.push({ dark, box: [sb[0] + px, sb[1] + py, sb[2] + px, sb[3] + py], hit: (x, y) => shapeCovers(shape, x - px, y - py) });
    } else if (o.type === 'stroke') {
      const half = o.width / 2;
      for (const s of o.path as Segment[]) {
        if (s.type === 'arc') {
          const [cx, cy] = s.center!;
          const r = s.radius! + half;
          list.push({ dark, box: [cx - r, cy - r, cx + r, cy + r], hit: (x, y) => arcDist(x, y, s) <= half });
        } else {
          const [ax, ay] = s.start;
          const [bx, by] = s.end;
          list.push({
            dark,
            box: [Math.min(ax, bx) - half, Math.min(ay, by) - half, Math.max(ax, bx) + half, Math.max(ay, by) + half],
            hit: (x, y) => segDist(x, y, ax, ay, bx, by) <= half,
          });
        }
      }
    } else if (o.type === 'fill') {
      const cs = contours(o.path);
      const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const c of cs) {
        for (const p of c) {
          b[0] = Math.min(b[0], p[0]);
          b[1] = Math.min(b[1], p[1]);
          b[2] = Math.max(b[2], p[0]);
          b[3] = Math.max(b[3], p[1]);
        }
      }
      list.push({
        dark,
        box: b,
        hit: (x, y) => {
          let inside = false;
          for (const c of cs) if (inPolygon(x, y, c)) inside = !inside;
          return inside;
        },
      });
    } else if (o.type === 'repeat' && o.offsets.length) {
      throw new Error('testkit: step and repeat is not supported');
    }
  }
  itemCache.set(plot, list);
  return list;
}

/** True when the plotted image is dark at (x, y), honouring clear polarity in drawing order. */
export function covered(plot: Plot, x: number, y: number): boolean {
  let on = false;
  for (const it of items(plot)) {
    // An object only matters when it would change the state.
    if (it.dark === on) continue;
    if (x < it.box[0] || x > it.box[2] || y < it.box[1] || y > it.box[3]) continue;
    if (it.hit(x, y)) on = it.dark;
  }
  return on;
}

/** Flashes in the file: position and the diameter of the (circular) tool. */
export function flashes(plot: Plot): { x: number; y: number; d: number; tool: string }[] {
  const dia = new Map<string, number>();
  const out: { x: number; y: number; d: number; tool: string }[] = [];
  for (const o of plot.objects) {
    if (o.type === 'shape') dia.set(o.tool, o.shape.length === 1 && o.shape[0].type === 'circle' ? o.shape[0].r * 2 : NaN);
    else if (o.type === 'pad') out.push({ x: o.x, y: o.y, d: dia.get(o.tool) ?? NaN, tool: o.tool });
  }
  return out;
}

/** Every stroke segment in the file with the width it is drawn at. */
export function strokeSegments(plot: Plot): (Segment & { width: number })[] {
  return plot.objects.filter((o) => o.type === 'stroke').flatMap((o) => (o.path as Segment[]).map((s) => ({ ...s, width: o.width as number })));
}
