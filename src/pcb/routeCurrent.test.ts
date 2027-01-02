// The router and a net whose current is known: the parts it goes through are joined first, by copper
// that carries it (the full width, a layer good for it, vias enough side by side, narrow only where a
// pad keeps a neck cool), or left open with the reason; and their ground pads get vias of their own.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track } from '../core/types';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { trackWidthOf } from '../core/heat';
import { viaAmps } from '../core/ampacity';
import { primPointGap } from '../core/shapes';
import { autoroute, type AutorouteResult } from './autoroute';
import { moreVias } from './viaCount';
import { groundShort, groundVias, roomOn } from './powerCopper';
import { applyPlacement, autoplace } from './autoplace';
import { stepDown, stepDownDiode } from '../examples/supplies';

/** A footprint of surface-mount pads in a row along x, each of a given size, `pitch` apart. */
const row = (w: number, h: number, n = 1, pitch = 0): FootprintDef => ({
  id: `ROW_${w}x${h}_${n}_${pitch}`, name: `ROW_${w}x${h}_${n}_${pitch}`, graphics: [], smd: true,
  pads: Array.from({ length: n }, (_, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: (i - (n - 1) / 2) * pitch, y: 0, w, h })),
});

interface Opts { w?: number; h?: number; side?: 'top' | 'bottom'; pitch?: number; rot?: number }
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
/** Whether two pads are joined by copper. */
const joined = (p: Project, a: string, b: string): boolean => {
  const c = analyzeConnectivity(p), at = (label: string) => c.cluster.get(c.items.find((i) => i.label === label)!.key);
  return at(a) === at(b);
};
const whole = (w: number, h: number): number[] => [-1, -1, w + 1, -1, w + 1, h + 1, -1, h + 1];
/** Routes, and keeps what the router said while it did. */
const traced = (p: Project, opts: Parameters<typeof autoroute>[1] = {}): { r: AutorouteResult; lines: string[] } => {
  const lines: string[] = [];
  return { r: autoroute(p, { ...opts, trace: (l) => lines.push(l) }), lines };
};
/** What was laid twice: a trunk tried another way after it fell short, or taken out again by the look at the end. */
const second = (lines: string[]): string[] => lines.filter((l) => l.includes('trying another way') || l.includes('taken out again'));
/** A pin with a hole: it is on every layer. */
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };

/** A connector: five narrow pads in a row, the middle three on ground, and a large supply pad beside them. */
const PLUG5: FootprintDef = {
  id: 'PLUG5', name: 'PLUG5', graphics: [], smd: true,
  pads: [
    ...[-1.3, -0.65, 0, 0.65, 1.3].map((x, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x, y: 0, w: 0.3, h: 1.2 })),
    { number: '6', type: 'smd' as const, shape: 'rect' as const, x: 5, y: 0, w: 2, h: 2 },
  ],
};
/** That connector with 3 A through it, a fuse, ground poured on the back, and tracks of other nets across both ends of its row. */
const plugged = (): Project =>
  board(30, 14, 2, (put, d) => {
    d.footprints[PLUG5.id] = PLUG5;
    d.board.components.push({ id: 'c-J1', ref: 'J1', value: '', footprintId: PLUG5.id, x: 8, y: 7, rot: 0, side: 'top', padNets: { 1: 'SIG', 2: 'GND', 3: 'GND', 4: 'GND', 5: 'SIG2', 6: 'VBUS' } });
    put('F1', 24, 7, 'VBUS', { w: 2, h: 2 });
    d.board.tracks.push(wall('above', 'F.Cu', 6, 5.95, 10, 5.95, 'SIG'), wall('below', 'F.Cu', 6, 8.05, 10, 8.05, 'SIG2'));
    d.board.rules.netCurrents = { VBUS: 3 };
    d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 14) });
  });

/** A connector and a fuse with 5 A between them, 20 mm apart on the front, and whatever else is put there. */
const supply = (layers: 2 | 4, more: (put: Put, d: Project) => void = () => {}): Project =>
  board(30, 12, layers, (put, d) => {
    put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
    put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
    d.board.rules.netCurrents = { VBUS: 5 };
    more(put, d);
  });
/** A wall across the board at x on these layers, with a gap at the height of the two parts that only a thin track gets through. */
const gapAt = (d: Project, x: number, on: Track['layer'][] = ['F.Cu', 'B.Cu']): void => {
  for (const layer of on) d.board.tracks.push(wall(`up${layer}${x}`, layer, x, 0.5, x, 5.5), wall(`down${layer}${x}`, layer, x, 6.5, x, 11.5));
};

describe('the parts a known current goes through', () => {
  it('are joined before anything else, at the width the current asks for', () => {
    // Six signals have to get across the line between the two parts. Laid first, they would run straight
    // on the front and the supply would have to dive under each of them.
    const p = board(40, 20, 2, (put, d) => {
      put('J1', 5, 10, 'VBUS', { w: 2.5, h: 2.5 });
      put('F1', 35, 10, 'VBUS', { w: 2.5, h: 2.5 });
      for (let i = 0; i < 6; i++) {
        put(`T${i}`, 10 + i * 4, 3, `S${i}`);
        put(`B${i}`, 10 + i * 4, 17, `S${i}`);
      }
      d.board.rules.netCurrents = { VBUS: 5 };
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.findIndex((l) => l.startsWith('VBUS '))).toBe(0);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    const w = trackWidthOf(p.board.rules, 'VBUS');
    expect(w).toBe(1.85);
    const mine = r.tracks.filter((t) => t.net === 'VBUS');
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((t) => t.width === w && t.layer === 'F.Cu')).toBe(true);
    expect(r.vias.filter((v) => v.net === 'VBUS')).toEqual([]);
    // One ampere needs no more room than a signal, one via and an ordinary track: it takes its turn by its
    // length, which is last here. Put first, a light supply only stands in the way of the pins beside its own.
    const light = traced(produce(p, (d) => { d.board.rules.netCurrents = { VBUS: 1 }; }));
    expect(light.r.failed).toEqual([]);
    expect(light.lines.filter((l) => l.includes(': routed')).findIndex((l) => l.startsWith('VBUS '))).toBe(6);
    // Two amperes take two vias: first again, though with 0.4 mm for an ordinary track theirs is not twice as wide.
    const two = produce(p, (d) => { Object.assign(d.board.rules, { netCurrents: { VBUS: 2 }, trackWidth: 0.4 }); });
    expect(trackWidthOf(two.board.rules, 'VBUS')).toBeLessThan(0.8);
    expect(traced(two).lines.findIndex((l) => l.startsWith('VBUS '))).toBe(0);
    // And so is a current that one large via carries but that asks for a track much wider than a signal's.
    const wide = produce(p, (d) => { Object.assign(d.board.rules, { netCurrents: { VBUS: 3 }, viaDrill: 0.8, viaDia: 1.2 }); });
    expect(viaAmps(0.8)).toBeGreaterThan(3);
    expect(traced(wide).lines.findIndex((l) => l.startsWith('VBUS '))).toBe(0);
  });

  it('are joined to each other first, and the pads of one part among themselves in their turn', () => {
    // A connector with its two supply pins at the ends of a row and two signal pins between them. The supply
    // goes from one of its pins to the fuse first. From pin to pin it would run across the front of the row.
    const p = board(30, 14, 2, (put, d) => {
      put('J1', 5, 7, ['VBUS', 'S1', 'S2', 'VBUS'], { w: 0.6, h: 1.2, pitch: 1.2, rot: 90 });
      put('F1', 24, 3, 'VBUS', { w: 2, h: 2 });
      put('A', 8, 7.6, 'S1', { w: 0.6, h: 0.6 });
      put('B', 8, 6.4, 'S2', { w: 0.6, h: 0.6 });
      d.board.rules.netCurrents = { VBUS: 5 };
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    const laid = lines.filter((l) => l.includes(': routed')).map((l) => l.split(':')[0]);
    expect(laid[0]).toMatch(/^VBUS (J1\.[14] > F1\.1|F1\.1 > J1\.[14])$/);
    expect(laid.findIndex((l) => /^VBUS .*J1\.\d > .*J1\.\d/.test(l) || /^VBUS (track|via).* > J1\.[14]$/.test(l))).toBeGreaterThan(laid.findIndex((l) => l.startsWith('S1 ')));
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
  });

  it('get a track that is narrow only as close to a pad as the pad keeps it cool', () => {
    // The gap is right in front of the connector: a neck of a millimetre and a half ends on the pad and carries the 5 A.
    const p = supply(2, (_, d) => gapAt(d, 6.6));
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    const mine = r.tracks.filter((t) => t.net === 'VBUS');
    const thin = mine.filter((t) => t.width < 1.85);
    expect(thin.length).toBeGreaterThan(0);
    // Step by step: through the gap as thin as it has to be, then as wide as there is room for, and nowhere thin beyond 3 mm of the pad.
    expect(new Set(thin.map((t) => t.width)).size).toBeGreaterThan(1);
    expect(Math.max(...thin.flatMap((t) => [t.x1, t.x2]))).toBeLessThan(9);
    expect(mine.some((t) => t.width === 1.85 && Math.max(t.x1, t.x2) > 20)).toBe(true);
  });

  it('are left open, with the reason, where the only way is too thin for too long', () => {
    // The same gap 2.5 mm from the pad: a track through it would be a quarter of a millimetre wide for three, and get hot.
    const p = supply(2, (_, d) => gapAt(d, 8.5));
    const r = autoroute(p);
    expect(r.failed).toEqual([{ net: 'VBUS', from: 'J1.1', to: 'F1.1', why: 'no room for copper good for the 5 A of VBUS' }]);
    expect(r.tracks.filter((t) => t.net === 'VBUS')).toEqual([]);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
    // One ampere goes through the gap at its whole width.
    const light = produce(p, (d) => { d.board.rules.netCurrents = { VBUS: 1 }; });
    const l = autoroute(light);
    expect(l.failed).toEqual([]);
    expect(said(apply(light, l), 'track-current')).toEqual([]);
  });

  it('change layer through as many vias side by side as the current takes, off the solder pads', () => {
    // A wall on the front from edge to edge: down to the back and up again.
    const p = supply(2, (_, d) => d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5)));
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const each = Math.ceil(5 / viaAmps(p.board.rules.viaDrill));
    expect(each).toBe(3);
    const vias = r.vias.filter((v) => v.net === 'VBUS');
    expect(vias).toHaveLength(2 * each);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(said(done, 'via-in-pad')).toEqual([]);
    expect(runDrc(done).filter((v) => (v.code === 'loose-via' || v.code === 'loose-track') && !v.message.includes('WALL'))).toEqual([]);
    // Two groups, each within a millimetre and a half, on either side of the wall.
    for (const side of [vias.filter((v) => v.x < 15), vias.filter((v) => v.x > 15)]) {
      expect(side).toHaveLength(each);
      expect(Math.max(...side.map((v) => Math.hypot(v.x - side[0].x, v.y - side[0].y)))).toBeLessThan(1.5);
    }
    // One ampere takes one via.
    const light = produce(p, (d) => { d.board.rules.netCurrents = { VBUS: 1 }; });
    expect(autoroute(light).vias).toHaveLength(2);
  });

  it('stay off a layer whose copper is too thin for it', () => {
    // Front and back are walled off; only the inside of the board leads across, where copper is half as thick and cools half as well.
    const walled = (d: Project): void => void d.board.tracks.push(wall('wf', 'F.Cu', 15, 0.5, 15, 11.5), wall('wb', 'B.Cu', 15, 0.5, 15, 11.5));
    const p = supply(4, (put, d) => {
      walled(d);
      put('A', 5, 2, 'S');
      put('B', 25, 2, 'S');
    });
    const r = autoroute(p);
    expect(r.failed.map((f) => [f.net, f.why])).toEqual([['VBUS', 'no room for copper good for the 5 A of VBUS']]);
    // The signal beside it, which carries nothing to speak of, goes through the inside.
    expect(r.tracks.some((t) => t.net === 'S' && t.layer.startsWith('In'))).toBe(true);
    expect(r.tracks.some((t) => t.net === 'VBUS' && t.layer.startsWith('In'))).toBe(false);
    // With two ounces of copper inside, a track of that width carries it there.
    const thick = produce(p, (d) => { d.board.rules.innerCopperOz = 2; });
    const t = autoroute(thick);
    expect(t.failed).toEqual([]);
    expect(t.tracks.some((k) => k.net === 'VBUS' && k.layer.startsWith('In'))).toBe(true);
    expect(said(apply(thick, t), 'track-current')).toEqual([]);
  });

  it('are not joined through a thin track that hangs on one of them', () => {
    // Somebody drew a thin track from the connector most of the way. The supply does not go on from its end.
    const p = supply(2, (_, d) => d.board.tracks.push(wall('old', 'F.Cu', 5, 6, 20, 6, 'VBUS')));
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toEqual([]);
    const done = apply(p, r);
    expect(said(done, 'track-current')).toEqual([]);
    expect(r.tracks.some((t) => t.net === 'VBUS' && t.width === 1.85 && Math.min(t.x1, t.x2) < 8)).toBe(true);
  });

  it('are not joined by way of a small part either', () => {
    // A resistor of the same net sits behind the gap, and a thin track leads through the gap to it. That
    // is a way to the resistor. The fuse is not joined on from there: the 5 A would go through the thin track.
    const p = supply(2, (put, d) => {
      gapAt(d, 8.5);
      put('R1', 12, 6, 'VBUS', { w: 0.6, h: 0.6 });
      d.board.tracks.push(wall('thin', 'F.Cu', 5, 6, 12, 6, 'VBUS'));
    });
    expect(joined(p, 'J1.1', 'R1.1')).toBe(true);
    const { r, lines } = traced(p);
    // Not laid and then taken out again, nor laid and found wanting: there is no way, and none is tried.
    expect(lines.filter((l) => l.includes('routed with'))).toEqual([]);
    expect(second(lines)).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(false);
    expect(joined(done, 'R1.1', 'F1.1')).toBe(false);
    expect(r.failed).toEqual([{ net: 'VBUS', from: 'R1.1', to: 'F1.1', why: 'no room for copper good for the 5 A of VBUS' }]);
    expect(said(done, 'track-current')).toEqual([]);
  });
});

describe('a way that is too thin, and another that is not', () => {
  it('the long way round is taken at full width, not the short one through a gap', () => {
    // The wall with its gap ends 3 mm short of the lower edge: round its end there is room for the whole width.
    const p = supply(2, (_, d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push(wall(`up${layer}`, layer, 15, 0.5, 15, 5.5), wall(`down${layer}`, layer, 15, 6.5, 15, 8.5));
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    // At the first go: the gap is no way for it, so it is not tried and found wanting.
    expect(second(lines)).toEqual([]);
    const mine = r.tracks.filter((t) => t.net === 'VBUS');
    expect(mine.every((t) => t.width === 1.85)).toBe(true);
    expect(Math.max(...mine.flatMap((t) => [t.y1, t.y2]))).toBeGreaterThan(9);
    expect(r.vias).toEqual([]);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
  });

  it('a small part of the net beside the gap does not make the gap a way', () => {
    // The resistor stands a millimetre from the gap, clear of the way through it: it is no part of the supply's way.
    const p = supply(2, (put, d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push(wall(`up${layer}`, layer, 15, 0.5, 15, 5.5), wall(`down${layer}`, layer, 15, 6.5, 15, 8.5));
      put('R1', 15.7, 4.7, 'VBUS', { w: 0.6, h: 0.6 });
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toEqual([]);
    expect(lines[0]).toMatch(/^VBUS J1\.1 > F1\.1: routed/);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
  });

  it('a way that falls short when it is laid is given up for another', () => {
    // The channel of the test below, and round the far end of its wall a way at full width. The channel is
    // shorter and each piece of it is allowed where it lies; as a whole it carries 3 A. The second go takes the long way.
    const p = supply(2, (_, d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        const w = (id: string, x1: number, y1: number, x2: number, y2: number) => d.board.tracks.push(wall(`${id}${layer}`, layer, x1, y1, x2, y2));
        w('a1', 6.4, 5.5, 6.9, 5.5);
        w('a2', 6.4, 6.5, 6.9, 6.5);
        w('s1', 6.9, 5.5, 6.9, 5.1);
        w('s2', 6.9, 6.5, 6.9, 6.9);
        w('b1', 6.9, 5.1, 10.5, 5.1);
        w('b2', 6.9, 6.9, 10.5, 6.9);
        w('c1', 10.5, 5.1, 10.5, 0.5);
        w('c2', 10.5, 6.9, 10.5, 8.5);
        w('l1', 6.4, 5.5, 6.4, 0.5);
      }
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toHaveLength(1);
    expect(second(lines)[0]).toMatch(/^VBUS J1\.1 > F1\.1: as laid it would carry [23]\.\d\d A of 5\.00 A, trying another way$/);
    expect(Math.max(...r.tracks.filter((t) => t.net === 'VBUS').flatMap((t) => [t.y1, t.y2]))).toBeGreaterThan(9);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
  });

  it('the long way round on the outside is taken, not the short one through the inside of the board', () => {
    // Front and back are walled off but for 3 mm at the lower edge, 13 mm away: far enough for two groups of vias
    // and the straight way inside to be the cheaper. The inside of the board is free all the way.
    const p = board(30, 20, 4, (put, d) => {
      put('J1', 5, 4, 'VBUS', { w: 2, h: 2 });
      put('F1', 25, 4, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push(wall(`w${layer}`, layer, 15, 0.5, 15, 16.5));
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toEqual([]);
    expect(r.tracks.filter((t) => t.net === 'VBUS').every((t) => t.width === 1.85 && !t.layer.startsWith('In'))).toBe(true);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
  });

  it('a neck that widens step by step is judged as a whole, as the rule check judges it', () => {
    // Out of the pad through a slot only a thin track fits, then 3 mm in a channel that takes half the width.
    // Each piece is as close to the pad as its width allows, and together they are too much: 3 A of the 5 A.
    const p = supply(2, (_, d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        const w = (id: string, x1: number, y1: number, x2: number, y2: number) => d.board.tracks.push(wall(`${id}${layer}`, layer, x1, y1, x2, y2));
        w('a1', 6.4, 5.5, 6.9, 5.5);
        w('a2', 6.4, 6.5, 6.9, 6.5);
        w('s1', 6.9, 5.5, 6.9, 5.1);
        w('s2', 6.9, 6.5, 6.9, 6.9);
        w('b1', 6.9, 5.1, 10.5, 5.1);
        w('b2', 6.9, 6.9, 10.5, 6.9);
        w('c1', 10.5, 5.1, 10.5, 0.5);
        w('c2', 10.5, 6.9, 10.5, 11.5);
        w('l1', 6.4, 5.5, 6.4, 0.5);
        w('l2', 6.4, 6.5, 6.4, 11.5);
      }
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([{ net: 'VBUS', from: 'J1.1', to: 'F1.1', why: 'no room for copper good for the 5 A of VBUS' }]);
    expect(r.tracks.filter((t) => t.net === 'VBUS')).toEqual([]);
    expect(lines.some((l) => /^VBUS J1\.1 > F1\.1: as laid it would carry [23]\.\d\d A of 5\.00 A, trying another way$/.test(l))).toBe(true);
    // 3 A get through the same channel.
    const light = produce(p, (d) => { d.board.rules.netCurrents = { VBUS: 3 }; });
    const l = autoroute(light);
    expect(l.failed).toEqual([]);
    expect(said(apply(light, l), 'track-current')).toEqual([]);
  });

  it('the vias of a narrower supply hang together by short pieces of their own', () => {
    // 2.8 A: 0.85 mm wide, two vias. The second stands clear of the end of the track, and carries nothing unless it is joined.
    const p = produce(supply(2, (_, d) => d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5))), (d) => { d.board.rules.netCurrents = { VBUS: 2.8 }; });
    expect(trackWidthOf(p.board.rules, 'VBUS')).toBe(0.85);
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(4);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(r.tracks.filter((t) => t.width === 0.6 && Math.hypot(t.x2 - t.x1, t.y2 - t.y1) < 1).map((t) => t.layer).sort()).toEqual(['B.Cu', 'B.Cu', 'F.Cu', 'F.Cu']);
  });

  it('the first piece on a pad narrower than the track is no wider than fits there', () => {
    // A track of another net runs along one side of the pad at the clearance. The supply leaves at full width
    // further down, and the piece from the middle of the pad to there is half as wide.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 3, h: 1.5 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.tracks.push(wall('hug', 'F.Cu', 2, 4.925, 9, 4.925, 'OTHER'));
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(lines.filter((l) => l.includes('dropped'))).toEqual([]);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(r.tracks.some((t) => t.net === 'VBUS' && t.width < 1.85 && [t.x1, t.x2].includes(5) && [t.y1, t.y2].includes(6))).toBe(true);
  });

  it('a track to a small part does not end on another part the current goes through', () => {
    // The fuse sits behind a channel 2 mm long that only a thin track fits, too long for the 5 A. Up beside it,
    // nearer to the connector as the crow flies, is a resistor. A track from the connector to the resistor may be
    // thin near small pads, and would meet the fuse right behind the channel: it is not laid, and the fuse stays cut off.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 16.5, 6, 'VBUS');
      put('R1', 14.5, 2, 'VBUS', { w: 0.6, h: 0.6 });
      d.board.rules.netCurrents = { VBUS: 5 };
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        const w = (id: string, x1: number, y1: number, x2: number, y2: number) => d.board.tracks.push(wall(`${id}${layer}`, layer, x1, y1, x2, y2));
        w('t1', 13.5, 5.3, 15.5, 5.3);
        w('t2', 13.5, 6.7, 15.5, 6.7);
        w('v1', 13.5, 5.3, 13.5, 0.5);
        w('v2', 13.5, 6.7, 13.5, 11.5);
      }
    });
    const { r, lines } = traced(p);
    expect(lines.filter((l) => l.includes('taken out'))).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(false);
    expect(joined(done, 'F1.1', 'R1.1')).toBe(true);
    expect(r.failed.map((f) => f.why)).toEqual(['no room for copper good for the 5 A of VBUS']);
    expect(said(done, 'track-current')).toEqual([]);
  });

  it('the reason is said of the part that was cut off, not of whatever else is open on the net', () => {
    // Connector and first fuse are joined. A second fuse sits behind a gap, and a resistor in a box nothing leads into.
    const p = board(40, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 15, 6, 'VBUS', { w: 2, h: 2 });
      put('F2', 35, 6, 'VBUS', { w: 2, h: 2 });
      put('R1', 10, 2, 'VBUS', { w: 0.6, h: 0.6 });
      d.board.rules.netCurrents = { VBUS: 5 };
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        d.board.tracks.push(wall(`up${layer}`, layer, 25, 0.5, 25, 5.5), wall(`down${layer}`, layer, 25, 6.5, 25, 11.5));
        d.board.tracks.push(wall(`b1${layer}`, layer, 8.5, 0.6, 11.5, 0.6), wall(`b2${layer}`, layer, 11.5, 0.6, 11.5, 3.4), wall(`b3${layer}`, layer, 11.5, 3.4, 8.5, 3.4), wall(`b4${layer}`, layer, 8.5, 3.4, 8.5, 0.6));
      }
    });
    const r = autoroute(p);
    const open = r.failed.map((f) => [[f.from, f.to].find((l) => l === 'R1.1' || l === 'F2.1'), f.why]).sort();
    expect(open).toEqual([['F2.1', 'no room for copper good for the 5 A of VBUS'], ['R1.1', undefined]]);
    expect(joined(apply(p, r), 'J1.1', 'F1.1')).toBe(true);
  });
});

describe('where nothing the router lays can be right', () => {
  it('a width set by the person holds, and the copper is asked for what that width carries', () => {
    // 0.9 mm for 5 A: it carries 3 A. Laid at 0.9 mm with the two vias 3 A take, and left there: the check says it is thin.
    const p = produce(supply(2, (_, d) => d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5))), (d) => { d.board.rules.netWidths = { VBUS: 0.9 }; });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toEqual([]);
    expect(r.vias).toHaveLength(4);
    expect(r.tracks.filter((t) => t.net === 'VBUS').every((t) => t.width <= 0.9)).toBe(true);
    expect(said(apply(p, r), 'track-current')).toHaveLength(1);
  });

  it('a net with several chips is routed as any other, and stays as it comes out', () => {
    // A connector and two chips behind a slot 2 mm long, all with small pads: on the way to those a track may be
    // thin, and is, for longer than the 5 A allow. Nothing says how the chips share them, so there is no better way.
    // (A second supply on the board has its trunk, so the look at the end takes place.)
    const p = board(30, 14, 2, (put, d) => {
      put('J1', 7.5, 6, 'VBUS');
      put('U1', 12.5, 6, 'VBUS', { w: 0.5, h: 1 });
      put('U2', 12.5, 3, 'VBUS', { w: 0.5, h: 1 });
      put('J2', 5, 11.5, 'AUX', { w: 2, h: 2 });
      put('F2', 25, 11.5, 'AUX', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5, AUX: 2 };
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        for (const x of [9.6, 10.1, 10.6, 11.1]) d.board.tracks.push(wall(`up${x}${layer}`, layer, x, 0.5, x, 5.5), wall(`down${x}${layer}`, layer, x, 6.5, x, 9));
        d.board.tracks.push(wall(`across${layer}`, layer, 0.5, 9, 29.5, 9));
      }
    });
    const { r, lines } = traced(p);
    expect(r.failed).toEqual([]);
    expect(second(lines)).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'U1.1')).toBe(true);
    expect(said(done, 'track-current').map((m) => m.slice(0, 4))).toEqual(['VBUS']);
  });
});

describe('what stands in the end', () => {
  it('is judged by the rule check, and what that finds too thin is laid again', () => {
    // Three fuses side by side share the 5 A. The nearest is joined to the connector first, across a wall, by
    // what a third of the current takes: one via down and one up. Then the other two are joined to it, and all
    // 5 A have to go where a third was meant to. That route is taken out and laid again for what hangs on it now.
    const p = board(34, 12, 2, (put, d) => {
      put('J1', 11, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 18, 6, ['VBUS', 'LOAD'], { w: 1, h: 1.5, pitch: 2.5 });
      put('F2', 27, 3, ['VBUS', 'LOAD'], { w: 1, h: 1.5, pitch: 2.5 });
      put('F3', 27, 9, ['VBUS', 'LOAD'], { w: 1, h: 1.5, pitch: 2.5 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.tracks.push(wall('w', 'F.Cu', 14, 0.5, 14, 11.5));
    });
    const lines: string[] = [];
    const r = autoroute(p, { nets: ['VBUS'], trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.startsWith('VBUS: taken out again'))).toEqual(['VBUS: taken out again, the rule check finds it too thin for its current; it comes round again']);
    const done = apply(p, r);
    expect(said(done, 'track-current')).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(r.vias.filter((v) => v.x < 14)).toHaveLength(3);
    expect(r.vias.filter((v) => v.x > 14)).toHaveLength(3);
  });

  it('a single chip on the net is where its current goes', () => {
    // A connector and one chip: the copper between them is judged as between two parts, so it is laid as that.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('U1', 25, 6, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      gapAt(d, 8.5);
    });
    expect(autoroute(p).failed).toEqual([{ net: 'VBUS', from: 'J1.1', to: 'U1.1', why: 'no room for copper good for the 5 A of VBUS' }]);
    // With a second chip nothing says how they share it: the net is routed as any other.
    const two = produce(p, (d) => {
      d.board.components.push({ ...d.board.components[1], id: 'c-U2', ref: 'U2', y: 2.5 });
    });
    expect(autoroute(two).failed.map((f) => f.why)).toEqual([undefined]);
  });
});

describe('where the net has a pour', () => {
  it('each part drops into it by vias enough for what goes through it', () => {
    // A wall on the front between them: the way from the one to the other is through the pour on the back,
    // which a small part of the net on that side gives its copper (a pour that nothing touches has none).
    const p = supply(2, (put, d) => {
      d.board.zones.push({ id: 'z', net: 'VBUS', layer: 'B.Cu', pts: whole(30, 12) });
      d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5));
      put('C9', 15, 2, 'VBUS', { w: 0.6, h: 0.6, side: 'bottom' });
      put('A', 3, 10.5, 'S', { w: 0.6, h: 0.6 });
      put('B', 12, 10.5, 'S', { w: 0.6, h: 0.6 });
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    // Before the signal, though nets with a pour otherwise come last.
    expect(lines.findIndex((l) => l.startsWith('VBUS ')) < lines.findIndex((l) => l.startsWith('S '))).toBe(true);
    expect(lines.findIndex((l) => l.startsWith('VBUS '))).toBe(0);
    const done = apply(p, r);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(said(done, 'via-in-pad')).toEqual([]);
    for (const ref of ['J1', 'F1']) {
      const pad = copperItems(done).find((i) => i.label === `${ref}.1`)!;
      expect(r.vias.filter((v) => primPointGap(pad.prim, v.x, v.y) < 3)).toHaveLength(3);
    }
  });

  it('a part with two pads shares it between them', () => {
    // The connector has two pads 6 mm apart: each takes half, which is two vias, not three.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 6, 6, ['VBUS', 'VBUS'], { w: 1.5, h: 1.5, pitch: 6, rot: 90 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'z', net: 'VBUS', layer: 'B.Cu', pts: whole(30, 12) });
      d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5), wall('v', 'F.Cu', 2, 6, 10, 6));
      put('C9', 15, 2, 'VBUS', { w: 0.6, h: 0.6, side: 'bottom' });
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(said(done, 'track-current')).toEqual([]);
    expect(said(done, 'via-in-pad')).toEqual([]);
    for (const [label, n] of [['J1.1', 2], ['J1.2', 2], ['F1.1', 3]] as const) {
      const pad = copperItems(done).find((i) => i.label === label)!;
      expect(r.vias.filter((v) => primPointGap(pad.prim, v.x, v.y) < 2.5)).toHaveLength(n);
    }
  });
});

describe('where the net has a pour, and the pads of a part lie side by side', () => {
  it('what the one pad drops into the pour through is not left to carry what the next brings', () => {
    // A transistor with three pads 1.3 mm apart, a third of the 5 A each: one via would do for the first, and
    // the second and third do not hang on it.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 8, 6, ['VBUS', 'VBUS', 'VBUS'], { w: 0.8, h: 1.6, pitch: 1.3 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      put('C9', 15, 2, 'VBUS', { w: 0.6, h: 0.6, side: 'bottom' });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'z', net: 'VBUS', layer: 'B.Cu', pts: whole(30, 12) });
      d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 11.5));
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    expect(r.vias.filter((v) => v.x < 12).length).toBeGreaterThanOrEqual(3);
  });

  it('a part that cannot get into the pour by vias enough is not let in by one', () => {
    // The pour is inside the board. On the back, tracks of another net make a mesh below the connector, 1.5 mm
    // wide: in each of its squares one via fits and no second beside it. A resistor drops into the pour by its one via.
    const p = produce(board(30, 12, 4, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      put('R1', 9, 7, 'VBUS', { w: 0.6, h: 0.6 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'z', net: 'VBUS', layer: 'In1.Cu', pts: whole(30, 12) });
      d.board.tracks.push(wall('w', 'F.Cu', 12, 0.5, 12, 11.5));
      for (let k = 0; k < 8; k++) d.board.tracks.push(wall(`r${k}`, 'B.Cu', 0.75, 0.75 + k * 1.5, 11.25, 0.75 + k * 1.5, 'OTHER'), wall(`c${k}`, 'B.Cu', 0.75 + k * 1.5, 0.75, 0.75 + k * 1.5, 11.25, 'OTHER'));
    }), (d) => {
      d.footprints.PIN = PIN;
      d.board.components.push({ id: 'c-C9', ref: 'C9', value: '', footprintId: 'PIN', x: 20, y: 2, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const r = autoroute(p);
    const done = apply(p, r);
    expect(joined(done, 'R1.1', 'C9.1')).toBe(true);
    expect(joined(done, 'J1.1', 'C9.1')).toBe(false);
    expect(r.failed.map((f) => f.why)).toEqual(['no room for copper good for the 5 A of VBUS']);
    expect(said(done, 'track-current')).toEqual([]);
  });
});

describe('the ground pads of parts that carry a current', () => {
  /** A connector with a supply pad and a ground pad, a fuse, a ground pour on the back and a small part on ground. */
  const grounded = (more: (put: Put, d: Project) => void = () => {}, ground: Opts = { w: 1, h: 1.5, pitch: 3 }): Project =>
    board(30, 14, 2, (put, d) => {
      put('J1', 5, 7, ['VBUS', 'GND'], { ...ground, rot: 90 });
      put('F1', 25, 5.5, 'VBUS', { w: 2, h: 2 });
      put('R5', 25, 11, 'GND', { w: 0.6, h: 0.6 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 14) });
      more(put, d);
    });
  const near = (p: Project, r: AutorouteResult, label: string, reach = 1.5) => {
    const pad = copperItems(p).find((i) => i.label === label)!;
    return r.vias.filter((v) => v.net === 'GND' && primPointGap(pad.prim, v.x, v.y) < reach);
  };
  /**
   * The same with the small part right beside the connector's ground pad: the two are joined by a short track on the
   * front, and nothing else of ground is there to meet in the pour on the back, so no route goes down into it.
   */
  const beside = (p: Project): Project =>
    produce(p, (d) => {
      const pad = copperItems(p).find((i) => i.label === 'J1.2')!;
      Object.assign(d.board.components.find((c) => c.ref === 'R5')!, { x: pad.x + 2, y: pad.y });
    });

  it('get vias of their own into the ground pour, as many as carry it back', () => {
    const p = grounded();
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(r.ungrounded).toBeUndefined();
    // They are set when the supply stands and before anything else is laid, and are not counted as connections.
    expect(lines.slice(0, 3).map((l) => l.split(':')[0])).toEqual(['VBUS J1.1 > F1.1', 'ground vias for J1.2', 'GND via > R5.1']);
    expect(r.groundVias).toBe(3);
    expect(r.routed).toBe(2);
    // 5 A come in through the connector: three vias beside its ground pad. The resistor has the one it needs to be joined at all.
    expect(near(p, r, 'J1.2')).toHaveLength(3);
    expect(near(p, r, 'R5.1')).toHaveLength(1);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'via-in-pad')).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'loose-via' || v.code === 'loose-track')).toEqual([]);
    // A second run finds them there and adds nothing.
    expect(autoroute(done).vias).toEqual([]);
  });

  it('get them inside a pad that is large enough to be there for the heat', () => {
    const p = grounded(() => {}, { w: 3, h: 3, pitch: 5 });
    const r = autoroute(p);
    const pad = copperItems(p).find((i) => i.label === 'J1.2')!.bbox;
    const inPad = r.vias.filter((v) => v.net === 'GND' && v.x - v.dia / 2 >= pad.x1 && v.x + v.dia / 2 <= pad.x2 && v.y - v.dia / 2 >= pad.y1 && v.y + v.dia / 2 <= pad.y2);
    expect(inPad).toHaveLength(3);
    expect(r.ungrounded).toBeUndefined();
    expect(said(apply(p, r), 'via-in-pad')).toEqual([]);
  });

  it('get them between the pads of a row where there is no place beside any one of them', () => {
    // A connector with five narrow pads in a row, the middle three on ground, and tracks of other nets across both
    // ends of the row: beside any one ground pad, clear of its neighbours' solder, there is nowhere to go. Between
    // two of them there is: the via lies on both with its copper, and its hole between them.
    const p = plugged();
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.ungrounded).toBeUndefined();
    expect(r.groundVias).toBeGreaterThan(0);
    // One: it lies within reach of all three pads, and each was to have one.
    const mine = r.vias.filter((v) => v.net === 'GND');
    expect(mine).toHaveLength(1);
    expect(r.groundVias).toBe(1);
    // Midway between two of the three, within the length of the pads.
    for (const v of mine) {
      expect(Math.min(Math.abs(v.x - 7.675), Math.abs(v.x - 8.325))).toBeLessThan(0.05);
      expect(Math.abs(v.y - 7)).toBeLessThan(0.45);
    }
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'via-in-pad')).toEqual([]);
    expect(joined(done, 'J1.2', 'J1.3') && joined(done, 'J1.3', 'J1.4')).toBe(true);
  });

  it('share them among the ground pads of the part, and a chip that only may carry the current gets none', () => {
    const p = board(30, 14, 2, (put, d) => {
      put('J1', 5, 7, ['GND', 'VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3, rot: 90 });
      put('F1', 25, 4, 'VBUS', { w: 2, h: 2 });
      put('U1', 25, 10, ['VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 14) });
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    // Three vias carry the 5 A back: two at each of the two pads.
    expect(near(p, r, 'J1.1', 1.3)).toHaveLength(2);
    expect(near(p, r, 'J1.3', 1.3)).toHaveLength(2);
    expect(r.groundVias).toBe(4);
    // The chip's ground pad is joined like any pad: one via at most.
    expect(near(p, r, 'U1.2', 1.3).length).toBeLessThanOrEqual(1);
  });

  it('are those of a chip too where the chip is all the current goes to: it comes back through its ground pad', () => {
    // No fuse: the connector brings 5 A and the chip uses them up. The rule check holds the ground to that, and the
    // router gives the chip's ground pad the three vias it takes, as it gives the connector's.
    const p = board(30, 14, 2, (put, d) => {
      put('J1', 5, 7, ['VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3, rot: 90 });
      put('U1', 25, 7, ['VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3, rot: 90 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 14) });
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.ungrounded).toBeUndefined();
    expect(near(p, r, 'J1.2')).toHaveLength(3);
    expect(near(p, r, 'U1.2')).toHaveLength(3);
    const done = apply(p, r);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'track-current')).toEqual([]);
    // With one via at the chip the check would speak of the way back.
    const one = produce(done, (d) => {
      const pad = copperItems(done).find((i) => i.label === 'U1.2')!, own = d.board.vias.filter((v) => v.net === 'GND' && primPointGap(pad.prim, v.x, v.y) < 1.5).slice(1).map((v) => v.id);
      d.board.vias = d.board.vias.filter((v) => !own.includes(v.id));
    });
    expect(said(one, 'track-current').join(' ')).toMatch(/^GND: up to 5 A come back through U1\.2, and the copper between it and J1\.2 is good for about 1\.9 A/);
  });

  it('are set in their turn only where the part is one whose supply goes first, and at the end of the round otherwise', () => {
    /** Where in the first round the ground vias were set, and where the last connection was laid. */
    const turn = (q: Project): { vias: number; last: number } => {
      const { lines } = traced(q);
      const round = lines.slice(0, lines.findIndex((l) => l.startsWith('round 1')));
      return { vias: round.findIndex((l) => l.startsWith('ground vias for')), last: round.map((l, i) => (l.includes(': routed') ? i : -1)).filter((i) => i >= 0).pop()! };
    };
    // One ampere through the connector: one via, when everything else is laid.
    const light = produce(beside(grounded()), (d) => { d.board.rules.netCurrents = { VBUS: 1 }; });
    expect(turn(light).vias).toBeGreaterThan(turn(light).last);
    expect(near(light, autoroute(light), 'J1.2')).toHaveLength(1);
    expect(autoroute(light).groundVias).toBe(1);
    expect(turn(grounded()).vias).toBeLessThan(turn(grounded()).last);
    // A regulator's power parts get theirs at the end, as they always did, unless what it carries puts it first.
    const bare = stepDown();
    const supplyBoard = produce(bare, (d) => applyPlacement(d, autoplace(bare, { seed: 1 }).placed));
    const plain = turn(supplyBoard);
    expect(plain.vias).toBeGreaterThan(plain.last);
    const loaded = turn(produce(supplyBoard, (d) => { d.board.rules.netCurrents = { '+3V3': 3 }; }));
    expect(loaded.vias).toBeGreaterThan(-1);
    expect(loaded.vias).toBeLessThan(loaded.last);
  });

  it('get more than the rule gives where the rule check will ask for more: a regulator\'s ground pin by its current', () => {
    // The ground pin of a step-down regulator gets two vias by rule. At 8 A out of it the coil's current goes round
    // by that pin for 34 % of the time, 4.7 A in effect, which take three: three are set, or the pad is said to be short of them.
    const bare = stepDown();
    const placed = produce(bare, (d) => applyPlacement(d, autoplace(bare, { seed: 1 }).placed));
    expect(Math.ceil((3 * Math.sqrt(1 - 3.3 / 5)) / viaAmps(0.3))).toBe(1);
    expect(Math.ceil((8 * Math.sqrt(1 - 3.3 / 5)) / viaAmps(0.3))).toBe(3);
    const routed = (amps: number) => {
      const p = produce(placed, (d) => { d.board.rules.netCurrents = { '+3V3': amps }; });
      return { p, r: autoroute(p) };
    };
    /** Whether the pad has so many vias of its own after routing, or was said not to have found room for them. */
    const has = (amps: number, count: number): boolean => {
      const { p, r } = routed(amps);
      return (r.ungrounded ?? []).includes('U1.2') || !groundShort(apply(p, r), [{ label: 'U1.2', net: 'GND', count }]).length;
    };
    expect(has(3, 2)).toBe(true);
    expect(has(3, 3)).toBe(false);
    expect(has(8, 3)).toBe(true);
    // And no more than that: what the rule gave is not raised by the 5.9 A that go in at the chip's supply pin.
    expect(has(8, 4)).toBe(false);
    // One via more than at 3 A, where the current asks for one and the rule's two stand.
    expect(routed(8).r.groundVias! - routed(3).r.groundVias!).toBe(1);
  });

  it('get only as many as lie wholly on such a pad', () => {
    // 1.8 mm square: one via in the middle, and no second beside it that would not hang over the rim.
    const p = grounded(() => {}, { w: 1.8, h: 1.8, pitch: 4 });
    const r = autoroute(p);
    expect(near(p, r, 'J1.2', 0.05).map((v) => [v.x, v.y])).toEqual([[5, 5]]);
    expect(r.groundVias).toBe(1);
    expect(r.ungrounded).toEqual(['J1.2']);
    // It is said with how many the pad has of how many it was to have: one of several is not none.
    expect(r.groundLack).toHaveLength(1);
    expect(r.groundLack![0]).toMatchObject({ label: 'J1.2', have: 1 });
    expect(r.groundLack![0].count).toBeGreaterThan(1);
  });

  // A board so large that setting a round up uses more than the least work a round is given: nothing gets routed.
  const large = (more: (put: Put, d: Project) => void = () => {}): Project =>
    board(100, 60, 4, (put, d) => {
      put('J1', 5, 7, ['VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3, rot: 90 });
      put('F1', 25, 5.5, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(100, 60) });
      more(put, d);
    });

  it('are set at the end when the work ran out before', () => {
    const p = large();
    const r = autoroute(p, { timeBudgetMs: 1 });
    expect(r.timedOut).toBe(true);
    expect(r.tracks.filter((t) => t.net === 'VBUS')).toEqual([]);
    expect(near(p, r, 'J1.2')).toHaveLength(3);
    expect(r.groundVias).toBe(3);
  });

  it('are not set where that would cut something else apart', () => {
    // Inside the board a strip of another net's pour, 0.7 mm wide, joins two of its pins, and passes below the only
    // side of the ground pad that the front leaves free. A via there cuts it.
    const strip = (more: (put: Put, d: Project) => void = () => {}): Project => produce(large((put, d) => {
      d.board.zones.push({ id: 'x', net: 'X', layer: 'In1.Cu', pts: [5.9, 1, 6.6, 1, 6.6, 13, 5.9, 13] });
      const f = (id: string, x1: number, y1: number, x2: number, y2: number) => d.board.tracks.push(wall(id, 'F.Cu', x1, y1, x2, y2, 'OTHER'));
      f('n', 3.75, 4.5, 9, 4.5);
      f('w', 3.75, 4.5, 3.75, 6.5);
      f('s', 3.75, 6.5, 9, 6.5);
      more(put, d);
    }), (d) => {
      d.footprints.PIN = PIN;
      for (const [ref, y] of [['X1', 2], ['X2', 12]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'PIN', x: 6.25, y, rot: 0, side: 'top', padNets: { 1: 'X' } });
    });
    const p = strip();
    expect(joined(p, 'X1.1', 'X2.1')).toBe(true);
    // Whether they are set in their turn or at the end of a round that ran out of work.
    for (const opts of [{ nets: ['VBUS', 'GND'] }, { timeBudgetMs: 1 }]) {
      const r = autoroute(p, opts);
      expect(joined(apply(p, r), 'X1.1', 'X2.1')).toBe(true);
      expect(r.vias).toEqual([]);
      expect(r.ungrounded).toEqual(['J1.2']);
      expect(r.groundVias).toBeUndefined();
    }
    // Without the strip two vias stand there, as many as the front leaves room for: one short of the three.
    const free = produce(p, (d) => { d.board.zones = d.board.zones.filter((z) => z.id !== 'x'); });
    const f = autoroute(free, { timeBudgetMs: 1 });
    expect(near(free, f, 'J1.2')).toHaveLength(2);
    expect(f.ungrounded).toEqual(['J1.2']);
    // The pads are tried one by one. A second connector far off keeps its three, though with them the two ground
    // pads are joined, which is one connection fewer on the board for the one that the strip would lose.
    const two = strip((put) => put('J2', 60, 30, ['VBUS', 'GND'], { w: 1, h: 1.5, pitch: 3, rot: 90 }));
    const t = autoroute(two, { timeBudgetMs: 1 });
    expect(joined(apply(two, t), 'X1.1', 'X2.1')).toBe(true);
    expect(near(two, t, 'J1.2')).toEqual([]);
    expect(near(two, t, 'J2.2')).toHaveLength(3);
    expect(t.ungrounded).toEqual(['J1.2']);
    expect(t.groundVias).toBe(3);
  });

  it('say so where there is no room beside the pad', () => {
    // Copper of another net on the back, all round below the ground pad.
    const p = grounded((_, d) => {
      for (let k = 0; k < 9; k++) d.board.tracks.push(wall(`b${k}`, 'B.Cu', 1.5, 3.5 + k * 0.5, 8.5, 3.5 + k * 0.5, 'OTHER', 0.3));
    });
    const r = autoroute(p, { nets: ['VBUS', 'GND'] });
    expect(near(p, r, 'J1.2', 1.3)).toEqual([]);
    expect(r.ungrounded).toEqual(['J1.2']);
    expect(r.groundLack).toHaveLength(1);
    expect(r.groundLack![0]).toMatchObject({ label: 'J1.2', have: 0 });
  });

  it('none where no current is known, and none for a part that carries little', () => {
    const none = produce(beside(grounded()), (d) => { d.board.rules.netCurrents = {}; });
    // The pad is joined to the resistor by a track on the front, as any pad would be.
    expect(near(none, autoroute(none), 'J1.2')).toEqual([]);
    const little = produce(beside(grounded()), (d) => { d.board.rules.netCurrents = { VBUS: 0.5 }; });
    expect(near(little, autoroute(little), 'J1.2')).toEqual([]);
    // With the resistor at the far end of the board the two meet in the pour on the back, each by the one via any
    // pad gets to be joined at all: still none that is there for a current.
    const far = produce(grounded(), (d) => { d.board.rules.netCurrents = {}; });
    const r = autoroute(far);
    expect(r.failed).toEqual([]);
    expect(near(far, r, 'J1.2')).toHaveLength(1);
    expect(near(far, r, 'R5.1')).toHaveLength(1);
    expect(r.groundVias).toBeUndefined();
    expect(r.tracks.filter((t) => t.net === 'GND').every((t) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1) < 1.5)).toBe(true);
  });
});

describe('vias for a pad that is named', () => {
  it('are for that pad only where it lies near the place given', () => {
    // A regulator's capacitors are named with the regulator: the same pad far from it is somebody else's.
    const p = board(40, 12, 2, (put, d) => {
      put('C1', 5, 6, 'GND');
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(40, 12) });
      put('T', 35, 6, 'GND', { side: 'bottom' });
    });
    const fits = roomOn(p);
    expect(groundVias(p, [{ label: 'C1.1', net: 'GND', count: 1, near: { x: 25, y: 6, reach: 15 } }], fits).made).toEqual([]);
    expect(groundShort(p, [{ label: 'C1.1', net: 'GND', count: 1, near: { x: 25, y: 6, reach: 15 } }])).toEqual([]);
    const here = groundVias(p, [{ label: 'C1.1', net: 'GND', count: 1, near: { x: 15, y: 6, reach: 15 } }], fits).made;
    expect(here.map((m) => [m.label, m.vias.length, m.tracks.length])).toEqual([['C1.1', 1, 1]]);
    expect(groundShort(p, [{ label: 'C1.1', net: 'GND', count: 1, near: { x: 15, y: 6, reach: 15 } }])).toEqual(['C1.1']);
    // A pad without a pour of its net on another layer is asked for nothing.
    expect(groundShort(produce(p, (d) => { d.board.zones = []; }), [{ label: 'C1.1', net: 'GND', count: 1 }])).toEqual([]);
  });

  it('are set where there is a place for them and nowhere else, however many are asked for', () => {
    const made = (p: Project, label: string, count: number) => {
      const all = groundVias(p, [{ label, net: 'GND', count }], roomOn(p)).made;
      const done = produce(p, (d) => {
        for (const m of all) {
          d.board.tracks.push(...m.tracks);
          d.board.vias.push(...m.vias);
        }
      });
      return { got: all.flatMap((m) => m.vias), done, pad: copperItems(p).find((i) => i.label === label)! };
    };
    // The row of five: one is asked for the middle pad and one is set; twelve are asked for, and there is room
    // between it and its neighbours only.
    expect(made(plugged(), 'J1.3', 1).got).toHaveLength(1);
    const row = made(plugged(), 'J1.3', 12);
    expect(row.got.length).toBeGreaterThan(1);
    expect(row.got.length).toBeLessThan(12);
    expect(errors(row.done)).toEqual([]);
    expect(said(row.done, 'via-in-pad')).toEqual([]);
    // A row of small square pads, 0.75 mm apart: the place between two of them is further from the middle of a
    // pad than the pad reaches, and is found all the same.
    const small: FootprintDef = {
      id: 'ROW3', name: 'ROW3', graphics: [], smd: true,
      pads: [-1.5, -0.75, 0, 0.75, 1.5].map((x, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x, y: 0, w: 0.4, h: 0.4 })),
    };
    const squares = made(board(20, 14, 2, (_, d) => {
      d.footprints[small.id] = small;
      d.board.components.push({ id: 'c-J2', ref: 'J2', value: '', footprintId: small.id, x: 10, y: 7, rot: 0, side: 'top', padNets: { 1: 'SIG', 2: 'GND', 3: 'GND', 4: 'GND', 5: 'SIG2' } });
      d.board.tracks.push(wall('above', 'F.Cu', 7.9, 6.35, 12.1, 6.35, 'SIG'), wall('below', 'F.Cu', 7.9, 7.65, 12.1, 7.65, 'SIG2'));
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(20, 14) });
    }), 'J2.3', 2);
    // (With its hole 0.05 mm into the pad it is for, which is what counts as touching its rim.)
    expect(squares.got.map((v) => [Math.round(Math.abs(v.x - 10) * 100) / 100, v.y])).toEqual([[0.3, 7], [0.3, 7]]);
    expect(new Set(squares.got.map((v) => Math.sign(v.x - 10))).size).toBe(2);
    expect(errors(squares.done)).toEqual([]);
    expect(said(squares.done, 'via-in-pad')).toEqual([]);
    // A long narrow pad with other copper under it on the back, so that a via fits only 1.55 mm and more from its
    // long sides: that is further from it than a via of its own may be (1.5 mm), and none is set.
    const lone = made(board(20, 14, 2, (put, d) => {
      put('C1', 10, 7, 'GND', { w: 0.3, h: 1.2 });
      put('W', 18, 12, 'WALL');
      d.board.tracks.push(wall('under', 'B.Cu', 10, 6.4, 10, 7.6, 'WALL', 2.38));
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(20, 14) });
    }), 'C1.1', 4);
    expect(lone.got).toEqual([]);
    // With the other copper a little narrower there are places 1.45 mm from the pad, and they are taken.
    const nearer = made(board(20, 14, 2, (put, d) => {
      put('C1', 10, 7, 'GND', { w: 0.3, h: 1.2 });
      put('W', 18, 12, 'WALL');
      d.board.tracks.push(wall('under', 'B.Cu', 10, 6.4, 10, 7.6, 'WALL', 2.2));
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(20, 14) });
    }), 'C1.1', 4);
    expect(nearer.got.length).toBeGreaterThan(1);
    expect(errors(nearer.done)).toEqual([]);
    const off = nearer.got.map((v) => primPointGap(nearer.pad.prim, v.x, v.y));
    expect(Math.min(...off)).toBeGreaterThan(1.4);
    expect(Math.max(...off)).toBeLessThanOrEqual(0.3 + 1.2 + 1e-6);
    // A pad that is there for the heat: every one of them inside it, and none beside it when it is full.
    const hot = made(board(20, 14, 2, (put, d) => {
      put('U1', 10, 7, 'GND', { w: 2.4, h: 2.4 });
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(20, 14) });
    }), 'U1.1', 40);
    expect(hot.got.length).toBeGreaterThan(3);
    expect(hot.got.length).toBeLessThan(40);
    expect(hot.got.every((v) => Math.abs(v.x - 10) <= 1.2 - v.dia / 2 + 1e-6 && Math.abs(v.y - 7) <= 1.2 - v.dia / 2 + 1e-6)).toBe(true);
    expect(errors(hot.done)).toEqual([]);
    expect(runDrc(hot.done).filter((v) => v.code === 'loose-via')).toEqual([]);
    // A pour that lies to one side of the pad only: the vias go where it is, though the places on the other side come first.
    const west = made(board(20, 14, 2, (put, d) => {
      put('C1', 10, 7, 'GND', { w: 0.5, h: 0.5 });
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: [0.5, 0.5, 9.6, 0.5, 9.6, 13.5, 0.5, 13.5] });
    }), 'C1.1', 2);
    expect(west.got).toHaveLength(2);
    expect(west.got.every((v) => v.x < 9.6)).toBe(true);
    expect(errors(west.done)).toEqual([]);
  });
});

describe('vias set beside another afterwards', () => {
  it('keep off solder pads, of their own net too', () => {
    // A track 2 mm wide comes down through a via right beside a small pad of its own net, on the side the next via would go.
    const p = board(20, 12, 2, (put, d) => {
      put('A', 4, 6, 'P', { w: 2, h: 2 });
      put('S', 9.38, 6, 'P', { w: 0.5, h: 0.5 });
      put('B', 16, 9.5, 'P', { side: 'bottom' });
      d.board.zones.push({ id: 'z', net: 'P', layer: 'B.Cu', pts: whole(20, 12) });
    });
    const one: AutorouteResult = { tracks: [{ id: 'w', net: 'P', layer: 'F.Cu', width: 2, x1: 4, y1: 6, x2: 10, y2: 6 }], vias: [{ id: 'v', net: 'P', x: 10, y: 6, dia: 0.6, drill: 0.3 }], routed: 1, failed: [], timedOut: false };
    const more = moreVias(p, one);
    const pad = copperItems(p).find((i) => i.label === 'S.1')!;
    expect(more.vias.length).toBeGreaterThan(1);
    expect(more.vias.every((v) => primPointGap(pad.prim, v.x, v.y) >= v.drill / 2)).toBe(true);
    expect(said(apply(p, more), 'via-in-pad')).toEqual([]);
    // Without the pad a via stands exactly there.
    const free = produce(p, (d) => { d.board.components = d.board.components.filter((c) => c.ref !== 'S'); });
    expect(moreVias(free, one).vias.some((v) => v.x === 9.38 && v.y === 6)).toBe(true);
  });

  it('are not kept where they cut a pour of another net apart', () => {
    // Inside the board a strip of another net joins two of its pins and passes below the via: the via leaves
    // 0.6 mm of it standing, and the next one beside it would take that too.
    const p = produce(board(20, 12, 4, (put, d) => {
      put('A', 4, 6, 'P', { w: 2, h: 2 });
      put('B', 16, 9.5, 'P', { side: 'bottom' });
      d.board.zones.push({ id: 'z', net: 'P', layer: 'B.Cu', pts: whole(20, 12) }, { id: 'x', net: 'X', layer: 'In1.Cu', pts: [8.9, 1, 10.6, 1, 10.6, 11, 8.9, 11] });
    }), (d) => {
      d.footprints.PIN = PIN;
      for (const [ref, y] of [['X1', 2], ['X2', 10]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'PIN', x: 9.4, y, rot: 0, side: 'top', padNets: { 1: 'X' } });
    });
    const one: AutorouteResult = { tracks: [{ id: 'w', net: 'P', layer: 'F.Cu', width: 2, x1: 4, y1: 6, x2: 10, y2: 6 }], vias: [{ id: 'v', net: 'P', x: 10, y: 6, dia: 0.6, drill: 0.3 }], routed: 1, failed: [], timedOut: false };
    expect(joined(apply(p, one), 'X1.1', 'X2.1')).toBe(true);
    const more = moreVias(p, one);
    expect(joined(apply(p, more), 'X1.1', 'X2.1')).toBe(true);
    expect(more.vias).toHaveLength(1);
    expect(more.tracks).toHaveLength(1);
    // Without the strip all four are set.
    const free = produce(p, (d) => { d.board.zones = d.board.zones.filter((z) => z.id !== 'x'); });
    expect(moreVias(free, one).vias).toHaveLength(4);
    // A strip that only the third of them would cut: the two before it stay.
    const across = produce(free, (d) => {
      d.board.zones.push({ id: 'y', net: 'X', layer: 'In1.Cu', pts: [1, 6.7, 19, 6.7, 19, 7.1, 1, 7.1] });
      d.board.components = d.board.components.filter((c) => !c.ref.startsWith('X'));
      for (const [ref, x] of [['X1', 1.3], ['X2', 18.5]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'PIN', x, y: 6.9, rot: 0, side: 'top', padNets: { 1: 'X' } });
    });
    expect(joined(apply(across, one), 'X1.1', 'X2.1')).toBe(true);
    const kept = moreVias(across, one);
    expect(kept.vias.map((v) => [v.x, v.y])).toEqual([[10, 6], [9.38, 6], [10, 5.38]]);
    expect(joined(apply(across, kept), 'X1.1', 'X2.1')).toBe(true);
  });

  it('count the ones that stand there already', () => {
    const p = board(20, 12, 2, (put, d) => {
      put('A', 4, 6, 'P', { w: 2, h: 2 });
      put('B', 16, 9.5, 'P', { side: 'bottom' });
      d.board.zones.push({ id: 'z', net: 'P', layer: 'B.Cu', pts: whole(20, 12) });
    });
    const via = (id: string, x: number, y: number) => ({ id, net: 'P', x, y, dia: 0.6, drill: 0.3 });
    const group: AutorouteResult = { tracks: [{ id: 'w', net: 'P', layer: 'F.Cu', width: 2, x1: 4, y1: 6, x2: 10, y2: 6 }], vias: [via('v', 10, 6), via('v+1', 10.75, 6), via('v+2', 10, 6.75), via('v+3', 10.75, 6.75)], routed: 1, failed: [], timedOut: false };
    expect(moreVias(p, group)).toBe(group);
    // Three of the four that the width asks for: one more.
    const three = { ...group, vias: group.vias.slice(0, 3) };
    expect(moreVias(p, three).vias).toHaveLength(4);
    // Two that the router counted by the current (the mark in their ids says so) are left at two.
    const byCurrent = { ...group, vias: [via('v+0', 10, 6), via('v+0+1', 10.75, 6)] };
    expect(moreVias(p, byCurrent)).toBe(byCurrent);
    // A via of the net 5 mm off is not beside this one.
    const far = produce(p, (d) => { d.board.vias.push(via('far', 15, 6)); });
    const one = { ...group, vias: group.vias.slice(0, 1) };
    expect(moreVias(far, one).vias).toHaveLength(4);
  });
});

describe('a pad that takes none of the net\'s current', () => {
  /** The tracks of a net that touch a pad. */
  const onPad = (p: Project, r: AutorouteResult, label: string): Track[] => {
    const pad = copperItems(p).find((i) => i.label === label)!;
    return r.tracks.filter((t) => t.net === pad.net && pad.layers.includes(t.layer) && [[t.x1, t.y1], [t.x2, t.y2]].some(([x, y]) => primPointGap(pad.prim, x, y) <= 0));
  };
  /** The tracks of VBUS that leave the line between the connector and the fuse: the way to whatever lies below it. */
  const aside = (r: AutorouteResult): Track[] => r.tracks.filter((t) => t.net === 'VBUS' && Math.max(t.y1, t.y2) > 6.8);

  it('is joined by a thin track, whatever width the current asks for', () => {
    // A test point below the line from the connector to the fuse: once those two are joined, the point hangs on them alone.
    const p = supply(2, (put) => put('TP1', 15, 10, 'VBUS'));
    const thin = p.board.rules.trackWidth;
    expect(trackWidthOf(p.board.rules, 'VBUS')).toBeGreaterThan(4 * thin);
    const r = autoroute(p);
    const q = apply(p, r);
    expect(r.failed).toEqual([]);
    expect(errors(q)).toEqual([]);
    expect(joined(q, 'TP1.1', 'J1.1')).toBe(true);
    expect(aside(r).length).toBeGreaterThan(0);
    expect(aside(r).every((t) => t.width === thin)).toBe(true);
    // The trunk is as wide as ever, and the check has nothing against the board.
    expect(r.tracks.some((t) => t.net === 'VBUS' && t.width === trackWidthOf(p.board.rules, 'VBUS'))).toBe(true);
    expect(said(q, 'track-current')).toEqual([]);
    // The same pad as a capacitor takes what comes: it is joined at the width of the net, narrowing only at its pad.
    const cap = supply(2, (put) => put('C8', 15, 10, 'VBUS'));
    const wide = autoroute(cap);
    expect(Math.max(...aside(wide).map((t) => t.width))).toBeGreaterThan(thin);
  });

  it('keeps the width of the net where a width was set for it, all but the link to such a pad', () => {
    const p = supply(2, (put, d) => {
      put('TP1', 15, 10, 'VBUS');
      d.board.rules.netWidths = { VBUS: 1.2 };
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(aside(r).every((t) => t.width === p.board.rules.trackWidth)).toBe(true);
    expect(r.tracks.filter((t) => t.net === 'VBUS' && Math.max(t.y1, t.y2) <= 6.8).every((t) => t.width === 1.2)).toBe(true);
    // A width set below the ordinary one holds for the link too, as it does for everything of the net.
    const fine = supply(2, (put, d) => {
      put('TP1', 15, 10, 'VBUS');
      d.board.rules.netWidths = { VBUS: 0.18 };
    });
    expect(fine.board.rules.trackWidth).toBeGreaterThan(0.18);
    const laid = autoroute(fine);
    expect(aside(laid).length).toBeGreaterThan(0);
    expect(laid.tracks.every((t) => t.width === 0.18)).toBe(true);
  });

  it('is left at the width of the net where something else is joined through it', () => {
    // A capacitor beyond the test point, nearer to it than to anything else: the way to the capacitor leads over
    // the point, and is not made thin for the point's sake.
    const p = supply(2, (put) => {
      put('TP1', 15, 8.5, 'VBUS');
      put('C8', 15, 10.5, 'VBUS');
    });
    const r = autoroute(p);
    const q = apply(p, r);
    expect(r.failed).toEqual([]);
    expect(joined(q, 'C8.1', 'J1.1')).toBe(true);
    // Neither the way from the line to the point nor the way on to the capacitor is thin, whichever was laid first.
    const thin = p.board.rules.trackWidth;
    const above = r.tracks.filter((t) => t.net === 'VBUS' && Math.max(t.y1, t.y2) > 6.8 && Math.max(t.y1, t.y2) <= 8.6);
    const below = r.tracks.filter((t) => t.net === 'VBUS' && Math.max(t.y1, t.y2) > 9);
    expect(above.length).toBeGreaterThan(0);
    expect(below.length).toBeGreaterThan(0);
    expect(Math.max(...above.map((t) => t.width))).toBeGreaterThan(thin);
    expect(Math.max(...below.map((t) => t.width))).toBeGreaterThan(thin);
    expect(onPad(p, r, 'TP1.1').length).toBeGreaterThan(0);
  });

  it('is no wider than twice the pad where it is a branch off a known current to a small pad', () => {
    // The pin of a chip, 0.3 mm wide, below the line from the connector to the fuse: nothing says what it takes, and
    // its lead cannot take 5 A. Twice its width is 0.6 mm; of the widths the router has (thin, ordinary, half the
    // trunk, the trunk) the widest below that is the ordinary one.
    const p = supply(2, (put) => put('U5', 15, 10, 'VBUS', { w: 0.3, h: 0.8 }));
    const r = autoroute(p);
    const q = apply(p, r);
    const widest = (x: AutorouteResult): number => Math.max(...aside(x).map((t) => t.width));
    expect(r.failed).toEqual([]);
    expect(errors(q)).toEqual([]);
    expect(joined(q, 'U5.1', 'J1.1')).toBe(true);
    expect(widest(r)).toBe(p.board.rules.trackWidth);
    expect(said(q, 'track-current')).toEqual([]);
    // A pad of half a millimetre takes a branch of one: half the width of the trunk is the widest below that.
    const half = autoroute(supply(2, (put) => put('U5', 15, 10, 'VBUS', { w: 0.5, h: 0.8 })));
    expect(half.failed).toEqual([]);
    expect(widest(half)).toBeGreaterThan(0.8);
    expect(widest(half)).toBeLessThanOrEqual(1);
    // A pad of a millimetre takes a branch of two, which is the width of the net.
    const full = autoroute(supply(2, (put) => put('U5', 15, 10, 'VBUS', { w: 1, h: 1 })));
    expect(widest(full)).toBe(1.85);
    // A small pad with a larger one behind it, which is joined through it: both pieces go by the small one, the
    // narrower of the two pads the piece between them ends on.
    const two = supply(2, (put) => {
      put('U5', 14, 10, 'VBUS', { w: 0.3, h: 0.8 });
      put('C9', 16.5, 10, 'VBUS', { w: 1, h: 1 });
    });
    const pair = autoroute(two);
    expect(pair.failed).toEqual([]);
    expect(joined(apply(two, pair), 'C9.1', 'F1.1')).toBe(true);
    expect(aside(pair).length).toBeGreaterThan(1);
    expect(Math.max(...aside(pair).filter((t) => t.width < 1.85).map((t) => t.width))).toBeLessThanOrEqual(0.3 + 1e-9);
    expect(aside(pair).filter((t) => t.width >= 1.85)).toEqual([]);
    // What branches off at a pad the current goes through is held to the other pad alone: a fuse with narrow
    // pads and a capacitor of a millimetre beside it.
    const narrow = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 25, 6, 'VBUS', { w: 0.4, h: 2 });
      put('C9', 25, 10.5, 'VBUS', { w: 1, h: 1 });
      d.board.rules.netCurrents = { VBUS: 5 };
    });
    const beside = autoroute(narrow);
    expect(beside.failed).toEqual([]);
    expect(Math.max(...beside.tracks.filter((t) => Math.min(t.y1, t.y2) > 7.5).map((t) => t.width))).toBe(1.85);
    // However small the pad, the branch is of the ordinary width, never thinner.
    const tiny = autoroute(supply(2, (put) => put('U5', 15, 10, 'VBUS', { w: 0.1, h: 0.8 })));
    expect(tiny.failed).toEqual([]);
    expect(widest(tiny)).toBe(p.board.rules.trackWidth);
    // One connector and two chips: nothing says how the chips share what comes in, so no way of the current is
    // known, and the pins are joined at the width of the net as before.
    const chips = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('U5', 15, 10, 'VBUS', { w: 0.3, h: 0.8 });
      put('U6', 22, 10, 'VBUS', { w: 0.3, h: 0.8 });
      d.board.rules.netCurrents = { VBUS: 5 };
    });
    const shared = autoroute(chips);
    expect(shared.failed).toEqual([]);
    expect(Math.max(...shared.tracks.map((t) => t.width))).toBe(1.85);
    // Where no current is stated, nothing says which way it goes: a width set for the net holds all the way.
    const unknown = supply(2, (put, d) => {
      put('U5', 15, 10, 'VBUS', { w: 0.3, h: 0.8 });
      d.board.rules.netCurrents = {};
      d.board.rules.netWidths = { VBUS: 1.2 };
    });
    const plain = autoroute(unknown);
    expect(plain.failed).toEqual([]);
    expect(widest(plain)).toBe(1.2);
    // A width that was set for the net with the current stated was set for the current: the branch to the small
    // pad is held to the pad all the same (here half the width set is the widest below twice the pad).
    const set = autoroute(supply(2, (put, d) => {
      put('U5', 15, 10, 'VBUS', { w: 0.3, h: 0.8 });
      d.board.rules.netWidths = { VBUS: 1.2 };
    }));
    expect(set.failed).toEqual([]);
    expect(widest(set)).toBeCloseTo(0.6, 6);
    expect(Math.max(...set.tracks.map((t) => t.width))).toBe(1.2);
  });

  it('is not what a trunk is, though the connection that closes the trunk ends on a small pad', () => {
    // An ampere and a half, which is light enough to take its turn by length: the small pad between the two parts is joined
    // to the connector first, by a branch, and then the fuse to what stands. That second piece carries the
    // current, and is as wide as the current asks whatever pad it starts from.
    const p = board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      put('C9', 10, 6, 'VBUS', { w: 0.1, h: 0.8 });
      d.board.rules.netCurrents = { VBUS: 1.5 };
    });
    const need = trackWidthOf(p.board.rules, 'VBUS');
    expect(need).toBeGreaterThan(p.board.rules.trackWidth);
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const on = r.tracks.filter((t) => Math.min(t.x1, t.x2) > 10.5);
    expect(on.length).toBeGreaterThan(0);
    expect(Math.min(...on.map((t) => t.width))).toBe(need);
    expect(said(apply(p, r), 'track-current')).toEqual([]);
  });

  it('is the boot capacitor of a regulator and its enable pin, which get thin links however much the regulator carries', () => {
    const bare = stepDownDiode();
    const placed = produce(bare, (d) => {
      applyPlacement(d, autoplace(bare, { seed: 1 }).placed);
      d.board.rules.netCurrents = { '+12V': 1.5, PHASE: 3, '+5V': 3 };
    });
    const thin = placed.board.rules.trackWidth;
    const r = autoroute(placed);
    const q = apply(placed, r);
    expect(errors(q)).toEqual([]);
    // The boot capacitor on the switch node, and the enable pin on the input.
    for (const label of ['C3.2', 'U1.2', 'R1.1']) {
      const at = onPad(placed, r, label);
      expect(at.length, label).toBeGreaterThan(0);
      expect(at.every((t) => t.width <= thin + 1e-9), `${label}: ${at.map((t) => t.width).join(', ')}`).toBe(true);
    }
    // The coil is joined to the switch pin by copper for the current, as before.
    expect(Math.max(...onPad(placed, r, 'L1.1').map((t) => t.width))).toBeGreaterThan(2 * thin);
    expect(said(q, 'track-current')).toEqual([]);
  });
});
