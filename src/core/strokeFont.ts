// Single-stroke vector font. Gerber silkscreen text has to be drawn as
// strokes, and the board editor draws the very same strokes so that what is
// on screen is what gets fabricated.
//
// Glyphs are designed on a small grid with Y pointing UP: baseline at 0, cap
// height 6, x-height 4, descenders down to -2. They are converted to board
// space (Y down) when text is laid out. The intended pen width is size * 0.15.
import { rotatePt } from './geom';

export interface TextOpts {
  /** Cap height in mm. */
  size: number;
  /** Degrees, counter-clockwise on screen. Applied after `mirror`. */
  rot?: number;
  /** Flip in X about the anchor (text on the bottom side of the board). */
  mirror?: boolean;
  /** Which part of the text sits on x. Default 'middle'. */
  anchor?: 'start' | 'middle' | 'end';
}

/** Cap height of the glyph grid. */
const CAP = 6;
/** Empty space between two glyphs, in grid units. */
const GAP = 2;
/** Pen width as a fraction of the cap height. */
export const STROKE_RATIO = 0.15;
export const strokeWidth = (size: number): number => size * STROKE_RATIO;

interface Glyph {
  /** Advance box width in grid units (the pen travels from x = 0 to x = w). */
  w: number;
  /** Polylines as flat x,y arrays in grid units, Y up. */
  s: number[][];
}

/** "x,y x,y; x,y x,y" -> polylines. */
function glyph(w: number, strokes = ''): Glyph {
  const s = strokes
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.split(/\s+/).flatMap((pt) => pt.split(',').map(Number)));
  return { w, s };
}

const ROUND_O = '1,0 0,1 0,5 1,6 3,6 4,5 4,1 3,0 1,0';
const BOWL_RIGHT = '3.5,1 2.5,0 1,0 0,1 0,3 1,4 2.5,4 3.5,3'; // bowl of a, d, g, q (stem on the right)
const BOWL_LEFT = '0,1 1,0 2.5,0 3.5,1 3.5,3 2.5,4 1,4 0,3'; // bowl of b, p (stem on the left)

const GLYPHS: Record<string, Glyph> = {
  ' ': glyph(2),
  '!': glyph(1, '0.5,6 0.5,2; 0.5,0 0.5,0.6'),
  '"': glyph(2, '0,6 0,4.5; 2,6 2,4.5'),
  '#': glyph(4, '1,0 1.5,6; 2.5,0 3,6; 0,2 3.75,2; 0.25,4 4,4'),
  '$': glyph(4, '4,4.75 3,5.5 1,5.5 0,4.75 0,3.75 1,3 3,3 4,2.25 4,1.25 3,0.5 1,0.5 0,1.25; 2,6.5 2,-0.5'),
  '%': glyph(5, '0,0 5,6; 0,4.5 0,5.5 0.5,6 1.5,6 2,5.5 2,4.5 1.5,4 0.5,4 0,4.5; 3,0.5 3,1.5 3.5,2 4.5,2 5,1.5 5,0.5 4.5,0 3.5,0 3,0.5'),
  '&': glyph(4.5, '4.5,0 1,4 1,5 1.75,6 2.5,6 3.25,5 3.25,4.25 0,2 0,1 1,0 2.25,0 4.5,2.5'),
  "'": glyph(1, '0.5,6 0.5,4.5'),
  '(': glyph(1.5, '1.5,6.5 0,4.5 0,1.5 1.5,-0.5'),
  ')': glyph(1.5, '0,6.5 1.5,4.5 1.5,1.5 0,-0.5'),
  '*': glyph(3, '1.5,1.5 1.5,4.5; 0.2,2.25 2.8,3.75; 0.2,3.75 2.8,2.25'),
  '+': glyph(4, '0,3 4,3; 2,1 2,5'),
  ',': glyph(1, '0.75,0.6 0.75,0 0,-1.25'),
  '-': glyph(3, '0,3 3,3'),
  '.': glyph(1, '0.5,0 0.5,0.6'),
  '/': glyph(3, '0,0 3,6'),

  '0': glyph(4, '1.5,0 0,1.5 0,4.5 1.5,6 2.5,6 4,4.5 4,1.5 2.5,0 1.5,0'),
  '1': glyph(4, '0.75,4.75 2,6 2,0; 0.5,0 3.5,0'),
  '2': glyph(4, '0,5 1,6 3,6 4,5 4,3.75 0,0 4,0'),
  '3': glyph(4, '0,5 1,6 3,6 4,5 4,4 3,3 1.5,3; 3,3 4,2 4,1 3,0 1,0 0,1'),
  '4': glyph(4, '3,0 3,6 0,2 4,2'),
  '5': glyph(4, '4,6 0,6 0,3.5 3,3.5 4,2.5 4,1 3,0 1,0 0,1'),
  '6': glyph(4, '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1 4,2.5 3,3.5 1,3.5 0,2.5'),
  '7': glyph(4, '0,6 4,6 1.5,0'),
  '8': glyph(4, '1,3 0,4 0,5 1,6 3,6 4,5 4,4 3,3 1,3 0,2 0,1 1,0 3,0 4,1 4,2 3,3'),
  '9': glyph(4, '0,1 1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,3.5 1,2.5 3,2.5 4,3.5'),

  ':': glyph(1, '0.5,0 0.5,0.6; 0.5,3.4 0.5,4'),
  ';': glyph(1, '0.75,0.6 0.75,0 0,-1.25; 0.75,3.4 0.75,4'),
  '<': glyph(3.5, '3.5,5.5 0,3 3.5,0.5'),
  '=': glyph(4, '0,4 4,4; 0,2 4,2'),
  '>': glyph(3.5, '0,5.5 3.5,3 0,0.5'),
  '?': glyph(4, '0,5 1,6 3,6 4,5 4,4 2,2.5 2,1.75; 2,0 2,0.6'),
  '@': glyph(6, '5,0.25 4.5,0 1.5,0 0,1.5 0,4.5 1.5,6 4.5,6 6,4.5 6,2.5 5.25,1.75 4.5,1.75 4.25,2.25 4.25,4.25; 4.25,3.5 3.5,4.25 2.75,4.25 2,3.5 2,2.5 2.75,1.75 3.5,1.75 4.25,2.5'),

  A: glyph(4, '0,0 2,6 4,0; 0.75,2.25 3.25,2.25'),
  B: glyph(4, '0,0 0,6 3,6 4,5 4,4 3,3 0,3; 3,3 4,2 4,1 3,0 0,0'),
  C: glyph(4, '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1'),
  D: glyph(4, '0,0 0,6 2.5,6 4,4.5 4,1.5 2.5,0 0,0'),
  E: glyph(4, '4,6 0,6 0,0 4,0; 0,3 3,3'),
  F: glyph(4, '4,6 0,6 0,0; 0,3 3,3'),
  G: glyph(4, '4,5 3,6 1,6 0,5 0,1 1,0 3,0 4,1 4,3 2.25,3'),
  H: glyph(4, '0,0 0,6; 4,0 4,6; 0,3 4,3'),
  I: glyph(2, '0,0 2,0; 0,6 2,6; 1,0 1,6'),
  J: glyph(3.5, '0,1.5 0,1 1,0 2.5,0 3.5,1 3.5,6'),
  K: glyph(4, '0,0 0,6; 4,6 0,2; 1.5,3.5 4,0'),
  L: glyph(3.5, '0,6 0,0 3.5,0'),
  M: glyph(5, '0,0 0,6 2.5,2.5 5,6 5,0'),
  N: glyph(4, '0,0 0,6 4,0 4,6'),
  O: glyph(4, ROUND_O),
  P: glyph(4, '0,0 0,6 3,6 4,5 4,4 3,3 0,3'),
  Q: glyph(4, `${ROUND_O}; 2.5,1.5 4.2,-0.4`),
  R: glyph(4, '0,0 0,6 3,6 4,5 4,4 3,3 0,3; 2,3 4,0'),
  S: glyph(4, '4,5 3,6 1,6 0,5 0,4 1,3 3,3 4,2 4,1 3,0 1,0 0,1'),
  T: glyph(4, '0,6 4,6; 2,6 2,0'),
  U: glyph(4, '0,6 0,1 1,0 3,0 4,1 4,6'),
  V: glyph(4, '0,6 2,0 4,6'),
  W: glyph(5, '0,6 1.25,0 2.5,4.5 3.75,0 5,6'),
  X: glyph(4, '0,0 4,6; 0,6 4,0'),
  Y: glyph(4, '0,6 2,3 4,6; 2,3 2,0'),
  Z: glyph(4, '0,6 4,6 0,0 4,0'),

  '[': glyph(1.5, '1.5,6.5 0,6.5 0,-0.5 1.5,-0.5'),
  '\\': glyph(3, '0,6 3,0'),
  ']': glyph(1.5, '0,6.5 1.5,6.5 1.5,-0.5 0,-0.5'),
  '^': glyph(3, '0,4 1.5,6 3,4'),
  _: glyph(4, '0,-1 4,-1'),
  '`': glyph(1.5, '0,6 1.5,4.75'),

  a: glyph(3.5, `3.5,4 3.5,0; ${BOWL_RIGHT}`),
  b: glyph(3.5, `0,6 0,0; ${BOWL_LEFT}`),
  c: glyph(3.5, '3.5,3 2.5,4 1,4 0,3 0,1 1,0 2.5,0 3.5,1'),
  d: glyph(3.5, `3.5,6 3.5,0; ${BOWL_RIGHT}`),
  e: glyph(3.5, '0,2 3.5,2 3.5,3 2.5,4 1,4 0,3 0,1 1,0 3,0'),
  f: glyph(2.5, '0.75,0 0.75,5 1.75,6 2.5,6; 0,4 2,4'),
  g: glyph(3.5, `3.5,4 3.5,-1 2.5,-2 1,-2 0,-1.25; ${BOWL_RIGHT}`),
  h: glyph(3.5, '0,6 0,0; 0,3 1,4 2.5,4 3.5,3 3.5,0'),
  i: glyph(1, '0.5,0 0.5,4; 0.5,5.4 0.5,6'),
  j: glyph(2, '2,4 2,-1 1,-2 0,-2; 2,5.4 2,6'),
  k: glyph(3.5, '0,6 0,0; 3.5,4 0,1.5; 1.4,2.5 3.5,0'),
  l: glyph(1, '0,6 0,1 1,0'),
  m: glyph(6, '0,0 0,4; 0,3 1,4 2,4 3,3 3,0; 3,3 4,4 5,4 6,3 6,0'),
  n: glyph(3.5, '0,0 0,4; 0,3 1,4 2.5,4 3.5,3 3.5,0'),
  o: glyph(3.5, '1,0 0,1 0,3 1,4 2.5,4 3.5,3 3.5,1 2.5,0 1,0'),
  p: glyph(3.5, `0,4 0,-2; ${BOWL_LEFT}`),
  q: glyph(3.5, `3.5,4 3.5,-2; ${BOWL_RIGHT}`),
  r: glyph(2.5, '0,0 0,4; 0,2.5 1.5,4 2.5,4'),
  s: glyph(3.5, '3.5,3.25 2.75,4 0.75,4 0,3.25 0,2.75 0.75,2 2.75,2 3.5,1.25 3.5,0.75 2.75,0 0.75,0 0,0.75'),
  t: glyph(2.5, '0.75,6 0.75,1 1.75,0 2.5,0; 0,4 2.25,4'),
  u: glyph(3.5, '0,4 0,1 1,0 2.5,0 3.5,1; 3.5,4 3.5,0'),
  v: glyph(3.5, '0,4 1.75,0 3.5,4'),
  w: glyph(5, '0,4 1.25,0 2.5,3 3.75,0 5,4'),
  x: glyph(3.5, '0,0 3.5,4; 0,4 3.5,0'),
  y: glyph(3.5, '0,4 1.75,0; 3.5,4 0.875,-2 0,-2'),
  z: glyph(3.5, '0,4 3.5,4 0,0 3.5,0'),

  '{': glyph(2, '2,6.5 1.4,6.5 1,6 1,3.6 0.2,3 1,2.4 1,0 1.4,-0.5 2,-0.5'),
  '|': glyph(1, '0.5,6.5 0.5,-1'),
  '}': glyph(2, '0,6.5 0.6,6.5 1,6 1,3.6 1.8,3 1,2.4 1,0 0.6,-0.5 0,-0.5'),
  '~': glyph(4, '0,2.5 1,3.5 2,3 3,2.5 4,3.5'),

  // A few non-ASCII signs that turn up in component values.
  'µ': glyph(3.5, '0,-2 0,4; 0,1 1,0 2.5,0 3.5,1; 3.5,4 3.5,0'), // micro
  'Ω': glyph(4, '0,0 1.5,0 1.5,1 0.5,2 0,3 0,4.5 1.5,6 2.5,6 4,4.5 4,3 3.5,2 2.5,1 2.5,0 4,0'), // ohm
  '°': glyph(2, '0.5,4 0,4.5 0,5.5 0.5,6 1.5,6 2,5.5 2,4.5 1.5,4 0.5,4'), // degree
  '±': glyph(4, '0,3.5 4,3.5; 2,1.5 2,5.5; 0,0.5 4,0.5'), // plus-minus
};
GLYPHS['μ'] = GLYPHS['µ']; // Greek small mu
GLYPHS['Ω'] = GLYPHS['Ω']; // ohm sign

const glyphFor = (ch: string): Glyph => GLYPHS[ch] ?? GLYPHS['?'];

/** True when the font has its own glyph for the character (others are drawn as '?'). */
export const hasGlyph = (ch: string): boolean => Object.prototype.hasOwnProperty.call(GLYPHS, ch);

/** Width in grid units: glyph boxes plus the gaps between them. */
function gridWidth(text: string): number {
  let w = 0;
  let n = 0;
  for (const ch of text) {
    w += glyphFor(ch).w;
    n++;
  }
  return n ? w + GAP * (n - 1) : 0;
}

/** Width of the laid-out text in mm (pen centre lines, without the pen width). */
export function textWidth(text: string, size: number): number {
  return (gridWidth(text) * size) / CAP;
}

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;

/**
 * Polylines (flat x,y arrays) in board coordinates (Y down).
 *
 * `size` is the cap height; the capital letters are vertically centred on y.
 * The anchor point of the text sits on (x, y). `mirror` flips the text in X
 * about the anchor, then `rot` turns it counter-clockwise on screen about the
 * anchor, which is the order `fpToWorld` uses for a bottom-side footprint.
 */
export function textStrokes(text: string, x: number, y: number, o: TextOpts): number[][] {
  const k = o.size / CAP;
  const anchor = o.anchor ?? 'middle';
  const total = gridWidth(text);
  const x0 = anchor === 'start' ? 0 : anchor === 'end' ? -total : -total / 2;
  const rot = o.rot ?? 0;
  const out: number[][] = [];
  let pen = x0;
  for (const ch of text) {
    const g = glyphFor(ch);
    for (const stroke of g.s) {
      const line: number[] = [];
      for (let i = 0; i < stroke.length; i += 2) {
        let lx = (pen + stroke[i]) * k;
        // Grid Y is up with the capitals spanning 0..CAP; board Y is down.
        const ly = (CAP / 2 - stroke[i + 1]) * k;
        if (o.mirror) lx = -lx;
        const p = rotatePt(lx, ly, rot);
        line.push(r4(x + p.x), r4(y + p.y));
      }
      out.push(line);
    }
    pen += g.w + GAP;
  }
  return out;
}
