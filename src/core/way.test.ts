// The one way through a net's copper that carries most: what is walked along when somebody asks
// what lies between two pins.
import { describe, expect, it } from 'vitest';
import type { CopperItem } from './board';
import { bestWay, carried, drawnTogether, type NetCopper } from './flow';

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

describe('copper drawn together for questions about no more than so many amperes', () => {
  // A pad, a wide track, a thin one, a wide one and a pad in a row; beside the thin one a second thin one from
  // the first wide track to the last, and a spur of wide track that leads nowhere.
  //   0 pad - 1 wide(5) - 2 thin(1) - 3 wide(5) - 4 pad ;  1 - 5 thin(1.5) - 3 ;  3 - 6 wide(8)
  /** With every place known by what stands there, as the copper of a board is. */
  const known = (made: NetCopper): NetCopper => ({ ...made, at: new Map(made.places.map((p, i) => [p.item!, i])) });
  const c = known(copper([INF, 5, 1, 5, INF, 1.5, 8], [[0, 1], [1, 2], [2, 3], [3, 4], [1, 5], [5, 3], [3, 6]]));

  it('is one place for every run of places that carry that much, and the places that do not as they were', () => {
    const { copper: small, back } = drawnTogether(c, 3);
    // The pad and the wide track on either side, the spur with its side, and the two thin ones by themselves.
    expect(small.places).toHaveLength(4);
    expect(small.places.map((p) => p.amps).sort()).toEqual([1, 1.5, INF, INF]);
    const thin = small.places.map((p, i) => ({ p, i })).filter(({ p }) => Number.isFinite(p.amps));
    // A place that holds a current back stands for itself.
    expect(thin.map(({ i }) => back[i]).sort()).toEqual([2, 5]);
    expect(thin.map(({ i }) => c.places[back[i]].amps).sort()).toEqual([1, 1.5]);
    // Each of them lies between the two runs, once.
    for (const { p } of thin) expect([...p.next].sort()).toEqual(small.places.map((q, i) => (Number.isFinite(q.amps) ? -1 : i)).filter((i) => i >= 0).sort());
    // What stood in the copper is found in what it became.
    for (const [item, i] of c.at) expect(back[small.at.get(item)!] === i || c.places[i].amps >= 3).toBe(true);
    expect(small.at.get(c.places[0].item!)).toBe(small.at.get(c.places[1].item!));
    expect(small.at.get(c.places[4].item!)).toBe(small.at.get(c.places[6].item!));
    expect(small.at.get(c.places[0].item!)).not.toBe(small.at.get(c.places[4].item!));
  });

  it('answers as the whole copper does, up to that many amperes', () => {
    const { copper: small, back } = drawnTogether(c, 3);
    const at = (i: number): number => small.at.get(c.places[i].item!)!;
    const whole = carried(c, [0], [4]), drawn = carried(small, [at(0)], [at(4)]);
    expect(whole.amps).toBe(2.5);
    expect(drawn.amps).toBe(2.5);
    expect(drawn.narrow.map((i) => back[i]).sort()).toEqual([...whole.narrow].sort());
    // Asked about more than it was drawn together for, it would be wrong: the wide track carries 5 A, not any current.
    const more = known(copper([INF, 5, INF], [[0, 1], [1, 2]]));
    expect(carried(more, [0], [2]).amps).toBe(5);
    expect(carried(drawnTogether(more, 3).copper, [0], [0]).amps).toBe(INF);
    expect(drawnTogether(more, 3).copper.places).toHaveLength(1);
    expect(drawnTogether(more, 6).copper.places).toHaveLength(3);
    // Where every place carries less, nothing is drawn together.
    expect(drawnTogether(c, 100).copper.places.map((p) => p.amps)).toEqual([INF, 5, 1, 5, INF, 1.5, 8].map((a) => (a >= 100 ? INF : a)));
  });
});
