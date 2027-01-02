// What the router does for a pin that its own copper shut in: the copper is taken out, the pin is laid
// at once and the copper after it; whatever is laid a second time starts from its other end; and what
// runs off the grid keeps off the holes and edges of the board.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track } from '../core/types';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { autoroute, type AutorouteResult } from './autoroute';

/** A footprint of surface-mount pads in a row along x, each of a given size, `pitch` apart. */
const row = (w: number, h: number, n = 1, pitch = 0): FootprintDef => ({
  id: `ROW_${w}x${h}_${n}_${pitch}`, name: `ROW_${w}x${h}_${n}_${pitch}`, graphics: [], smd: true,
  pads: Array.from({ length: n }, (_, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: (i - (n - 1) / 2) * pitch, y: 0, w, h })),
});
interface Opts { w?: number; h?: number; pitch?: number; rot?: number; side?: 'top' | 'bottom' }
/** Puts a part down: one net for a part of one pad, a list for one of several. */
type Put = (ref: string, x: number, y: number, nets: string | string[], opts?: Opts) => void;
const board = (w: number, h: number, layers: 2 | 4, build: (put: Put, d: Project) => void): Project =>
  produce(newProject('t'), (d) => {
    d.board.outline = rectOutline(0, 0, w, h, 0);
    d.board.copperLayers = layers;
    const put: Put = (ref, x, y, nets, o = {}) => {
      const list = typeof nets === 'string' ? [nets] : nets;
      const fp = row(o.w ?? 1, o.h ?? 1, list.length, o.pitch ?? 0);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y, rot: o.rot ?? 0, side: o.side ?? 'top', padNets: Object.fromEntries(list.map((n, i) => [`${i + 1}`, n])) });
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
const said = (p: Project, code: string): string[] => runDrc(p).filter((v) => v.code === code).map((v) => v.message);
/** Routes, and keeps what the router said while it did. */
const traced = (p: Project, opts: Parameters<typeof autoroute>[1] = {}): { r: AutorouteResult; lines: string[] } => {
  const lines: string[] = [];
  return { r: autoroute(p, { ...opts, trace: (l) => lines.push(l) }), lines };
};
/** A wall on both layers along x = 10 with one gap on the front at y = 6, wide enough for one thin track. */
const gate = (d: Project): void => {
  d.board.tracks.push(wall('f1', 'F.Cu', 10, 0.5, 10, 5.475), wall('f2', 'F.Cu', 10, 6.525, 10, 11.5), wall('b', 'B.Cu', 10, 0.5, 10, 11.5));
};

describe('copper that was taken out for a pin it shut in', () => {
  it('comes back after the pin is laid, though it be the copper of a known current, which goes before every signal', () => {
    // A connector and a fuse with 5 A between them stand right beside the wall, one above the gap and one
    // below, and the signal has to come through the gap. The supply is laid first and runs straight past it.
    const p = board(20, 12, 2, (put, d) => {
      put('J1', 11.4, 2.5, 'VBUS', { w: 2, h: 2 });
      put('F1', 11.4, 9.5, 'VBUS', { w: 2, h: 2 });
      put('A', 4, 6, 'S');
      put('B', 16, 6, 'S');
      put('W', 2, 1.5, 'WALL');
      d.board.rules.netCurrents = { VBUS: 5 };
      gate(d);
    });
    const { r, lines } = traced(p);
    // Once: the supply is taken out, the signal goes through the gap, and the supply finds its way round it.
    // (It used to be back in its place before the signal was tried again, six times, and the signal stayed open.)
    expect(lines.slice(0, 5).map((l) => l.replace(/ with .*/, ''))).toEqual([
      'VBUS J1.1 > F1.1: routed',
      'S A.1 > B.1: boxed in, ripping up VBUS',
      'S A.1 > B.1: routed',
      'VBUS F1.1 > J1.1: routed',
      'round 1: 0 open',
    ]);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(r.tracks.filter((t) => t.net === 'VBUS').every((t) => t.width === 1.85)).toBe(true);
  });

  it('comes back after the pin is laid, though the pin be on a net with a pour, which goes after every signal', () => {
    // The same gate. The pads that have to be joined through it are on ground, which has a pour over the west
    // of the front and so takes its turn last; the signal that runs past the gap is laid long before. Two
    // ground pads lie in the pour, which joins them: they are one thing to start from, not two to be joined.
    const p = board(20, 12, 2, (put, d) => {
      put('A1', 9, 3, 'A', { w: 0.5, h: 0.5 });
      put('A2', 9, 9, 'A', { w: 0.5, h: 0.5 });
      put('B1', 7.5, 6.5, 'GND', { w: 0.5, h: 0.5 });
      put('B3', 7.5, 5, 'GND', { w: 0.5, h: 0.5 });
      put('B2', 16, 6, 'GND', { w: 0.5, h: 0.5 });
      put('W', 18, 1.5, 'WALL');
      gate(d);
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'F.Cu', pts: [0.5, 0.5, 8, 0.5, 8, 11.5, 0.5, 11.5] });
    });
    expect(analyzeConnectivity(p).ratsnest.map((q) => `${q.net} ${q.from} > ${q.to}`)).toEqual(['A A1.1 > A2.1', 'GND B1.1 > B2.1']);
    const { r, lines } = traced(p);
    expect(lines.slice(0, 4).map((l) => l.replace(/ with .*/, ''))).toEqual([
      'A A1.1 > A2.1: routed',
      'GND B1.1 > B2.1: boxed in, ripping up A',
      'GND B1.1 > B2.1: routed',
      'A A2.1 > A1.1: routed',
    ]);
    // Once is enough: what was laid for ground went through the gap, not to the other pad in the pour.
    expect(lines.filter((l) => l.includes('boxed in'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.tracks.some((t) => t.net === 'GND' && Math.min(t.x1, t.x2) < 10 && Math.max(t.x1, t.x2) > 10)).toBe(true);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
  });
});

describe('a connection that cannot be laid though routes were taken out for it', () => {
  it('is tried once and left, and what was taken out comes back all the same', () => {
    // The gate again. The pad beyond it stands so near an unplated hole that any track onto it would be too
    // near: the way through is found once the signal past the gap is out, and what is laid along it is dropped.
    const near: FootprintDef = {
      id: 'NEAR', name: 'NEAR', graphics: [], smd: true,
      pads: [
        { number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 0.5, h: 0.5 },
        { number: 'H', type: 'npth', shape: 'circle', x: 0.675, y: 0, w: 0.65, h: 0.65, drill: 0.65 },
      ],
    };
    const p = produce(board(20, 12, 2, (put, d) => {
      put('A1', 9, 3, 'A', { w: 0.5, h: 0.5 });
      put('A2', 9, 9, 'A', { w: 0.5, h: 0.5 });
      put('T', 4, 6, 'S', { w: 0.5, h: 0.5 });
      put('W', 18, 1.5, 'WALL');
      gate(d);
    }), (d) => {
      d.footprints.NEAR = near;
      d.board.components.push({ id: 'c-J1', ref: 'J1', value: '', footprintId: 'NEAR', x: 16, y: 6, rot: 0, side: 'top', padNets: { 1: 'S' } });
    });
    const { r, lines } = traced(p);
    const first = lines.slice(0, lines.findIndex((l) => l.startsWith('round')) + 1).map((l) => l.replace(/( with |, the track ).*/, ''));
    expect(first).toEqual(['A A1.1 > A2.1: routed', 'S T.1 > J1.1: boxed in, ripping up A', 'S T.1 > J1.1: dropped', 'A A2.1 > A1.1: routed', 'round 1: 1 open']);
    expect(r.failed.map((f) => f.net)).toEqual(['S']);
    expect(r.tracks.every((t) => t.net === 'A')).toBe(true);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest.map((q) => q.net)).toEqual(['S']);
  });
});

describe('a way that only the corners of the grid close', () => {
  /**
   * Two supplies of 2 A run side by side at 45 degrees, 1.4 mm apart, and a signal has both its pads between
   * them. There is room for its track, but on the grid every step of it is one across a corner, between two
   * cells that a supply closes, and such a step is not taken. The way through what the router laid itself is
   * then one on which no cell is closed: the supplies used to be blamed for nothing, and the signal left open.
   * `crossed`: a third net crosses below them on the other side of the board, where it is in nobody's way.
   */
  const between = (side: 'top' | 'bottom', crossed: boolean): Project =>
    board(20, 12, 2, (put, d) => {
      const other = side === 'top' ? 'bottom' : 'top';
      put('J1', 8.5, 3.5, 'A', { side });
      put('F1', 13.5, 8.5, 'A', { side });
      put('J2', 6.5, 3.5, 'B', { side });
      put('F2', 11.5, 8.5, 'B', { side });
      put('S1', 9, 5, 'S', { w: 0.3, h: 0.3, side });
      put('S2', 11, 7, 'S', { w: 0.3, h: 0.3, side });
      if (crossed) put('C1', 9.5, 6.5, 'C', { w: 0.5, h: 0.5, side: other });
      if (crossed) put('C2', 10.5, 5.5, 'C', { w: 0.5, h: 0.5, side: other });
      d.board.rules.netCurrents = { A: 2, B: 2 };
    });

  it.each([['top', 'F.Cu', false], ['bottom', 'B.Cu', false], ['top', 'F.Cu', true]] as const)('has what closes them taken out, like copper that lies across it (parts on the %s, on %s, crossed on the other side: %s)', (side, layer, crossed) => {
    const p = between(side, crossed);
    const { r, lines } = traced(p);
    expect(lines.slice(0, crossed ? 8 : 7).map((l) => l.replace(/ with .*/, ''))).toEqual([
      'A J1.1 > F1.1: routed',
      'B J2.1 > F2.1: routed',
      ...(crossed ? ['C C1.1 > C2.1: routed'] : []),
      'S S1.1 > S2.1: boxed in, ripping up B, A',
      'S S1.1 > S2.1: routed',
      'A F1.1 > J1.1: routed',
      'B F2.1 > J2.1: routed',
      'round 1: 0 open',
    ]);
    expect(r.failed).toEqual([]);
    expect(r.vias).toEqual([]);
    expect(r.tracks.every((t) => (t.layer === layer) === (t.net !== 'C'))).toBe(true);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    // The supplies are back where they were: it was the grid that had no way between them, not the board.
    const slanted = (net: string): Track[] => r.tracks.filter((t) => t.net === net && Math.abs(t.x2 - t.x1) > 3 && Math.abs(Math.abs(t.x2 - t.x1) - Math.abs(t.y2 - t.y1)) < 1e-6);
    expect(slanted('A')).toHaveLength(1);
    expect(slanted('B')).toHaveLength(1);
    expect(slanted('A')[0].width).toBe(slanted('B')[0].width);
    expect(slanted('A')[0].width).toBeGreaterThan(0.5);
  });
});

describe('what is laid a second time', () => {
  /** A pin with a hole: it is on every layer. */
  const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };
  /**
   * Ground is poured on the back and a pin feeds the pour. X, a ground pad on the front, lies at the closed end
   * of a corridor of other copper 8 mm long, with copper of another net under it on the back: what reaches it
   * has to come all the way along the corridor. K1 stands just outside the closed end, and four more ground
   * pads stand round about, each in a box of its own on the front, where only a via beside it gets to it.
   */
  const corridor = (stubs = false): Project =>
    produce(board(30, 16, 2, (put, d) => {
      // With stubs: a short piece of track on K1 and one on X, so that the connection is from a track to a track.
      if (stubs) d.board.tracks.push(wall('k', 'F.Cu', 11, 8, 11.3, 8, 'GND'), wall('x', 'F.Cu', 12.8, 8, 12.5, 8, 'GND'));
      put('K1', 11, 8, 'GND', { w: 0.5, h: 0.5 });
      for (const [ref, x, y] of [['K2', 9, 4.5], ['K3', 9, 11.5], ['K4', 14, 4.5], ['K5', 14, 11.5]] as const) {
        put(ref, x, y, 'GND', { w: 0.5, h: 0.5 });
        d.board.tracks.push(wall(`${ref}n`, 'F.Cu', x - 1.5, y - 1.5, x + 1.5, y - 1.5), wall(`${ref}s`, 'F.Cu', x - 1.5, y + 1.5, x + 1.5, y + 1.5), wall(`${ref}w`, 'F.Cu', x - 1.5, y - 1.5, x - 1.5, y + 1.5), wall(`${ref}e`, 'F.Cu', x + 1.5, y - 1.5, x + 1.5, y + 1.5));
      }
      put('X', 12.8, 8, 'GND', { w: 0.5, h: 0.5 });
      put('W', 27, 14, 'WALL');
      d.board.tracks.push(wall('n', 'F.Cu', 12, 7.4, 20, 7.4), wall('s', 'F.Cu', 12, 8.6, 20, 8.6), wall('w', 'F.Cu', 12, 7.4, 12, 8.6), wall('under', 'B.Cu', 12, 8, 20.5, 8, 'WALL', 2.2));
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: [-1, -1, 31, -1, 31, 17, -1, 17] });
    }), (d) => {
      d.footprints.PIN = PIN;
      d.board.components.unshift({ id: 'c-J', ref: 'J', value: '', footprintId: 'PIN', x: 3, y: 3, rot: 0, side: 'top', padNets: { 1: 'GND' } });
    });

  it('starts from its other end where the first time ended somewhere else than it was after: from the pad, not from the pour again', () => {
    const p = corridor();
    // The shortest connection there is to make is the one to X, from K1.
    expect(analyzeConnectivity(p).ratsnest.map((q) => `${q.from} > ${q.to}`)).toContain('K1.1 > X.1');
    const { r, lines } = traced(p);
    // From K1 the nearest ground is the pour, by a via. Tried again from there, the nearest is one of the boxed
    // pads, by another via, and so on: five times, and X was left open round after round. From X there is
    // only one thing to do.
    expect(lines.slice(0, 2).map((l) => l.replace(/ with .*/, ''))).toEqual(['GND K1.1 > X.1: routed', 'GND X.1 > K1.1: routed']);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    // One via for each pad, and X's at the far end of the corridor, with a track all the way along it.
    expect(r.vias).toHaveLength(6);
    expect(r.vias.filter((v) => v.x > 19)).toHaveLength(1);
    expect(r.tracks.some((t) => t.y1 === 8 && t.y2 === 8 && Math.abs(t.x2 - t.x1) > 7)).toBe(true);
  });

  it('starts from the other end by where that is, not by what it is called', () => {
    // Both ends are pieces of track here, and are called the same.
    const p = corridor(true);
    expect(analyzeConnectivity(p).ratsnest.map((q) => `${q.from} > ${q.to}`)).toContain('track on F.Cu > track on F.Cu');
    const { r, lines } = traced(p);
    expect(lines.slice(0, 2).map((l) => l.replace(/ with .*/, ''))).toEqual(['GND track on F.Cu > track on F.Cu: routed', 'GND track on F.Cu > track on F.Cu: routed']);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    expect(analyzeConnectivity(apply(p, r)).ratsnest).toEqual([]);
    expect(r.tracks.some((t) => t.y1 === 8 && t.y2 === 8 && Math.abs(t.x2 - t.x1) > 7)).toBe(true);
  });

  it('starts from its other end too where it was taken out for another net', () => {
    // The signal that ran past the gap is taken out once and laid once more: the same way again is what shut the other in.
    const p = board(20, 12, 2, (put, d) => {
      put('A1', 9, 3, 'A', { w: 0.5, h: 0.5 });
      put('A2', 9, 9, 'A', { w: 0.5, h: 0.5 });
      put('B1', 4, 6, 'B', { w: 0.5, h: 0.5 });
      put('B2', 16, 6, 'B', { w: 0.5, h: 0.5 });
      put('W', 18, 1.5, 'WALL');
      gate(d);
    });
    const { lines } = traced(p);
    expect(lines.filter((l) => l.startsWith('A ')).map((l) => l.replace(/ with .*/, ''))).toEqual(['A A1.1 > A2.1: routed', 'A A2.1 > A1.1: routed']);
  });
});

describe('where the pour comes back in when a track is taken out', () => {
  it('the connection is asked about again once the track is back, and not given up', () => {
    // Ground is poured on the front. G2 stands in a pocket of other copper that is open at the top, and nothing
    // gets to it from the back. The signal A has one row to run in above the pocket, which shuts the pour out of
    // it, or the longer way round below. Taken out, it lets the pour in, and G2 is joined with nothing laid; it
    // then comes back the same way, and only the second time takes the other. Further down the board the same
    // stands once more, with G4 and the signal C: that ground still has a connection open there says nothing of G2.
    const p = board(20, 26, 2, (put, d) => {
      put('G1', 10, 12.5, 'GND', { w: 0.5, h: 0.5 });
      put('W', 18.5, 1.5, 'WALL');
      for (const [pad, net, dy] of [['G2', 'A', 0], ['G4', 'C', 10]] as const) {
        put(pad, 10, 8.25 + dy, 'GND', { w: 0.5, h: 0.5 });
        put(`${net}1`, 4, 8 + dy, net, { w: 0.5, h: 0.5 });
        put(`${net}2`, 16, 8 + dy, net, { w: 0.5, h: 0.5 });
        d.board.tracks.push(
          wall(`l${dy}`, 'F.Cu', 9, 7 + dy, 9, 9.25 + dy), wall(`r${dy}`, 'F.Cu', 11, 7 + dy, 11, 9.25 + dy), wall(`b${dy}`, 'F.Cu', 9, 9.25 + dy, 11, 9.25 + dy),
          wall(`top${dy}`, 'F.Cu', 7.5, 5.875 + dy, 12.5, 5.875 + dy), wall(`under${dy}`, 'B.Cu', 10, 7.2 + dy, 10, 9.3 + dy, 'WALL', 2.8),
        );
      }
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'F.Cu', pts: [-1, -1, 21, -1, 21, 27, -1, 27] });
    });
    // As it stands the pour joins all three.
    expect(analyzeConnectivity(p).ratsnest.map((q) => q.net)).toEqual(['A', 'C']);
    const { r, lines } = traced(p);
    expect(lines.filter((l) => l.startsWith('GND '))).toEqual([
      'GND G1.1 > G2.1: boxed in, ripping up A',
      'GND G1.1 > G2.1: boxed in, ripping up A',
      'GND G1.1 > G4.1: boxed in, ripping up C',
      'GND G1.1 > G4.1: boxed in, ripping up C',
    ]);
    // Laid three times, a signal starts from its first end, from its second, and from its first again.
    expect(lines.filter((l) => l.startsWith('A ')).map((l) => l.replace(/: routed.*/, ''))).toEqual(['A A1.1 > A2.1', 'A A2.1 > A1.1', 'A A1.1 > A2.1']);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    // Nothing was laid for ground, and each signal runs below its pocket.
    expect(r.tracks.every((t) => t.net !== 'GND')).toBe(true);
    for (const [net, dy] of [['A', 0], ['C', 10]] as const) {
      const mine = r.tracks.filter((t) => t.net === net);
      expect(mine.some((t) => t.y1 > 9.5 + dy && t.y2 > 9.5 + dy)).toBe(true);
      expect(mine.some((t) => t.y1 < 7 + dy && t.y2 < 7 + dy)).toBe(false);
    }
  });
});

describe('what runs off the grid', () => {
  /** Five narrow pads in a row down the board, their long sides across it, and an unplated hole beside the west end of the middle one. */
  const PLUG: FootprintDef = {
    id: 'PLUG', name: 'PLUG', graphics: [], smd: true,
    pads: [
      ...[-1, -0.5, 0, 0.5, 1].map((y, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: 0, y, w: 1.15, h: 0.3 })),
      { number: 'H', type: 'npth' as const, shape: 'circle' as const, x: -1.045, y: 0.65, w: 0.65, h: 0.65, drill: 0.65 },
    ],
  };
  /**
   * The middle pad is to be joined to a pad in the west by a track of 0.4 mm. Between its neighbours there is
   * no room for that, so it leaves by a stub along its own middle line, as long as it takes to get clear of
   * the row: to the west that is past the hole, 0.18 mm beside it, where the rule is 0.3 mm. (The middle line
   * itself is 0.325 mm from the hole: it is the width of the stub that brings it too near, and the thinnest
   * track there is would still be 0.25 mm from it.)
   */
  const plug = (more: (d: Project) => void = () => {}): Project =>
    produce(board(20, 12, 2, (put, d) => {
      put('T', 4, 6, 'S');
      d.board.rules.netWidths = { S: 0.4 };
    }), (d) => {
      d.footprints.PLUG = PLUG;
      d.board.components.push({ id: 'c-J1', ref: 'J1', value: '', footprintId: 'PLUG', x: 10, y: 6, rot: 0, side: 'top', padNets: { 1: 'N1', 2: 'N2', 3: 'S', 4: 'N4', 5: 'N5' } });
      more(d);
    });
  /** The piece that leaves the middle of the pad. */
  const stubOf = (r: AutorouteResult): Track => r.tracks.find((t) => t.x1 === 10 && t.y1 === 6)!;

  it('keeps off an unplated hole: the stub out of a narrow pad does not run past one', () => {
    // It leaves to the east, the long way round.
    const p = plug();
    const { r, lines } = traced(p);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    expect(stubOf(r).x2).toBeGreaterThan(10);
    // Without the hole it leaves to the west, the short way.
    const free = produce(p, (d) => {
      d.footprints.PLUG.pads = d.footprints.PLUG.pads.filter((q) => q.type !== 'npth');
    });
    const short = autoroute(free);
    expect(short.failed).toEqual([]);
    expect(stubOf(short).x2).toBeLessThan(10);
    expect(errors(apply(free, short))).toEqual([]);
    // With the hole 0.05 mm further off, the thinnest stub is 0.3 mm from it, which is the rule to the hair: it is laid.
    const just = produce(p, (d) => {
      d.footprints.PLUG.pads[5].y = 0.7;
    });
    const thin = autoroute(just);
    expect(thin.failed).toEqual([]);
    expect(errors(apply(just, thin))).toEqual([]);
    expect(stubOf(thin).width).toBe(0.15);
    expect(stubOf(thin).x2).toBeLessThan(9);
    // The part turned half round, the hole to the east and the other pad too: a thin stub of 0.8 mm ends before the
    // hole there and turns away from it onto the grid, 0.30 mm from the hole at its nearest, which the rule allows.
    const turned = produce(p, (d) => {
      Object.assign(d.board.components.find((c) => c.ref === 'J1')!, { rot: 180 });
      Object.assign(d.board.components.find((c) => c.ref === 'T')!, { x: 16 });
    });
    const east = autoroute(turned);
    expect(east.failed).toEqual([]);
    expect(errors(apply(turned, east))).toEqual([]);
    expect(stubOf(east)).toMatchObject({ width: 0.15, y2: 6 });
    expect(stubOf(east).x2).toBeGreaterThan(10.7);
    expect(stubOf(east).x2).toBeLessThan(10.8);
  });

  it('gets past the hole by the rule where that is the only way', () => {
    // The same with the east end of the pad shut by other copper on both layers. Between the hole and the pad
    // above there is room for a thinner track that keeps its distance from both, and near a pad too small for
    // the full width a track may be thinner: that way is found, where the stub used to be laid straight past the hole.
    const p = plug((d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push(wall(`e${layer}`, layer, 11, 4, 11, 8));
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    expect(stubOf(r).x2).toBeLessThan(10);
    expect(stubOf(r).x2).toBeGreaterThan(9);
  });

  it('is not laid at all to a pad so near an unplated hole that any track onto it would be too near', () => {
    // The middle of the pad is 0.35 mm from the rim of the hole, and the thinnest track there is is 0.15 mm wide:
    // on the pad it would be 0.28 mm from the hole. There used to be a track, and the rule check's complaint with it.
    const near: FootprintDef = {
      id: 'NEAR', name: 'NEAR', graphics: [], smd: true,
      pads: [
        { number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 0.5, h: 0.5 },
        { number: 'H', type: 'npth', shape: 'circle', x: -0.675, y: 0, w: 0.65, h: 0.65, drill: 0.65 },
      ],
    };
    const p = produce(board(20, 12, 2, (put) => put('T', 16, 6, 'S')), (d) => {
      d.footprints.NEAR = near;
      d.board.components.push({ id: 'c-J1', ref: 'J1', value: '', footprintId: 'NEAR', x: 10, y: 6, rot: 0, side: 'top', padNets: { 1: 'S' } });
    });
    expect(errors(p)).toEqual([]);
    const { r, lines } = traced(p);
    expect(r.tracks).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(lines.some((l) => /dropped, the track .* would be too near the edge of the board, an unplated hole or an area without copper$/.test(l))).toBe(true);
    // A little further from the hole the track is laid, thin where it is on the pad.
    const room = produce(p, (d) => {
      d.footprints.NEAR.pads[1].x = -0.75;
    });
    const laid = autoroute(room);
    expect(laid.failed).toEqual([]);
    expect(errors(apply(room, laid))).toEqual([]);
    const onPad = laid.tracks.filter((t) => (t.x1 === 10 && t.y1 === 6) || (t.x2 === 10 && t.y2 === 6));
    expect(onPad).toHaveLength(1);
    expect(onPad[0].width).toBeLessThan(0.25);
  });
});
