// The router and a pour that has no copper yet because nothing of its net touches it: parts on the
// front with their ground poured on the back, or a copper area laid on another layer for a supply.
// The fill leaves such a pour out; the router has to see where it would be, to get into it.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project, Track } from '../core/types';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { primPointGap } from '../core/shapes';
import { planeLayers, pointInFill, unfedFills, zoneFills } from '../core/zones';
import { autoroute, type AutorouteResult } from './autoroute';

const row = (w: number, h: number, n = 1, pitch = 0): FootprintDef => ({
  id: `ROW_${w}x${h}_${n}_${pitch}`, name: `ROW_${w}x${h}_${n}_${pitch}`, graphics: [], smd: true,
  pads: Array.from({ length: n }, (_, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: (i - (n - 1) / 2) * pitch, y: 0, w, h })),
});
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };
interface Opts { w?: number; h?: number; side?: 'top' | 'bottom' }
type Put = (ref: string, x: number, y: number, net: string, opts?: Opts) => void;
const board = (w: number, h: number, layers: 2 | 4, build: (put: Put, d: Project) => void): Project =>
  produce(newProject('t'), (d) => {
    d.board.outline = rectOutline(0, 0, w, h, 0);
    d.board.copperLayers = layers;
    d.footprints.PIN = PIN;
    build((ref, x, y, net, o = {}) => {
      const fp = row(o.w ?? 1, o.h ?? 1);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y, rot: 0, side: o.side ?? 'top', padNets: { 1: net } });
    }, d);
  });
const pin = (d: Project, ref: string, x: number, y: number, net: string): void => {
  d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'PIN', x, y, rot: 0, side: 'top', padNets: { 1: net } });
};
const wall = (id: string, layer: Track['layer'], x1: number, y1: number, x2: number, y2: number, net = 'WALL'): Track => ({ id, net, layer, width: 0.25, x1, y1, x2, y2 });
const whole = (w: number, h: number): number[] => [-1, -1, w + 1, -1, w + 1, h + 1, -1, h + 1];
const apply = (p: Project, r: AutorouteResult): Project =>
  produce(p, (d) => {
    d.board.tracks.push(...r.tracks);
    d.board.vias.push(...r.vias);
  });
const errors = (p: Project): string[] => runDrc(p).filter((v) => v.severity === 'error' && v.code !== 'unrouted').map((v) => v.message);
const joined = (p: Project, a: string, b: string): boolean => {
  const c = analyzeConnectivity(p), at = (label: string) => c.cluster.get(c.items.find((i) => i.label === label)!.key);
  return at(a) === at(b);
};
const viasAt = (p: Project, r: AutorouteResult, label: string, net: string, reach = 1.5) => {
  const pad = copperItems(p).find((i) => i.label === label)!;
  return r.vias.filter((v) => v.net === net && primPointGap(pad.prim, v.x, v.y) < reach);
};
const long = (r: AutorouteResult, net: string, least: number): Track[] => r.tracks.filter((t) => t.net === net && Math.hypot(t.x2 - t.x1, t.y2 - t.y1) >= least);

/** Four ground pads in the corners of the front, five signals running between them, and ground poured over the back. */
const corners = (more: (d: Project) => void = () => {}): Project =>
  board(30, 20, 2, (put, d) => {
    put('A', 4, 4, 'GND');
    put('B', 26, 4, 'GND');
    put('C', 4, 16, 'GND');
    put('D', 26, 16, 'GND');
    for (let i = 0; i < 5; i++) {
      put(`T${i}`, 8 + i * 3.5, 2, `S${i}`);
      put(`U${i}`, 8 + i * 3.5, 18, `S${i}`);
    }
    d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 20) });
    more(d);
  });

describe('a pour that nothing of its net touches yet', () => {
  it('is where pads on the other side meet, each by a via of its own', () => {
    const p = corners();
    expect(zoneFills(p).get('g')).toEqual([]);
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    // One via beside each pad and a stub to it: no ground track across the board, which the signals would have to dive under.
    expect(r.vias.filter((v) => v.net === 'GND')).toHaveLength(4);
    for (const ref of ['A', 'B', 'C', 'D']) expect(viasAt(p, r, `${ref}.1`, 'GND'), ref).toHaveLength(1);
    expect(long(r, 'GND', 1.5)).toEqual([]);
    expect(r.tracks.filter((t) => t.net === 'GND').every((t) => t.layer === 'F.Cu')).toBe(true);
    // The signals keep to the front, straight across.
    expect(r.vias.filter((v) => v.net !== 'GND')).toEqual([]);
    // The pour has its copper now, and waits for nothing.
    expect(pointInFill(zoneFills(done).get('g')!, 15, 10)).toBe(0);
    expect(unfedFills(done).has('g')).toBe(false);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'loose-via' || v.code === 'loose-track')).toEqual([]);
  });

  it('comes out the same every time', () => {
    const a = autoroute(corners()), b = autoroute(corners());
    const flat = (r: AutorouteResult) => [r.tracks.map((t) => [t.net, t.layer, t.x1, t.y1, t.x2, t.y2, t.width]), r.vias.map((v) => [v.net, v.x, v.y])];
    expect(flat(a)).toEqual(flat(b));
    expect(a.work).toBe(b.work);
  });

  it('is left alone where nothing else could come down into it', () => {
    // Two ground pads side by side and nothing else of ground on the board: a short track joins them.
    const p = board(30, 20, 2, (put, d) => {
      put('A', 14, 10, 'GND');
      put('B', 16.5, 10, 'GND');
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 20) });
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.vias).toEqual([]);
    expect(r.tracks.length).toBeGreaterThan(0);
    expect(joined(apply(p, r), 'A.1', 'B.1')).toBe(true);
    // Joined so, they are one, and a third pad far off meets them in the pour: the pair by one via, not by two.
    const three = produce(p, (d) => {
      d.footprints[row(1, 1).id] = row(1, 1);
      d.board.components.push({ id: 'c-C', ref: 'C', value: '', footprintId: row(1, 1).id, x: 4, y: 4, rot: 0, side: 'top', padNets: { 1: 'GND' } });
    });
    const r3 = autoroute(three);
    expect(r3.failed).toEqual([]);
    expect(r3.vias).toHaveLength(2);
    expect(viasAt(three, r3, 'C.1', 'GND')).toHaveLength(1);
    expect(analyzeConnectivity(apply(three, r3)).ratsnest).toEqual([]);
  });

  it('is somewhere to arrive only where the other side lies over it too', () => {
    // An area on the back under the one pad only: it reaches along the top to above the other, which lies
    // within its box and not over it. Going down into it would join the first pad to nothing.
    const one = board(30, 20, 2, (put, d) => {
      put('A', 5, 10, 'VCC');
      put('B', 25, 10, 'VCC');
      d.board.zones.push({ id: 'a', net: 'VCC', layer: 'B.Cu', pts: [2, 6, 28, 6, 28, 8, 12, 8, 12, 14, 2, 14] });
    });
    const r1 = autoroute(one);
    expect(r1.failed).toEqual([]);
    expect(r1.vias).toEqual([]);
    expect(long(r1, 'VCC', 5).length).toBeGreaterThan(0);
    expect(zoneFills(apply(one, r1)).get('a')).toEqual([]);
    // Under both, with a wall on the front between them, it is the way.
    const both = produce(one, (d) => {
      d.board.zones[0].pts = [2, 6, 28, 6, 28, 14, 2, 14];
      d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 19.5));
    });
    const r2 = autoroute(both);
    expect(r2.failed).toEqual([]);
    expect(r2.vias).toHaveLength(2);
    expect(long(r2, 'VCC', 2)).toEqual([]);
    const done = apply(both, r2);
    expect(joined(done, 'A.1', 'B.1')).toBe(true);
    expect(pointInFill(zoneFills(done).get('a')!, 15, 10)).toBe(0);
    expect(errors(done)).toEqual([]);
  });

  it('is told apart from the half of the same pour that has its copper', () => {
    // A track across the back cuts the ground pour in two. A pin with a hole feeds the left half;
    // the right half waits, with two pads over it.
    const p = board(30, 20, 2, (put, d) => {
      pin(d, 'H', 5, 10, 'GND');
      put('B', 20, 5, 'GND');
      put('C', 26, 15, 'GND');
      d.board.tracks.push(wall('w', 'B.Cu', 15, 0.5, 15, 19.5));
      d.board.zones.push({ id: 'g', net: 'GND', layer: 'B.Cu', pts: whole(30, 20) });
    });
    expect(zoneFills(p).get('g')).toHaveLength(1);
    expect(unfedFills(p).get('g')).toHaveLength(1);
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    const done = apply(p, r);
    expect(analyzeConnectivity(done).ratsnest).toEqual([]);
    // The two pads meet in the right half, each by its via. From there a track on the front gets over the wall,
    // and goes down into the left half as soon as it is past it: that half has its copper, and the pin is in it.
    expect(r.vias).toHaveLength(3);
    expect(viasAt(p, r, 'B.1', 'GND')).toHaveLength(1);
    expect(viasAt(p, r, 'C.1', 'GND')).toHaveLength(1);
    expect(r.vias.filter((v) => v.x < 15)).toHaveLength(1);
    expect(r.vias.filter((v) => v.x < 15)[0].x).toBeGreaterThan(13);
    expect(r.tracks.some((t) => t.layer === 'F.Cu' && Math.min(t.x1, t.x2) < 15 && Math.max(t.x1, t.x2) > 15)).toBe(true);
    expect(r.tracks.filter((t) => t.layer === 'B.Cu')).toEqual([]);
    const fill = zoneFills(done).get('g')!;
    expect(fill).toHaveLength(2);
    expect(pointInFill(fill, 5, 15)).toBeGreaterThanOrEqual(0);
    expect(pointInFill(fill, 25, 10)).toBeGreaterThanOrEqual(0);
    expect(errors(done)).toEqual([]);
    // With one pad alone over the bare half there is nobody to meet in it: that pad goes over the wall
    // and down into the half that has its copper, by one via, and the bare half stays bare.
    const lone = produce(p, (d) => { d.board.components = d.board.components.filter((c) => c.ref !== 'C'); });
    const r1 = autoroute(lone);
    expect(r1.failed).toEqual([]);
    expect(r1.vias).toHaveLength(1);
    expect(r1.vias[0].x).toBeLessThan(15);
    const one = apply(lone, r1);
    expect(joined(one, 'H.1', 'B.1')).toBe(true);
    expect(zoneFills(one).get('g')).toHaveLength(1);
    expect(unfedFills(one).get('g')).toHaveLength(1);
  });

  it('is better left whole by other nets, like any pour drawn for a supply', () => {
    // A signal between two pads on the back, with a supply area that waits for its copper right between them.
    const p = board(30, 20, 2, (put, d) => {
      put('S1', 3, 10, 'SIG', { side: 'bottom' });
      put('S2', 27, 10, 'SIG', { side: 'bottom' });
      put('V1', 12, 10, 'VCC');
      put('V2', 18, 10, 'VCC');
      d.board.tracks.push(wall('w', 'F.Cu', 15, 0.5, 15, 19.5));
      d.board.zones.push({ id: 'a', net: 'VCC', layer: 'B.Cu', pts: [10, 7, 20, 7, 20, 13, 10, 13] });
    });
    const r = autoroute(p, { nets: ['SIG'] });
    expect(r.failed).toEqual([]);
    const inArea = (t: Track): boolean => t.layer === 'B.Cu' && [[t.x1, t.y1], [t.x2, t.y2], [(t.x1 + t.x2) / 2, (t.y1 + t.y2) / 2]].some(([x, y]) => x > 10 && x < 20 && y > 7 && y < 13);
    expect(r.tracks.filter(inArea)).toEqual([]);
    // With no pad of the supply over it nothing can ever come down into it, and the signal goes straight through.
    const bare = produce(p, (d) => { d.board.components = d.board.components.filter((c) => !c.ref.startsWith('V')); });
    const straight = autoroute(bare, { nets: ['SIG'] });
    expect(straight.failed).toEqual([]);
    expect(straight.tracks.filter(inArea).length).toBeGreaterThan(0);
  });
});

describe('a copper area that waits, and a current that is known', () => {
  /** A connector and a fuse with 5 A between them, signals standing across the front between the two, and a supply area on the back under both. */
  const supply = (more: (d: Project) => void = () => {}): Project =>
    board(30, 12, 2, (put, d) => {
      put('J1', 5, 6, 'VBUS', { w: 2, h: 2 });
      put('F1', 25, 6, 'VBUS', { w: 2, h: 2 });
      d.board.rules.netCurrents = { VBUS: 5 };
      for (let i = 0; i < 6; i++) d.board.tracks.push(wall(`w${i}`, 'F.Cu', 12 + i, 0.5, 12 + i, 11.5, `W${i}`));
      d.board.zones.push({ id: 'a', net: 'VBUS', layer: 'B.Cu', pts: [2, 3, 28, 3, 28, 9, 2, 9] });
      more(d);
    });

  it('is reached from either end by vias enough to carry it, before anything else is laid', () => {
    const p = supply((d) => {
      d.footprints[row(1, 1).id] = row(1, 1);
      for (const [ref, y] of [['T', 1.5], ['U', 10.5]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: row(1, 1).id, x: 3, y, rot: 0, side: 'top', padNets: { 1: 'S' } });
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    const laid = lines.filter((l) => l.includes(': routed'));
    expect(laid.map((l) => l.split(' ')[0])).toEqual(['VBUS', 'VBUS', 'S']);
    // Three vias carry 5 A: three beside each of the two parts.
    expect(viasAt(p, r, 'J1.1', 'VBUS', 2.5)).toHaveLength(3);
    expect(viasAt(p, r, 'F1.1', 'VBUS', 2.5)).toHaveLength(3);
    // Nothing of the supply crosses the signals: the area does.
    expect(r.tracks.filter((t) => t.net === 'VBUS' && Math.max(t.x1, t.x2) > 11 && Math.min(t.x1, t.x2) < 18)).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
    // Laid right the first time: nothing tried another way, nothing taken out again.
    expect(lines.filter((l) => l.includes('trying another way') || l.includes('taken out again'))).toEqual([]);
  });

  it('is not taken for more than it carries: a strip too thin for the current gets a track laid along it', () => {
    // The area is a strip of 1 mm for 26 mm, with no pad in it to take its heat: by its width it carries 5 A x 1 /
    // 1.85, which is not enough. Coming down into it at either end and calling that joined would leave the fault
    // for the board check to find. The look at the end of the round finds it, as the check would: what ended in
    // the strip is taken out, and a track as wide as the current asks for is laid on the back instead.
    const p = supply((d) => { d.board.zones[0].pts = [2, 5.5, 28, 5.5, 28, 6.5, 2, 6.5]; });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.includes('taken out again'))).toEqual(['VBUS: taken out again, the rule check finds it too thin for its current; it comes round again']);
    const back = long(r, 'VBUS', 5).filter((t) => t.layer === 'B.Cu');
    expect(back.length).toBeGreaterThan(0);
    expect(back.every((t) => t.width === 1.85)).toBe(true);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
    // The strip alone, with the vias that came down into it and no track along it, is what the check would have found.
    const bare = produce(done, (d) => { d.board.tracks = d.board.tracks.filter((t) => !(t.layer === 'B.Cu' && Math.hypot(t.x2 - t.x1, t.y2 - t.y1) >= 5)); });
    expect(joined(bare, 'J1.1', 'F1.1')).toBe(true);
    expect(runDrc(bare).filter((v) => v.code === 'track-current').map((v) => v.message).join(' ')).toMatch(/the VBUS pour on B\.Cu, which has only 1\.00 mm of copper across there/);
    // With the area as wide as it was, no track is laid along it: the area carries the current.
    const wide = autoroute(supply());
    expect(long(wide, 'VBUS', 5).filter((t) => t.layer === 'B.Cu')).toEqual([]);
  });

  it('costs only the connections that ended in it: what else of the net stands is left standing', () => {
    // A coil beside the connector, joined to it by a track on the front, and the same strip to the fuse.
    const p = supply((d) => {
      d.board.zones[0].pts = [2, 5.5, 28, 5.5, 28, 6.5, 2, 6.5];
      d.footprints[row(1.5, 1.5).id] = row(1.5, 1.5);
      d.board.components.push({ id: 'c-L2', ref: 'L2', value: '', footprintId: row(1.5, 1.5).id, x: 5, y: 2, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.includes('taken out again'))).toHaveLength(1);
    // The track from the connector to the coil was laid once.
    expect(lines.filter((l) => /^VBUS (J1\.1 > L2\.1|L2\.1 > J1\.1): routed/.test(l))).toHaveLength(1);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    expect(joined(done, 'J1.1', 'L2.1')).toBe(true);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
  });

  it('is left to the check where it is wide at both ends and pinched between: what came down into wide copper stays', () => {
    // A plate under the connector, a plate under the fuse, and 0.8 mm of copper for 14 mm between the two: 33.1 A /
    // (1 + 14 / 1.6) is 3.4 A, too little for 5 A. Either part comes down into wide copper; the neck is the pour's
    // own fault, and laying the vias anew would not mend it. The check says so, and names the pour.
    const p = supply((d) => { d.board.zones[0].pts = [2, 3, 8, 3, 8, 5.6, 22, 5.6, 22, 3, 28, 3, 28, 9, 22, 9, 22, 6.4, 8, 6.4, 8, 9, 2, 9]; });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.includes('taken out again') || l.includes('trying another way'))).toEqual([]);
    expect(viasAt(p, r, 'J1.1', 'VBUS', 2.5)).toHaveLength(3);
    expect(viasAt(p, r, 'F1.1', 'VBUS', 2.5)).toHaveLength(3);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    const said = runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^VBUS: up to 5 A go through .* is good for about 3\.\d A: the VBUS pour on B\.Cu, which has only 0\.80 mm of copper across there for about 14 mm\./);
  });

  it('is judged as it is laid where the strip leads to wide copper: the vias that came down into the strip are tried another way at once', () => {
    // A plate under the connector and a strip of 1 mm from it to under the fuse. The connector comes down into
    // the plate. The fuse would come down into the far end of the strip, 17 mm from the plate: that is not in the pour.
    const p = supply((d) => { d.board.zones[0].pts = [2, 3, 10, 3, 10, 5.5, 28, 5.5, 28, 6.5, 10, 6.5, 10, 9, 2, 9]; });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => /as laid it would carry \d\.\d+ A of 5\.00 A, trying another way/.test(l))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('taken out again'))).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
    const back = long(r, 'VBUS', 5).filter((t) => t.layer === 'B.Cu');
    expect(back.length).toBeGreaterThan(0);
    expect(back.every((t) => t.width === 1.85)).toBe(true);
  });

  it('is no place to stop for a current whose other end does not lie over it', () => {
    // The area ends short of the fuse. Going down into it and calling that arrived would leave the fuse where it was:
    // the way is laid in one piece, down under the signals and up again beyond them, at the width the current asks for.
    const p = supply((d) => { d.board.zones[0].pts = [2, 3, 20, 3, 20, 9, 2, 9]; });
    const lines: string[] = [];
    const r = autoroute(p, { trace: (l) => lines.push(l) });
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.includes(': routed'))).toHaveLength(1);
    expect(r.vias).toHaveLength(6);
    expect(long(r, 'VBUS', 5).some((t) => t.layer === 'B.Cu' && t.width === 1.85)).toBe(true);
    const done = apply(p, r);
    expect(joined(done, 'J1.1', 'F1.1')).toBe(true);
    expect(errors(done)).toEqual([]);
    expect(runDrc(done).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
  });
});

describe('an area inside a plane of another net', () => {
  it('is reached by vias though no track of its net may go on that layer', () => {
    const p = board(30, 20, 4, (put, d) => {
      put('A', 5, 10, '+5V');
      put('B', 25, 10, '+5V');
      pin(d, 'H1', 15, 3, '+3V3');
      d.board.tracks.push(wall('f', 'F.Cu', 15, 5.5, 15, 19.5), wall('b', 'B.Cu', 15, 5.5, 15, 19.5), wall('i', 'In1.Cu', 15, 5.5, 15, 19.5));
      d.board.zones.push({ id: 'plane', net: '+3V3', layer: 'In2.Cu', pts: whole(30, 20) });
      d.board.zones.push({ id: 'island', net: '+5V', layer: 'In2.Cu', pts: [2, 7, 28, 7, 28, 13, 2, 13] });
    });
    expect(planeLayers(p.board).get('In2.Cu')).toBe('+3V3');
    expect(zoneFills(p).get('island')).toEqual([]);
    const r = autoroute(p, { nets: ['+5V'] });
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(2);
    expect(r.tracks.filter((t) => t.layer === 'In2.Cu')).toEqual([]);
    expect(long(r, '+5V', 2)).toEqual([]);
    const done = apply(p, r);
    expect(joined(done, 'A.1', 'B.1')).toBe(true);
    // The island has its copper, and the plane flows round it.
    expect(pointInFill(zoneFills(done).get('island')!, 15, 10)).toBe(0);
    expect(pointInFill(zoneFills(done).get('plane')!, 15, 10)).toBe(-1);
    expect(pointInFill(zoneFills(done).get('plane')!, 15, 16)).toBe(0);
    expect(errors(done)).toEqual([]);
  });
});
