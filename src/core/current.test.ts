// Copper for the current: what a piece carries, how ways side by side add up, which parts a net's
// current goes through, and what the board check says about it. Figures are worked out by hand.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { DesignRules, PinType, PinUse, Project, SymbolDef, Track, Via, Zone } from './types';
import { ampsForWidth, neckAmps, trackAmps, viaAmps, widthForCurrent, widthOn } from './ampacity';
import { copperItems, syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { runDrc } from './drc';
import { carried, netCopper, type NetCopper } from './flow';
import { rectOutline } from './geom';
import { boardHeat, currentParts, ohmsOf, trackWidthOf } from './heat';
import { DEFAULT_RULES, newProject } from './project';
import { findSymbol } from '../library';
import { stepDown, stepUpDown } from '../examples/supplies';

describe('what a piece of copper carries', () => {
  it('is the width a current needs, read the other way round', () => {
    for (const amps of [0.5, 2, 5]) {
      expect(ampsForWidth(widthForCurrent(amps, 20), 20)).toBeCloseTo(amps, 9);
      expect(ampsForWidth(widthForCurrent(amps, 10, 2, true), 10, 2, true)).toBeCloseTo(amps, 9);
    }
    // IPC-2221, outside, 1 oz, 20 C: a track of 0.2 mm carries 1 A, one of 1 mm 3.2 A.
    expect(ampsForWidth(0.2)).toBeCloseTo(1.01, 2);
    expect(ampsForWidth(1)).toBeCloseTo(3.25, 1);
  });
  it('is half as much inside the board, and less again in thinner copper', () => {
    expect(ampsForWidth(1, 20, 1, true)).toBeCloseTo(ampsForWidth(1, 20, 1) / 2, 9);
    // Half the copper carries 2 ^ -0.725 = 0.605 of the current.
    expect(ampsForWidth(1, 20, 0.5) / ampsForWidth(1, 20, 1)).toBeCloseTo(0.605, 3);
    // A board says what its copper is; without a word it is 1 oz outside and 0.5 oz inside.
    expect(trackAmps({}, 'F.Cu', 1)).toBeCloseTo(ampsForWidth(1, 20, 1), 9);
    expect(trackAmps({}, 'In1.Cu', 1)).toBeCloseTo(0.98, 2);
    expect(trackAmps({ innerCopperOz: 1 }, 'In2.Cu', 1)).toBeCloseTo(1.62, 2);
    expect(trackAmps({ copperOz: 2 }, 'B.Cu', 1)).toBeCloseTo(ampsForWidth(1, 20, 2), 9);
    expect(widthOn({}, 'In1.Cu', 2)).toBeCloseTo(2.67, 2);
    expect(widthOn({}, 'F.Cu', 2)).toBeCloseTo(widthForCurrent(2, 20), 9);
  });
  it('is the wall of its hole for a via', () => {
    // 0.3 mm round and 0.018 mm thick: 0.017 mm2, or 26.3 square mils, which carry 1.92 A.
    expect(viaAmps(0.3)).toBeCloseTo(1.92, 2);
    expect(viaAmps(0.6) / viaAmps(0.3)).toBeCloseTo(2 ** 0.725, 6);
  });
  it('is more for a short piece that ends on a pad, by the heat the pad takes', () => {
    // 0.2 mm of 1 oz copper is 0.007 mm2; over 1 mm that is good for 946 x 0.007 = 6.6 A.
    expect(neckAmps(0.2, 1)).toBeCloseTo(6.62, 1);
    expect(neckAmps(0.2, 2)).toBeCloseTo(neckAmps(0.2, 1) / 2, 9);
    expect(neckAmps(0.2, 1, 20, 1, 2)).toBeCloseTo(2 * neckAmps(0.2, 1), 9);
    expect(neckAmps(0.2, 1, 20, 0.5)).toBeCloseTo(neckAmps(0.2, 1) / 2, 9);
    // Longer than a few millimetres it is no better than the same track anywhere.
    expect(neckAmps(0.2, 8)).toBeLessThan(ampsForWidth(0.2));
  });
  it('sizes new tracks by the copper the board has', () => {
    const rules = { ...DEFAULT_RULES, netCurrents: { '+5V': 2 } };
    expect(trackWidthOf(rules, '+5V')).toBeCloseTo(0.55, 5);
    expect(trackWidthOf({ ...rules, copperOz: 2 }, '+5V')).toBeCloseTo(0.3, 5);
  });
  it('reads the small resistors that measure a current', () => {
    expect(ohmsOf('10m')).toBeCloseTo(0.01, 9);
    expect(ohmsOf('5mR')).toBeCloseTo(0.005, 9);
    expect(ohmsOf('10m 1% 1W')).toBeCloseTo(0.01, 9);
    expect(ohmsOf('R010')).toBeCloseTo(0.01, 9);
    expect(ohmsOf('0R01')).toBeCloseTo(0.01, 9);
    expect(ohmsOf('0')).toBe(0);
    expect(ohmsOf('4R7')).toBeCloseTo(4.7, 9);
    // A capital M is a million, not a thousandth.
    expect(ohmsOf('10M')).toBe(1e7);
    expect(ohmsOf('100k 1%')).toBe(1e5);
    expect(ohmsOf('SS34')).toBeNull();
  });
});

describe('current through copper, all ways at once', () => {
  const copper = (amps: number[], joins: [number, number][]): NetCopper => {
    const places = amps.map((a) => ({ item: null, amps: a, next: [] as number[] }));
    for (const [a, b] of joins) {
      places[a].next.push(b);
      places[b].next.push(a);
    }
    return { net: 'N', places, at: new Map() };
  };
  const INF = Infinity;

  it('is held back by the narrowest place of a row', () => {
    const row = copper([INF, 2, 1, 3, INF], [[0, 1], [1, 2], [2, 3], [3, 4]]);
    expect(carried(row, [0], [4])).toEqual({ amps: 1, narrow: [2] });
    expect(carried(row, [4], [0])).toEqual({ amps: 1, narrow: [2] });
  });
  it('adds up what goes side by side', () => {
    const pair = copper([INF, 1, 1.5, INF], [[0, 1], [0, 2], [1, 3], [2, 3]]);
    expect(carried(pair, [0], [3])).toEqual({ amps: 2.5, narrow: [1, 2] });
    // Two rows that share their last piece carry no more than that piece.
    const shared = copper([INF, 1, 1.5, 2, INF], [[0, 1], [0, 2], [1, 3], [2, 3], [3, 4]]);
    expect(carried(shared, [0], [4])).toEqual({ amps: 2, narrow: [3] });
  });
  it('finds the way round when the first way taken stands in the way of a second', () => {
    // S - A - C - T and S - B - D - T carry 2; the shortest way found first, S - A - D - T, would leave B with nowhere to go.
    const g = copper([INF, 1, 1, 1, 1, INF], [[0, 1], [0, 2], [1, 4], [1, 3], [2, 4], [3, 5], [4, 5]]);
    const got = carried(g, [0], [5]);
    expect(got.amps).toBe(2);
    expect(got.narrow).toHaveLength(2);
  });
  it('counts several places to start from and to arrive at as one', () => {
    const g = copper([INF, INF, 1, 1, INF, INF], [[0, 2], [1, 3], [2, 4], [3, 5]]);
    expect(carried(g, [0, 1], [4, 5]).amps).toBe(2);
    expect(carried(g, [0], [4, 5]).amps).toBe(1);
  });
  it('stops as soon as enough gets across, and says so by naming no narrow place', () => {
    const pair = copper([INF, 1, 1.5, INF], [[0, 1], [0, 2], [1, 3], [2, 3]]);
    // One way that is wide enough all along settles it.
    expect(carried(pair, [0], [3], 1.2)).toEqual({ amps: 1.2, narrow: [] });
    const got = carried(pair, [0], [3], 2);
    expect(got.amps).toBeGreaterThanOrEqual(2);
    expect(got.narrow).toEqual([]);
    expect(carried(pair, [0], [3], 3)).toEqual({ amps: 2.5, narrow: [1, 2] });
  });
  it('is nothing where the copper does not lead, and without end from a place to itself', () => {
    const apart = copper([INF, 1, INF], [[0, 1]]);
    expect(carried(apart, [0], [2])).toEqual({ amps: 0, narrow: [] });
    expect(carried(apart, [0], [0, 2]).amps).toBe(INF);
    expect(carried(copper([INF, INF], [[0, 1]]), [0], [1]).amps).toBe(INF);
    expect(carried(apart, [], [2]).amps).toBe(0);
  });
});

// ------------------------------------------------------------------ boards

type Row = [symbol: string, ref: string, value: string, footprint: string, nets: Record<string, string>, at: [number, number]];
interface Laid {
  currents?: Record<string, number>;
  layers?: 2 | 4;
  rules?: Partial<DesignRules>;
  /** Marks on pins, as REF.PIN. */
  use?: Record<string, PinUse>;
  symbols?: SymbolDef[];
}
type Spot = [number, number];
interface Copper { tracks?: Track[]; vias?: Via[]; zones?: Zone[] }

/** Parts on a board of 100 x 60 mm at the places given, and the copper `lay` puts between their pads. */
function board(rows: Row[], o: Laid, lay: (at: (pad: string) => Spot) => Copper): Project {
  const placed = produce(newProject(), (d) => {
    const sid = d.sheets[0].id;
    for (const s of o.symbols ?? []) d.symbols[s.id] = s;
    rows.forEach(([symbolId, ref, value, footprintId, nets], i) => {
      const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 50 + (i % 6) * 40, y: 50 + Math.floor(i / 6) * 40 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      const marks = Object.entries(o.use ?? {}).filter(([k]) => k.startsWith(`${ref}.`));
      if (marks.length) c.pinUse = Object.fromEntries(marks.map(([k, v]) => [k.slice(ref.length + 1), v]));
    });
    d.board.rules = { ...d.board.rules, ...o.rules, netCurrents: o.currents ?? {} };
    d.board.copperLayers = o.layers ?? 2;
    d.board.outline = rectOutline(0, 0, 100, 60, 0);
    syncBoard(d);
    for (const [, ref, , , , at] of rows) Object.assign(d.board.components.find((c) => c.ref === ref)!, { x: at[0], y: at[1], rot: 0 });
  });
  const pads = copperItems(placed);
  const at = (label: string): Spot => {
    const it = pads.find((i) => i.kind === 'pad' && i.label === label);
    if (!it) throw new Error(`no pad ${label}`);
    return [it.x, it.y];
  };
  return produce(placed, (d) => {
    const c = lay(at);
    d.board.tracks = c.tracks ?? [];
    d.board.vias = c.vias ?? [];
    d.board.zones = c.zones ?? [];
  });
}

const line = (id: string, net: string, a: Spot, b: Spot, width: number, layer: Track['layer'] = 'F.Cu'): Track => ({ id, net, layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
const hole = (id: string, net: string, at: Spot, drill = 0.3): Via => ({ id, net, x: at[0], y: at[1], dia: drill + 0.3, drill });
const conn = (ref: string, net: string, at: Spot): Row => ['Conn_01x02', ref, net, 'PinHeader_1x02_P2.54', { '1': net, '2': 'GND' }, at];
const thin = (p: Project) => boardHeat(p, copperItems(p)).filter((v) => v.code === 'track-current');
const texts = (p: Project): string[] => thin(p).map((v) => v.message);
/** A chip in a SOT-23-5 whose pins are called what the test says. */
const chip = (id: string, pins: Record<string, [name: string, type?: PinType]>): SymbolDef => {
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  return { ...base, id, name: id, pins: base.pins.map((p) => ({ ...p, name: pins[p.number]?.[0] ?? `P${p.number}`, type: pins[p.number]?.[1] ?? 'unspecified' })) };
};
const parts = (p: Project, net: string) => currentParts(p).find((n) => n.net === net)?.parts ?? [];

describe('ways side by side', () => {
  /** From J1 on the front to the middle, through `count` vias, and on the back to J2: every ampere goes through the vias. */
  const hop = (count: number, amps: number) => board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: amps } }, (at) => ({
    tracks: [line('top', 'RAIL', at('J1.1'), [50, at('J1.1')[1]], 2), line('bottom', 'RAIL', [50, at('J1.1')[1]], at('J2.1'), 2, 'B.Cu')],
    vias: Array.from({ length: count }, (_, i) => hole(`v${i}`, 'RAIL', [50, at('J1.1')[1] + (i - (count - 1) / 2) * 0.7])),
  }));

  it('add up: two vias carry what one cannot, and the warning goes when they are there', () => {
    // One via of 0.3 mm is good for 1.9 A; the check speaks up below 3 A / 1.36 = 2.2 A.
    const one = thin(hop(1, 3));
    expect(one).toHaveLength(1);
    expect(one[0].message).toBe('RAIL: up to 3 A go through J2.1, and the copper between it and J1.1 is good for about 1.9 A: a single via of 0.30 mm. Put 2 vias side by side');
    expect(one[0]).toMatchObject({ ids: ['v0'], x: 50, severity: 'warning' });
    expect(texts(hop(2, 3))).toEqual([]);
  });
  it('are counted, and what is asked for is what clears the warning', () => {
    const two = thin(hop(2, 6));
    expect(two[0].message).toMatch(/good for about 3\.8 A: 2 vias of 0\.30 mm\. Put 4 vias side by side$/);
    expect(two[0].ids!.sort()).toEqual(['v0', 'v1']);
    expect(texts(hop(4, 6))).toEqual([]);
  });
  it('holds for tracks as for vias', () => {
    // Two tracks of 0.4 mm on different ways, 1.67 A each.
    const two = (amps: number, ways: 1 | 2, second = 0.4) => board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: amps } }, (at) => ({
      tracks: [
        line('a1', 'RAIL', at('J1.1'), [50, 15], 0.4), line('a2', 'RAIL', [50, 15], at('J2.1'), 0.4),
        ...(ways === 2 ? [line('b1', 'RAIL', at('J1.1'), [50, 45], second), line('b2', 'RAIL', [50, 45], at('J2.1'), second)] : []),
      ],
    }));
    const alone = thin(two(3, 1));
    expect(alone[0].message).toBe('RAIL: up to 3 A go through J2.1, and the copper between it and J1.1 is good for about 1.7 A: a track only 0.40 mm wide. Make it about 0.90 mm wide, or use a copper pour');
    expect(alone[0].ids).toEqual(['a1']);
    expect(texts(two(3, 2))).toEqual([]);
    const both = thin(two(5, 2));
    expect(both[0].message).toMatch(/good for about 3\.3 A: 2 pieces side by side, the thinnest a track 0\.40 mm wide\. Widen them, add vias, or use a copper pour$/);
    expect(both[0].ids!.sort()).toEqual(['a1', 'b1']);
    // Of unlike pieces the thinnest is named, and pointed at: 0.4 mm (1.7 A) beside 0.6 mm (2.2 A).
    const unlike = thin(two(6, 2, 0.6));
    expect(unlike[0].message).toMatch(/good for about 3\.9 A: 2 pieces side by side, the thinnest a track 0\.40 mm wide\./);
    expect(unlike[0].y).toBeLessThan(30);
  });
});

describe('every part the current goes through', () => {
  /** J1 and J2 on a wide track; a fuse hangs on it by a track of 0.2 mm and leads on to another net. */
  const fused = (currents: Record<string, number>) => board(
    [conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30]), ['F', 'F1', '5A', 'R_1206', { '1': 'RAIL', '2': 'AFTER' }, [50, 45]], conn('J3', 'AFTER', [70, 45])],
    { currents },
    (at) => ({ tracks: [line('wide', 'RAIL', at('J1.1'), at('J2.1'), 2), line('stub', 'RAIL', [at('F1.1')[0], at('J1.1')[1]], at('F1.1'), 0.2), line('on', 'AFTER', at('F1.2'), at('J3.1'), 2)] }),
  );

  it('is judged, not only the two that are joined best', () => {
    // The two connectors are joined by 2 mm. That used to settle it; the fuse on 0.2 mm was never looked at.
    const got = thin(fused({ RAIL: 3 }));
    expect(got.map((v) => v.message)).toEqual(['RAIL: up to 3 A go through F1.1, and the copper between it and J1.1 and J2.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(got[0].ids).toEqual(['stub']);
  });
  it('is asked for no more copper than what goes on from it needs', () => {
    expect(texts(fused({ RAIL: 3, AFTER: 0.2 }))).toEqual([]);
    // 0.2 mm is good for 1 A.
    expect(texts(fused({ RAIL: 3, AFTER: 1 }))).toEqual([]);
    expect(texts(fused({ RAIL: 3, AFTER: 2 }))[0]).toMatch(/^RAIL: up to 2 A go through F1\.1,.*Make it about 0\.55 mm wide/);
    expect(parts(fused({ RAIL: 3, AFTER: 2 }), 'RAIL')).toEqual([
      { ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'J2', pins: ['1'], amps: 3, sure: true }, { ref: 'F1', pins: ['1'], amps: 2, sure: true },
    ]);
    // Nor more than its own net carries, whatever is stated for the one behind it.
    expect(parts(fused({ RAIL: 2, AFTER: 3 }), 'RAIL').map((q) => q.amps)).toEqual([2, 2, 2]);
  });
  it('lets like parts side by side share what goes through', () => {
    const pair = board(
      [conn('J1', 'RAIL', [10, 30]), ['F', 'F1', '5A', 'R_1206', { '1': 'RAIL', '2': 'AFTER' }, [50, 20]], ['F', 'F2', '5A', 'R_1206', { '1': 'RAIL', '2': 'AFTER' }, [50, 40]], ['F', 'F3', '2A', 'R_1206', { '1': 'RAIL', '2': 'AFTER' }, [50, 50]]],
      { currents: { RAIL: 3 } },
      () => ({}),
    );
    // The two of 5 A are alike and take half each; the one of 2 A is another part and is asked for all of it.
    expect(parts(pair, 'RAIL').map((q) => [q.ref, q.amps])).toEqual([['F3', 3], ['J1', 3], ['F1', 1.5], ['F2', 1.5]]);
  });
  it('adds up what several parts behind one thin piece take together', () => {
    // Fuses of 1 A each on a wide bar, which hangs on the connector by 0.2 mm (good for 1 A). With `twin`, a second
    // connector is joined to the first by 2 mm.
    const behind = (fuses: number, twin = false) => board(
      [conn('J1', 'RAIL', [10, 30]), ...(twin ? [conn('J2', 'RAIL', [10, 45])] : []), ...Array.from({ length: fuses }, (_, i): Row => ['F', `F${i + 1}`, '1A', 'R_1206', { '1': 'RAIL', '2': `OUT${i + 1}` }, [50 + 20 * i, 30]])],
      { currents: { RAIL: 3, OUT1: 1, OUT2: 1 } },
      (at) => ({ tracks: [
        line('thread', 'RAIL', at('J1.1'), [30, at('J1.1')[1]], 0.2), line('bar', 'RAIL', [30, at('J1.1')[1]], [70, at('J1.1')[1]], 2),
        ...Array.from({ length: fuses }, (_, i) => line(`f${i}`, 'RAIL', [at(`F${i + 1}.1`)[0], at('J1.1')[1]], at(`F${i + 1}.1`), 2)),
        ...(twin ? [line('twin', 'RAIL', at('J1.1'), at('J2.1'), 2)] : []),
      ] }),
    );
    // Each fuse by itself finds 1 A of copper, and one alone is fine.
    expect(texts(behind(1))).toEqual([]);
    const got = thin(behind(2));
    expect(got.map((v) => v.message)).toEqual(['RAIL: up to 2 A go through F1.1 and F2.1, and the copper between them and J1.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.55 mm wide, or use a copper pour']);
    expect(got[0].ids).toEqual(['thread']);
    // The same with two parts on the near side: it is still the two fuses together that are cut off.
    expect(texts(behind(1, true))).toEqual([]);
    expect(texts(behind(2, true))).toEqual(['RAIL: up to 2 A go through F1.1 and F2.1, and the copper between them and J1.1 and J2.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.55 mm wide, or use a copper pour']);
  });
  it('names each thread once where lots hang on each other in a row', () => {
    // J1 and J2 are joined by 2 mm. J4 hangs on them by 0.3 mm, and J3 on J4 by 0.2 mm.
    const p = board([conn('J1', 'RAIL', [10, 20]), conn('J2', 'RAIL', [30, 20]), conn('J4', 'RAIL', [60, 20]), conn('J3', 'RAIL', [90, 20])], { currents: { RAIL: 3 } }, (at) => ({
      tracks: [line('wide', 'RAIL', at('J1.1'), at('J2.1'), 2), line('t1', 'RAIL', at('J2.1'), at('J4.1'), 0.3), line('t2', 'RAIL', at('J4.1'), at('J3.1'), 0.2)],
    }));
    const got = thin(p);
    expect(got.map((v) => v.ids)).toEqual([['t1'], ['t2']]);
    expect(got[0].message).toMatch(/^RAIL: up to 3 A go through J4\.1, and the copper between it and J1\.1 and J2\.1 is good for about 1\.4 A/);
    expect(got[1].message).toMatch(/^RAIL: up to 3 A go through J3\.1, and the copper between it and J1\.1, J2\.1 and J4\.1 is good for about 1 A/);
  });
  it('says so once where two halves of a net hang together by a thread', () => {
    const p = board([conn('J1', 'RAIL', [10, 20]), conn('J2', 'RAIL', [30, 20]), conn('J3', 'RAIL', [70, 20]), conn('J4', 'RAIL', [90, 20])], { currents: { RAIL: 3 } }, (at) => ({
      tracks: [line('left', 'RAIL', at('J1.1'), at('J2.1'), 2), line('link', 'RAIL', at('J2.1'), at('J3.1'), 0.2), line('right', 'RAIL', at('J3.1'), at('J4.1'), 2)],
    }));
    const got = thin(p);
    expect(got.map((v) => v.ids)).toEqual([['link']]);
    expect(got[0].message).toMatch(/^RAIL: up to 3 A go through J3\.1 and J4\.1, and the copper between them and J1\.1 and J2\.1 is good for about 1 A/);
  });
  it('has nothing to say about a part the copper does not reach yet', () => {
    const p = board([conn('J1', 'RAIL', [10, 20]), conn('J2', 'RAIL', [30, 20]), conn('J3', 'RAIL', [70, 20])], { currents: { RAIL: 3 } }, (at) => ({
      tracks: [line('left', 'RAIL', at('J1.1'), at('J2.1'), 2)],
    }));
    expect(texts(p)).toEqual([]);
    expect(runDrc(p).filter((v) => v.code === 'unrouted' && v.message.includes('RAIL'))).toHaveLength(1);
  });

  it('counts a resistor that measures the current, by its value', () => {
    const shunt = (value: string, currents: Record<string, number>) => board(
      [conn('J1', 'A', [10, 30]), ['R', 'R1', value, 'R_1206', { '1': 'A', '2': 'B' }, [50, 30]], conn('J2', 'B', [90, 30])],
      { currents },
      (at) => ({ tracks: [line('in', 'A', at('J1.1'), at('R1.1'), 0.2), line('out', 'B', at('R1.2'), at('J2.1'), 2)] }),
    );
    expect(texts(shunt('10m', { A: 3, B: 3 }))).toEqual(['A: up to 3 A go through R1.1, and the copper between it and J1.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(texts(shunt('10m 1% 1W', { A: 3, B: 3 }))).toHaveLength(1);
    // An ordinary resistor passes no supply on.
    expect(texts(shunt('10k', { A: 3, B: 3 }))).toEqual([]);
    expect(texts(shunt('NTC', { A: 3, B: 3 }))).toEqual([]);
    // Nor is anything said where nobody stated what the net behind it takes.
    expect(texts(shunt('10m', { A: 3 }))).toEqual([]);
    expect(texts(shunt('10m', { A: 3, B: 0.1 }))).toEqual([]);
  });

  it('counts a transistor by the pins its current goes through, not by its gate', () => {
    // Q_NMOS_GSD: 1 gate, 2 source, 3 drain.
    const fet = (nets: Record<string, string>, currents: Record<string, number>) => board(
      [conn('J1', 'A', [10, 30]), ['Q_NMOS_GSD', 'Q1', 'AO3400', 'SOT-23', nets, [50, 30]], conn('J2', 'B', [90, 30])],
      { currents },
      (at) => ({ tracks: [...(nets['3'] === 'A' ? [line('in', 'A', at('J1.1'), at('Q1.3'), 0.2)] : [line('in', 'A', at('J1.1'), at('Q1.1'), 0.2)]), line('out', 'B', at('Q1.2'), at('J2.1'), 2)] }),
    );
    const through = { '1': 'GATE', '2': 'B', '3': 'A' };
    expect(texts(fet(through, { A: 3, B: 3 }))).toEqual(['A: up to 3 A go through Q1.3, and the copper between it and J1.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    // It passes on what the other side takes.
    expect(texts(fet(through, { A: 3, B: 0.1 }))).toEqual([]);
    // Where that is not known it is a place the current may go, like a chip.
    expect(parts(fet(through, { A: 3 }), 'A')).toEqual([{ ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'Q1', pins: ['3'], amps: 3, sure: false }]);
    expect(texts(fet(through, { A: 3 }))[0]).toMatch(/^A: up to 3 A go through J1\.1, and the copper from there to Q1 is good for about 1 A/);
    // A gate tied to the supply takes nothing.
    expect(parts(fet({ '1': 'A', '2': 'B', '3': 'X' }, { A: 3, B: 3 }), 'A').map((q) => q.ref)).toEqual(['J1']);
    expect(texts(fet({ '1': 'A', '2': 'B', '3': 'X' }, { A: 3, B: 3 }))).toEqual([]);
  });

  it('counts a transistor that switches a load to ground, and no diode that hangs between supply and ground', () => {
    const low = board(
      [conn('J1', 'LOAD', [10, 30]), ['Q_NMOS_GSD', 'Q1', 'AO3400', 'SOT-23', { '1': 'GATE', '2': 'GND', '3': 'LOAD' }, [50, 30]]],
      { currents: { LOAD: 3 } },
      (at) => ({ tracks: [line('in', 'LOAD', at('J1.1'), at('Q1.3'), 0.2)] }),
    );
    expect(parts(low, 'LOAD')).toEqual([{ ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'Q1', pins: ['3'], amps: 3, sure: true }]);
    expect(texts(low)[0]).toMatch(/^LOAD: up to 3 A go through Q1\.3, and the copper between it and J1\.1 is good for about 1 A/);
    // Pad 1 is the cathode: the diode sits backwards across the supply and carries nothing in normal use.
    const across = board(
      [conn('J1', 'RAIL', [10, 30]), ['D_Schottky', 'D1', '1N5819', 'D_SOD-123', { '1': 'RAIL', '2': 'GND' }, [50, 30]]],
      { currents: { RAIL: 3 } },
      (at) => ({ tracks: [line('in', 'RAIL', at('J1.1'), at('D1.1'), 0.2)] }),
    );
    expect(parts(across, 'RAIL').map((q) => q.ref)).toEqual(['J1']);
    expect(texts(across)).toEqual([]);
  });

  it('counts a capacitor that stores energy, and shares the current among those side by side', () => {
    const store = (values: string[], width = 0.2) => board(
      [conn('J1', 'CAP', [10, 30]), ...values.map((v, i): Row => ['CP', `C${i + 1}`, v, 'C_1206', { '1': 'CAP', '2': 'GND' }, [50, 20 + 20 * i]])],
      { currents: { CAP: 3 } },
      (at) => ({ tracks: values.map((_, i) => line(`t${i}`, 'CAP', at('J1.1'), at(`C${i + 1}.1`), width)) }),
    );
    expect(texts(store(['10F 3V']))[0]).toMatch(/^CAP: up to 3 A go through J1\.1, and the copper between it and C1\.1 is good for about 1 A/);
    expect(parts(store(['10F 3V']), 'CAP')).toEqual([{ ref: 'C1', pins: ['1'], amps: 3, sure: true }, { ref: 'J1', pins: ['1'], amps: 3, sure: true }]);
    expect(texts(store(['100u 16V']))).toEqual([]);
    // Two alike take 1.5 A each; 0.25 mm is good for 1.2 A, which is within what is let pass.
    expect(parts(store(['10F 3V', '10F 3V']), 'CAP').map((q) => [q.ref, q.amps])).toEqual([['J1', 3], ['C1', 1.5], ['C2', 1.5]]);
    expect(texts(store(['10F 3V', '10F 3V'], 0.25))).toEqual([]);
    expect(parts(store(['10F 3V', '5F 3V']), 'CAP').map((q) => [q.ref, q.amps])).toEqual([['C1', 3], ['C2', 3], ['J1', 3]]);
    expect(texts(store(['10F 3V'], 0.25))).toHaveLength(1);
  });

  it('counts the power pins of a regulator and leaves its enable pin alone', () => {
    // Regulator_SOT23-5: 1 VIN, 3 EN, 5 VOUT. The enable pin hangs on the input by 0.2 mm.
    const p = board(
      [conn('J1', '+5V', [10, 30]), ['Regulator_SOT23-5', 'U1', 'AP2112K', 'SOT-23-5', { '1': '+5V', '2': 'GND', '3': '+5V', '5': '+3V3' }, [50, 30]], conn('J2', '+3V3', [90, 30])],
      { currents: { '+3V3': 0.6 } },
      (at) => ({ tracks: [line('in', '+5V', at('J1.1'), at('U1.1'), 1), line('en', '+5V', at('U1.1'), [at('U1.1')[0] - 2, at('U1.1')[1] + 3], 0.2), line('en2', '+5V', [at('U1.1')[0] - 2, at('U1.1')[1] + 3], at('U1.3'), 0.2), line('out', '+3V3', at('U1.5'), at('J2.1'), 1)] }),
    );
    expect(parts(p, '+5V')).toEqual([{ ref: 'J1', pins: ['1'], amps: 0.6, sure: true }, { ref: 'U1', pins: ['1'], amps: 0.6, sure: true }]);
    expect(parts(p, '+3V3')).toEqual([{ ref: 'J2', pins: ['1'], amps: 0.6, sure: true }, { ref: 'U1', pins: ['5'], amps: 0.6, sure: true }]);
    expect(texts(p)).toEqual([]);
    // Its input takes what its output needs, though the net it is on carries more for others.
    const more = produce(p, (d) => { d.board.rules.netCurrents = { '+3V3': 0.6, '+5V': 2 }; });
    expect(parts(more, '+5V').map((q) => [q.ref, q.amps])).toEqual([['J1', 2], ['U1', 0.6]]);
  });

  it('takes the coil of a switching regulator for its output, and the chip only where it switches', () => {
    const p = produce(stepDown(), (d) => { d.board.rules.netCurrents = { '+3V3': 2 }; });
    // The output comes through the coil and goes on through the bead.
    expect(parts(p, 'VBUCK')).toEqual([{ ref: 'FB1', pins: ['1'], amps: 2, sure: true }, { ref: 'L1', pins: ['2'], amps: 2, sure: true }]);
    expect(parts(p, '+3V3')).toEqual([{ ref: 'FB1', pins: ['2'], amps: 2, sure: true }, { ref: 'J2', pins: ['1'], amps: 2, sure: true }]);
    // On its input the chip takes what the output needs, less by the voltage and the losses: 2 A x 3.3 V / (5 V x 0.9).
    // By its supply pin, 4: pin 1 is the enable input, tied to the supply.
    const input = parts(p, '+5V');
    expect(input.map((q) => [q.ref, q.pins, q.sure])).toEqual([['J1', ['1'], true], ['U1', ['4'], true]]);
    for (const q of input) expect(q.amps).toBeCloseTo((2 * 3.3) / (5 * 0.9), 9);
    // And no more than that where the input net is stated to carry more.
    const more = parts(produce(p, (d) => { d.board.rules.netCurrents = { '+3V3': 2, '+5V': 3 }; }), '+5V');
    expect(more.map((q) => q.ref)).toEqual(['J1', 'U1']);
    expect(more[0].amps).toBe(3);
    expect(more[1].amps).toBeCloseTo((2 * 3.3) / (5 * 0.9), 9);
  });
  it('does not take the chip of a step-down converter for a part of its output, whatever its pin there is called', () => {
    // Pin 5 is on the output and called VOUT: it measures. The current comes through the coil.
    const buck = board(
      [
        conn('J1', '+5V', [10, 30]), ['C', 'C1', '10u', 'C_0805', { '1': '+5V', '2': 'GND' }, [25, 40]],
        ['Chip', 'U1', 'X', 'SOT-23-5', { '1': '+5V', '2': 'GND', '3': 'SW', '5': '+3V3' }, [40, 30]],
        ['L', 'L1', '2.2u', 'L_0805', { '1': 'SW', '2': '+3V3' }, [55, 30]], ['C', 'C2', '22u', 'C_0805', { '1': '+3V3', '2': 'GND' }, [70, 40]], conn('J2', '+3V3', [90, 30]),
      ],
      { currents: { '+3V3': 2 }, symbols: [chip('Chip', { '1': ['VIN', 'power_in'], '2': ['GND', 'power_in'], '3': ['SW'], '5': ['VOUT'] })] },
      () => ({}),
    );
    expect(parts(buck, '+3V3')).toEqual([{ ref: 'J2', pins: ['1'], amps: 2, sure: true }, { ref: 'L1', pins: ['2'], amps: 2, sure: true }]);
    expect(parts(buck, '+5V').map((q) => [q.ref, q.pins])).toEqual([['J1', ['1']], ['U1', ['1']]]);
    // Between its switch pin and the coil goes what the coil carries. Nobody has to state that; where somebody
    // does, the copper there is judged like any other.
    expect(parts(buck, 'SW')).toEqual([]);
    const stated = produce(buck, (d) => {
      d.board.rules.netCurrents = { '+3V3': 2, SW: 2 };
      const at = (label: string) => copperItems(buck).find((i) => i.label === label)!;
      d.board.tracks = [{ id: 'sw', net: 'SW', layer: 'F.Cu', width: 0.2, x1: at('U1.3').x, y1: at('U1.3').y, x2: at('L1.1').x, y2: at('L1.1').y }];
    });
    expect(parts(stated, 'SW')).toEqual([{ ref: 'L1', pins: ['1'], amps: 2, sure: true }, { ref: 'U1', pins: ['3'], amps: 2, sure: true }]);
    expect(thin(stated).map((v) => [v.ids, v.message.slice(0, 30)])).toEqual([[['sw'], 'SW: up to 2 A go through U1.3,']]);
  });
  it('takes both sides of a converter that steps up and down from its power pins', () => {
    const p = produce(stepUpDown(), (d) => { d.board.rules.netCurrents = { '+3V3': 1, VBAT: 2 }; });
    expect(parts(p, '+3V3').find((q) => q.ref === 'U1')).toEqual({ ref: 'U1', pins: ['5'], amps: 1, sure: true });
    // Pin 8, the enable input, is tied to the supply and takes nothing.
    expect(parts(p, 'VBAT').find((q) => q.ref === 'U1')).toEqual({ ref: 'U1', pins: ['1'], amps: 2, sure: true });
  });
});

describe('chips, and what a person says about a pin', () => {
  /** A supply comes in at J1 and goes to pin 5 of a chip by 0.2 mm. */
  const fed = (name: string, type: PinType | undefined, use?: PinUse) => board(
    [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]]],
    { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': [name, type], '2': ['GND', 'power_in'] })], ...(use ? { use: { 'U1.5': use } } : {}) },
    (at) => ({ tracks: [line('t', 'RAIL', at('J1.1'), at('U1.5'), 0.2)] }),
  );

  it('are where the current goes when nothing else on the net takes it', () => {
    expect(texts(fed('VCC', undefined))).toEqual(['RAIL: up to 3 A go through J1.1, and the copper from there to U1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(parts(fed('VCC', undefined), 'RAIL')).toEqual([{ ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'U1', pins: ['5'], amps: 3, sure: false }]);
  });
  it('do not count by a pin that measures or switches, told by its name or its kind', () => {
    for (const name of ['IN+', 'IN-', 'ISNS', 'CSP', 'ISN', 'FB', 'EN', 'VSENSE', 'UVLO', 'GATE']) expect(texts(fed(name, undefined)), name).toEqual([]);
    expect(texts(fed('VCC', 'input'))).toEqual([]);
    // Names that only look alike are supplies.
    for (const name of ['VIN', 'VCC', 'VDD', 'PVIN', 'VBUS', 'CATHODE']) expect(texts(fed(name, undefined)), name).toHaveLength(1);
  });
  it('do not count by a pin marked as measuring, and count for certain by one marked as power', () => {
    expect(texts(fed('VCC', undefined, 'sense'))).toEqual([]);
    expect(parts(fed('VCC', undefined, 'sense'), 'RAIL').map((q) => q.ref)).toEqual(['J1']);
    // A measuring name is overruled too: the person knows the part.
    expect(texts(fed('IN+', undefined, 'power'))).toEqual(['RAIL: up to 3 A go through U1.5, and the copper between it and J1.1 is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(parts(fed('IN+', undefined, 'power'), 'RAIL')[1]).toEqual({ ref: 'U1', pins: ['5'], amps: 3, sure: true });
  });
  it('a mark means the pin it is on, not its neighbours', () => {
    const p = board(
      [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '4': 'RAIL', '2': 'GND' }, [50, 30]]],
      { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '4': ['VCC2'], '2': ['GND', 'power_in'] })], use: { 'U1.5': 'power' } },
      () => ({}),
    );
    expect(parts(p, 'RAIL')).toEqual([{ ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'U1', pins: ['5'], amps: 3, sure: true }]);
  });
  it('a part that takes next to nothing does not stand in for the chips', () => {
    // A bead leads to a net of 0.1 A. It is no part the supply goes through, so the chip is still where it goes.
    const p = board(
      [conn('J1', 'RAIL', [10, 30]), ['FB', 'FB1', '600R', 'L_0805', { '1': 'RAIL', '2': 'AUX' }, [50, 15]], ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [70, 45]]],
      { currents: { RAIL: 3, AUX: 0.1 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [line('bead', 'RAIL', at('J1.1'), at('FB1.1'), 2), line('chip', 'RAIL', at('J1.1'), at('U1.5'), 0.2)] }),
    );
    expect(parts(p, 'RAIL')).toEqual([{ ref: 'J1', pins: ['1'], amps: 3, sure: true }, { ref: 'U1', pins: ['5'], amps: 3, sure: false }]);
    expect(thin(p).map((v) => v.ids)).toEqual([['chip']]);
  });
  it('a mark on a connector pin takes it out, which leaves the rest to be judged', () => {
    const p = (use?: PinUse) => board([conn('J1', 'RAIL', [10, 20]), conn('J2', 'RAIL', [50, 20]), conn('J3', 'RAIL', [90, 20])], { currents: { RAIL: 3 }, ...(use ? { use: { 'J3.1': use } } : {}) }, (at) => ({
      tracks: [line('wide', 'RAIL', at('J1.1'), at('J2.1'), 2), line('ref', 'RAIL', at('J2.1'), at('J3.1'), 0.2)],
    }));
    expect(thin(p()).map((v) => v.ids)).toEqual([['ref']]);
    expect(texts(p('sense'))).toEqual([]);
  });

  it('share: the copper to all of them together has to carry it, not the way to each', () => {
    // Three chips, each on 0.25 mm (1.2 A), off a trunk.
    const three = (trunk: number) => board(
      [conn('J1', 'RAIL', [10, 30]), ...[30, 50, 70].map((x, i): Row => ['Chip', `U${i + 1}`, 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [x, 45]])],
      { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [
        line('trunk', 'RAIL', at('J1.1'), [30, at('J1.1')[1]], trunk), line('trunk2', 'RAIL', [30, at('J1.1')[1]], [70, at('J1.1')[1]], 2),
        ...[1, 2, 3].map((n) => line(`b${n}`, 'RAIL', [at(`U${n}.5`)[0], at('J1.1')[1]], at(`U${n}.5`), 0.25)),
      ] }),
    );
    expect(texts(three(2))).toEqual([]);
    const got = thin(three(0.25));
    expect(got.map((v) => v.ids)).toEqual([['trunk']]);
    expect(got[0].message).toMatch(/^RAIL: up to 3 A go through J1\.1, and the copper from there to U1, U2 and U3 is good for about 1\.2 A/);
  });
  it('one of them brings the current where nothing says which: the one with the best copper to the rest is taken', () => {
    const two = (width: number) => board(
      [['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [20, 30]], ['Chip', 'U2', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [70, 30]]],
      { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [line('t', 'RAIL', at('U1.5'), at('U2.5'), width)] }),
    );
    expect(texts(two(0.2))).toEqual(['RAIL carries up to 3 A, and the best copper there is from one chip on it to the rest, from U1.5, is good for about 1 A: a track only 0.20 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(texts(two(1))).toEqual([]);
    // Of three, the first hangs on a thread and the other two are joined well: one of those two may be the source.
    const three = board(
      [20, 50, 80].map((x, i): Row => ['Chip', `U${i + 1}`, 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [x, 30]]),
      { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [line('thread', 'RAIL', at('U1.5'), at('U2.5'), 0.2), line('bar', 'RAIL', at('U2.5'), at('U3.5'), 2)] }),
    );
    expect(texts(three)).toEqual([]);
  });
});

describe('where the copper lies', () => {
  const straight = (o: Laid, width: number, layer: Track['layer']) => board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], o, (at) => ({ tracks: [line('t', 'RAIL', at('J1.1'), at('J2.1'), width, layer)] }));

  it('inside the board it carries far less, and the warning says what copper it took', () => {
    // 1 mm of half-ounce copper inside the board is good for 0.98 A.
    expect(texts(straight({ currents: { RAIL: 2 }, layers: 4 }, 1, 'In1.Cu'))).toEqual([
      'RAIL: up to 2 A go through J2.1, and the copper between it and J1.1 is good for about 0.98 A: a track only 1.00 mm wide inside the board (0.5 oz copper). Make it about 2.70 mm wide, move it to an outside layer, or use a copper pour',
    ]);
    // Ordered with one ounce inside it is good for 1.6 A, which passes.
    expect(texts(straight({ currents: { RAIL: 2 }, layers: 4, rules: { innerCopperOz: 1 } }, 1, 'In1.Cu'))).toEqual([]);
    expect(texts(straight({ currents: { RAIL: 2 }, layers: 4 }, 1, 'B.Cu'))).toEqual([]);
  });
  it('outside it goes by the copper ordered', () => {
    // 0.5 mm: 2 A in one ounce, 1.2 A in half an ounce.
    expect(texts(straight({ currents: { RAIL: 2.5 } }, 0.5, 'F.Cu'))).toEqual([]);
    expect(texts(straight({ currents: { RAIL: 2.5 }, rules: { copperOz: 0.5 } }, 0.5, 'F.Cu'))[0]).toMatch(/good for about 1\.2 A: a track only 0\.50 mm wide\. Make it about 1\.40 mm wide/);
    expect(texts(straight({ currents: { RAIL: 2.5 }, rules: { copperOz: 0.5 } }, 1.4, 'F.Cu'))).toEqual([]);
  });

  it('a short thin piece is let pass where it ends on a pad, and nowhere else', () => {
    // 4 mm of 0.2 mm: at the pad it loses its heat into it and is good for 2 A; in the middle of a run for 1 A.
    const neck = (amps: number, from: number, to = from + 4) => board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: amps } }, (at) => {
      const y = at('J1.1')[1];
      return { tracks: [line('a', 'RAIL', at('J1.1'), [from, y], 2), line('neck', 'RAIL', [from, y], [to, y], 0.2), ...(to < 90 ? [line('b', 'RAIL', [to, y], at('J2.1'), 2)] : [])] };
    });
    expect(texts(neck(2, 86))).toEqual([]);
    expect(thin(neck(2, 40)).map((v) => v.ids)).toEqual([['neck']]);
    // The pad does not make it carry anything at all.
    expect(thin(neck(6, 86)).map((v) => v.ids)).toEqual([['neck']]);
    // What counts is the length that is clear of the pad: of 2 mm, the 0.85 mm on the pad are not in the way of 6 A.
    expect(texts(neck(6, 88, 90))).toEqual([]);
  });

  it('a neck of several pieces is one neck: each adds its length over its width, counted from the pad', () => {
    // Out of the pad 2 mm of 0.2 mm, of which 1.18 mm are clear of it (5.9 per mm of width), then 2 mm of 0.5 mm
    // (4 more), then the wide track. A neck a millimetre wide and long carries 33.1 A, so the first piece is
    // good for 33.1 / 5.9 = 5.6 A and the second for 33.1 / 9.9 = 3.35 A, where by its width alone it carries 2 A.
    const stepped = (amps: number, more: (y: number) => { tracks?: Track[]; vias?: Via[] } = () => ({}), second: (y: number) => Spot[] = (y) => [[88, y], [86, y]]) =>
      board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: amps } }, (at) => {
        const y = at('J1.1')[1], extra = more(y), bend = second(y);
        return { tracks: [line('a', 'RAIL', [88, y], at('J2.1'), 0.2), line('b', 'RAIL', bend[0], bend[1], 0.5), line('c', 'RAIL', bend[1], at('J1.1'), 2), ...(extra.tracks ?? [])], vias: extra.vias ?? [] };
      });
    const good = (p: Project, id: string): number => {
      const g = netCopper(p, 'RAIL', copperItems(p));
      return g.places[[...g.at].find(([it]) => it.id === id)![1]].amps;
    };
    const one = neckAmps(1, 1);
    expect(one).toBeCloseTo(33.1, 1);
    const p = stepped(4.5);
    expect(good(p, 'a')).toBeCloseTo(one / (2 * (10 / 17) / 0.2), 6);
    expect(good(p, 'b')).toBeCloseTo(one / (2 * (10 / 17) / 0.2 + 2 / 0.5), 6);
    expect(good(p, 'b')).toBeCloseTo(3.35, 2);
    // The wide track stands by its own width: 2 mm carry more than the neck would give it.
    expect(good(p, 'c')).toBeCloseTo(ampsForWidth(2), 9);
    // 3.35 A is within what the check lets pass for 4.5 A, and too little for 5 A: the second piece is named.
    expect(texts(p)).toEqual([]);
    expect(thin(stepped(5)).map((v) => v.ids)).toEqual([['b']]);
    // Round a corner it is the same neck.
    expect(good(stepped(4.5, () => ({}), (y) => [[88, y], [88, y - 2]]), 'b')).toBeCloseTo(3.35, 2);
    // A piece that only touches the first somewhere along it, and does not start where that one ends, is on its own.
    expect(good(stepped(4.5, () => ({}), (y) => [[88.5, y], [86, y]]), 'b')).toBeCloseTo(ampsForWidth(0.5), 9);
    // On another layer, behind a via, there is no pad to take the heat.
    const under = stepped(4.5, (y) => ({ tracks: [line('d', 'RAIL', [88, y], [84, y], 0.5, 'B.Cu')], vias: [hole('v', 'RAIL', [88, y])] }));
    expect(good(under, 'd')).toBeCloseTo(ampsForWidth(0.5), 9);
    // Inside the board it is the copper there that counts: half an ounce, half the current.
    const inside = board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: 1 }, layers: 4 }, (at) => {
      const y = at('J1.1')[1];
      return { tracks: [line('a', 'RAIL', [88, y], at('J2.1'), 0.2, 'In1.Cu'), line('b', 'RAIL', [88, y], [86, y], 0.5, 'In1.Cu'), line('c', 'RAIL', [86, y], at('J1.1'), 2, 'In1.Cu')] };
    });
    expect(good(inside, 'b')).toBeCloseTo(3.35 / 2, 2);
    // A piece between two pads loses its heat at both ends: twice what the same piece at one pad carries.
    const between = board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [16, 30])], { currents: { RAIL: 1 } }, (at) => ({ tracks: [line('t', 'RAIL', at('J1.1'), at('J2.1'), 0.2)] }));
    const clear = 6 * (11 / 17);
    expect(good(between, 't')).toBeCloseTo(neckAmps(0.2, clear, 20, 1, 2), 6);
    expect(good(between, 't')).toBeCloseTo(2 * neckAmps(0.2, clear), 6);
    // Two pieces that both end on the pad are two necks: neither is the other's second piece.
    const fork = stepped(4.5, (y) => ({ tracks: [line('e', 'RAIL', [90, y - 2], [90, y], 0.2)] }));
    expect(good(fork, 'e')).toBeCloseTo(one / (2 * (10 / 17) / 0.2), 6);
    expect(good(fork, 'a')).toBeCloseTo(one / (2 * (10 / 17) / 0.2), 6);
  });

  it('a pour carries whatever comes, and what leads into it is counted', () => {
    const all: Zone = { id: 'z', net: 'RAIL', layer: 'B.Cu', pts: [5, 5, 95, 5, 95, 55, 5, 55] };
    // Pins with holes sit in the pour on the back: the thin track on the front is beside the point.
    const poured = board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: 3 } }, (at) => ({ tracks: [line('t', 'RAIL', at('J1.1'), at('J2.1'), 0.2)], zones: [all] }));
    expect(texts(poured)).toEqual([]);
    // A fuse on the front reaches the pour through vias: one is too few for 3 A, two are enough.
    const down = (count: number) => board(
      [conn('J1', 'RAIL', [10, 30]), ['F', 'F1', '5A', 'R_1206', { '1': 'RAIL', '2': 'AFTER' }, [50, 30]]],
      { currents: { RAIL: 3 } },
      (at) => ({
        tracks: [line('lead', 'RAIL', at('F1.1'), [at('F1.1')[0] - 3, at('F1.1')[1]], 1.6)],
        vias: Array.from({ length: count }, (_, i) => hole(`v${i}`, 'RAIL', [at('F1.1')[0] - 3, at('F1.1')[1] + (i - (count - 1) / 2) * 0.8])),
        zones: [all],
      }),
    );
    expect(texts(down(1))).toEqual(['RAIL: up to 3 A go through J1.1, and the copper between it and F1.1 is good for about 1.9 A: a single via of 0.30 mm. Put 2 vias side by side']);
    expect(texts(down(2))).toEqual([]);
    // A track that ends in a pour is joined to it there, though most of it lies outside. The pour covers the left
    // of the front; the wide track begins inside it, and only a thin one leads there from the connector.
    const left: Zone = { id: 'p', net: 'RAIL', layer: 'F.Cu', pts: [5, 20, 30, 20, 30, 40, 5, 40] };
    const into = (zones: Zone[]) => board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: 3 } }, (at) => ({
      tracks: [line('thin', 'RAIL', at('J1.1'), [28, at('J1.1')[1]], 0.2), line('wide', 'RAIL', [28, at('J1.1')[1]], at('J2.1'), 2)], zones,
    }));
    expect(texts(into([left]))).toEqual([]);
    expect(thin(into([])).map((v) => v.ids)).toEqual([['thin']]);
  });

  it('copper that only comes near is not joined', () => {
    // Two slanting tracks side by side, 0.65 mm of bare board between them: the second leads nowhere.
    const p = board([conn('J1', 'RAIL', [10, 30]), conn('J2', 'RAIL', [90, 30])], { currents: { RAIL: 3 } }, (at) => {
      const [x, y] = at('J1.1');
      return { tracks: [line('slant', 'RAIL', [x, y], [x + 20, y + 20], 0.2), line('beside', 'RAIL', [x + 6.2, y + 5], [x + 14.2, y + 13], 0.2)] };
    });
    const copper = netCopper(p, 'RAIL', copperItems(p)), place = (id: string) => copper.places.find((q) => q.item?.id === id)!;
    expect(place('slant').next).toHaveLength(1);
    expect(place('beside').next).toEqual([]);
  });

  it('comes out of the board check with everything else', () => {
    const p = straight({ currents: { RAIL: 3 } }, 0.2, 'F.Cu');
    expect(runDrc(p).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual(texts(p));
    expect(texts(p)).toHaveLength(1);
    // Under a third of an ampere nothing is looked at.
    expect(texts(straight({ currents: { RAIL: 0.25 } }, 0.1, 'F.Cu'))).toEqual([]);
  });
});
