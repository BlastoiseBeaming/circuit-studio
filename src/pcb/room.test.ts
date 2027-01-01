// Room for copper that is not there yet: where a via fits on every layer at once, and whether a track
// can get away from a pad at all. Boards made up for each thing that can be in the way.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track, Via } from '../core/types';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { inTheWay } from './handRoute';
import { viaPrim } from '../core/shapes';
import { boxedIn, viaRoomIn, viaSites, wayOut, whyOpen } from './room';

const row = (w: number, h: number): FootprintDef => ({ id: `ROW_${w}x${h}`, name: `ROW_${w}x${h}`, graphics: [], smd: true, pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w, h }] });
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };
const HOLE: FootprintDef = { id: 'HOLE', name: 'HOLE', graphics: [], smd: false, pads: [{ number: '', type: 'npth', shape: 'circle', x: 0, y: 0, w: 1, h: 1, drill: 1 }] };
type Put = (ref: string, x: number, y: number, net: string, o?: { w?: number; h?: number; side?: 'top' | 'bottom'; fp?: string }) => void;
/** A board of 30 x 20 mm: clearance 0.2, tracks 0.2, vias 0.6 with a 0.3 hole, 0.3 from the edge. */
const board = (layers: 2 | 4, build: (put: Put, d: Project) => void): Project =>
  produce(newProject('t'), (d) => {
    d.board.outline = rectOutline(0, 0, 30, 20, 0);
    d.board.copperLayers = layers;
    Object.assign(d.board.rules, { clearance: 0.2, trackWidth: 0.2, minTrackWidth: 0.15, viaDia: 0.6, viaDrill: 0.3, edgeClearance: 0.3, minHoleGap: 0.25 });
    d.footprints.PIN = PIN;
    d.footprints.HOLE = HOLE;
    build((ref, x, y, net, o = {}) => {
      const fp = row(o.w ?? 1, o.h ?? 1);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: o.fp ?? fp.id, x, y, rot: 0, side: o.side ?? 'top', padNets: o.fp === 'HOLE' ? {} : { 1: net } });
    }, d);
  });
const track = (d: Project, id: string, net: string, layer: Track['layer'], x1: number, y1: number, x2: number, y2: number, width = 0.2): void => { d.board.tracks.push({ id, net, layer, width, x1, y1, x2, y2 }); };
const SIZE = { dia: 0.6, drill: 0.3 };
const sitesOf = (p: Project, net: string, x: number, y: number, reach = 1.5) => viaSites(p, copperItems(p), net, x, y, reach, SIZE);
/** Whether a via put there passes the rule check and the test of hand routing: what the finder promises. */
const placeable = (p: Project, net: string, x: number, y: number): boolean => {
  const via: Via = { id: 'probe', net, x, y, ...SIZE };
  if (inTheWay(copperItems(p), net, [{ prim: viaPrim(via), layers: 'all' }], p.board.rules.clearance)) return false;
  const next = produce(p, (d) => { d.board.vias.push(via); });
  return !runDrc(next).some((v) => v.severity === 'error' && v.code !== 'unrouted' && v.ids?.includes('probe'));
};

describe('where a via fits', () => {
  it('is the very point asked about where nothing is near, with all the room there is to spare', () => {
    const p = board(2, (put) => put('A', 5, 10, 'N'));
    const { sites, nearest } = sitesOf(p, 'N', 15, 10);
    expect(nearest).toBeNull();
    expect(sites[0]).toMatchObject({ x: 15, y: 10, far: 0 });
    expect(sites[0].inPad).toBeUndefined();
    // The places listed are different places, the nearest first.
    expect(sites.length).toBeGreaterThan(3);
    for (let i = 1; i < sites.length; i++) {
      expect(sites[i].far).toBeGreaterThanOrEqual(sites[i - 1].far);
      for (let k = 0; k < i; k++) expect(Math.hypot(sites[i].x - sites[k].x, sites[i].y - sites[k].y)).toBeGreaterThanOrEqual(0.25);
    }
  });

  it('keeps clear of copper of other nets on every layer, and says what a via is short of where none fits', () => {
    // A track of another net on the back, right under the point: nothing of it shows on the front.
    const p = board(2, (put, d) => {
      put('A', 5, 10, 'N');
      track(d, 'under', 'X', 'B.Cu', 10, 10, 20, 10);
    });
    // Half the via, the clearance and half the track: 0.3 + 0.2 + 0.1 mm off the middle of the track.
    const { sites } = sitesOf(p, 'N', 15, 10);
    expect(sites.length).toBeGreaterThan(0);
    for (const s of sites) {
      expect(Math.abs(s.y - 10)).toBeGreaterThanOrEqual(0.6 - 1e-3);
      expect(placeable(p, 'N', s.x, s.y), `(${s.x}, ${s.y})`).toBe(true);
    }
    expect(Math.abs(sites[0].y - 10)).toBeCloseTo(0.6, 2);
    expect(sites[0].spare).toBeLessThan(0.01);
    // Where a via fits, nothing is said of where one nearly does.
    expect(sitesOf(p, 'N', 15, 10).nearest).toBeNull();
    // The track's own net may go there.
    expect(sitesOf(p, 'X', 15, 10).sites[0]).toMatchObject({ x: 15, y: 10 });
    // Within 0.4 mm of the point there is no place: the nearest to one is named with what it lacks and what is in the way.
    const none = sitesOf(p, 'N', 15, 10, 0.4);
    expect(none.sites).toEqual([]);
    expect(none.nearest!.by).toMatchObject({ what: 'a track of X', layer: 'B.Cu', id: 'under' });
    expect(none.nearest!.short).toBeCloseTo(0.2, 2);
    expect(Math.abs(none.nearest!.y - 10)).toBeCloseTo(0.4, 2);
    // What is in the way is given where it is nearest, not at the middle of a long track.
    expect(none.nearest!.by.x).toBeCloseTo(none.nearest!.x, 6);
    expect(none.nearest!.by.y).toBe(10);
  });

  it('finds a place that has a hundredth of a millimetre to spare between two layers', () => {
    // A track on the front above and one on the back below, 1.01 mm of room between their copper: a via of 0.6
    // with 0.2 clear of each needs 1.00. Its middle has to lie between y = 9.92 and 9.93, where no point of a
    // 0.05 mm grid round y = 10 lies.
    const p = board(2, (put, d) => {
      put('A', 5, 10, 'N');
      track(d, 'above', 'X', 'F.Cu', 10, 9.32, 20, 9.32);
      track(d, 'below', 'Y', 'B.Cu', 10, 10.53, 20, 10.53);
    });
    const { sites } = sitesOf(p, 'N', 15, 10, 0.5);
    expect(sites.length).toBeGreaterThan(0);
    for (const s of sites) {
      expect(s.y).toBeGreaterThanOrEqual(9.92 - 1e-3);
      expect(s.y).toBeLessThanOrEqual(9.93 + 1e-3);
      expect(s.spare).toBeLessThan(0.011);
      expect(placeable(p, 'N', s.x, s.y), `(${s.x}, ${s.y})`).toBe(true);
    }
    // A hair closer together, and there is none.
    const tight = produce(p, (d) => { d.board.tracks.find((t) => t.id === 'below')!.y1 = d.board.tracks.find((t) => t.id === 'below')!.y2 = 10.51; });
    const none = sitesOf(tight, 'N', 15, 10, 0.5);
    expect(none.sites).toEqual([]);
    expect(none.nearest!.short).toBeLessThan(0.011);
  });

  it('keeps the room a drill needs from every other hole, of its own net too, and copper off an unplated hole', () => {
    const p = board(2, (put, d) => {
      put('A', 5, 10, 'N');
      d.board.vias.push({ id: 'mine', net: 'N', x: 15, y: 10, ...SIZE });
      put('H', 15, 14, '', { fp: 'HOLE' });
    });
    // Another hole of 0.3 keeps 0.25 from the hole that is there: 0.55 mm from middle to middle.
    const { sites } = sitesOf(p, 'N', 15, 10);
    expect(Math.hypot(sites[0].x - 15, sites[0].y - 10)).toBeGreaterThanOrEqual(0.55 - 1e-3);
    expect(Math.hypot(sites[0].x - 15, sites[0].y - 10)).toBeLessThan(0.6);
    expect(placeable(p, 'N', sites[0].x, sites[0].y)).toBe(true);
    const none = sitesOf(p, 'N', 15, 10, 0.3);
    expect(none.nearest!.by).toMatchObject({ what: 'a via (N)', id: 'mine' });
    // An unplated hole of 1 mm: the via's copper keeps the edge clearance from it, 0.5 + 0.3 + 0.3.
    const byHole = sitesOf(p, 'N', 15, 14);
    expect(Math.hypot(byHole.sites[0].x - 15, byHole.sites[0].y - 14)).toBeGreaterThanOrEqual(1.1 - 1e-3);
    expect(placeable(p, 'N', byHole.sites[0].x, byHole.sites[0].y)).toBe(true);
    expect(sitesOf(p, 'N', 15, 14, 0.5).nearest!.by.what).toBe('a hole of H');
  });

  it('stays on the board, off its edge, and out of copper-free areas', () => {
    const p = board(2, (put, d) => {
      put('A', 5, 10, 'N');
      d.board.zones.push({ id: 'bare', net: '', layer: 'F.Cu', keepout: true, pts: [20, 8, 24, 8, 24, 12, 20, 12] });
    });
    // 0.3 of via and 0.3 of clearance from the edge at y = 0.
    const edge = sitesOf(p, 'N', 15, 0.2);
    expect(edge.sites[0].y).toBeGreaterThanOrEqual(0.6 - 1e-3);
    expect(edge.sites[0].y).toBeLessThan(0.66);
    expect(placeable(p, 'N', edge.sites[0].x, edge.sites[0].y)).toBe(true);
    expect(sitesOf(p, 'N', 15, 0.1, 0.3)).toMatchObject({ sites: [], nearest: { by: { what: 'the edge of the board' } } });
    // Off the board there is nothing.
    expect(sitesOf(p, 'N', 15, -3, 1).sites).toEqual([]);
    // In the copper-free area none, beside it the via's own half width away.
    const inBare = sitesOf(p, 'N', 22, 10, 1);
    expect(inBare).toMatchObject({ sites: [], nearest: { by: { what: 'a copper-free area', id: 'bare' } } });
    const beside = sitesOf(p, 'N', 20.1, 10, 1);
    expect(beside.sites[0].x).toBeLessThanOrEqual(19.7 + 1e-3);
    expect(placeable(p, 'N', beside.sites[0].x, beside.sites[0].y)).toBe(true);
  });

  it('says where the hole would be in a solder pad of the net, which is allowed and warned of', () => {
    const p = board(2, (put) => {
      put('A', 15, 10, 'N');
      put('B', 15, 14, 'N', { w: 3, h: 3 });
    });
    const { sites } = sitesOf(p, 'N', 15, 10);
    // Clear of the pad first, the nearest first: the hole clear of the pad, or no deeper in it than the rule check
    // lets pass, which is 0.6 mm from the middle of a pad of 1 mm for a hole of 0.3.
    expect(sites[0].inPad).toBeUndefined();
    expect(Math.max(Math.abs(sites[0].x - 15), Math.abs(sites[0].y - 10))).toBeGreaterThanOrEqual(0.6 - 1e-3);
    expect(sites[0].far).toBeLessThan(0.66);
    // Then the nearest one or two in it, the last resort.
    const inPad = sites.filter((s) => s.inPad);
    expect(inPad.length).toBeGreaterThan(0);
    expect(inPad.length).toBeLessThanOrEqual(2);
    expect(inPad[0]).toMatchObject({ x: 15, y: 10, inPad: 'A.1' });
    expect(sites.slice(-inPad.length)).toEqual(inPad);
    const warned = (x: number, y: number): boolean => runDrc(produce(p, (d) => { d.board.vias.push({ id: 'probe', net: 'N', x, y, ...SIZE }); })).some((v) => v.code === 'via-in-pad');
    for (const s of sites) expect(warned(s.x, s.y), `(${s.x}, ${s.y})`).toBe(!!s.inPad);
    // A large pad, there for heat, is where vias belong: nothing is remarked.
    expect(sitesOf(p, 'N', 15, 14).sites[0]).toEqual({ x: 15, y: 14, far: 0, spare: expect.any(Number) });
  });

  it('answers point by point for whoever has a place in mind', () => {
    const p = board(2, (put, d) => {
      put('A', 5, 10, 'N');
      track(d, 'under', 'X', 'B.Cu', 10, 10, 20, 10);
    });
    const fit = viaRoomIn(p, copperItems(p), 'N', { x1: 14, y1: 9, x2: 16, y2: 11 }, SIZE);
    expect(fit(15, 10.6).slack).toBeCloseTo(0, 3);
    expect(fit(15, 10.6).slack).toBeGreaterThanOrEqual(0);
    expect(fit(15, 10.5).slack).toBeCloseTo(-0.1, 2);
    expect(fit(15, 10.5).by).toMatchObject({ what: 'a track of X', layer: 'B.Cu', x: 15, y: 10 });
    expect(fit(15, 11).slack).toBeCloseTo(0.4, 2);
  });
});

/** A pad of N in the middle with a ring of another net's track round it on the front, 1 mm off. */
const ringed = (layers: 2 | 4, more: (d: Project) => void = () => {}): Project =>
  board(layers, (put, d) => {
    put('P', 15, 10, 'N', { w: 0.6, h: 0.6 });
    put('Q', 25, 10, 'N');
    track(d, 'r1', 'X', 'F.Cu', 14, 9, 16, 9);
    track(d, 'r2', 'X', 'F.Cu', 16, 9, 16, 11);
    track(d, 'r3', 'X', 'F.Cu', 16, 11, 14, 11);
    track(d, 'r4', 'X', 'F.Cu', 14, 11, 14, 9);
    more(d);
  });
const out = (p: Project, label = 'P.1', opts: { usePlanes?: boolean } = {}) => {
  const items = copperItems(p), pad = items.find((i) => i.label === label)!;
  return wayOut(p, items, { net: pad.net, x: pad.x, y: pad.y }, opts)!;
};

describe('whether a track gets away from a pad', () => {
  it('does where a via fits inside what rings it in on its own layer', () => {
    const free = out(ringed(2));
    expect(free).toMatchObject({ boxed: false, via: true });
    expect(free.layers).toEqual(['F.Cu', 'B.Cu']);
  });

  it('does not where the other layer is shut under it too, and says what shuts it in', () => {
    // A wide track of a third net on the back under the whole ring: no via fits anywhere inside.
    const p = ringed(2, (d) => track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3));
    const shut = out(p);
    expect(shut).toMatchObject({ boxed: true, via: false, layers: ['F.Cu'], width: 0.2 });
    // From the middle to the inside of the ring, less the clearance and half a track either way: 1 - 0.1 - 0.2 - 0.1
    // along the axes, and as far again times the root of two into a corner.
    expect(shut.reach).toBeGreaterThan(0.6);
    expect(shut.reach).toBeLessThan(0.6 * Math.SQRT2 + 0.06);
    expect(shut.walls.map((o) => o.id).sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(shut.walls[0]).toMatchObject({ what: 'a track of X', layer: 'F.Cu' });
    expect(shut.noVia).toEqual([expect.objectContaining({ what: 'a track of Y', layer: 'B.Cu', id: 'lid' })]);
    const text = boxedIn('P.1', shut);
    expect(text).toMatch(/^P\.1 is boxed in: a 0\.2 mm track gets no further than 0\.\d5 mm from it on F\.Cu\. No via fits anywhere it gets to: a track of Y on B\.Cu \(lid\) is too near for one\. In its way: a track of X on F\.Cu \(r\d\), .* and a track of X on F\.Cu \(r\d\)\. Move or narrow what is named \(remove_copper, move_copper, change_copper\), then route it again\.$/);
    // The open connection says it of the end that is shut in, and nothing of the other.
    const open = analyzeConnectivity(p).ratsnest;
    expect(open).toHaveLength(1);
    expect(whyOpen(p, copperItems(p), open[0])).toEqual([text]);
    // Whichever end of the connection it is: the same board with its parts in the other order.
    const turned = produce(p, (d) => { d.board.components.reverse(); });
    const other = analyzeConnectivity(turned).ratsnest;
    expect([other[0].from, other[0].to]).toEqual([open[0].to, open[0].from]);
    expect(whyOpen(turned, copperItems(turned), other[0])).toEqual([text]);
  });

  it('gets to the other side through a hole of its own that is there, where no new via fits', () => {
    // A via of the net stands in the pad. On the back two wide tracks leave a slot that it sits in, with room for
    // a track along the slot; no second via fits inside the ring, for the hole that is there.
    const p = ringed(2, (d) => {
      d.board.vias.push({ id: 'own', net: 'N', x: 15, y: 10, ...SIZE });
      track(d, 'lidA', 'Y', 'B.Cu', 11, 8.5, 19, 8.5, 2);
      track(d, 'lidB', 'Y', 'B.Cu', 11, 11.5, 19, 11.5, 2);
    });
    expect(runDrc(p).filter((v) => v.severity === 'error' && v.code !== 'unrouted')).toEqual([]);
    expect(sitesOf(p, 'N', 15, 10, 0.45).sites).toEqual([]);
    expect(out(p)).toMatchObject({ boxed: false, via: false });
    expect(out(p).layers).toEqual(['F.Cu', 'B.Cu']);
    // With the slot on the back shut as well, the hole leads nowhere.
    const shut = produce(p, (d) => { track(d, 'plug1', 'Y', 'B.Cu', 13.6, 9.6, 13.6, 10.4, 0.6); track(d, 'plug2', 'Y', 'B.Cu', 16.4, 9.6, 16.4, 10.4, 0.6); });
    expect(out(shut)).toMatchObject({ boxed: true });
    expect(out(shut).layers).toEqual(['F.Cu', 'B.Cu']);
  });

  it('does once the ring has a gap a track fits through, and not through one that is too narrow', () => {
    // 0.2 of track and 0.2 clear of each end: the gap has to be 0.6 between the copper, 0.8 between the ends of the pieces.
    const gap = (w: number): Project => ringed(2, (d) => {
      track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3);
      d.board.tracks.find((t) => t.id === 'r2')!.y1 = 9 + w;
      d.board.tracks = d.board.tracks.filter((t) => t.id !== 'r1');
      track(d, 'r1', 'X', 'F.Cu', 14, 9, 16, 9);
    });
    expect(out(gap(0.9)).boxed).toBe(false);
    expect(out(gap(0.7)).boxed).toBe(true);
  });

  it('counts other copper of its net within reach as a way out, and a pour of its net too', () => {
    const shut = ringed(2, (d) => track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3));
    expect(out(shut).boxed).toBe(true);
    // A track of the net that comes in under the ring on no layer a wall is on... here: a loose piece inside the ring.
    const piece = produce(shut, (d) => track(d, 'own', 'N', 'F.Cu', 15.5, 10.55, 15.6, 10.6, 0.2));
    expect(out(piece)).toMatchObject({ boxed: false });
    // What hangs on the pad already is where it starts from, not a way out: a stub of its own inside the ring.
    const stub = produce(shut, (d) => track(d, 'stub', 'N', 'F.Cu', 15, 10, 15.5, 10, 0.2));
    expect(out(stub).boxed).toBe(true);
    // A pour of the net with copper inside the ring (fed by a via of the net that stands there).
    const poured = produce(ringed(4, (d) => track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3)), (d) => {
      d.board.zones.push({ id: 'z', net: 'N', layer: 'In2.Cu', pts: [13, 8, 17, 8, 17, 12, 13, 12] });
    });
    // No via fits (the lid on the back), so the pour inside the board is out of reach and the pad stays boxed in.
    expect(out(poured).boxed).toBe(true);
  });

  it('goes as far as there is room, and is stopped by a copper-free area as by copper', () => {
    // The ring has a gap of 0.7 mm that a track fits through, and beyond it more ring: a pocket. Nothing leads out of it.
    const pocket = (more: (d: Project) => void = () => {}) => ringed(2, (d) => {
      track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18.5, 10, 4);
      d.board.tracks.find((t) => t.id === 'r2')!.y1 = 9.9;
      track(d, 'p1', 'X', 'F.Cu', 16, 9, 17.2, 9);
      track(d, 'p2', 'X', 'F.Cu', 17.2, 9, 17.2, 11);
      track(d, 'p3', 'X', 'F.Cu', 17.2, 11, 16, 11);
      more(d);
    });
    const shut = out(pocket());
    expect(shut.boxed).toBe(true);
    // Through the gap and to the far side of the pocket: 17.2 less half a track, the clearance and half the wall.
    expect(shut.reach).toBeGreaterThan(1.7);
    expect(shut.reach).toBeLessThan(2);
    expect(shut.walls.some((o) => o.id?.startsWith('p'))).toBe(true);
    // A copper-free area across the gap closes the pocket off: the pad gets no further than the ring.
    const barred = pocket((d) => { d.board.zones.push({ id: 'bare', net: '', layer: 'F.Cu', keepout: true, pts: [15.8, 9.2, 16.2, 9.2, 16.2, 10.8, 15.8, 10.8] }); });
    const inside = out(barred);
    expect(inside.boxed).toBe(true);
    expect(inside.reach).toBeLessThan(1);
  });

  it('takes a plane of another net for a layer without tracks, unless told that it may be used', () => {
    // Four layers, the back shut by the lid. A via fits nowhere, so the inner layers do not matter...
    const lidded = ringed(4, (d) => track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3));
    expect(out(lidded).boxed).toBe(true);
    // ...without the lid a via fits, and a track gets away on the back and inside.
    expect(out(ringed(4)).boxed).toBe(false);
    // Rings on the back and on In2 as on the front, and In1 a plane of another net: the via leads nowhere.
    const planed = ringed(4, (d) => {
      for (const layer of ['B.Cu', 'In2.Cu'] as const) {
        track(d, `${layer}1`, 'X', layer, 13, 8, 17, 8);
        track(d, `${layer}2`, 'X', layer, 17, 8, 17, 12);
        track(d, `${layer}3`, 'X', layer, 17, 12, 13, 12);
        track(d, `${layer}4`, 'X', layer, 13, 12, 13, 8);
      }
      d.board.zones.push({ id: 'gnd', net: 'GND', layer: 'In1.Cu', pts: [-1, -1, 31, -1, 31, 21, -1, 21] });
    });
    const shut = out(planed);
    expect(shut).toMatchObject({ boxed: true, via: true });
    expect(shut.layers).toEqual(['F.Cu', 'In2.Cu', 'B.Cu']);
    expect(shut.walls.some((o) => o.what === 'the GND plane, which takes no tracks' && o.layer === 'In1.Cu')).toBe(true);
    expect(boxedIn('P.1', shut)).toMatch(/A via fits there, and no track gets away from it on any layer\./);
    // Allowed onto the plane, it is away.
    expect(out(planed, 'P.1', { usePlanes: true }).boxed).toBe(false);
    // The plane's own net may go on it as it likes.
    const ground = produce(planed, (d) => { d.board.components.find((c) => c.ref === 'P')!.padNets = { 1: 'GND' }; d.board.components.find((c) => c.ref === 'Q')!.padNets = { 1: 'GND' }; });
    expect(out(ground).boxed).toBe(false);
  });

  it('is shut in by the edge of the board and by a copper-free area as by copper', () => {
    // A pad 0.5 mm from the edge with a track of another net round its other three sides, and the back shut.
    const p = board(2, (put, d) => {
      put('P', 15, 0.8, 'N', { w: 0.4, h: 0.4 });
      put('Q', 25, 10, 'N');
      track(d, 'a', 'X', 'F.Cu', 14, 0.75, 14, 1.8);
      track(d, 'b', 'X', 'F.Cu', 14, 1.8, 16, 1.8);
      track(d, 'c', 'X', 'F.Cu', 16, 1.8, 16, 0.75);
      track(d, 'lid', 'Y', 'B.Cu', 12, 1, 18, 1, 2.2);
    });
    // Between the ends of the track and the edge there are 0.65 mm: a track of 0.2 keeps 0.2 from the one and
    // 0.3 from the other, and needs 0.7.
    const shut = out(p);
    expect(shut.boxed).toBe(true);
    expect(shut.walls.map((o) => o.what)).toContain('the edge of the board');
    // With the ends a tenth further from the edge it gets through.
    const wider = produce(p, (d) => { for (const t of d.board.tracks) if (t.id === 'a') t.y1 = 0.85; else if (t.id === 'c') t.y2 = 0.85; });
    expect(out(wider).boxed).toBe(false);
    // A through-hole pin has copper on both sides: shut in on the front, it gets away on the back.
    const pin = board(2, (put, d) => {
      d.board.components.push({ id: 'c-P', ref: 'P', value: '', footprintId: 'PIN', x: 15, y: 10, rot: 0, side: 'top', padNets: { 1: 'N' } });
      put('Q', 25, 10, 'N');
      track(d, 'r1', 'X', 'F.Cu', 13, 8, 17, 8);
      track(d, 'r2', 'X', 'F.Cu', 17, 8, 17, 12);
      track(d, 'r3', 'X', 'F.Cu', 17, 12, 13, 12);
      track(d, 'r4', 'X', 'F.Cu', 13, 12, 13, 8);
    });
    expect(out(pin)).toMatchObject({ boxed: false });
    // What is not there cannot be asked about.
    expect(wayOut(pin, copperItems(pin), { net: 'N', x: 1, y: 1 })).toBeNull();
  });

  it('names an end that is no pad by what it is and where', () => {
    // A stub hangs on the pad inside the ring, towards the pad it is to be joined to: the open connection starts
    // from the stub, which is as shut in as the pad.
    const p = ringed(2, (d) => {
      track(d, 'lid', 'Y', 'B.Cu', 12, 10, 18, 10, 3);
      track(d, 'own', 'N', 'F.Cu', 15, 10, 15.5, 10, 0.2);
    });
    const open = analyzeConnectivity(p).ratsnest;
    expect(open).toHaveLength(1);
    expect([open[0].from, open[0].to]).toContain('track on F.Cu');
    const why = whyOpen(p, copperItems(p), open[0]);
    expect(why).toHaveLength(1);
    expect(why[0]).toMatch(/^The track on F\.Cu of N at \(15\.25, 10\) is boxed in: /);
  });
});
