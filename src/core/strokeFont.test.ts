import { describe, expect, it } from 'vitest';
import { hasGlyph, strokeWidth, textStrokes, textWidth } from './strokeFont';

const ASCII = Array.from({ length: 126 - 32 + 1 }, (_, i) => String.fromCharCode(32 + i));

/** Bounding box of a set of polylines. */
function bbox(strokes: number[][]): { x1: number; y1: number; x2: number; y2: number } {
  const b = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  for (const s of strokes) {
    for (let i = 0; i < s.length; i += 2) {
      b.x1 = Math.min(b.x1, s[i]);
      b.x2 = Math.max(b.x2, s[i]);
      b.y1 = Math.min(b.y1, s[i + 1]);
      b.y2 = Math.max(b.y2, s[i + 1]);
    }
  }
  return b;
}

const flat = (strokes: number[][]): number[] => strokes.flat();

describe('stroke font', () => {
  it('has a glyph with strokes for every printable ASCII character', () => {
    expect(ASCII.length).toBe(95);
    for (const ch of ASCII) {
      expect(hasGlyph(ch), `glyph for ${JSON.stringify(ch)}`).toBe(true);
      const strokes = textStrokes(ch, 0, 0, { size: 1 });
      if (ch === ' ') {
        expect(strokes).toEqual([]);
        continue;
      }
      expect(strokes.length, `strokes for ${JSON.stringify(ch)}`).toBeGreaterThan(0);
      for (const s of strokes) {
        expect(s.length % 2).toBe(0);
        expect(s.length, `a stroke of ${JSON.stringify(ch)} is a polyline`).toBeGreaterThanOrEqual(4);
        expect(s.every(Number.isFinite)).toBe(true);
        // No stroke collapses to a point.
        let len = 0;
        for (let i = 0; i + 3 < s.length; i += 2) len += Math.hypot(s[i + 2] - s[i], s[i + 3] - s[i + 1]);
        expect(len, `stroke length in ${JSON.stringify(ch)}`).toBeGreaterThan(0.05);
      }
    }
  });

  it('gives every character a positive width', () => {
    for (const ch of ASCII) expect(textWidth(ch, 1), `width of ${JSON.stringify(ch)}`).toBeGreaterThan(0);
    expect(textWidth('', 1)).toBe(0);
    // Widths scale with the size and add up with one gap between characters.
    expect(textWidth('R10', 2)).toBeCloseTo(2 * textWidth('R10', 1));
    const gap = textWidth('RR', 1) - 2 * textWidth('R', 1);
    expect(gap).toBeGreaterThan(0);
    expect(textWidth('R10', 1)).toBeCloseTo(textWidth('R', 1) + textWidth('1', 1) + textWidth('0', 1) + 2 * gap);
  });

  it('draws distinct glyphs: letters, digits and signs do not share shapes', () => {
    const shape = (ch: string) => JSON.stringify(textStrokes(ch, 0, 0, { size: 1, anchor: 'start' }));
    const seen = new Map<string, string>();
    for (const ch of ASCII) {
      if (ch === ' ') continue;
      const s = shape(ch);
      expect(seen.get(s), `${ch} looks like ${seen.get(s)}`).toBeUndefined();
      seen.set(s, ch);
    }
    // Lowercase is real lowercase, not the capitals again.
    for (const ch of 'abcdefghijklmnopqrstuvwxyz') expect(shape(ch)).not.toBe(shape(ch.toUpperCase()));
  });

  it('uses the cap height as size and centres the capitals on y', () => {
    for (const size of [0.8, 1, 2.5]) {
      const b = bbox(textStrokes('HEX', 10, 20, { size }));
      expect(b.y2 - b.y1).toBeCloseTo(size, 4);
      expect((b.y1 + b.y2) / 2).toBeCloseTo(20, 4);
    }
    // Y is down: the bar of a T is at the top (smaller y), the foot of an L at the bottom.
    const t = textStrokes('T', 0, 0, { size: 1 });
    const bar = t.find((s) => Math.abs(s[1] - s[3]) < 1e-9)!;
    expect(bar[1]).toBeCloseTo(-0.5, 4);
    const l = textStrokes('L', 0, 0, { size: 1 })[0];
    expect(l[l.length - 1]).toBeCloseTo(0.5, 4);
    // Lowercase x-height is lower than the capitals; descenders go below the baseline.
    const x = bbox(textStrokes('x', 0, 0, { size: 1 }));
    expect(x.y1).toBeGreaterThan(-0.5 + 0.2);
    expect(x.y2).toBeCloseTo(0.5, 4);
    expect(bbox(textStrokes('g', 0, 0, { size: 1 })).y2).toBeGreaterThan(0.6);
  });

  it('honours the anchor', () => {
    const w = textWidth('R10', 1);
    const start = bbox(textStrokes('R10', 5, 0, { size: 1, anchor: 'start' }));
    const mid = bbox(textStrokes('R10', 5, 0, { size: 1 }));
    const end = bbox(textStrokes('R10', 5, 0, { size: 1, anchor: 'end' }));
    expect(start.x1).toBeCloseTo(5, 4);
    expect(start.x2).toBeCloseTo(5 + w, 4);
    expect(mid.x1).toBeCloseTo(5 - w / 2, 4);
    expect(mid.x2).toBeCloseTo(5 + w / 2, 4);
    expect(end.x1).toBeCloseTo(5 - w, 4);
    expect(end.x2).toBeCloseTo(5, 4);
    expect(textStrokes('R10', 5, 0, { size: 1, anchor: 'middle' })).toEqual(textStrokes('R10', 5, 0, { size: 1 }));
  });

  it('rotates counter-clockwise on screen about the anchor', () => {
    const plain = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start' }));
    const turned = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start', rot: 90 }));
    // 90 degrees CCW on screen (Y down): (dx, dy) -> (dy, -dx).
    for (let i = 0; i < plain.length; i += 2) {
      const dx = plain[i] - 3;
      const dy = plain[i + 1] - 4;
      expect(turned[i]).toBeCloseTo(3 + dy, 4);
      expect(turned[i + 1]).toBeCloseTo(4 - dx, 4);
    }
    // So text that ran to the right now runs up the screen ("FH" fills its advance box edge to edge).
    const b = bbox(textStrokes('FH', 3, 4, { size: 1, anchor: 'start', rot: 90 }));
    expect(b.y2).toBeCloseTo(4, 4);
    expect(b.y1).toBeCloseTo(4 - textWidth('FH', 1), 4);
    // Any angle keeps the distance to the anchor.
    const odd = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start', rot: 33 }));
    for (let i = 0; i < plain.length; i += 2) {
      expect(Math.hypot(odd[i] - 3, odd[i + 1] - 4)).toBeCloseTo(Math.hypot(plain[i] - 3, plain[i + 1] - 4), 3);
    }
  });

  it('mirrors in X about the anchor, before rotating', () => {
    const plain = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start' }));
    const mirrored = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start', mirror: true }));
    for (let i = 0; i < plain.length; i += 2) {
      expect(mirrored[i]).toBeCloseTo(2 * 3 - plain[i], 4);
      expect(mirrored[i + 1]).toBeCloseTo(plain[i + 1], 4);
    }
    // Mirrored text with a start anchor extends to the left.
    expect(bbox(textStrokes('F1', 3, 4, { size: 1, anchor: 'start', mirror: true })).x2).toBeCloseTo(3, 4);
    // Mirror, then rotate: the same order as fpToWorld for a bottom-side part.
    const both = flat(textStrokes('F1', 3, 4, { size: 1, anchor: 'start', mirror: true, rot: 90 }));
    for (let i = 0; i < plain.length; i += 2) {
      const dx = -(plain[i] - 3);
      const dy = plain[i + 1] - 4;
      expect(both[i]).toBeCloseTo(3 + dy, 4);
      expect(both[i + 1]).toBeCloseTo(4 - dx, 4);
    }
  });

  it('draws unknown characters as a question mark', () => {
    expect(hasGlyph('中')).toBe(false);
    expect(textStrokes('中', 0, 0, { size: 1 })).toEqual(textStrokes('?', 0, 0, { size: 1 }));
    expect(textStrokes('a\tb', 0, 0, { size: 1 })).toEqual(textStrokes('a?b', 0, 0, { size: 1 }));
    expect(textWidth('中', 1)).toBe(textWidth('?', 1));
    // The signs component values use are covered.
    for (const ch of 'µμΩΩ°±') expect(hasGlyph(ch)).toBe(true);
  });

  it('suggests a pen width of 15% of the size', () => {
    expect(strokeWidth(1)).toBeCloseTo(0.15);
    expect(strokeWidth(0.8)).toBeCloseTo(0.12);
  });
});
