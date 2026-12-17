// Laying out switching regulators: where their parts go, how their copper is drawn.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project } from '../core/types';
import { addComponent, connectPinToNet } from '../core/build';
import { analyzeConnectivity, copperItems, courtyardBBox, syncBoard } from '../core/board';
import { runDrc } from '../core/drc';
import { rectOutline } from '../core/geom';
import { newProject } from '../core/project';
import { placedPads, primGap, primPointGap } from '../core/shapes';
import { findSwitchers } from '../core/switcher';
import { switcherProblems } from '../core/switcherCheck';
import { findFootprint } from '../library';
import { stepDown, stepDownDiode, stepUp, SUPPLIES } from '../examples/supplies';
import { applyPlacement, autoplace } from './autoplace';
import { applyLayout, betterLayout, isComplete, isEnough, layoutOnce, type LayoutResult } from './autolayout';
import { autoroute } from './autoroute';
import { trimLooseEnds } from './looseEnds';
import { finishPower } from './powerCopper';

const pads = (p: Project, ref: string, numbers: string[]) => copperItems(p).filter((i) => i.kind === 'pad' && numbers.some((n) => i.label === `${ref}.${n}`));
const gap = (a: ReturnType<typeof pads>, b: ReturnType<typeof pads>): number => Math.min(...a.flatMap((x) => b.map((y) => primGap(x.prim, y.prim))));
const placed = (p: Project, seed = 1): Project => produce(p, (d) => applyPlacement(d, autoplace(p, { seed }).placed));
const laidOut = (p: Project, seed = 1): { p: Project; r: LayoutResult } => {
  const r = layoutOnce(p, {}, seed, 20_000);
  return { p: produce(p, (d) => applyLayout(d, r)), r };
};
const drc = (p: Project): string[] => runDrc(p).filter((v) => v.code !== 'silk-on-pad').map((v) => `${v.code}: ${v.message}`);

describe('placing a switching regulator', () => {
  it.each(Object.keys(SUPPLIES))('%s: capacitor at the pins, inductor at the chip, feedback out of the way', (name) => {
    for (const seed of [1, 2, 3, 4]) {
      const p = placed(SUPPLIES[name](), seed);
      const s = findSwitchers(p)[0];
      for (const h of s.hot) {
        const loop = Math.min(...h.caps.filter((c) => c.farads > 1e-6).map((c) => gap(pads(p, c.ref, [c.pad]), pads(p, h.at.ref, h.at.pads)) + gap(pads(p, c.ref, [c.groundPad]), pads(p, h.ground.ref, h.ground.pads))));
        expect(loop, `seed ${seed}, ${h.net}`).toBeLessThan(6.5);
      }
      for (const net of s.switchNets) {
        const on = copperItems(p).filter((i) => i.net === net);
        expect(gap(on.filter((i) => i.label.startsWith(`${s.chip}.`)), on.filter((i) => i.label.startsWith(`${s.inductor}.`))), `seed ${seed}, ${net}`).toBeLessThan(5);
      }
      const coil = p.board.components.find((c) => c.ref === s.inductor)!;
      const b = courtyardBBox(coil, findFootprint(p, coil.footprintId));
      for (const r of s.feedback!.parts) {
        const c = p.board.components.find((k) => k.ref === r)!, q = courtyardBBox(c, findFootprint(p, c.footprintId));
        expect(Math.hypot(Math.max(0, q.x1 - b.x2, b.x1 - q.x2), Math.max(0, q.y1 - b.y2, b.y1 - q.y2)), `seed ${seed}, ${r} to ${coil.ref}`).toBeGreaterThan(1.5);
      }
    }
  });

  it('leaves the capacitors of another chip on the same supply with that chip', () => {
    const p = produce(stepDown([45, 30]), (d) => {
      const sid = d.sheets[0].id;
      const put = (symbolId: string, ref: string, x: number, value: string, footprintId: string, nets: Record<string, string>) => {
        const c = addComponent(d, sid, { symbolId, ref, x: x * 2.54, y: 50 * 2.54, value, footprintId });
        for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      };
      put('NE555', 'U2', 40, 'NE555', 'SOIC-8', { '8': '+5V', '1': 'GND', '4': '+5V', '3': 'OUT' });
      put('C', 'C20', 50, '10u', 'C_0805', { '1': '+5V', '2': 'GND' });
      put('C', 'C21', 54, '100n', 'C_0603', { '1': '+5V', '2': 'GND' });
      syncBoard(d);
    });
    const q = placed(p);
    for (const ref of ['C20', 'C21']) {
      expect(gap(pads(q, ref, ['1']), pads(q, 'U2', ['8', '4'])), ref).toBeLessThan(3);
      expect(gap(pads(q, ref, ['1']), pads(q, 'U1', ['4'])), ref).toBeGreaterThan(3);
    }
  });
});

describe('the copper of a switching regulator', () => {
  it.each(Object.keys(SUPPLIES))('%s: complete, clean and with nothing to complain about', (name) => {
    for (const seed of [1, 2]) {
      const { p, r } = laidOut(SUPPLIES[name](), seed);
      expect(isComplete(r), `seed ${seed}`).toBe(true);
      expect(r.faults).toBe(0);
      expect(drc(p), `seed ${seed}`).toEqual([]);
      const s = findSwitchers(p)[0];
      // The switch node: wide, on one layer.
      const sw = p.board.tracks.filter((t) => s.switchNets.includes(t.net));
      expect(Math.max(...sw.map((t) => t.width))).toBeGreaterThanOrEqual(0.5);
      expect(new Set(sw.map((t) => t.layer)).size).toBe(1);
      expect(p.board.vias.some((v) => s.switchNets.includes(v.net))).toBe(false);
      // The ground pads of the hot loop go straight down to the plane, through vias beside them.
      for (const h of s.hot) {
        for (const g of [...pads(p, h.ground.ref, h.ground.pads), ...pads(p, h.caps[0].ref, [h.caps[0].groundPad])]) {
          const near = p.board.vias.filter((v) => v.net === s.ground && primPointGap(g.prim, v.x, v.y) < v.dia / 2 + 1.2);
          expect(near.length, `${g.label}, seed ${seed}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it('does not lead the output current over the pad of a resistor', () => {
    // In this one the shortest way from the inductor to the connector is by the feedback divider.
    const { p } = laidOut(stepDownDiode(), 1);
    const thin = produce(p, (d) => {
      const r1 = d.board.components.find((c) => c.ref === 'R1')!;
      d.board.components = d.board.components.filter((c) => c !== r1);
    });
    expect(analyzeConnectivity(thin).ratsnest).toEqual([]);
    expect(switcherProblems(thin)).toEqual([]);
  });

  it('keeps to a width the person has set', () => {
    const p = produce(stepDown(), (d) => { d.board.rules.netWidths = { SW: 0.3, VBUCK: 0.6 }; });
    const { p: q } = laidOut(p);
    expect(new Set(q.board.tracks.filter((t) => t.net === 'SW').map((t) => t.width))).toEqual(new Set([0.3]));
    expect(new Set(q.board.tracks.filter((t) => t.net === 'VBUCK').map((t) => t.width))).toEqual(new Set([0.6]));
    expect(Math.max(...q.board.tracks.filter((t) => t.net === '+5V').map((t) => t.width))).toBeGreaterThan(0.6);
  });

  it('adds no vias where there is no plane to reach, and none twice', () => {
    const none = laidOut(produce(stepUp(), (d) => { d.board.zones = []; })).p;
    expect(none.board.vias.filter((v) => v.id.startsWith('vpw'))).toEqual([]);
    const { p } = laidOut(stepUp());
    expect(p.board.vias.some((v) => v.id.startsWith('vpw'))).toBe(true);
    const again = finishPower(p, { tracks: [], vias: [], routed: 0, failed: [], timedOut: false });
    expect(again.vias).toEqual([]);
    // Routing a single net leaves the ground alone.
    const some = autoroute(produce(p, (d) => { d.board.tracks = []; d.board.vias = []; }), { nets: ['LX'] });
    expect(some.vias).toEqual([]);
    expect(new Set(some.tracks.map((t) => t.net))).toEqual(new Set(['LX']));
  });

  it('drops no via where another supply has the other side of the board', () => {
    const { p } = laidOut(stepDown());
    const ours = p.board.vias.filter((v) => v.id.startsWith('vpw'));
    expect(ours.length).toBeGreaterThan(4);
    // The same board, but with the output on the bottom below everything except the edge.
    const q = produce(p, (d) => {
      d.board.vias = d.board.vias.filter((v) => !v.id.startsWith('vpw'));
      d.board.tracks = d.board.tracks.filter((t) => !t.id.startsWith('tpw'));
      const [w, h] = [30, 22];
      d.board.zones.push({ id: 'out', net: '+3V3', layer: 'B.Cu', pts: [1.5, 1.5, w - 1.5, 1.5, w - 1.5, h - 1.5, 1.5, h - 1.5] });
    });
    const r = finishPower(q, { tracks: [], vias: [], routed: 0, failed: [], timedOut: false });
    expect(r.vias).toEqual([]);
    expect(r.tracks).toEqual([]);
  });

  it('widens a track only as far as the pour beside it holds together', () => {
    // The header on the right hangs on the ground pour alone, which reaches it through the gap
    // below the end of one track. At 1 mm the track would close that gap.
    const p = produce(stepDown([60, 30]), (d) => {
      d.board.components.forEach((c, i) => Object.assign(c, c.ref === 'J2' ? { x: 55, y: 15 } : { x: 4 + 7 * (i % 6), y: 5 + 8 * Math.floor(i / 6) }));
      d.board.zones = d.board.zones.filter((z) => z.layer === 'F.Cu');
    });
    const grounds = (q: Project) => analyzeConnectivity(q).ratsnest.filter((l) => l.net === 'GND').length;
    const bar = { id: 'bar', net: 'SW', layer: 'F.Cu' as const, width: 0.5, x1: 48, y1: 0.8, x2: 48, y2: 28.9 };
    const withBar = (width: number) => produce(p, (d) => { d.board.tracks.push({ ...bar, width }); });
    expect([grounds(withBar(0.5)), grounds(withBar(0.8)), grounds(withBar(1))]).toEqual([0, 0, 1]);
    const r = finishPower(p, { tracks: [bar], vias: [], routed: 1, failed: [], timedOut: false, power: ['bar'] });
    expect(r.tracks[0].width).toBe(0.8);
    expect(r.power).toBeUndefined();
  });

  it('is left as it was on a board without one', () => {
    const r = { tracks: [], vias: [], routed: 0, failed: [], timedOut: false };
    expect(finishPower(newProject('none'), r)).toEqual(r);
  });
});

describe('the feedback track', () => {
  it.each([90, 120, 150])('goes round the inductor and the switch node, not past them (parts at %s degrees)', (angle) => {
    const base = laidOut(stepDown([44, 34])).p;
    const coil = base.board.components.find((c) => c.ref === 'L1')!;
    // The divider behind the inductor: the straight way there leads by the switch node.
    const a = (angle * Math.PI) / 180;
    const p = produce(base, (d) => {
      d.board.components = d.board.components.filter((c) => ['U1', 'L1', 'R1', 'R2', 'C6', 'C1', 'C4'].includes(c.ref));
      for (const c of d.board.components) if (['C1', 'C4'].includes(c.ref)) Object.assign(c, { x: 100, y: 100 });
      for (const [i, r] of ['R2', 'R1', 'C6'].entries()) Object.assign(d.board.components.find((c) => c.ref === r)!, { x: coil.x + Math.cos(a) * 6.5, y: coil.y + Math.sin(a) * 6.5 + i * 2 - 2, rot: 0 });
      d.board.tracks = d.board.tracks.filter((t) => t.net === 'SW');
      d.board.vias = [];
    });
    expect(findSwitchers(p)).toHaveLength(1);
    const r = autoroute(p, { nets: ['FB'] });
    expect(r.failed).toEqual([]);
    const q = produce(p, (d) => { d.board.tracks.push(...r.tracks); d.board.vias.push(...r.vias); });
    expect(switcherProblems(q).filter((v) => /feedback track/.test(v.message))).toEqual([]);
  });
});

describe('trying several arrangements', () => {
  const result = (open: number, faults: number): LayoutResult => ({ seed: 1, faults, place: { placed: [], unplaced: [], wireLength: 1 }, route: { tracks: [], vias: [], routed: 0, timedOut: false, failed: Array(open).fill({ net: 'A', from: '', to: '' }) } });
  it('goes on for a while when the best one has a fault, but not for ever', () => {
    expect(isEnough(result(0, 0), 1)).toBe(true);
    expect(isEnough(result(0, 1), 1)).toBe(false);
    expect(isEnough(result(0, 1), 6)).toBe(true);
    expect(isEnough(result(1, 0), 12)).toBe(false);
  });
  it('counts the faults, and prefers a layout with fewer', () => {
    expect(laidOut(produce(stepDown(), (d) => { d.board.zones = []; })).r.faults).toBe(1);
    expect(betterLayout(result(0, 1), result(0, 2))).toBe(true);
    expect(betterLayout(result(0, 2), result(0, 1))).toBe(false);
    expect(betterLayout(result(0, 2), result(1, 0))).toBe(true);
  });
});

describe('the router', () => {
  it.each([['A1', 'B1', 'C1'], ['A1', 'C1', 'B1'], ['B1', 'A1', 'C1'], ['B1', 'C1', 'A1'], ['C1', 'A1', 'B1'], ['C1', 'B1', 'A1']])('comes back for a connection that ended at another pad of the net first (%s %s %s)', (...order) => {
    // A and B are close but walled off from each other, and C is easier to reach. Reaching C used to
    // count as having made the connection from A to B, which was then never tried again.
    const p = produce(newProject('wall'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 24, 0);
      const pad = (ref: string, x: number, y: number, net: string) => d.board.components.push({ id: ref, ref, value: '', footprintId: 'TestPad_1x1', x, y, rot: 0, side: 'top', padNets: { '1': net } });
      d.footprints.TestPad_1x1 = { id: 'TestPad_1x1', name: 'pad', smd: true, graphics: [], pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
      for (const ref of order) pad(ref, { A1: 13, B1: 17, C1: 7 }[ref]!, 8, 'N');
      pad('W1', 15, 1, 'WALL');
      pad('W2', 15, 16, 'WALL');
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push({ id: `w${layer}`, net: 'WALL', layer, width: 0.5, x1: 15, y1: 1, x2: 15, y2: 16 });
    });
    const rounds: string[] = [];
    const r = autoroute(p, { trace: (l) => l.startsWith('round') && rounds.push(l) });
    expect(r.failed).toEqual([]);
    expect(rounds).toEqual(['round 1: 0 open']);
  });

  it('joins a fine pin to the ground pad under its own chip straight across', () => {
    const p = produce(newProject('qfn'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 30, 0);
      d.board.rules = { ...d.board.rules, clearance: 0.15, trackWidth: 0.2 };
      const fp = findFootprint(d, 'QFN-56_7x7_P0.4_EP3.2')!;
      d.footprints[fp.id] = fp;
      const nets = Object.fromEntries(fp.pads.map((q) => [q.number, `N${q.number}`]));
      d.board.components.push({ id: 'u', ref: 'U1', value: '', footprintId: fp.id, x: 15, y: 15, rot: 0, side: 'top', padNets: { ...nets, '19': 'GND', '57': 'GND' } });
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.vias).toEqual([]);
    expect(r.tracks).toHaveLength(1);
    expect(Math.hypot(r.tracks[0].x1 - r.tracks[0].x2, r.tracks[0].y1 - r.tracks[0].y2)).toBeLessThan(2.5);
    expect(runDrc(produce(p, (d) => { d.board.tracks = r.tracks; })).filter((v) => v.code !== 'silk-on-pad')).toEqual([]);
    // Not through something that is in the way already.
    const barred = produce(p, (d) => {
      const pin = placedPads(d.board.components[0], d.footprints['QFN-56_7x7_P0.4_EP3.2']).find((q) => q.pad.number === '19')!;
      const to = { x: (pin.x * 2 + 15) / 3, y: (pin.y * 2 + 15) / 3 };
      d.board.tracks.push({ id: 'bar', net: 'N1', layer: 'F.Cu', width: 0.2, x1: to.x - 0.3, y1: to.y - 0.3, x2: to.x + 0.3, y2: to.y + 0.3 });
    });
    const q = autoroute(barred, { nets: ['GND'], timeBudgetMs: 2000 });
    expect(runDrc(produce(barred, (d) => { d.board.tracks.push(...q.tracks); d.board.vias = q.vias; })).filter((v) => v.code === 'clearance' || v.code === 'short')).toEqual([]);
  });

  it('cuts off what leads nowhere, and nothing else', () => {
    const p = produce(newProject('stubs'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 20, 0);
      d.footprints.TestPad_1x1 = { id: 'TestPad_1x1', name: 'pad', smd: true, graphics: [], pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
      for (const [ref, x, y] of [['A1', 5, 5], ['B1', 25, 5], ['C1', 15, 15]] as const) d.board.components.push({ id: ref, ref, value: '', footprintId: 'TestPad_1x1', x, y, rot: 0, side: 'top', padNets: { '1': 'N' } });
      d.board.tracks.push({ id: 'theirs', net: 'N', layer: 'F.Cu', width: 0.25, x1: 25, y1: 5, x2: 25, y2: 12 });
    });
    const t = (id: string, x1: number, y1: number, x2: number, y2: number) => ({ id, net: 'N', layer: 'F.Cu' as const, width: 0.25, x1, y1, x2, y2 });
    const laid = [t('ab', 5, 5, 25, 5), t('c', 15, 15, 15, 1), t('stub', 10, 5, 10, 9), t('more', 10, 9, 12, 9)];
    const r = trimLooseEnds(p, { tracks: laid, vias: [{ id: 'v', net: 'N', x: 20, y: 5, dia: 0.6, drill: 0.3 }], routed: 1, failed: [], timedOut: false });
    expect(r.tracks.map((q) => q.id)).toEqual(['ab', 'c']);
    expect(r.vias).toEqual([]);
    // The track from C ran past the one it joins: it now ends on it.
    expect(r.tracks[0]).toEqual(laid[0]);
    expect(r.tracks[1].y1).toBe(15);
    expect(r.tracks[1].y2).toBeGreaterThan(4.7);
    expect(r.tracks[1].y2).toBeLessThan(5.3);
    const q = produce(p, (d) => { d.board.tracks.push(...r.tracks); });
    expect(analyzeConnectivity(q).ratsnest).toEqual([]);
    // The stub that was on the board before is not the router's to remove.
    expect(runDrc(q).filter((v) => v.code === 'loose-track').map((v) => v.ids)).toEqual([['theirs']]);
  });
});
