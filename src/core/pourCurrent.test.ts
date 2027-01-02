// What a pour carries: a piece of fill is judged between the things in it as a track there would be,
// by its width where it is long and by its shortness where it is short, all ways round its holes
// together. Figures are worked out by hand from the two rules (`ampacity.ts`).
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track, Via, Zone } from './types';
import { neckAmps, RISE, viaAmps, widthOn } from './ampacity';
import { acceptWarnings } from './accept';
import { copperItems } from './board';
import { runDrc } from './drc';
import { carried, netCopper, type NetCopper, throughPour, withPourWidths } from './flow';
import { rectOutline } from './geom';
import { boardHeat, LEEWAY } from './heat';
import { newProject } from './project';
import { sectionWork } from './section';
import { pointInFill, zoneFills } from './zones';

/** What copper of one ounce lets through a neck one width long, A: 33.1. A neck of n widths carries an n-th of it. */
const K = neckAmps(1, 1);

const pad = (w: number, h: number): FootprintDef => ({ id: `PAD_${w}x${h}`, name: `PAD_${w}x${h}`, graphics: [], smd: true, pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w, h }] });
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.7, h: 1.7, drill: 1 }] };

interface Part { ref: string; x: number; y: number; net?: string; fp?: FootprintDef; side?: 'top' | 'bottom' }
interface Copper { zones?: Zone[]; tracks?: Track[]; vias?: Via[] }

/** A board of 70 x 30 mm with single pads on it (2 x 2 mm unless told, on RAIL unless told) and the copper given. */
function board(parts: Part[], copper: Copper, o: { amps?: number; layers?: 2 | 4; net?: string } = {}): Project {
  return produce(newProject(), (d) => {
    d.board.outline = rectOutline(0, 0, 70, 30, 0);
    d.board.copperLayers = o.layers ?? 2;
    d.board.rules.netCurrents = { [o.net ?? 'RAIL']: o.amps ?? 5 };
    for (const q of parts) {
      const fp = q.fp ?? pad(2, 2);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${q.ref}`, ref: q.ref, value: '', footprintId: fp.id, x: q.x, y: q.y, rot: 0, side: q.side ?? 'top', padNets: { 1: q.net ?? 'RAIL' } });
    }
    d.board.zones = copper.zones ?? [];
    d.board.tracks = copper.tracks ?? [];
    d.board.vias = copper.vias ?? [];
  });
}
const box = (id: string, x1: number, y1: number, x2: number, y2: number, o: Partial<Zone> = {}): Zone => ({ id, net: 'RAIL', layer: 'F.Cu', pts: [x1, y1, x2, y1, x2, y2, x1, y2], ...o });
const line = (id: string, net: string, x1: number, y1: number, x2: number, y2: number, width = 0.25, layer: Track['layer'] = 'F.Cu'): Track => ({ id, net, layer, width, x1, y1, x2, y2 });

/** The copper of RAIL with its pours looked into for `amps`, and what gets from one pad to another. */
function flow(p: Project, amps = 5, net = 'RAIL') {
  const items = copperItems(p), plain = netCopper(p, net, items), g = withPourWidths(p, plain, amps);
  const at = (label: string): number => g.at.get(items.find((i) => i.kind === 'pad' && i.label === label)!)!;
  return { g, plain, at, between: (a: string, b: string) => carried(g, [at(a)], [at(b)]) };
}
const texts = (p: Project): string[] => boardHeat(p, copperItems(p)).filter((v) => v.code === 'track-current').map((v) => v.message);

/** J1 and F1 with `len` mm between the edges of their pads, and a strip of pour `w` wide from under the one to under the other. */
const strip = (len: number, w: number, o: { amps?: number; layers?: 2 | 4; layer?: Zone['layer'] } = {}): Project =>
  board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 7 + len, y: 10 }], { zones: [box('z', 4, 10 - w / 2, 8 + len, 10 + w / 2, { layer: o.layer ?? 'F.Cu' })] }, o);

describe('a strip of pour between two pads', () => {
  const wide = widthOn(newProject().board.rules, 'F.Cu', 5);

  it('takes 1.85 mm to be wide for 5 A, and a neck one width long carries 33 A', () => {
    expect(wide).toBeCloseTo(1.82, 1);
    expect(K).toBeCloseTo(33.1, 1);
  });

  it('carries what its shortness lets through where it is short: its middle is so many widths from a pad, and one more for opening out', () => {
    // (To within the half millimetre that the copper is cut up by: where exactly under a pad's edge a strip begins.)
    for (const [len, w] of [[6, 1], [12, 1], [18, 1], [8, 0.5], [12, 1.5]]) {
      const got = flow(strip(len, w)).between('J1.1', 'F1.1').amps, by = K / (1 + len / (2 * w));
      expect(by, `${len} x ${w}`).toBeGreaterThan((5 / wide) * w);
      expect(got / by, `${len} x ${w}`).toBeGreaterThan(0.93);
      expect(got / by, `${len} x ${w}`).toBeLessThan(1.07);
    }
  });

  it('carries its share by its width where it is long: as much of the current as it has of the width a track for it would have', () => {
    for (const [len, w] of [[30, 1], [50, 1], [30, 0.5], [50, 1.5]]) {
      const got = flow(strip(len, w)).between('J1.1', 'F1.1').amps;
      expect(K / (1 + len / (2 * w)), `${len} x ${w}`).toBeLessThan((5 / wide) * w);
      expect(got, `${len} x ${w}`).toBeCloseTo((5 / wide) * w, 6);
    }
  });

  it('is no narrow place at all where it is as wide as a track for the current', () => {
    const p = strip(30, 2);
    expect(flow(p).between('J1.1', 'F1.1').amps).toBe(Infinity);
    // The same strip is narrow for 10 A, which ask for 4.75 mm.
    expect(flow(p, 10).between('J1.1', 'F1.1').amps).toBeCloseTo((10 / widthOn(p.board.rules, 'F.Cu', 10)) * 2, 6);
    // And nothing is looked into without a current to go by: the copper is handed back as it was, and no piece is cut up for it.
    const cut = sectionWork.pieces;
    const bare = flow(strip(31, 0.5), 0);
    expect(bare.g).toBe(bare.plain);
    expect(bare.between('J1.1', 'F1.1').amps).toBe(Infinity);
    expect(sectionWork.pieces).toBe(cut);
  });

  it('carries half as much by its shortness inside the board, where the copper is half as thick, and far less by its width', () => {
    // Pins with holes, so that they are on the inner layer too, and solid in the copper. They are 1.7 mm across
    // where the pads were 2: 0.3 mm more between them.
    const inner = (len: number, w: number): Project => produce(strip(len, w, { layers: 4, layer: 'In1.Cu' }), (d) => {
      d.footprints[PIN.id] = PIN;
      for (const c of d.board.components) c.footprintId = PIN.id;
      d.board.zones[0].relief = 'none';
    });
    const half = neckAmps(1, 1, RISE, 0.5), need = widthOn(newProject().board.rules, 'In1.Cu', 5);
    expect(half).toBeCloseTo(K / 2, 9);
    expect(need).toBeGreaterThan(9);
    for (const [len, w] of [[6, 1], [30, 1], [50, 2]]) {
      const got = flow(inner(len, w)).between('J1.1', 'F1.1').amps, by = half / (1 + (len + 0.3) / (2 * w));
      expect(by, `${len} x ${w}`).toBeGreaterThan((5 / need) * w);
      expect(got / by, `${len} x ${w}`).toBeGreaterThan(0.93);
      expect(got / by, `${len} x ${w}`).toBeLessThan(1.07);
    }
    // By its width a strip inside carries so little that its shortness counts up to 60 mm: a strip of 4 mm over
    // 62 mm carries 5 A x 4 / 9.45 either way.
    expect(flow(inner(62, 4)).between('J1.1', 'F1.1').amps).toBeCloseTo((5 / need) * 4, 6);
    expect(half / (1 + 62.3 / 8)).toBeLessThan((5 / need) * 4);
  });
});

describe('what takes the heat of a narrow place', () => {
  it('is a pad, and not a via: between two vias a short strip carries no more than a long one', () => {
    const vias: Via[] = [{ id: 'v1', net: 'RAIL', x: 6, y: 10, dia: 0.6, drill: 0.3 }, { id: 'v2', net: 'RAIL', x: 18, y: 10, dia: 0.6, drill: 0.3 }];
    const p = board([{ ref: 'J1', x: 6, y: 20 }], { zones: [box('z', 4, 9.5, 20, 10.5)], vias });
    const items = copperItems(p), g = withPourWidths(p, netCopper(p, 'RAIL', items), 5);
    const at = (id: string): number => g.at.get(items.find((i) => i.id === id)!)!;
    const pour = g.places.find((q) => q.pour)!.pour!;
    // The strip by itself, whatever the vias carry: its share by its width, though it is only 12 mm long.
    expect(throughPour(g, pour, [at('v1')], [at('v2')])).toBeCloseTo(5 / widthOn(p.board.rules, 'F.Cu', 5), 6);
    // With the vias counted, one via is all that gets through.
    expect(carried(g, [at('v1')], [at('v2')]).amps).toBeCloseTo(viaAmps(0.3), 9);
  });

  it('is wide copper: a pinch between two wide parts carries nearly all that copper lets through where it opens out', () => {
    // Two plates of 8 x 8 mm joined by a neck of 0.5 mm, 0.2 mm long: 0.2 widths to its middle, and one.
    const plates = (neck: number): Zone => ({ id: 'z', net: 'RAIL', layer: 'F.Cu', pts: [2, 6, 10, 6, 10, 9.75, 10 + neck, 9.75, 10 + neck, 6, 18 + neck, 6, 18 + neck, 14, 10 + neck, 14, 10 + neck, 10.25, 10, 10.25, 10, 14, 2, 14] });
    const made = (neck: number): Project => board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 15 + neck, y: 10 }], { zones: [plates(neck)] });
    for (const neck of [0.2, 1, 4]) {
      const got = flow(made(neck)).between('J1.1', 'F1.1').amps, by = K / (1 + neck / (2 * 0.5));
      expect(got / by, `${neck}`).toBeGreaterThan(0.93);
      expect(got / by, `${neck}`).toBeLessThan(1.07);
    }
    // Never more than 33 A, however short.
    expect(flow(made(0.02)).between('J1.1', 'F1.1').amps).toBeLessThanOrEqual(K * 1.0001);
    expect(flow(made(0.02)).between('J1.1', 'F1.1').amps).toBeGreaterThan(K * 0.9);
    // The neck is as long as it is, whatever else of the piece is narrow: a finger of 0.5 mm that leads nowhere,
    // 10 mm long, on the far plate does not make the neck of 1 mm any longer.
    const finger = produce(made(1), (d) => {
      const pts = d.board.zones[0].pts, at = pts.indexOf(19);
      // In place of the far plate's upper right corner (19, 6): out along y = 6 and back.
      pts.splice(at, 2, 19, 5.5, 29, 5.5, 29, 6, 19, 6);
    });
    const held = flow(finger), got = held.between('J1.1', 'F1.1');
    expect(got.narrow).toHaveLength(1);
    expect(held.g.places[got.narrow[0]].neck!.width).toBeCloseTo(0.5, 4);
    expect(held.g.places[got.narrow[0]].neck!.length).toBeGreaterThan(0.7);
    expect(held.g.places[got.narrow[0]].neck!.length).toBeLessThan(1.3);
    expect(Math.max(...held.g.places.filter((q) => q.neck && q.neck.x > 20).map((q) => q.neck!.length))).toBeGreaterThan(8);
  });

  it('is not a corner of the strip itself: a strip round a corner is as long as both its legs', () => {
    // 1 mm wide, from J1 6 mm to the right and 6 mm down to F1: 12 mm between the pads.
    const bent: Zone = { id: 'z', net: 'RAIL', layer: 'F.Cu', pts: [4, 9.5, 12.5, 9.5, 12.5, 18, 11.5, 18, 11.5, 10.5, 4, 10.5] };
    const p = board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 12, y: 17 }], { zones: [bent] });
    const got = flow(p).between('J1.1', 'F1.1').amps;
    // Between the pads' edges: 6 mm along, the corner, 6 mm down: the middle of the strip is 6 to 6.5 widths from either.
    // (A little less where the current cuts the corner.) Were the corner taken for wide copper, it would be 3.
    expect(got).toBeGreaterThan(K / (1 + 6.6));
    expect(got).toBeLessThan(K / (1 + 5.5));
  });

  it('is a wider place in the strip only when it has room for a square of the width that counts as wide', () => {
    // A strip of 1 mm, 12 mm between its pads, with a place in the middle that is 1.9 mm long and 1.5 mm wider:
    // wide enough one way, and too small to take any heat.
    const bulge = (size: number): Zone => ({ id: 'z', net: 'RAIL', layer: 'F.Cu', pts: [4, 9.5, 12 - size / 2, 9.5, 12 - size / 2, 10 - size / 2, 12 + size / 2, 10 - size / 2, 12 + size / 2, 9.5, 20, 9.5, 20, 10.5, 12 + size / 2, 10.5, 12 + size / 2, 10 + size / 2, 12 - size / 2, 10 + size / 2, 12 - size / 2, 10.5, 4, 10.5] });
    const made = (size: number): Project => board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 19, y: 10 }], { zones: [bulge(size)] });
    const plain = flow(strip(12, 1)).between('J1.1', 'F1.1').amps;
    const small = flow(made(1.6)).between('J1.1', 'F1.1').amps;
    expect(small / plain).toBeGreaterThan(0.95);
    expect(small / plain).toBeLessThan(1.25);
    // One of 3 x 3 mm is wide copper: the strip is two short ones of 4.5 mm then, each with its middle 2.25 widths away.
    const large = flow(made(3)).between('J1.1', 'F1.1').amps, by = K / (1 + 4.5 / 2);
    expect(large / by).toBeGreaterThan(0.93);
    expect(large / by).toBeLessThan(1.07);
  });

  it('is the pad all over, not its middle: a pin on spokes brings its current into every spoke', () => {
    // Two pins with holes in a pour over the back, each on four spokes across the gap that thermal relief leaves.
    const p = board([{ ref: 'J1', x: 10, y: 15, fp: PIN }, { ref: 'J2', x: 50, y: 15, fp: PIN }], { zones: [box('z', 1, 1, 69, 29, { layer: 'B.Cu' })] });
    const { g, between } = flow(p);
    const got = between('J1.1', 'J2.1');
    const spokes = got.narrow.map((i) => g.places[i].neck!);
    expect(spokes).toHaveLength(4);
    for (const s of spokes) {
      expect(s.width).toBeCloseTo(spokes[0].width, 6);
      expect(Math.hypot(s.x - 10, s.y - 15)).toBeLessThan(1.3);
      // Across the gap: as long as the gap is wide, 0.25 mm and what the round pad adds at the sides of a spoke.
      expect(s.length).toBeGreaterThan(0.25);
      expect(s.length).toBeLessThan(0.7);
    }
    // Each spoke is a short neck between the pad and the pour: together far more than any pin carries.
    const each = K / (1 + spokes[0].length / (2 * spokes[0].width));
    expect(got.amps / (4 * each)).toBeGreaterThan(0.97);
    expect(got.amps / (4 * each)).toBeLessThan(1.03);
    expect(got.amps).toBeGreaterThan(60);
    expect(texts(p)).toEqual([]);
  });
});

describe('ways round', () => {
  // An area of 3 mm between two pads 18 mm apart, with a signal along its middle for 14 mm: two strips of
  // (3 - 0.25 - 2 x 0.2) / 2 = 1.175 mm, each 14.65 mm long with the clearance round the ends of the signal.
  const split = (amps: number, signal = true): Project =>
    board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 25, y: 10 }], { zones: [box('z', 4, 8.5, 26, 11.5)], tracks: signal ? [line('s', 'SIG', 8, 10, 22, 10)] : [] }, { amps });

  it('add up: two strips side by side carry twice what one does', () => {
    const one = K / (1 + 14.65 / (2 * 1.175));
    const got = flow(split(5)).between('J1.1', 'F1.1');
    expect(got.amps / (2 * one)).toBeGreaterThan(0.92);
    expect(got.amps / (2 * one)).toBeLessThan(1.08);
    expect(got.narrow).toHaveLength(2);
    // Without the signal the area is 3 mm wide all along: nothing narrow for 5 A.
    expect(flow(split(5, false)).between('J1.1', 'F1.1').amps).toBe(Infinity);
    expect(texts(split(5))).toEqual([]);
  });

  it('are named together when they are too little, with what they have across in all and what it takes', () => {
    // 20 A ask for 12.3 mm, so that the whole area is narrow, from pad to pad: 1.675 mm of it 3 mm wide at either
    // end, which is 0.56 widths, and half a strip, 6.23 widths, to the middle of each strip; and one for opening out.
    const p = split(20), wide = widthOn(p.board.rules, 'F.Cu', 20);
    expect(wide).toBeGreaterThan(12);
    const got = flow(p, 20).between('J1.1', 'F1.1').amps, by = (2 * K) / (1 + 1.675 / 3 + 14.65 / (2 * 1.175));
    expect(by).toBeGreaterThan((20 / wide) * 2.35);
    expect(got / by).toBeGreaterThan(0.93);
    expect(got / by).toBeLessThan(1.07);
    const said = texts(p);
    expect(said).toHaveLength(1);
    const read = /^RAIL: up to 20 A go through J1\.1, and the copper between it and F1\.1 is good for about (\S+) A: the RAIL pour on F\.Cu, which has only 2\.35 mm of copper across there for about (\d+) mm, in 2 narrow places side by side\. It takes about (\S+) mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it$/.exec(said[0]);
    expect(read?.[1]).toBe(String(Number(got.toPrecision(2))));
    // The stretch: twice as far as the middle of a strip is from a pad, in widths of the strip.
    expect(Number(read?.[2])).toBeGreaterThanOrEqual(15);
    expect(Number(read?.[2])).toBeLessThanOrEqual(17);
    // As much more across as 20 A are more than what gets through.
    expect(read?.[3]).toBe((Math.ceil(((2.35 * 20) / got) * 20 - 1e-9) / 20).toFixed(2));
  });

  it('count a track beside the pour with it', () => {
    // A strip of 0.5 mm for 30 mm, and a track of 1 mm round it from the one pad to the other.
    const round: Track[] = [line('a', 'RAIL', 5, 10, 5, 14, 1), line('b', 'RAIL', 5, 14, 37, 14, 1), line('c', 'RAIL', 37, 14, 37, 10, 1)];
    const alone = strip(30, 0.5), both = produce(alone, (d) => { d.board.tracks = round; });
    const wide = widthOn(alone.board.rules, 'F.Cu', 5);
    const thin = flow(alone).between('J1.1', 'F1.1').amps, track = flow(produce(both, (d) => { d.board.zones = []; })).between('J1.1', 'F1.1').amps;
    expect(thin).toBeCloseTo((5 / wide) * 0.5, 6);
    const with2 = flow(both);
    expect(with2.between('J1.1', 'F1.1').amps).toBeCloseTo(thin + track, 6);
    expect(texts(both)).toEqual([]);
    // Asked about the pour by itself, the track does not count.
    expect(throughPour(with2.g, { zone: 'z', piece: 0 }, [with2.at('J1.1')], [with2.at('F1.1')])).toBeCloseTo(thin, 6);
    // Nor does another piece of the same pour: two things that both lie in two pieces, which carry 1 A and 2 A between them.
    const a = { zone: 'z', piece: 0 }, b = { zone: 'z', piece: 1 };
    const made: NetCopper = { net: 'RAIL', at: new Map(), places: [
      { item: null, amps: Infinity, next: [2, 3] }, { item: null, amps: Infinity, next: [2, 3] },
      { item: null, amps: 1, next: [0, 1], pour: a }, { item: null, amps: 2, next: [0, 1], pour: b },
    ] };
    expect(throughPour(made, a, [0], [1])).toBe(1);
    expect(throughPour(made, b, [0], [1])).toBe(2);
    expect(carried(made, [0], [1]).amps).toBe(3);
    // With a track of 0.3 mm the two together are still too little, and both are named.
    const weak = produce(both, (d) => { for (const t of d.board.tracks) t.width = 0.3; });
    const said = boardHeat(weak, copperItems(weak)).filter((v) => v.code === 'track-current');
    expect(said).toHaveLength(1);
    expect(said[0].message).toMatch(/^RAIL: up to 5 A go through J1\.1, and the copper between it and F1\.1 is good for about 2\.\d A: the RAIL pour on F\.Cu, which has only 0\.50 mm of copper across there for about 30 mm, beside a track or via\. It takes about 0\.9\d mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it$/);
    expect(said[0].ids![0]).toBe('z');
    expect(['a', 'b', 'c']).toContain(said[0].ids![1]);
  });
});

describe('a thin piece of track out of a pad, with a pour of its net laid over it', () => {
  // A pin of 0.3 x 1 mm (its neighbours keep the pour off it), a track of 0.15 mm that leaves it to the right for
  // 3 mm, and from there a wide track to F1. 5 A.
  const PIN3: FootprintDef = { id: 'FINE', name: 'FINE', graphics: [], smd: true, pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 0.3, h: 1 }] };
  const neck = (zones: Zone[]): Project => board(
    [{ ref: 'U1', x: 10, y: 10, fp: PIN3 }, { ref: 'F1', x: 30, y: 10 }],
    { tracks: [line('thin', 'RAIL', 10, 10, 13, 10, 0.15), line('wide', 'RAIL', 13, 10, 30, 10, 2)], zones },
  );
  const carries = (p: Project): number => flow(p).between('U1.1', 'F1.1').amps;
  /** What the thin piece itself is taken to carry. */
  const piece = (p: Project): number => {
    const items = copperItems(p), g = netCopper(p, 'RAIL', items);
    return g.places[g.at.get(items.find((i) => i.id === 'thin')!)!].amps;
  };

  it('is a neck as long as it is clear of the pad, by itself', () => {
    // 3 mm less the 0.15 on the pad, sampled at 17 points: 16 of them off the pad, 2.82 mm, 18.8 widths.
    const bare = neck([]);
    expect(piece(bare)).toBeCloseTo(K / ((3 * 16) / 17 / 0.15), 6);
    expect(carries(bare)).toBeCloseTo(piece(bare), 6);
    expect(piece(bare)).toBeLessThan(5 / LEEWAY);
    expect(texts(bare)).toHaveLength(1);
  });

  it('is a neck only as far as the pour, where the pour begins short of the pad: the current is in the pour from there', () => {
    // The pour begins 0.45 mm from the pin's middle and takes in the rest of the thin piece and the wide track's
    // end. Of the 17 points along the piece the first three (at 0, 0.18 and 0.35 mm) lie before the pour, and the
    // first of them on the pad: two count, 0.35 mm, 2.35 widths. The piece carries 14 A so, and the whole what
    // the wide track does.
    const p = neck([box('z', 10.45, 9, 14, 11)]);
    expect(piece(p)).toBeCloseTo(K / ((3 * 2) / 17 / 0.15), 6);
    expect(carries(p)).toBeGreaterThan(5);
    expect(carries(p)).toBeLessThan(piece(p));
    expect(texts(p)).toEqual([]);
    // A pour that the piece does not come into changes nothing about it.
    expect(piece(neck([box('z', 13.5, 11.2, 20, 13)]))).toBeCloseTo(piece(neck([])), 6);
    // Nor does one on the other side of the board (with a via of the net in it, so that it has copper), or one of another net under it.
    const under = produce(neck([box('z', 10.45, 9, 24, 11, { layer: 'B.Cu' })]), (d) => { d.board.vias = [{ id: 'v', net: 'RAIL', x: 20, y: 10, dia: 0.6, drill: 0.3 }]; });
    expect(pointInFill(zoneFills(under).get('z') ?? [], 12, 10)).toBeGreaterThanOrEqual(0);
    expect(piece(under)).toBeCloseTo(piece(neck([])), 6);
    expect(piece(neck([box('z', 10.45, 9, 14, 11, { net: 'OTHER' })]))).toBeCloseTo(piece(neck([])), 6);
  });
});

describe('what the board check says of a pour', () => {
  it('warns of a strip that is too thin for its length, where the narrow stretch is, and names the pour', () => {
    // 1 mm for 18 mm: 33.1 A / (9 + 1) = 3.3 A, which is less than 5 A / 1.36.
    const p = strip(18, 1);
    expect((K / 10) * LEEWAY).toBeLessThan(5);
    const said = runDrc(p).filter((v) => v.code === 'track-current');
    expect(said.map((v) => v.message)).toEqual(['RAIL: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 3.3 A: the RAIL pour on F.Cu, which has only 1.00 mm of copper across there for about 18 mm. It takes about 1.55 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it']);
    expect(said[0]).toMatchObject({ severity: 'warning', layer: 'F.Cu', ids: ['z'] });
    expect(Math.abs(said[0].x! - 15)).toBeLessThan(1);
    expect(Math.abs(said[0].y! - 10)).toBeLessThan(0.51);
    // There is no track on this board: pads joined by a pour alone are judged too.
    expect(p.board.tracks).toEqual([]);
    // What it asks for clears it, and so does a shorter strip of the same width.
    expect(texts(strip(18, 1.55))).toEqual([]);
    expect(texts(strip(12, 1))).toEqual([]);
    expect((K / 7) * LEEWAY).toBeGreaterThan(5);
  });

  it('says so inside the board, with the copper it took', () => {
    const p = produce(strip(50, 2, { layers: 4, layer: 'In1.Cu' }), (d) => {
      d.footprints[PIN.id] = PIN;
      for (const c of d.board.components) c.footprintId = PIN.id;
      d.board.zones[0].relief = 'none';
    });
    // 16.5 A / (1 + 50.3 / 4) = 1.2 A, and 2 mm x 5 A / 1.22 A.
    expect(texts(p)).toEqual(['RAIL: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 1.2 A: the RAIL pour on In1.Cu, which has only 2.00 mm of copper across there for about 50 mm inside the board (0.5 oz copper). It takes about 8.25 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it']);
    expect(boardHeat(p, copperItems(p)).find((v) => v.code === 'track-current')).toMatchObject({ layer: 'In1.Cu', ids: ['z'] });
  });

  it('is silent about a ground net, about a net with no current stated, and about a copper-free area', () => {
    const ground = board([{ ref: 'J1', x: 5, y: 10, net: 'GND' }, { ref: 'F1', x: 25, y: 10, net: 'GND' }], { zones: [box('z', 4, 9.5, 26, 10.5, { net: 'GND' })] }, { net: 'GND' });
    expect(flow(ground, 5, 'GND').between('J1.1', 'F1.1').amps).toBeLessThan(5 / LEEWAY);
    expect(texts(ground)).toEqual([]);
    expect(texts(produce(strip(18, 1), (d) => { d.board.rules.netCurrents = { OTHER: 5 }; }))).toEqual([]);
    // Pads that nothing joins, and an area where no copper may be: nothing to judge.
    const bare = board([{ ref: 'J1', x: 5, y: 10 }, { ref: 'F1', x: 25, y: 10 }], { zones: [box('k', 10, 5, 20, 15, { keepout: true, net: '' })] });
    expect(texts(bare)).toEqual([]);
  });

  it('can be accepted like any other warning, and stays accepted while the pour is the same pour', () => {
    const p = strip(18, 1);
    const said = runDrc(p).filter((v) => v.code === 'track-current');
    const kept = produce(p, (d) => { acceptWarnings(d.board, said, said, 'a fuse of 2 A sits before it'); });
    const after = runDrc(kept).filter((v) => v.code === 'track-current');
    expect(after).toHaveLength(1);
    expect(after[0].accepted?.note).toBe('a fuse of 2 A sits before it');
    // Made a little wider and still too thin: the same warning about the same pour.
    const wider = produce(kept, (d) => { d.board.zones[0].pts = [4, 9.475, 26, 9.475, 26, 10.525, 4, 10.525]; });
    expect(runDrc(wider).filter((v) => v.code === 'track-current')[0].accepted?.note).toBe('a fuse of 2 A sits before it');
  });
});
