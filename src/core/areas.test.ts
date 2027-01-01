// Copper areas: outlines that are said and not drawn, the pieces of a pour that nothing of its net
// touches yet, and how wide a piece of copper is at its narrowest between what lies in it.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project } from './types';
import { newProject } from './project';
import { pointInPoly, polyArea, polyBBox, rectOutline } from './geom';
import type { Prim } from './shapes';
import { hull, outlineAlong, outlineAround } from './areaShapes';
import { fillWithin, fillWork, narrowestBetween, pointInFill, rememberFills, unfedFills, withZoneFills, zoneFills } from './zones';
import { analyzeConnectivity } from './board';

const area = (pts: number[]): number => Math.abs(polyArea(pts));
/** Every corner turns the same way: no dent. (Corners are kept to the micron, so a turn of next to nothing either way is none.) */
const convex = (pts: number[]): boolean => {
  const n = pts.length / 2;
  let sign = 0;
  for (let i = 0; i < n; i++) {
    const [ax, ay, bx, by, cx, cy] = [0, 1, 2].flatMap((k) => [pts[((i + k) % n) * 2], pts[((i + k) % n) * 2 + 1]]);
    const turn = ((bx - ax) * (cy - by) - (by - ay) * (cx - bx)) / (Math.hypot(bx - ax, by - ay) * Math.hypot(cx - bx, cy - by));
    if (Math.abs(turn) < 0.02) continue;
    if (sign && Math.sign(turn) !== sign) return false;
    sign = Math.sign(turn);
  }
  return true;
};
/** How much area rounded corners of radius `r` that make `turns` of a full turn may lack: they are drawn with chords, up to 0.03 mm inside the arc. */
const chords = (r: number, turns = 1): number => 0.03 * 2 * Math.PI * r * turns;
/** The box of an outline against the box it should have: never beyond it, and short of it by no more than a chord is inside its arc. */
const boxed = (pts: number[], x1: number, y1: number, x2: number, y2: number): void => {
  const b = polyBBox(pts);
  for (const [got, want, out] of [[b.x1, x1, -1], [b.y1, y1, -1], [b.x2, x2, 1], [b.y2, y2, 1]]) {
    expect((got - want) * out, `${got} for ${want}`).toBeLessThan(0.0011);
    expect((want - got) * out, `${got} for ${want}`).toBeLessThan(0.031);
  }
};
const square = (x: number, y: number, half: number): Prim => ({ pts: [x - half, y - half, x + half, y - half, x + half, y + half, x - half, y + half], r: 0 });
const dot = (x: number, y: number, r: number): Prim => ({ pts: [x, y], r });

describe('an outline round a set of points', () => {
  it('is the smallest one without a dent', () => {
    expect(hull([0, 0, 4, 0, 4, 4, 0, 4, 2, 2, 1, 3])).toEqual([0, 0, 4, 0, 4, 4, 0, 4]);
    // A point on an edge is no corner.
    expect(hull([0, 0, 2, 0, 4, 0, 4, 4, 0, 4])).toEqual([0, 0, 4, 0, 4, 4, 0, 4]);
    // Points in a line have two ends and nothing between.
    expect(hull([2, 0, 0, 0, 1, 0])).toEqual([0, 0, 2, 0]);
    expect(hull([3, 3])).toEqual([3, 3]);
  });
});

describe('an outline round pads', () => {
  it('takes one pad in with the margin all round, corners rounded', () => {
    const pts = outlineAround([square(5, 5, 0.5)], 0.5);
    // A square of 1 grown by 0.5: the square, four strips, and a quarter circle at each corner.
    expect(area(pts)).toBeGreaterThan(1 + 4 * 0.5 + Math.PI * 0.25 - chords(0.5));
    expect(area(pts)).toBeLessThanOrEqual(1 + 4 * 0.5 + Math.PI * 0.25 + 1e-6);
    boxed(pts, 4, 4, 6, 6);
    expect(convex(pts)).toBe(true);
    // Rounded, not square: the far corner of the box is not in it.
    expect(pointInPoly(5.97, 5.97, pts)).toBe(false);
    expect(pointInPoly(5.8, 5.8, pts)).toBe(true);
  });

  it('goes round several without a dent, whatever lies between them', () => {
    const pads = [square(0, 0, 0.5), dot(10, 0, 0.8), square(5, 6, 1)];
    const pts = outlineAround(pads, 0.3);
    expect(convex(pts)).toBe(true);
    // Everything within the margin of a pad is inside: just short of it in eight directions from each corner and rim.
    for (const [x, y, r] of [[-0.5, -0.5, 0.26], [0.5, 0.5, 0.26], [10, 0, 1.06], [6, 7, 0.26], [4, 5, 0.26]]) {
      for (let a = 0; a < 8; a++) expect(pointInPoly(x + r * Math.cos((a * Math.PI) / 4), y + r * Math.sin((a * Math.PI) / 4), pts), `${x},${y} at ${a}`).toBe(true);
    }
    // And it goes no further than that: the box of the pads grown by the margin.
    boxed(pts, -0.8, -1.1, 11.1, 7.3);
    // The middle of the triangle the three make is in it, though no pad is there.
    expect(pointInPoly(5, 2, pts)).toBe(true);
    // A wider margin is a larger outline.
    expect(area(outlineAround(pads, 1))).toBeGreaterThan(area(pts) + 15);
  });

  it('makes a slot of a pad that is only a line, and nothing of nothing', () => {
    const pts = outlineAround([{ pts: [0, 0, 2, 0], r: 0 }], 0.5);
    expect(area(pts)).toBeGreaterThan(2 * 1 + Math.PI * 0.25 - chords(0.5));
    expect(area(pts)).toBeLessThan(2 * 1 + Math.PI * 0.25 + 1e-6);
    expect(outlineAround([], 0.5)).toEqual([]);
  });

  it('keeps to the micron, as corners written into a project are', () => {
    for (const v of outlineAround([dot(1.23456, 2.34567, 0.4)], 0.5)) expect(Math.abs(v * 1000 - Math.round(v * 1000))).toBeLessThan(1e-9);
  });
});

describe('an outline along a line', () => {
  it('is a strip of the width with round ends', () => {
    const pts = outlineAlong([0, 0, 10, 0], 2);
    expect(area(pts)).toBeGreaterThan(10 * 2 + Math.PI - chords(1));
    expect(area(pts)).toBeLessThan(10 * 2 + Math.PI + 1e-6);
    boxed(pts, -1, -1, 11, 1);
    // Half the width means half the width.
    boxed(outlineAlong([0, 0, 10, 0], 1), -0.5, -0.5, 10.5, 0.5);
  });

  it('follows the bends', () => {
    const pts = outlineAlong([0, 0, 10, 0, 10, 10], 2);
    for (const [x, y] of [[5, 0], [10, 5], [10.9, -0.2], [9.5, 9.5]]) expect(pointInPoly(x, y, pts), `${x},${y}`).toBe(true);
    for (const [x, y] of [[5, 5], [5, 1.2], [8.8, 5], [11.2, 5]]) expect(pointInPoly(x, y, pts), `${x},${y}`).toBe(false);
    // Two strips of 10 x 2 that share a square of 1, a half circle at either end, and a quarter circle outside the bend.
    const whole = 20 + 20 - 1 + Math.PI + Math.PI / 4;
    expect(area(pts)).toBeGreaterThan(whole - chords(1, 1.25));
    expect(area(pts)).toBeLessThan(whole + 1e-6);
  });

  it('takes in what a line that comes round encloses: an outline has no hole', () => {
    const pts = outlineAlong([2, 2, 8, 2, 8, 8, 2, 8, 2, 2], 1);
    boxed(pts, 1.5, 1.5, 8.5, 8.5);
    expect(pointInPoly(5, 5, pts)).toBe(true);
    expect(area(pts)).toBeGreaterThan(7 * 7 - 1);
  });

  it('is nothing for less than two points', () => {
    expect(outlineAlong([3, 3], 2)).toEqual([]);
    expect(outlineAlong([], 2)).toEqual([]);
  });
});

/** A footprint of one surface-mount pad. */
const PAD: FootprintDef = { id: 'PAD', name: 'PAD', graphics: [], smd: true, pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
/** A board of 30 x 20 with ground pads on the front and a ground pour over the whole of the back. */
const dry = (more: (d: Project) => void = () => {}): Project =>
  produce(newProject('t'), (d) => {
    d.board.outline = rectOutline(0, 0, 30, 20, 0);
    d.footprints.PAD = PAD;
    for (const [ref, x] of [['A', 5], ['B', 25]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'PAD', x, y: 10, rot: 0, side: 'top', padNets: { 1: 'GND' } });
    d.board.zones.push({ id: 'z', net: 'GND', layer: 'B.Cu', pts: [-1, -1, 31, -1, 31, 21, -1, 21] });
    more(d);
  });
const via = (x: number, y: number, net = 'GND') => ({ id: `v${x}-${y}`, net, x, y, dia: 0.6, drill: 0.3 });

describe('a pour that nothing of its net touches', () => {
  it('has no copper, and says where it would have it', () => {
    const p = dry();
    expect(zoneFills(p).get('z')).toEqual([]);
    const waiting = unfedFills(p).get('z')!;
    expect(waiting).toHaveLength(1);
    expect(pointInFill(waiting, 15, 10)).toBe(0);
    // Back from the edge of the board, as copper would be.
    expect(pointInFill(waiting, 0.1, 10)).toBe(-1);
    // It joins nothing and is in nothing that is made from the board.
    expect(analyzeConnectivity(p).ratsnest).toHaveLength(1);
    expect(withZoneFills(p).board.zones[0].filled).toEqual([]);
  });

  it('is copper the moment a via of its net lands in it, and waits for nothing then', () => {
    const p = dry((d) => { d.board.vias.push(via(15, 10)); });
    expect(pointInFill(zoneFills(p).get('z')!, 15, 10)).toBe(0);
    expect(unfedFills(p).has('z')).toBe(false);
    // A via of another net feeds nothing.
    const other = dry((d) => { d.board.vias.push(via(15, 10, 'X')); });
    expect(zoneFills(other).get('z')).toEqual([]);
    expect(pointInFill(unfedFills(other).get('z')!, 15, 10)).toBe(-1);
    expect(pointInFill(unfedFills(other).get('z')!, 5, 10)).toBe(0);
  });

  it('is known with the fills, with nothing worked out a second time', () => {
    const p = dry();
    zoneFills(p);
    fillWork.boards = 0;
    expect(unfedFills(p).get('z')).toHaveLength(1);
    expect(unfedFills(p).get('z')).toHaveLength(1);
    expect(fillWork.boards).toBe(0);
    // Handed fills that were made elsewhere, the board is gone through once for them, and not again.
    const handed = JSON.parse(JSON.stringify(p)) as Project;
    rememberFills(handed, new Map([['z', []]]));
    expect(unfedFills(handed).get('z')).toHaveLength(1);
    expect(unfedFills(handed).get('z')).toHaveLength(1);
    expect(fillWork.boards).toBe(1);
  });

  it('is asked of the board in hand, whatever board was asked about before', () => {
    expect(unfedFills(dry()).has('z')).toBe(true);
    expect(unfedFills(dry((d) => { d.board.vias.push(via(15, 10)); })).has('z')).toBe(false);
    expect(unfedFills(dry()).has('z')).toBe(true);
  });

  it('is told piece by piece: the one that is fed is copper, the other waits', () => {
    // A track of another net across the back cuts the pour in two; the via feeds the left half.
    const p = dry((d) => {
      d.board.tracks.push({ id: 'wall', net: 'X', layer: 'B.Cu', width: 0.3, x1: 15, y1: -1, x2: 15, y2: 21 });
      d.board.vias.push(via(5, 10));
    });
    const fill = zoneFills(p).get('z')!, waiting = unfedFills(p).get('z')!;
    expect(fill).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    expect(pointInFill(fill, 5, 10)).toBe(0);
    expect(pointInFill(fill, 25, 10)).toBe(-1);
    expect(pointInFill(waiting, 25, 10)).toBe(0);
    expect(pointInFill(waiting, 5, 10)).toBe(-1);
  });

  it('is known for a copy of the board too, and where the fills were worked out elsewhere', () => {
    const p = dry();
    const want = unfedFills(p).get('z');
    const copy = JSON.parse(JSON.stringify(p)) as Project;
    expect(unfedFills(copy).get('z')).toEqual(want);
    // The page is handed its fills by the worker, without the pieces that wait: they are worked out when asked for.
    const handed = JSON.parse(JSON.stringify(p)) as Project;
    rememberFills(handed, new Map([['z', []]]));
    expect(unfedFills(handed).get('z')).toEqual(want);
  });

  it('is nothing for an area where no copper may be', () => {
    const p = dry((d) => { d.board.zones.push({ id: 'k', net: '', layer: 'F.Cu', pts: [10, 5, 20, 5, 20, 15, 10, 15], keepout: true }); });
    expect(unfedFills(p).has('k')).toBe(false);
    // And the pour does not wait for copper there either.
    expect(pointInFill(unfedFills(p).get('z')!, 15, 10)).toBe(-1);
    expect(pointInFill(unfedFills(p).get('z')!, 5, 10)).toBe(0);
  });
});

describe('the narrowest place of a piece of copper', () => {
  /** Two squares of 4 joined by a neck `w` wide and 3 long. */
  const dumbbell = (w: number): number[] => [0, 0, 4, 0, 4, 2 - w / 2, 7, 2 - w / 2, 7, 0, 11, 0, 11, 4, 7, 4, 7, 2 + w / 2, 4, 2 + w / 2, 4, 4, 0, 4];

  it('is the width of the neck between two pads', () => {
    const got = narrowestBetween([dumbbell(1)], [dot(2, 2, 0.3), dot(9, 2, 0.3)], 3);
    expect(got.width).toBeGreaterThan(0.95);
    expect(got.width).toBeLessThanOrEqual(1);
    expect(got.apart).toEqual([1]);
    const thin = narrowestBetween([dumbbell(0.4)], [dot(2, 2, 0.3), dot(9, 2, 0.3)], 3);
    expect(thin.width).toBeGreaterThan(0.35);
    expect(thin.width).toBeLessThanOrEqual(0.4);
  });

  it('is at least what was asked about where nothing is narrower', () => {
    expect(narrowestBetween([[0, 0, 10, 0, 10, 4, 0, 4]], [dot(2, 2, 0.3), dot(8, 2, 0.3)], 3)).toEqual({ width: 3, apart: [] });
    // Asked about more than there is, it says how wide the copper is.
    const got = narrowestBetween([[0, 0, 10, 0, 10, 4, 0, 4]], [dot(2, 2, 0.3), dot(8, 2, 0.3)], 6);
    expect(got.width).toBeGreaterThan(3.9);
    expect(got.width).toBeLessThanOrEqual(4);
    // One pad, or none, has no way to anywhere.
    expect(narrowestBetween([dumbbell(1)], [dot(2, 2, 0.3)], 3)).toEqual({ width: 3, apart: [] });
    expect(narrowestBetween([dumbbell(1)], [], 3)).toEqual({ width: 3, apart: [] });
  });

  it('is the width a disc gets through, also where the neck is no longer than a point', () => {
    // Two round bites out of a strip of 4, 1 apart at their nearest. Taking narrow copper away and growing the
    // rest back would join the two sides again here: what is left of either side reaches into the gap.
    const bite = (cy: number, from: number, to: number): number[] => Array.from({ length: 33 }, (_, i) => from + ((to - from) * i) / 32).flatMap((a) => [5 + 1.5 * Math.cos(a), cy + 1.5 * Math.sin(a)]);
    const strip = [0, 0, ...bite(0, Math.PI, 0), 10, 0, 10, 4, ...bite(4, 0, -Math.PI), 0, 4];
    const got = narrowestBetween([strip], [dot(1.5, 2, 0.3), dot(8.5, 2, 0.3)], 3);
    expect(got.width).toBeGreaterThan(0.95);
    expect(got.width).toBeLessThan(1.02);
  });

  it('takes the wider of two ways round a hole', () => {
    // A hole in the middle leaves 1 mm above it and 2 mm below.
    const ring = [[0, 0, 12, 0, 12, 8, 0, 8], [4, 1, 4, 6, 8, 6, 8, 1]];
    const got = narrowestBetween(ring, [dot(2, 4, 0.3), dot(10, 4, 0.3)], 3);
    expect(got.width).toBeGreaterThan(1.95);
    expect(got.width).toBeLessThanOrEqual(2);
  });

  it('does not take a pad in a hole of the copper for one in the copper', () => {
    // A plate with a hole of 6 x 6, and a pad in the middle of the hole, 2.5 mm from copper all round.
    const plate = [[0, 0, 12, 0, 12, 12, 0, 12], [3, 3, 3, 9, 9, 9, 9, 3]];
    expect(narrowestBetween(plate, [dot(1.5, 6, 0.3), dot(6, 6, 0.2)], 2)).toEqual({ width: 0, apart: [1] });
    // Two pads on the copper either side of the hole hang together round it, 3 mm wide.
    expect(narrowestBetween(plate, [dot(1.5, 6, 0.3), dot(10.5, 6, 0.3)], 2)).toEqual({ width: 2, apart: [] });
  });

  it('names what comes off first when there are several', () => {
    // Three squares in a row: 1 mm between the first two, 0.5 mm between the last two.
    const three = [0, 0, 4, 0, 4, 1.5, 7, 1.5, 7, 0, 11, 0, 11, 1.75, 14, 1.75, 14, 0, 18, 0, 18, 4, 14, 4, 14, 2.25, 11, 2.25, 11, 4, 7, 4, 7, 2.5, 4, 2.5, 4, 4, 0, 4];
    const got = narrowestBetween([three], [dot(2, 2, 0.3), dot(9, 2, 0.3), dot(16, 2, 0.3)], 3);
    expect(got.width).toBeGreaterThan(0.45);
    expect(got.width).toBeLessThanOrEqual(0.5);
    expect(got.apart).toEqual([2]);
    // The other way round it is the first that comes off: the smaller lot is named, wherever it stands in the list.
    const mirrored = three.map((v, i) => (i % 2 ? v : 18 - v));
    const back = narrowestBetween([mirrored], [dot(2, 2, 0.3), dot(9, 2, 0.3), dot(16, 2, 0.3)], 3);
    expect(back.width).toBeGreaterThan(0.45);
    expect(back.width).toBeLessThanOrEqual(0.5);
    expect(back.apart).toEqual([0]);
  });

  it('counts a pad as in the copper across the gap that thermal relief leaves, and no further', () => {
    const plate = [[0, 0, 10, 0, 10, 4, 0, 4]];
    expect(narrowestBetween(plate, [dot(2, 2, 0.3), dot(10.45, 2, 0.2)], 3)).toEqual({ width: 3, apart: [] });
    expect(narrowestBetween(plate, [dot(2, 2, 0.3), dot(10.6, 2, 0.2)], 3)).toEqual({ width: 0, apart: [1] });
  });
});

describe('what of a piece of copper lies in a window', () => {
  // A plate of 20 x 10 mm with three holes of 2 x 2 mm along its middle.
  const plate = [[0, 0, 20, 0, 20, 10, 0, 10], [3, 4, 3, 6, 5, 6, 5, 4], [9, 4, 9, 6, 11, 6, 11, 4], [15, 4, 15, 6, 17, 6, 17, 4]];
  const area = (piece: number[][]): number => piece.reduce((sum, ring, r) => sum + (r ? -1 : 1) * Math.abs(polyArea(ring)), 0);

  it('is the copper there, with the holes that are there and none of the others', () => {
    const got = fillWithin(plate, [[7, 0, 13, 10]]);
    expect(got).toHaveLength(1);
    expect(got[0]).toHaveLength(2);
    expect(area(got[0])).toBeCloseTo(6 * 10 - 4, 6);
    expect(polyBBox(got[0][0])).toEqual({ x1: 7, y1: 0, x2: 13, y2: 10 });
    expect(polyBBox(got[0][1])).toEqual({ x1: 9, y1: 4, x2: 11, y2: 6 });
    // A window that cuts a hole takes what of it lies in the window: here it becomes a dent in the rim.
    const cut = fillWithin(plate, [[10, 0, 13, 10]]);
    expect(cut).toHaveLength(1);
    expect(cut[0]).toHaveLength(1);
    expect(area(cut[0])).toBeCloseTo(3 * 10 - 2, 6);
  });

  it('comes in pieces where the window holds several, and for several windows at once', () => {
    // Between the holes and the rim only: two strips, above and below the hole.
    const strips = fillWithin(plate, [[9.5, 0, 10.5, 10]]);
    expect(strips.map(area).sort()).toEqual([4, 4]);
    const two = fillWithin(plate, [[0, 0, 2, 10], [18, 0, 20, 10]]);
    expect(two.map((piece) => polyBBox(piece[0]).x1).sort((a, b) => a - b)).toEqual([0, 18]);
    expect(two.map(area)).toEqual([20, 20]);
    // Nothing where there is no copper.
    expect(fillWithin(plate, [[30, 0, 40, 10]])).toEqual([]);
    expect(fillWithin(plate, [[3.5, 4.5, 4.5, 5.5]])).toEqual([]);
  });

  it('takes the rings as they come, whichever way round a hole runs', () => {
    // The middle hole the other way round: the same way as the outline.
    const other = [plate[0], plate[1], [9, 4, 11, 4, 11, 6, 9, 6], plate[3]];
    expect(area(fillWithin(other, [[7, 0, 13, 10]])[0])).toBeCloseTo(6 * 10 - 4, 6);
  });

  it('takes windows that reach into each other for one, as large as both together', () => {
    // Two windows over the left half, one reaching into the other: one piece, with the first hole in it once.
    const got = fillWithin(plate, [[0, 0, 6, 10], [4, 0, 8, 10]]);
    expect(got).toHaveLength(1);
    expect(area(got[0])).toBeCloseTo(8 * 10 - 4, 6);
  });
});
