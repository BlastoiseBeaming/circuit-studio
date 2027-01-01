// How much copper a piece of a pour has across between two places in it, all ways together.
import { describe, expect, it } from 'vitest';
import { carried, type NetCopper } from './flow';
import { pourGraph, sectionWork } from './section';

/** The copper across between some points and others, mm: what every way from the one to the other has to get through in all. */
function across(region: number[][], from: [number, number][], to: [number, number][], wide: number): number {
  const g = pourGraph(region, wide);
  const c: NetCopper = { net: '', places: g.places.map((q) => ({ item: null, amps: q.width, next: [] as number[] })), at: new Map() };
  for (const [a, b] of g.links) {
    c.places[a].next.push(b);
    c.places[b].next.push(a);
  }
  return carried(c, from.flatMap(([x, y]) => g.reach(x, y)), to.flatMap(([x, y]) => g.reach(x, y))).amps;
}
const box = (x1: number, y1: number, x2: number, y2: number): number[] => [x1, y1, x2, y1, x2, y2, x1, y2];
/** A hole: the other way round than the outline. */
const hole = (x1: number, y1: number, x2: number, y2: number): number[] => [x1, y1, x1, y2, x2, y2, x2, y1];

describe('the copper across a piece of a pour', () => {
  it('is the width of a strip, anywhere along it', () => {
    const strip = [box(0, 0, 10, 4)];
    expect(across(strip, [[1, 2]], [[9, 2]], 6)).toBeCloseTo(4, 2);
    // From one corner to the other it is the same 4 mm, and no less for starting in a corner.
    expect(across(strip, [[0.3, 0.3]], [[9.7, 3.7]], 6)).toBeGreaterThan(0.84);
    expect(across(strip, [[0.3, 0.3]], [[9.7, 3.7]], 6)).toBeLessThanOrEqual(4.01);
    expect(across(strip, [[1, 1]], [[9, 3]], 6)).toBeCloseTo(4, 2);
    // Asked from what width on copper counts as wide: at 3 mm this strip is wide all along, and carries whatever comes.
    expect(across(strip, [[1, 2]], [[9, 2]], 3)).toBe(Infinity);
    // A thin one, far thinner than the points along its sides are apart.
    expect(across([box(0, 0, 20, 0.3)], [[1, 0.15]], [[19, 0.15]], 2)).toBeCloseTo(0.3, 3);
  });

  it('is the width of the neck between two wide parts', () => {
    const dumbbell = (w: number): number[] => [0, 0, 4, 0, 4, 2 - w / 2, 7, 2 - w / 2, 7, 0, 11, 0, 11, 4, 7, 4, 7, 2 + w / 2, 4, 2 + w / 2, 4, 4, 0, 4];
    expect(across([dumbbell(1)], [[2, 2]], [[9, 2]], 3)).toBeCloseTo(1, 3);
    expect(across([dumbbell(0.4)], [[2, 2]], [[9, 2]], 3)).toBeCloseTo(0.4, 3);
    // Within one of the wide parts nothing is narrow.
    expect(across([dumbbell(1)], [[1, 1]], [[3, 3]], 3)).toBe(Infinity);
  });

  it('adds up the ways round a hole', () => {
    // 1 mm above the hole and 2 mm below it.
    const plate = [box(0, 0, 12, 8), hole(4, 1, 8, 6)];
    expect(across(plate, [[2, 4]], [[10, 4]], 5)).toBeCloseTo(3, 2);
    // A row of four holes across a plate of 10 mm: what is left between them, 1 + 1 + 1 + 1 + 0.6.
    const row = [box(0, 0, 20, 10), hole(9.5, 1, 10.5, 2.5), hole(9.5, 3.5, 10.5, 5), hole(9.5, 6, 10.5, 7.5), hole(9.5, 8.5, 10.5, 9.4)];
    expect(across(row, [[3, 5]], [[17, 5]], 6)).toBeCloseTo(4.6, 2);
    // From 2 mm on that is too little to be called wide, so it still counts: every gap is narrower than that.
    expect(across(row, [[3, 5]], [[17, 5]], 2)).toBeCloseTo(4.6, 2);
    // With 0.5 mm as the measure every gap is wide: nothing holds anything back.
    expect(across(row, [[3, 5]], [[17, 5]], 0.5)).toBe(Infinity);
  });

  it('counts the spokes of a pad that stands in a gap', () => {
    // A pad of 2 x 2 in the middle with 1 mm of gap round it, joined by four spokes of 0.5 mm.
    const spoked = [box(0, 0, 20, 20), [8, 8, 9.75, 8, 9.75, 9, 9, 9, 9, 9.75, 8, 9.75], [10.25, 8, 12, 8, 12, 9.75, 11, 9.75, 11, 9, 10.25, 9], [8, 10.25, 9, 10.25, 9, 11, 9.75, 11, 9.75, 12, 8, 12], [11, 10.25, 12, 10.25, 12, 12, 10.25, 12, 10.25, 11, 11, 11]];
    expect(across(spoked, [[10, 10]], [[2, 2]], 5)).toBeCloseTo(2, 2);
    expect(across(spoked, [[10, 10]], [[2, 2], [18, 18]], 5)).toBeCloseTo(2, 2);
  });

  it('takes several places on either side together', () => {
    // Two necks of 1 mm lead from the middle part to the left and the right one.
    const three = [0, 0, 4, 0, 4, 1.5, 7, 1.5, 7, 0, 11, 0, 11, 1.5, 14, 1.5, 14, 0, 18, 0, 18, 4, 14, 4, 14, 2.5, 11, 2.5, 11, 4, 7, 4, 7, 2.5, 4, 2.5, 4, 4, 0, 4];
    expect(across([three], [[9, 2]], [[2, 2]], 3)).toBeCloseTo(1, 3);
    expect(across([three], [[9, 2]], [[2, 2], [16, 2]], 3)).toBeCloseTo(2, 3);
    expect(across([three], [[2, 2]], [[16, 2]], 3)).toBeCloseTo(1, 3);
  });

  it('knows where the copper is, and which part of it is the body', () => {
    const plate = [box(0, 0, 12, 8), hole(4, 1, 8, 6)];
    const g = pourGraph(plate, 0.5);
    expect(g.at(2, 4)).toBe(g.body);
    expect(g.at(6, 3)).toBe(-1);
    expect(g.at(-1, 4)).toBe(-1);
    expect(g.at(13, 9)).toBe(-1);
    // The larger of two parts joined by a neck.
    const lopsided = [0, 0, 10, 0, 10, 4, 14, 4, 14, 0, 16, 0, 16, 9, 14, 9, 14, 5, 10, 5, 10, 9, 0, 9];
    const two = pourGraph([lopsided], 3);
    expect(two.at(5, 4)).toBe(two.body);
    expect(two.at(15, 4)).not.toBe(two.body);
    expect(two.places[two.body].width).toBe(Infinity);
    // The same piece asked about again is not worked out again.
    expect(pourGraph([lopsided].slice(), 3)).not.toBe(two);
    const piece = [lopsided];
    expect(pourGraph(piece, 3)).toBe(pourGraph(piece, 3));
    expect(pourGraph(piece, 2)).not.toBe(pourGraph(piece, 3));
  });

  it('cuts a long strip across, evenly, however long it is', () => {
    // A strip of 4 mm: every place in it that is narrow for 9 mm is 4 mm of copper across, or a corner of its
    // ends. (Left as the first cutting leaves it, a long strip is slivers from end to end, 9 mm and more "across".)
    for (const len of [20, 70, 200]) {
      sectionWork.turns = 0;
      const g = pourGraph([box(0, 0, len, 4)], 9);
      const widths = g.places.filter((q) => q.width !== Infinity).map((q) => q.width);
      expect(Math.max(...widths), `${len}`).toBeLessThan(4.13);
      expect(widths.filter((w) => w > 3.99).length, `${len}`).toBeGreaterThan(len * 2);
      expect(g.places.some((q) => q.wide), `${len}`).toBe(false);
      // Points are put along the rim one at a time: a few edges turned for each, not the square of their number.
      expect(sectionWork.turns, `${len}`).toBeLessThan(g.places.length * 3);
    }
  });

  it('says how long each place is the way the current goes, in its own widths, and which parts are wide copper', () => {
    // A strip of 1 mm, 20 mm long: its places in a row are 20 widths long together, less the corners at its ends.
    const thin = pourGraph([box(0, 0, 20, 1)], 3);
    expect(thin.places.some((q) => q.wide)).toBe(false);
    const row = thin.places.filter((q) => Math.abs(q.width - 1) < 1e-6);
    expect(row.reduce((sum, q) => sum + q.long, 0)).toBeGreaterThan(18);
    expect(row.reduce((sum, q) => sum + q.long, 0)).toBeLessThanOrEqual(20.001);
    // Half as wide, and it is twice as many widths long.
    const thinner = pourGraph([box(0, 0, 20, 0.5)], 3).places.filter((q) => Math.abs(q.width - 0.5) < 1e-6);
    expect(thinner.reduce((sum, q) => sum + q.long, 0)).toBeGreaterThan(37);
    expect(thinner.reduce((sum, q) => sum + q.long, 0)).toBeLessThanOrEqual(40.001);
    // Two plates of 4 x 4 mm with a neck of 1 mm between them, 6 mm long: the plates are wide copper and have no
    // length, the neck is 6 widths long.
    const dumbbell = [0, 0, 4, 0, 4, 1.5, 10, 1.5, 10, 0, 14, 0, 14, 4, 10, 4, 10, 2.5, 4, 2.5, 4, 4, 0, 4];
    const g = pourGraph([dumbbell], 3), left = g.at(2, 2), right = g.at(12, 2);
    expect(g.places[left]).toMatchObject({ width: Infinity, wide: true, long: 0 });
    expect(g.places[right]).toMatchObject({ width: Infinity, wide: true, long: 0 });
    const neck = g.places.filter((q) => Math.abs(q.width - 1) < 1e-6 && q.x > 4 && q.x < 10);
    expect(neck.reduce((sum, q) => sum + q.long, 0)).toBeGreaterThan(5.4);
    expect(neck.reduce((sum, q) => sum + q.long, 0)).toBeLessThanOrEqual(6.001);
    // A part has to have room for a square of the wide width, and to spare (its corners do not count), to be wide
    // copper: plates of 4 x 4 mm are that where 3 mm count as wide, not where 3.9 mm do, though they are as wide;
    // and where 5 mm do they are narrow themselves.
    expect(pourGraph([dumbbell], 3.9).places.filter((q) => q.wide)).toHaveLength(0);
    expect(pourGraph([dumbbell], 3.9).places.some((q) => q.width === Infinity)).toBe(true);
    expect(pourGraph([dumbbell], 5).places.filter((q) => q.wide)).toHaveLength(0);
    // `beside` is `links` read from either end.
    const pairs = g.beside.flatMap((list, a) => list.filter((b) => a < b).map((b) => `${a}-${b}`)).sort();
    expect(pairs).toEqual(g.links.map(([a, b]) => (a < b ? `${a}-${b}` : `${b}-${a}`)).sort());
    expect(pairs.length).toBeGreaterThan(3);
  });

  it('counts a gap between two points as a place, though it has no length', () => {
    // A plate of 12 x 8 mm with two holes that stand tip to tip in the middle of it: 0.5 mm of copper between the
    // tips, and 0.25 mm between either hole and the edge of the plate. From left to right there is 1 mm across in all.
    const plate = [box(0, 0, 12, 8), [6, 4.25, 5, 6, 6, 7.75, 7, 6], [6, 3.75, 7, 2, 6, 0.25, 5, 2]];
    expect(across(plate, [[1, 4]], [[11, 4]], 3)).toBeCloseTo(1, 6);
    const g = pourGraph(plate, 3);
    const gap = g.places.filter((q) => Math.abs(q.width - 0.5) < 1e-9 && Math.abs(q.x - 6) < 1e-9 && Math.abs(q.y - 4) < 1e-9);
    expect(gap).toEqual([{ width: 0.5, x: 6, y: 4, long: 0, wide: false }]);
  });

  it('keeps to what narrow and wide mean, whatever the shape', () => {
    const shapes: [number[][], number][] = [
      [[box(0, 0, 20, 4)], 9], [[box(0, 0, 20, 4)], 3], [[box(0, 0, 12, 8), hole(4, 1, 8, 6)], 3],
      [[[0, 0, 4, 0, 4, 1.5, 10, 1.5, 10, 0, 14, 0, 14, 4, 10, 4, 10, 2.5, 4, 2.5, 4, 4, 0, 4]], 3],
      // A sliver where next to nothing counts as wide: its triangles are larger than a square of that width.
      [[box(0, 0, 5, 0.05)], 0.06],
    ];
    for (const [region, wide] of shapes) {
      const g = pourGraph(region, wide);
      // A narrow place is narrower than the wide width, and is never wide copper; wide copper lets everything through.
      expect(g.places.every((q) => q.width === Infinity || q.width < wide)).toBe(true);
      expect(g.places.some((q) => q.wide && q.width !== Infinity)).toBe(false);
      expect(g.places.every((q) => !q.wide || q.long === 0)).toBe(true);
    }
    // A corner of the copper is no passage: nothing goes through it to anywhere.
    const corner = pourGraph([box(0, 0, 20, 4)], 3);
    expect(corner.places[corner.at(0.1, 0.1)].width).toBe(Infinity);
    expect(corner.places[corner.at(19.9, 3.9)].width).toBe(Infinity);
  });

  it('gives a part that is not wide copper the length of all its triangles, and a corner of a strip its own', () => {
    // Plates of 4 x 4 mm where 3.9 mm count as wide: a part each, too small to be wide copper, about as long as wide.
    const dumbbell = [0, 0, 4, 0, 4, 1.5, 10, 1.5, 10, 0, 14, 0, 14, 4, 10, 4, 10, 2.5, 4, 2.5, 4, 4, 0, 4];
    const g = pourGraph([dumbbell], 3.9), plate = g.places[g.at(2, 2)];
    expect(plate).toMatchObject({ width: Infinity, wide: false });
    expect(plate.long).toBeGreaterThan(0.45);
    expect(plate.long).toBeLessThan(1.6);
    // A strip of 1 mm round a corner: the triangles in the corner are no passages along a rim, and have a length all the same.
    const bent = pourGraph([[0, 0, 8, 0, 8, 8, 7, 8, 7, 1, 0, 1]], 3);
    const inCorner = bent.places.filter((q) => q.width === Infinity && q.x > 6.5 && q.y < 1.5);
    expect(inCorner.length).toBeGreaterThan(0);
    expect(inCorner.reduce((sum, q) => sum + q.long, 0)).toBeGreaterThan(0.1);
  });

  it('takes a ring as it comes: with its first corner again at the end, or with a ring of two corners among the others', () => {
    const plain = pourGraph([box(0, 0, 12, 8), hole(4, 1, 8, 6)], 3);
    const closed = pourGraph([[...box(0, 0, 12, 8), 0, 0], [...hole(4, 1, 8, 6), 4, 1]], 3);
    expect(closed.places).toEqual(plain.places);
    expect(closed.links).toEqual(plain.links);
    const odd = pourGraph([box(0, 0, 12, 8), hole(4, 1, 8, 6), [10, 2, 11, 3]], 3);
    expect(odd.places).toEqual(plain.places);
    expect(odd.at(10.5, 2.5)).toBe(plain.at(10.5, 2.5));
  });

  it('says which places have a corner on a line: those on the rim of a window the piece was cut out by', () => {
    // Two plates and a neck between them, as if cut off at x = 0 and at x = 14: the plates are on those rims, the neck is not.
    const dumbbell = [0, 0, 4, 0, 4, 1.5, 10, 1.5, 10, 0, 14, 0, 14, 4, 10, 4, 10, 2.5, 4, 2.5, 4, 4, 0, 4];
    const g = pourGraph([dumbbell], 3), left = g.at(2, 2), right = g.at(12, 2);
    const on = g.touching((x) => x < 1e-6);
    expect(on).toContain(left);
    expect(on).not.toContain(right);
    for (const p of on) expect(g.places[p].x).toBeLessThan(4.01);
    expect(g.touching((x) => Math.abs(x - 14) < 1e-6)).toContain(right);
    // The places of the neck, triangles and the edges between them, are on neither.
    const neck = g.places.map((q, i) => ({ q, i })).filter(({ q }) => q.width !== Infinity && q.x > 4.5 && q.x < 9.5).map(({ i }) => i);
    expect(neck.length).toBeGreaterThan(10);
    const ends = new Set([...on, ...g.touching((x) => Math.abs(x - 14) < 1e-6)]);
    expect(neck.some((i) => ends.has(i))).toBe(false);
    // A narrow edge is found by its own two corners: the gap between two tips that stand on the line y = 4.
    const tips = pourGraph([[0, 0, 12, 0, 12, 8, 0, 8], [6, 4.25, 5, 6, 6, 7.75, 7, 6], [6, 3.75, 7, 2, 6, 0.25, 5, 2]], 3);
    const gap = tips.places.findIndex((q) => Math.abs(q.width - 0.5) < 1e-9 && Math.abs(q.x - 6) < 1e-9);
    expect(tips.touching((x, y) => Math.abs(x - 6) < 1e-9 && Math.abs(y - 4.25) < 1e-9)).toContain(gap);
    expect(tips.touching(() => false)).toEqual([]);
  });

  it('makes nothing of no shape', () => {
    expect(pourGraph([], 1)).toMatchObject({ places: [], links: [] });
    expect(pourGraph([[0, 0, 1, 1]], 1).at(0.5, 0.5)).toBe(-1);
  });
});
