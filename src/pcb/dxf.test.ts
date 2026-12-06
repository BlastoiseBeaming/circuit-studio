import { describe, expect, it } from 'vitest';
import { parseDxfOutline } from './dxf';
import { arcFromBulge, outlineToPoly, polyArea } from '../core/geom';

const dxf = (entities: string, header = ''): string => {
  const head = header ? `0\nSECTION\n2\nHEADER\n${header}0\nENDSEC\n` : '';
  return `${head}0\nSECTION\n2\nENTITIES\n${entities}0\nENDSEC\n0\nEOF\n`;
};
const line = (x1: number, y1: number, x2: number, y2: number) => `0\nLINE\n8\n0\n10\n${x1}\n20\n${y1}\n11\n${x2}\n21\n${y2}\n`;
const arc = (cx: number, cy: number, r: number, a0: number, a1: number) => `0\nARC\n8\n0\n10\n${cx}\n20\n${cy}\n40\n${r}\n50\n${a0}\n51\n${a1}\n`;
const circle = (cx: number, cy: number, r: number) => `0\nCIRCLE\n8\n0\n10\n${cx}\n20\n${cy}\n40\n${r}\n`;
const area = (p: { pts: { x: number; y: number; bulge?: number }[] }) => Math.abs(polyArea(outlineToPoly(p, 0.001)));

/** 50 x 30 rounded rectangle (r = 4) drawn as four lines and four arcs, in shuffled order. */
const roundedRect = [
  line(4, 0, 46, 0), arc(46, 4, 4, 270, 0), line(50, 4, 50, 26), arc(46, 26, 4, 0, 90),
  line(46, 30, 4, 30), arc(4, 26, 4, 90, 180), line(0, 26, 0, 4), arc(4, 4, 4, 180, 270),
];

describe('DXF outline import', () => {
  it('joins lines and arcs into one outline with true arcs', () => {
    const shuffled = [roundedRect[3], roundedRect[0], roundedRect[6], roundedRect[1], roundedRect[7], roundedRect[2], roundedRect[5], roundedRect[4]];
    const out = parseDxfOutline(dxf(shuffled.join('')));
    expect(out.warnings).toEqual([]);
    expect(out.width).toBeCloseTo(50, 3);
    expect(out.height).toBeCloseTo(30, 3);
    expect(out.cutouts).toEqual([]);
    expect(out.outline.pts).toHaveLength(8);
    expect(area(out.outline)).toBeCloseTo(50 * 30 - (4 - Math.PI) * 16, 1);
    // Four corner arcs survive as arcs of radius 4, a quarter turn each.
    const n = out.outline.pts.length;
    const arcs = out.outline.pts.map((v, i) => ({ v, w: out.outline.pts[(i + 1) % n] })).filter((e) => e.v.bulge);
    expect(arcs).toHaveLength(4);
    for (const { v, w } of arcs) {
      const a = arcFromBulge(v.x, v.y, w.x, w.y, v.bulge!);
      expect(a.r).toBeCloseTo(4, 3);
      expect(Math.abs(a.sweep)).toBeCloseTo(Math.PI / 2, 3);
    }
    // Origin moved to the outline's top-left corner.
    const xs = out.outline.pts.map((p) => p.x), ys = out.outline.pts.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(0, 6);
    expect(Math.min(...ys)).toBeCloseTo(0, 6);
  });

  it('turns inner shapes into cutouts and flips Y', () => {
    // A hole near the TOP of the drawing (high Y) must end up near the top of the board (low Y).
    const out = parseDxfOutline(dxf(roundedRect.join('') + circle(10, 24, 3) + line(30, 5, 40, 5) + line(40, 5, 40, 10) + line(40, 10, 30, 10) + line(30, 10, 30, 5)));
    expect(out.cutouts).toHaveLength(2);
    const round = out.cutouts.find((c) => c.pts.length === 2)!;
    expect(area(round)).toBeCloseTo(Math.PI * 9, 1);
    const cy = (round.pts[0].y + round.pts[1].y) / 2;
    expect(cy).toBeCloseTo(30 - 24, 3);
    const slot = out.cutouts.find((c) => c.pts.length === 4)!;
    expect(area(slot)).toBeCloseTo(50, 3);
    expect(Math.min(...slot.pts.map((p) => p.y))).toBeCloseTo(20, 3);
  });

  it('reads closed polylines with bulges, old and new style', () => {
    // LWPOLYLINE: a 20 x 10 slot shape with semicircular ends (bulge 1 on the two short sides).
    const lw = `0\nLWPOLYLINE\n8\n0\n90\n4\n70\n1\n10\n5\n20\n0\n10\n25\n20\n0\n42\n1\n10\n25\n20\n10\n10\n5\n20\n10\n42\n1\n`;
    const a = parseDxfOutline(dxf(lw));
    expect(area(a.outline)).toBeCloseTo(20 * 10 + Math.PI * 25, 1);
    expect(a.width).toBeCloseTo(30, 2);
    expect(a.height).toBeCloseTo(10, 2);
    const v = (x: number, y: number, b = 0) => `0\nVERTEX\n8\n0\n10\n${x}\n20\n${y}\n42\n${b}\n`;
    const old = `0\nPOLYLINE\n8\n0\n66\n1\n70\n1\n${v(0, 0)}${v(40, 0)}${v(40, 20)}${v(0, 20)}0\nSEQEND\n`;
    const b = parseDxfOutline(dxf(old));
    expect(area(b.outline)).toBeCloseTo(800, 3);
  });

  it('converts inches and reports what it ignored', () => {
    const inch = parseDxfOutline(dxf(line(0, 0, 2, 0) + line(2, 0, 2, 1) + line(2, 1, 0, 1) + line(0, 1, 0, 0), '9\n$INSUNITS\n70\n1\n'));
    expect(inch.width).toBeCloseTo(50.8, 3);
    expect(inch.height).toBeCloseTo(25.4, 3);
    expect(inch.warnings.join(' ')).toMatch(/inches/);
    const messy = parseDxfOutline(dxf(roundedRect.join('') + line(100, 100, 120, 100) + '0\nTEXT\n8\n0\n10\n1\n20\n1\n1\nhello\n' + circle(200, 200, 2)));
    expect(messy.warnings.join(' ')).toMatch(/1 TEXT/);
    expect(messy.warnings.join(' ')).toMatch(/does not close/);
    expect(messy.warnings.join(' ')).toMatch(/outside the largest outline/);
    expect(messy.cutouts).toEqual([]);
  });

  it('rejects files with no usable outline', () => {
    expect(() => parseDxfOutline('not a dxf')).toThrow(/DXF/);
    expect(() => parseDxfOutline(dxf(''))).toThrow(/no drawing entities/);
    expect(() => parseDxfOutline(dxf(line(0, 0, 10, 0) + line(10, 0, 10, 10)))).toThrow(/No closed shape/);
  });
});
