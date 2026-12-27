// What the router learned on a large four-layer board: the same result every time, another order
// on request, planes kept whole, wide tracks that narrow at small pads, a last pass on a fine grid
// for what is boxed in, and more than one via where a wide track changes layer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track } from '../core/types';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { planeLayers } from '../core/zones';
import { autoroute, type AutorouteResult } from './autoroute';
import { moreVias, viaCarries, viasFor } from './viaCount';

/** A footprint of one surface-mount pad of a given size. */
const dot = (w: number, h: number): FootprintDef => ({ id: `DOT_${w}x${h}`, name: `DOT_${w}x${h}`, pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w, h }], graphics: [], smd: true });

type Put = (ref: string, x: number, y: number, net: string, opts?: { w?: number; h?: number; side?: 'top' | 'bottom' }) => void;
const board = (w: number, h: number, layers: 2 | 4, build: (put: Put, d: Project) => void): Project =>
  produce(newProject('t'), (d) => {
    d.board.outline = rectOutline(0, 0, w, h, 0);
    d.board.copperLayers = layers;
    const put: Put = (ref, x, y, net, o = {}) => {
      const fp = dot(o.w ?? 1, o.h ?? 1);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y, rot: 0, side: o.side ?? 'top', padNets: { 1: net } });
    };
    build(put, d);
  });
const wall = (id: string, layer: Track['layer'], x1: number, y1: number, x2: number, y2: number, net = 'WALL', width = 0.25): Track => ({ id, net, layer, width, x1, y1, x2, y2 });

const apply = (p: Project, r: AutorouteResult): Project =>
  produce(p, (d) => {
    d.board.tracks.push(...r.tracks);
    d.board.vias.push(...r.vias);
  });
const errors = (p: Project): string[] => runDrc(p).filter((v) => v.severity === 'error' && v.code !== 'unrouted').map((v) => v.message);
/** What was laid, without the ids, which are made up afresh every run. */
const shape = (r: AutorouteResult): string => JSON.stringify([r.tracks.map((t) => [t.net, t.layer, t.width, t.x1, t.y1, t.x2, t.y2]), r.vias.map((v) => [v.net, v.x, v.y, v.dia, v.drill])]);

/** Eight nets that all have to cross each other: pad i at the top goes to pad 7 - i at the bottom. */
const crossing = (): Project =>
  board(30, 30, 2, (put) => {
    for (let i = 0; i < 8; i++) {
      put(`T${i}`, 4 + i * 3, 5, `N${i}`);
      put(`B${i}`, 4 + (7 - i) * 3, 25, `N${i}`);
    }
  });

afterEach(() => vi.restoreAllMocks());

describe('the same board', () => {
  it('comes out the same every time, and differently with another seed', () => {
    const p = crossing();
    const a = autoroute(p), b = autoroute(p);
    expect(a.failed).toEqual([]);
    expect(errors(apply(p, a))).toEqual([]);
    expect(shape(b)).toBe(shape(a));
    expect(b.work).toBe(a.work);
    expect(a.byClock).toBeUndefined();
    const other = autoroute(p, { seed: 5 });
    expect(other.failed).toEqual([]);
    expect(shape(other)).not.toBe(shape(a));
    expect(shape(autoroute(p, { seed: 5 }))).toBe(shape(other));
    expect(shape(autoroute(p, { seed: 6 }))).not.toBe(shape(other));
    expect(errors(apply(p, other))).toEqual([]);
  });

  it('is given work to do, not time: with too little it stops at the same place every time, and says it did not finish', () => {
    const p = crossing();
    const whole = autoroute(p);
    // The first round alone takes more than this, so it is cut short; what it has by then is the result.
    const some = autoroute(p, { timeBudgetMs: whole.work! / 20 });
    expect(some.timedOut).toBe(true);
    expect(some.byClock).toBeUndefined();
    expect(some.failed.length).toBeGreaterThan(0);
    expect(some.tracks.length).toBeLessThan(whole.tracks.length);
    const again = autoroute(p, { timeBudgetMs: whole.work! / 20 });
    expect(shape(again)).toBe(shape(some));
    expect(again.failed).toEqual(some.failed);
    // More work does not give less: what a larger allowance leaves open is no more than what the smaller one did.
    const more = autoroute(p, { timeBudgetMs: whole.work! / 4 });
    expect(more.failed.length).toBeLessThanOrEqual(some.failed.length);
  });

  it('says so when it was the clock that stopped it', () => {
    const p = crossing();
    // A computer so slow that every look at the clock finds a minute gone.
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    const r = autoroute(p);
    expect(r.timedOut).toBe(true);
    expect(r.byClock).toBe(true);
  });
});

describe('an inner layer that is poured all over', () => {
  /** Two pads that only an inner layer can join: on the front and on the back a wall stands between them from edge to edge. */
  const walled = (zones: (d: Project) => void): Project =>
    board(20, 12, 4, (put, d) => {
      put('A', 4, 6, 'S');
      put('B', 16, 6, 'S');
      put('G1', 4, 10, 'GND');
      put('G2', 16, 10, 'GND');
      put('W1', 10, 2, 'WALL');
      d.board.tracks.push(wall('wf', 'F.Cu', 10, 0.5, 10, 11.5), wall('wb', 'B.Cu', 10, 0.5, 10, 11.5));
      zones(d);
    });
  const whole = [-1, -1, 21, -1, 21, 13, -1, 13];

  it('is a plane, and only then: an outer layer, a pour over part of the board and a copper-free area are not', () => {
    const p = walled((d) => {
      d.board.zones.push(
        { id: 'z1', net: 'GND', layer: 'In1.Cu', pts: whole }, { id: 'zb', net: 'GND', layer: 'B.Cu', pts: whole },
        { id: 'z2', net: 'S', layer: 'In2.Cu', pts: [0, 0, 9, 0, 9, 12, 0, 12] }, { id: 'k', net: '', layer: 'In2.Cu', pts: whole, keepout: true },
      );
    });
    expect([...planeLayers(p.board)]).toEqual([['In1.Cu', 'GND']]);
    expect([...planeLayers(produce(p, (d) => { d.board.zones[2].pts = whole; }).board)]).toEqual([['In1.Cu', 'GND'], ['In2.Cu', 'S']]);
  });

  it('gets no track of another net, though that leaves a connection open; told to, the router uses it', () => {
    const p = walled((d) => {
      d.board.zones.push({ id: 'z1', net: 'GND', layer: 'In1.Cu', pts: whole }, { id: 'z2', net: 'GND', layer: 'In2.Cu', pts: whole });
    });
    const kept = autoroute(p);
    expect(kept.failed.map((f) => f.net)).toEqual(['S']);
    expect(kept.tracks.filter((t) => t.layer.startsWith('In') && t.net !== 'GND')).toEqual([]);
    // The ground pads reach their plane all the same: a via each.
    expect(analyzeConnectivity(apply(p, kept)).ratsnest.map((r) => r.net)).toEqual(['S']);
    const used = autoroute(p, { usePlanes: true });
    expect(used.failed).toEqual([]);
    expect(used.tracks.some((t) => t.layer.startsWith('In') && t.net === 'S')).toBe(true);
    expect(errors(apply(p, used))).toEqual([]);
  });

  it('is used like any other layer while it is not poured', () => {
    const p = walled(() => {});
    const r = autoroute(p, { nets: ['S'] });
    expect(r.failed).toEqual([]);
    expect(r.tracks.some((t) => t.layer.startsWith('In'))).toBe(true);
  });

  it('is said to be cut by the rule check when tracks of other nets run on it', () => {
    const p = walled((d) => {
      d.board.zones.push({ id: 'z1', net: 'GND', layer: 'In1.Cu', pts: whole });
      d.board.tracks.push({ id: 's1', net: 'S', layer: 'In1.Cu', width: 0.25, x1: 4, y1: 6, x2: 8, y2: 6 }, { id: 's2', net: 'S', layer: 'In1.Cu', width: 0.25, x1: 8, y1: 6, x2: 9, y2: 7 });
      d.board.tracks.push({ id: 'g1', net: 'GND', layer: 'In1.Cu', width: 0.25, x1: 4, y1: 10, x2: 6, y2: 10 }, { id: 's3', net: 'S', layer: 'In2.Cu', width: 0.25, x1: 4, y1: 6, x2: 8, y2: 6 });
    });
    const cut = runDrc(p).filter((v) => v.code === 'plane-cut');
    expect(cut).toHaveLength(1);
    expect(cut[0]).toMatchObject({ severity: 'warning', layer: 'In1.Cu', ids: ['s1', 's2'] });
    expect(cut[0].message).toMatch(/^2 pieces of track of S run on In1\.Cu, which is poured as the GND plane, and cut it up/);
    const one = runDrc(produce(p, (d) => { d.board.tracks = d.board.tracks.filter((t) => t.id !== 's2'); })).find((v) => v.code === 'plane-cut')!;
    expect(one.message).toMatch(/^1 piece of track of S runs on In1\.Cu.*and cuts it up/);
    expect(runDrc(produce(p, (d) => { d.board.tracks = d.board.tracks.filter((t) => t.net !== 'S'); })).some((v) => v.code === 'plane-cut')).toBe(false);
  });
});

describe('a wide track to a pad too small for it', () => {
  /** A supply 1.2 mm wide from a large pad to a small one that has neighbours 0.9 mm to either side. */
  const sense = (): Project =>
    board(24, 14, 2, (put, d) => {
      put('P', 4, 7, 'VBUS', { w: 3, h: 3 });
      put('S', 18, 7, 'VBUS', { w: 0.6, h: 0.6 });
      put('N1', 18, 6.1, 'X', { w: 0.6, h: 0.6 });
      put('N2', 18, 7.9, 'Y', { w: 0.6, h: 0.6 });
      // Other copper on the back below the small pad, so that no via beside or on it spares the track the narrow way in.
      d.board.tracks.push(wall('under', 'B.Cu', 14.5, 7, 21.5, 7, 'X', 1));
      d.board.rules.netWidths = { VBUS: 1.2 };
    });

  it('narrows on the way there instead of failing, and stays wide where it can', () => {
    const p = sense();
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const after = apply(p, r);
    expect(errors(after)).toEqual([]);
    const widths = r.tracks.map((t) => t.width);
    expect(Math.max(...widths)).toBe(1.2);
    // As wide as the small pad takes, of the widths in use on this board: the ordinary one, not the thinnest there is.
    expect(Math.min(...widths)).toBe(p.board.rules.trackWidth);
    // Narrow only near the small pad: within 3 mm of it. Everything further off has the full width.
    const small = copperItems(p).find((it) => it.label === 'S.1')!;
    const farFrom = (t: Track): number => Math.min(Math.hypot(t.x1 - small.x, t.y1 - small.y), Math.hypot(t.x2 - small.x, t.y2 - small.y));
    for (const t of r.tracks) if (farFrom(t) > 3.3) expect(t.width, `${t.x1},${t.y1} to ${t.x2},${t.y2}`).toBe(1.2);
    const wide = r.tracks.filter((t) => t.width === 1.2).reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
    expect(wide).toBeGreaterThan(8);
  });

  it('keeps its width where the pads take it', () => {
    const p = produce(sense(), (d) => {
      d.board.components = d.board.components.filter((c) => !c.ref.startsWith('N'));
      const s = d.board.components.find((c) => c.ref === 'S')!;
      const fp = dot(2, 2);
      d.footprints[fp.id] = fp;
      s.footprintId = fp.id;
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(new Set(r.tracks.map((t) => t.width))).toEqual(new Set([1.2]));
  });
});

describe('a pad boxed in so that a via fits only between the points of the grid', () => {
  /**
   * Pad A on the front stands in a pen of other copper, its partner B on the back outside it. The only way is a
   * via inside the pen, and the pen is so narrow that the via fits at x = 10.04 to 10.08 and nowhere else:
   * between the points of the 0.25 mm grid and of the 0.125 mm one.
   */
  const pen = (inner: number): Project =>
    board(20, 12, 2, (put, d) => {
      put('A', 10.06, 4, 'N', { w: 0.3, h: 0.3 });
      put('B', 15, 9, 'N', { side: 'bottom' });
      put('W', 3, 3, 'WALL');
      const l = 10.06 - inner / 2 - 0.125, r = 10.06 + inner / 2 + 0.125;
      d.board.tracks.push(wall('l', 'F.Cu', l, 2, l, 8), wall('r', 'F.Cu', r, 2, r, 8), wall('t', 'F.Cu', l, 2, r, 2), wall('b', 'F.Cu', l, 8, r, 8));
    });

  it('is reached by the last pass on the fine grid', () => {
    const p = pen(1.04);
    const trace: string[] = [];
    const r = autoroute(p, { trace: (l) => trace.push(l) });
    expect(trace.filter((l) => l.startsWith('round')).join('; ')).toBe('round 1: 1 open; round 3: 1 open');
    expect(trace.some((l) => /^fine pass: N .*routed, 0 open$/.test(l))).toBe(true);
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(1);
    expect(r.vias[0].x).toBeGreaterThanOrEqual(10.04);
    expect(r.vias[0].x).toBeLessThanOrEqual(10.08);
    const after = apply(p, r);
    expect(errors(after)).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
    // The same again: the last pass is as repeatable as the rounds.
    expect(shape(autoroute(p))).toBe(shape(r));
  });

  it('stays open, and nothing is laid, where there is no room for a via at all', () => {
    const r = autoroute(pen(0.9));
    expect(r.failed).toEqual([{ net: 'N', from: 'A.1', to: 'B.1' }]);
    expect(r.vias).toEqual([]);
    expect(r.tracks).toEqual([]);
  });
});

describe('pads that other copper stands round', () => {
  it('are joined to each other inside it: they are boxed in together, not apart', () => {
    const p = board(20, 12, 2, (put, d) => {
      put('A', 9, 5, 'N', { w: 0.5, h: 0.5 });
      put('B', 11, 7, 'N', { w: 0.5, h: 0.5 });
      put('W', 3, 3, 'WALL');
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push(wall(`l${layer}`, layer, 8, 4, 8, 8), wall(`r${layer}`, layer, 12, 4, 12, 8), wall(`t${layer}`, layer, 8, 4, 12, 4), wall(`b${layer}`, layer, 8, 8, 12, 8));
    });
    const rounds: string[] = [];
    const r = autoroute(p, { trace: (l) => l.startsWith('round') && rounds.push(l) });
    // At once, on the ordinary grid: it takes no finer one to see that the two are in there together.
    expect(rounds).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    expect(errors(apply(p, r))).toEqual([]);
  });

  it('get through when the track that boxed one in is taken up and laid another way', () => {
    // A wall on both layers with one gap on the front, wide enough for one track. B has to go through it;
    // A, which is shorter and so comes first, runs straight past the gap and shuts it.
    const p = board(20, 12, 2, (put, d) => {
      put('A1', 9, 3, 'A', { w: 0.5, h: 0.5 });
      put('A2', 9, 9, 'A', { w: 0.5, h: 0.5 });
      put('B1', 4, 6, 'B', { w: 0.5, h: 0.5 });
      put('B2', 16, 6, 'B', { w: 0.5, h: 0.5 });
      put('W', 18, 1.5, 'WALL');
      d.board.tracks.push(wall('f1', 'F.Cu', 10, 0.5, 10, 5.475), wall('f2', 'F.Cu', 10, 6.525, 10, 11.5), wall('b', 'B.Cu', 10, 0.5, 10, 11.5));
    });
    const trace: string[] = [];
    const r = autoroute(p, { trace: (l) => trace.push(l) });
    expect(trace.some((l) => /^B .*boxed in, ripping up A$/.test(l))).toBe(true);
    // In the same round: what was ripped up is off the map at once, so B gets through and A finds another way.
    expect(trace.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    const after = apply(p, r);
    expect(errors(after)).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
    // B went through the gap on the front.
    expect(r.tracks.some((t) => t.net === 'B' && t.layer === 'F.Cu' && Math.min(t.x1, t.x2) < 10 && Math.max(t.x1, t.x2) > 10)).toBe(true);
  });
});

describe('where a wide track changes layer', () => {
  it('one via stands in for a track as wide as the wall of its hole is long, so wide tracks want several', () => {
    expect(viaCarries(0.3)).toBeCloseTo(0.66, 2);
    expect(viasFor(0.25, 0.3)).toBe(1);
    expect(viasFor(0.65, 0.3)).toBe(1);
    expect(viasFor(0.7, 0.3)).toBe(2);
    expect(viasFor(0.9, 0.2)).toBe(3);
    expect(viasFor(1.85, 0.2)).toBe(4);
    expect(viasFor(10, 0.2)).toBe(4);
  });

  /** A pad on the front and one on the back, joined by a net of the given width. */
  const through = (width: number): Project =>
    board(20, 12, 2, (put, d) => {
      put('A', 4, 6, 'P', { w: 2, h: 2 });
      put('B', 16, 6, 'P', { w: 2, h: 2, side: 'bottom' });
      put('O', 10, 1.5, 'OTHER');
      d.board.rules.netWidths = { P: width };
    });

  it('the router sets as many vias side by side as the width asks for, joined on both layers', () => {
    const p = through(1.2);
    const rounds: string[] = [];
    const r = autoroute(p, { trace: (l) => l.startsWith('round') && rounds.push(l) });
    // A far end on the other side of the board is not boxed in: the first round finds it.
    expect(rounds).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(2);
    const [a, b] = r.vias;
    const pitch = Math.hypot(a.x - b.x, a.y - b.y);
    expect(pitch).toBeGreaterThanOrEqual(p.board.rules.viaDrill + p.board.rules.minHoleGap);
    expect(pitch).toBeLessThan(1);
    const links = r.tracks.filter((t) => t.width === a.dia && Math.hypot(t.x2 - t.x1, t.y2 - t.y1) === pitch);
    expect(links.map((t) => t.layer).sort()).toEqual(['B.Cu', 'F.Cu']);
    const after = apply(p, r);
    expect(errors(after)).toEqual([]);
    expect(runDrc(after).filter((v) => v.code === 'loose-via' || v.code === 'loose-track')).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
  });

  it('a track of ordinary width keeps its one via', () => {
    const r = autoroute(through(0.25));
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(1);
  });

  it('sets fewer where there is no room for more, and none that would break a rule', () => {
    // A track 2 mm wide on the front ends in a via down to the pour of its net on the back, where two
    // tracks of another net pass close by on either side: beside the via there is room along them only.
    const p = board(20, 12, 2, (put, d) => {
      put('A', 4, 6, 'P', { w: 2, h: 2 });
      put('B', 16, 9.5, 'P', { side: 'bottom' });
      put('O', 3, 1.5, 'OTHER');
      d.board.zones.push({ id: 'z', net: 'P', layer: 'B.Cu', pts: [-1, -1, 21, -1, 21, 13, -1, 13] });
      d.board.tracks.push(wall('up', 'B.Cu', 7, 5.05, 13, 5.05, 'OTHER'), wall('down', 'B.Cu', 7, 6.95, 13, 6.95, 'OTHER'));
    });
    const one: AutorouteResult = { tracks: [{ id: 'w', net: 'P', layer: 'F.Cu', width: 2, x1: 4, y1: 6, x2: 10, y2: 6 }], vias: [{ id: 'v', net: 'P', x: 10, y: 6, dia: 0.6, drill: 0.3 }], routed: 1, failed: [], timedOut: false };
    expect(errors(apply(p, one))).toEqual([]);
    const more = moreVias(p, one);
    expect(more.vias.map((v) => [v.x, v.y])).toEqual([[10, 6], [9.38, 6], [10.62, 6]]);
    // Each new via hangs on the first by a piece as wide as itself, on the layer the track is on.
    expect(more.tracks.slice(1).map((t) => [t.layer, t.width, t.x1, t.y1, t.x2, t.y2])).toEqual([['F.Cu', 0.6, 10, 6, 9.38, 6], ['F.Cu', 0.6, 10, 6, 10.62, 6]]);
    const after = apply(p, more);
    expect(errors(after)).toEqual([]);
    expect(runDrc(after).filter((v) => v.code === 'loose-via')).toEqual([]);
    // Without the tracks in the way all four that the width asks for are set.
    const free = produce(p, (d) => { d.board.tracks = []; });
    expect(moreVias(free, one).vias).toHaveLength(4);
    // A via that joins nothing on a second layer is left alone, and so is a thin track's: the same object comes back.
    const noPour = produce(free, (d) => { d.board.zones = []; });
    expect(moreVias(noPour, one)).toBe(one);
    const thin: AutorouteResult = { ...one, tracks: one.tracks.map((t) => ({ ...t, width: 0.25 })) };
    expect(moreVias(p, thin)).toBe(thin);
    // Nor a via where the wide track goes on as a thin one: no more comes through than the thin one brings.
    const necked: AutorouteResult = { ...one, tracks: [...one.tracks, { id: 'n', net: 'P', layer: 'B.Cu', width: 0.25, x1: 10, y1: 6, x2: 10, y2: 9 }] };
    expect(moreVias(noPour, necked)).toBe(necked);
  });
});
