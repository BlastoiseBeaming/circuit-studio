// Parts are moved with their tracks: what was connected stays connected, and nothing that is laid breaks a rule.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Board, FootprintDef, Project, Track, Via } from '../core/types';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { fpToWorld, rectOutline, worldToFp } from '../core/geom';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { DocStore } from '../core/store';
import { SUPPLIES } from '../examples/supplies';
import { applyLayout, layoutOnce } from './autolayout';
import { movable, moveItems, moveOfPart, moveWithTracks, prepareFollow } from './follow';

/** One square pad per part, so that a test can say exactly what is where. */
const DOT: FootprintDef = { id: 'dot', name: 'dot', smd: true, graphics: [], pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
const DUO: FootprintDef = { ...DOT, id: 'duo', pads: [{ ...DOT.pads[0], x: -2 }, { ...DOT.pads[0], number: '2', x: 2 }] };
const track = (id: string, net: string, pts: number[], o: Partial<Track> = {}): Track[] =>
  Array.from({ length: pts.length / 2 - 1 }, (_, i) => ({ id: `${id}${i}`, net, layer: 'F.Cu', width: 0.25, x1: pts[i * 2], y1: pts[i * 2 + 1], x2: pts[i * 2 + 2], y2: pts[i * 2 + 3], ...o }));
const via = (id: string, net: string, x: number, y: number): Via => ({ id, net, x, y, dia: 0.6, drill: 0.3 });
type Part = [ref: string, x: number, y: number, nets: string[]];
const board = (parts: Part[], o: Partial<Board> = {}): Project => produce(newProject(), (d) => {
  d.footprints = { dot: DOT, duo: DUO };
  Object.assign(d.board, { outline: rectOutline(0, 0, 60, 40, 0), ...o });
  d.board.components = parts.map(([ref, x, y, nets]) => ({ id: ref, ref, value: '', footprintId: nets.length > 1 ? 'duo' : 'dot', x, y, rot: 0, side: 'top', padNets: Object.fromEntries(nets.map((n, i) => [String(i + 1), n])) }));
});
const open = (p: Project): number => analyzeConnectivity(p).ratsnest.length;
const bad = (p: Project): string[] => runDrc(p).filter((v) => ['short', 'clearance', 'hole-gap', 'loose-track', 'loose-via', 'edge-clearance', 'outside-board', 'via-in-pad'].includes(v.code)).map((v) => v.message);
const slanted = (p: Project): Track[] => p.board.tracks.filter((t) => {
  const dx = Math.abs(t.x2 - t.x1), dy = Math.abs(t.y2 - t.y1);
  return dx > 1e-3 && dy > 1e-3 && Math.abs(dx - dy) > 1e-3;
});

describe('one connection', () => {
  const two = (o: Partial<Board> = {}) => board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']]], { tracks: track('t', 'N', [10, 10, 30, 10]), ...o });

  it('stretches a straight track, in straight and 45 degree pieces', () => {
    const p = two(), q = moveWithTracks(p, ['A'], { dx: 2, dy: 5 });
    expect(q.board.components[0]).toMatchObject({ x: 12, y: 15 });
    expect(open(q)).toBe(0);
    expect(bad(q)).toEqual([]);
    expect(slanted(q)).toEqual([]);
    expect(q.board.tracks).toHaveLength(2);
    // Without it the track is left behind.
    expect(open(moveItems(p, new Set(['A']), { dx: 2, dy: 5 }))).toBe(1);
  });

  it('keeps the shape of a track with corners and only makes its pieces longer or shorter', () => {
    const p = two({ tracks: track('t', 'N', [10, 10, 16, 10, 20, 14, 26, 14, 30, 10]) });
    const q = moveWithTracks(p, ['A'], { dx: 0, dy: 1 });
    expect(q.board.tracks.map((t) => [t.x1, t.y1, t.x2, t.y2])).toEqual([[10, 11, 17, 11], [17, 11, 20, 14], [20, 14, 26, 14], [26, 14, 30, 10]]);
    expect(q.board.tracks.map((t) => t.id).sort()).toEqual(['t0', 't1', 't2', 't3']);
  });

  it('goes round copper of another net', () => {
    const p = board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']], ['X', 20, 12.5, ['M']]], { tracks: track('t', 'N', [10, 10, 30, 10]) });
    for (let dy = -6; dy <= 8; dy += 0.5) {
      const q = moveWithTracks(p, ['A'], { dx: 0, dy });
      expect(bad(q), `${dy}`).toEqual([]);
      expect(open(q), `${dy}`).toBe(0);
    }
  });

  it('leaves the connection open rather than break a rule, and takes the cut-off track away', () => {
    // A wall of another net right across the board.
    const walled = two({ tracks: [...track('t', 'N', [10, 10, 30, 10]), ...track('w', 'M', [0.5, 14, 59.5, 14])] });
    const r = moveWithTracks(walled, ['A'], { dx: 0, dy: 10 });
    expect(open(r)).toBe(1);
    // Only the wall itself, which is connected to nothing.
    expect(bad(r)).toHaveLength(1);
    expect(r.board.tracks.map((t) => t.id)).toEqual(['w0']);
  });

  it('does not make a fault that was there before into a lost connection', () => {
    const p = two({ tracks: [...track('t', 'N', [10, 10, 30, 10]), ...track('x', 'M', [20, 10.3, 25, 10.3])] });
    expect(open(moveWithTracks(p, ['A'], { dx: 1, dy: 0 }))).toBe(0);
  });

  it('gives back exactly what there was when the part returns to its place', () => {
    const p = two({ tracks: track('t', 'N', [10, 10, 16, 10, 20, 14, 30, 14, 30, 10]) });
    const ids = new Set(['A']), follow = prepareFollow(p, ids);
    expect(follow(moveItems(p, ids, { dx: 3, dy: 3 }), { dx: 3, dy: 3 }).tracks).not.toEqual(p.board.tracks);
    expect(follow(moveItems(p, ids, { dx: 0, dy: 0 }), { dx: 0, dy: 0 }).tracks).toEqual(p.board.tracks);
  });
});

describe('what else hangs on a track', () => {
  it('holds on to a branch: only the stretch up to it is laid again', () => {
    const p = board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']], ['C', 20, 20, ['N']]], { tracks: [...track('t', 'N', [10, 10, 30, 10]), ...track('b', 'N', [20, 10, 20, 20])] });
    const q = moveWithTracks(p, ['A'], { dx: 0, dy: 4 });
    expect(open(q)).toBe(0);
    expect(q.board.tracks.find((t) => t.id === 'b0')).toEqual(p.board.tracks.find((t) => t.id === 'b0'));
    expect(q.board.tracks.some((t) => Math.min(t.x1, t.x2) === 20 && Math.max(t.x1, t.x2) === 30 && t.y1 === 10 && t.y2 === 10)).toBe(true);
  });

  it('follows both ways when a track runs right across the pad that is moved', () => {
    const p = board([['A', 20, 10, ['N']], ['B', 30, 10, ['N']], ['C', 10, 10, ['N']]], { tracks: track('t', 'N', [10, 10, 30, 10]) });
    const q = moveWithTracks(p, ['A'], { dx: 0, dy: 4 });
    expect(open(q)).toBe(0);
    expect(bad(q)).toEqual([]);
  });

  it('takes a via along that only serves the part, and stretches to one that does more', () => {
    const gnd = { zones: [{ id: 'z', net: 'G', layer: 'B.Cu' as const, pts: [0, 0, 60, 0, 60, 40, 0, 40] }] };
    const p = board([['A', 10, 10, ['G']], ['B', 30, 30, ['G']]], { ...gnd, tracks: [...track('t', 'G', [10, 10, 11.2, 10]), ...track('s', 'G', [30, 30, 31.2, 30])], vias: [via('v', 'G', 11.2, 10), via('w', 'G', 31.2, 30)] });
    expect(open(p)).toBe(0);
    const q = moveWithTracks(p, ['A'], { dx: 5, dy: 3 });
    expect(q.board.vias.find((v) => v.id === 'v')).toMatchObject({ x: 16.2, y: 13 });
    expect(open(q)).toBe(0);
    // The same via with a track on the other side belongs to more than this part.
    const shared = produce(p, (d) => { d.board.tracks.push(...track('u', 'G', [11.2, 10, 30, 10], { layer: 'B.Cu' })); });
    const r = moveWithTracks(shared, ['A'], { dx: 5, dy: 3 });
    expect(r.board.vias.find((v) => v.id === 'v')).toMatchObject({ x: 11.2, y: 10 });
    expect(open(r)).toBe(0);
  });

  it('leaves that via where it is when it would no longer reach its pour', () => {
    const p = board([['A', 10, 10, ['G']], ['B', 5, 5, ['G']]], { zones: [{ id: 'z', net: 'G', layer: 'B.Cu', pts: [0, 0, 14, 0, 14, 40, 0, 40] }], tracks: [...track('t', 'G', [10, 10, 11.2, 10]), ...track('s', 'G', [5, 5, 6.2, 5])], vias: [via('v', 'G', 11.2, 10), via('w', 'G', 6.2, 5)] });
    expect(open(p)).toBe(0);
    const q = moveWithTracks(p, ['A'], { dx: 10, dy: 0 });
    expect(q.board.vias.find((v) => v.id === 'v')).toMatchObject({ x: 11.2 });
    expect(open(q)).toBe(0);
  });

  it('is not confused by wide tracks that overlap beside the pad', () => {
    // Both start at the pad; the corner of the one lies within the width of the other.
    const p = board([['A', 16, 7, ['N']], ['B', 10, 7, ['N']], ['C', 15.5, 14, ['N']]], { tracks: [...track('t', 'N', [16, 7, 15.5, 7, 10, 7], { width: 1 }), ...track('s', 'N', [16, 7, 15.5, 8.75, 15.5, 14], { width: 0.8 })] });
    for (const m of [{ dx: 0, dy: -1 }, { dx: 0, dy: -2 }, { dx: 1, dy: -1 }, { dx: 2, dy: 0 }]) {
      const q = moveWithTracks(p, ['A'], m);
      expect(open(q), JSON.stringify(m)).toBe(0);
      expect(bad(q), JSON.stringify(m)).toEqual([]);
    }
  });

  it('keeps to a junction where two branches meet on the middle of a track that runs through', () => {
    const p = board([['B', 10, 10, ['N']], ['D', 50, 10, ['N']], ['A', 30, 4, ['N']], ['C', 30, 20, ['N']]], { tracks: [...track('t', 'N', [10, 10, 50, 10]), ...track('a', 'N', [30, 4, 30, 10]), ...track('c', 'N', [30, 10, 30, 20])] });
    expect(open(moveWithTracks(p, ['A'], { dx: 12, dy: 10 }))).toBe(0);
  });

  it('drops a via that the other one of the same part has come to stand beside', () => {
    const gnd = [{ id: 'z', net: 'G', layer: 'B.Cu' as const, pts: [0, 0, 60, 0, 60, 40, 0, 40] }];
    const p = board([['A', 10, 10, ['G']], ['B', 30, 30, ['G']]], {
      // The left via cannot move on: a track of another net is in its way.
      zones: gnd, tracks: [...track('r', 'G', [10, 10, 11.2, 10]), ...track('l', 'G', [10, 10, 8.8, 10]), ...track('s', 'G', [30, 30, 31.2, 30]), ...track('x', 'M', [6.8, 5, 6.8, 15])],
      vias: [via('r', 'G', 11.2, 10), via('l', 'G', 8.8, 10), via('w', 'G', 31.2, 30)],
    });
    const q = moveWithTracks(p, ['A'], { dx: -2, dy: 0 });
    expect(q.board.vias.map((v) => [v.id, v.x])).toEqual([['w', 31.2], ['r', 9.2]]);
    expect(bad(q).filter((m) => !/track of M/.test(m))).toEqual([]);
    expect(open(q)).toBe(0);
  });

  it('stays out of an area without copper, and goes round it where two pieces of track can', () => {
    const p = board([['A', 10, 10, ['N']], ['B', 34, 10, ['N']]], { tracks: track('t', 'N', [10, 10, 34, 10]), zones: [{ id: 'k', net: '', layer: 'F.Cu', pts: [16, 11, 28, 11, 28, 20, 16, 20], keepout: true }] });
    for (let dy = 0; dy <= 20; dy += 1) {
      const q = moveWithTracks(p, ['A'], { dx: 0, dy });
      expect(runDrc(q).filter((v) => v.code === 'keepout'), `${dy}`).toEqual([]);
      // Further down it takes more corners: the autorouter's business.
      if (dy <= 5) expect(open(q), `${dy}`).toBe(0);
    }
  });

  it('moves a track between two pads of the same part as it is', () => {
    const p = board([['A', 20, 20, ['N', 'N']]], { tracks: track('t', 'N', [18, 20, 18, 22, 22, 22, 22, 20]) });
    const q = moveWithTracks(p, ['A'], { dx: 3, dy: 1 });
    expect(q.board.tracks.map((t) => [t.x1, t.y1])).toEqual([[21, 21], [21, 23], [25, 23]]);
  });

  it('lets a via and a piece of track be dragged without tearing the connection', () => {
    const p = board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']]], { tracks: [...track('t', 'N', [10, 10, 20, 10]), ...track('u', 'N', [20, 10, 25, 10], { layer: 'B.Cu' }), ...track('s', 'N', [25, 10, 30, 10])], vias: [via('v', 'N', 20, 10), via('w', 'N', 25, 10)] });
    expect(open(p)).toBe(0);
    const q = moveWithTracks(p, ['v'], { dx: 1, dy: 6 });
    expect(open(q)).toBe(0);
    expect(bad(q)).toEqual([]);
    // A track taken by the middle: its ends are joined up again with the pads and vias they were on.
    const r = moveWithTracks(p, ['t0'], { dx: 0, dy: 4 });
    expect(open(r)).toBe(0);
    expect(bad(r)).toEqual([]);
  });

  it('does not pull another track off the pad a dragged one is taken from', () => {
    const p = board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']], ['C', 10, 30, ['N']]], { tracks: [...track('t', 'N', [10, 10, 30, 10]), ...track('s', 'N', [10, 10, 10, 30])] });
    const q = moveWithTracks(p, ['t0'], { dx: 0, dy: 3 });
    expect(q.board.tracks.find((t) => t.id === 's0')).toEqual(p.board.tracks.find((t) => t.id === 's0'));
    expect(open(q)).toBe(0);
  });
});

describe('turning and placing by numbers', () => {
  it('turns a part about its centre with its tracks', () => {
    const p = board([['A', 20, 20, ['N', 'M']], ['B', 8, 20, ['N']], ['C', 32, 20, ['M']]], { tracks: [...track('t', 'N', [18, 20, 8, 20]), ...track('s', 'M', [22, 20, 32, 20])] });
    for (const deg of [90, 180, 270, 45]) {
      const q = moveWithTracks(p, ['A'], { px: 20, py: 20, deg });
      expect(q.board.components[0], `${deg}`).toMatchObject({ x: 20, y: 20, rot: deg });
      // Half a turn swaps the pads: the two tracks would have to cross, which is the autorouter's business.
      expect(open(q), `${deg}`).toBe(deg === 180 ? 2 : 0);
      expect(bad(q), `${deg}`).toEqual([]);
    }
  });

  it('finds the one move that brings a part to a place and an angle', () => {
    for (const side of ['top', 'bottom'] as const) for (const from of [0, 90, 30]) for (const rot of [0, 90, 180, 270, 200]) {
      const c = { ...board([['A', 12, 7, ['N', 'M']]]).board.components[0], rot: from, side };
      const to = { x: 25.5, y: 18.25, rot };
      const m = moveOfPart(c, to);
      const q = moveItems(produce(board([]), (d) => { d.board.components = [c]; }), new Set(['A']), m).board.components[0];
      expect(q.x).toBeCloseTo(to.x, 3);
      expect(q.y).toBeCloseTo(to.y, 3);
      expect(q.rot).toBeCloseTo(rot, 6);
      // The pads are where the footprint puts them, so a track's end moves exactly with its pad.
      const pad = fpToWorld(c, 2, 0), there = fpToWorld(q, 2, 0), by = worldToFp(q, there.x, there.y);
      expect(by.x).toBeCloseTo(2, 3);
      const dot = moveItems(produce(board([]), (d) => { d.board.vias = [via('v', 'N', pad.x, pad.y)]; }), new Set(['v']), m).board.vias[0];
      expect(Math.hypot(dot.x - there.x, dot.y - there.y)).toBeLessThan(0.002);
    }
  });

  it('leaves locked parts alone', () => {
    const p = produce(board([['A', 10, 10, ['N']], ['B', 30, 10, ['N']]], { tracks: track('t', 'N', [10, 10, 30, 10]) }), (d) => { d.board.components[0].locked = true; });
    expect([...movable(p, ['A', 'B'])]).toEqual(['B']);
    expect(moveWithTracks(p, ['A'], { dx: 5, dy: 5 }).board).toEqual(p.board);
  });
});

describe('whole boards', () => {
  const boards: [string, () => Project][] = [['the demo', sampleProject], ...Object.entries(SUPPLIES).map(([n, f]): [string, () => Project] => [n, () => { const p = f(); return produce(p, (d) => applyLayout(d, layoutOnce(p, {}, 1, 20_000))); }])];
  it.each(boards)('%s: random moves, no rule broken and hardly a connection lost', (_name, make) => {
    const p = make();
    const before = open(p);
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let moves = 0, lost = 0, worse = 0;
    for (let g = 0; g < 900 && moves < 40; g++) {
      const c = p.board.components[Math.floor(rnd() * p.board.components.length)];
      const a = rnd() * 2 * Math.PI, far = rnd() * 2;
      const m = rnd() < 0.2 ? { px: c.x, py: c.y, deg: 90 } : { dx: Math.round((Math.cos(a) * far) / 0.25) * 0.25, dy: Math.round((Math.sin(a) * far) / 0.25) * 0.25 };
      // Only moves to a spot that is free: a part put down on other copper is the person's own doing.
      if (bad(moveItems(p, new Set([c.id]), m)).some((t) => t.includes(`${c.ref}.`)) || runDrc(moveItems(p, new Set([c.id]), m)).some((v) => v.code === 'courtyard' && v.ids?.includes(c.id))) continue;
      const q = moveWithTracks(p, [c.id], m);
      moves++;
      if (open(q) > Math.max(before, open(moveItems(p, new Set([c.id]), m)))) worse++;
      if (open(q) > before) lost++;
      const old = new Set([...p.board.tracks, ...p.board.vias].map((t) => JSON.stringify(t)));
      const fresh = new Set([...q.board.tracks, ...q.board.vias].filter((t) => !old.has(JSON.stringify(t))).map((t) => t.id));
      expect(new Set(q.board.tracks.map((t) => t.id)).size).toBe(q.board.tracks.length);
      expect(runDrc(q).filter((v) => v.code !== 'unrouted' && v.ids?.some((i) => fresh.has(i))).map((v) => `${c.ref} ${JSON.stringify(m)}: ${v.message}`)).toEqual([]);
    }
    expect(moves).toBeGreaterThan(20);
    expect(lost / moves).toBeLessThan(0.06);
    // Losing a connection that leaving the tracks alone would have kept is rarer still (3 in 675 when it was measured).
    expect(worse).toBeLessThanOrEqual(1);
  });
});

it('adds to the last edit, so that one undo takes back both', () => {
  const d = new DocStore(sampleProject());
  const start = d.get();
  d.update((p) => { p.name = 'moved'; });
  d.amend((p) => { p.board.tracks = []; });
  expect(d.get()).toMatchObject({ name: 'moved', board: { tracks: [] } });
  d.undo();
  expect(d.get()).toBe(start);
  d.redo();
  expect(d.get()).toMatchObject({ name: 'moved', board: { tracks: [] } });
});
