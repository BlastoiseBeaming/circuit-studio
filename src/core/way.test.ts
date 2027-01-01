// The one way through a net's copper that carries most: what is walked along when somebody asks
// what lies between two pins.
import { describe, expect, it } from 'vitest';
import type { CopperItem } from './board';
import { bestWay, type NetCopper } from './flow';

const INF = Infinity;
/** Copper made up of places that are good for so much each and joined so; a length makes a place a track that long. */
const copper = (amps: number[], joins: [number, number][], lengths: Record<number, number> = {}): NetCopper => {
  const places = amps.map((a, i) => ({
    amps: a, next: [] as number[],
    item: (i in lengths ? { kind: 'track', prim: { pts: [0, 0, lengths[i], 0], r: 0.1 } } : { kind: 'via', prim: { pts: [0, 0], r: 0.3 } }) as unknown as CopperItem,
  }));
  for (const [a, b] of joins) {
    places[a].next.push(b);
    places[b].next.push(a);
  }
  return { net: 'N', places, at: new Map() };
};

describe('the best single way through copper', () => {
  it('is the row of places there is, and carries what its thinnest place does', () => {
    const row = copper([INF, 3, 1, 3, INF], [[0, 1], [1, 2], [2, 3], [3, 4]]);
    expect(bestWay(row, [0], [4])).toEqual({ places: [0, 1, 2, 3, 4], amps: 1, length: 0 });
    expect(bestWay(row, [4], [0])).toEqual({ places: [4, 3, 2, 1, 0], amps: 1, length: 0 });
    // Nothing but pads and pours on it: whatever comes.
    expect(bestWay(copper([INF, INF, INF], [[0, 1], [1, 2]]), [0], [2])!.amps).toBe(INF);
  });

  it('is the one of two that carries more, however long it is', () => {
    // 0 to 5 by a short thin way (1) or a long thick one (2, 3, 4).
    const g = copper([INF, 0.5, 2, 3, 2, INF], [[0, 1], [1, 5], [0, 2], [2, 3], [3, 4], [4, 5]], { 1: 2, 2: 10, 3: 10, 4: 10 });
    expect(bestWay(g, [0], [5])).toEqual({ places: [0, 2, 3, 4, 5], amps: 2, length: 30 });
    // Side by side they would carry 2.5 together; one way is one way.
    expect(bestWay(g, [0], [5])!.amps).toBe(2);
  });

  it('is the shorter of two that carry the same, and the one of fewer pieces where the length is the same too', () => {
    const g = copper([INF, 2, 2, 2, INF], [[0, 1], [1, 4], [0, 2], [2, 3], [3, 4]], { 1: 12, 2: 4, 3: 4 });
    expect(bestWay(g, [0], [4])).toEqual({ places: [0, 2, 3, 4], amps: 2, length: 8 });
    const even = copper([INF, 2, 2, 2, INF], [[0, 1], [1, 4], [0, 2], [2, 3], [3, 4]], { 1: 8, 2: 4, 3: 4 });
    expect(bestWay(even, [0], [4])).toEqual({ places: [0, 1, 4], amps: 2, length: 8 });
    // Two pieces of 2 mm against one of 4: the one piece, though the two are come upon first.
    const pieces = copper([INF, 2, 2, 2, INF, INF], [[0, 1], [1, 2], [2, 5], [0, 3], [3, 5]], { 1: 2, 2: 2, 3: 4 });
    expect(bestWay(pieces, [0], [5])).toEqual({ places: [0, 3, 5], amps: 2, length: 4 });
    // A thicker way that is longer is not given up for a thinner short one: it carries 3 where that carries 2.
    const thick = copper([INF, 2, 3, 3, INF], [[0, 1], [1, 4], [0, 2], [2, 3], [3, 4]], { 1: 1, 2: 9, 3: 9 });
    expect(bestWay(thick, [0], [4])).toEqual({ places: [0, 2, 3, 4], amps: 3, length: 18 });
  });

  it('starts at whichever of several places is best, and ends at the first it reaches', () => {
    // Two pads under one name: the second has the thick way.
    const g = copper([INF, INF, 1, 4, INF, INF], [[0, 2], [2, 4], [1, 3], [3, 5]], { 2: 5, 3: 5 });
    expect(bestWay(g, [0, 1], [4, 5])).toEqual({ places: [1, 3, 5], amps: 4, length: 5 });
    expect(bestWay(g, [0], [4, 5])).toEqual({ places: [0, 2, 4], amps: 1, length: 5 });
    // What the way starts at counts like any place on it.
    expect(bestWay(copper([1, 5, INF], [[0, 1], [1, 2]]), [0], [2])).toEqual({ places: [0, 1, 2], amps: 1, length: 0 });
    // A place that is both is the whole way.
    expect(bestWay(g, [0, 1], [1])).toEqual({ places: [1], amps: INF, length: 0 });
  });

  it('is none where the copper does not lead there', () => {
    const apart = copper([INF, 2, INF], [[0, 1]]);
    expect(bestWay(apart, [0], [2])).toBeNull();
    expect(bestWay(apart, [], [2])).toBeNull();
    expect(bestWay(apart, [0], [])).toBeNull();
    expect(bestWay(copper([], []), [], [])).toBeNull();
  });
});
