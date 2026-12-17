import { beforeAll, describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project, Track, Violation } from './types';
import { sampleProject } from './sample';
import { runDrc } from './drc';
import { switcherProblems } from './switcherCheck';
import { placedPads } from './shapes';
import { findFootprint } from '../library';
import { applyLayout, autolayout } from '../pcb/autolayout';
import { stepDown, stepDownDiode, stepUp, SUPPLIES } from '../examples/supplies';

const found = (p: Project): Violation[] => switcherProblems(p);
const codes = (p: Project): string[] => [...new Set(found(p).map((v) => v.code))].sort();
const pad = (p: Project, ref: string, n: string) => {
  const c = p.board.components.find((k) => k.ref === ref)!;
  return placedPads(c, findFootprint(p, c.footprintId)).find((q) => q.pad.number === n)!;
};

const stepDownGood = (): Project => {
  const p = stepDownDiode([40, 30]);
  return produce(p, (d) => applyLayout(d, autolayout(p)));
};

describe('checking the layout of a switching regulator', () => {
  let good: Project;
  beforeAll(() => {
    const p = stepDown([40, 30]);
    good = produce(p, (d) => applyLayout(d, autolayout(p)));
  });
  const change = (f: (d: Project) => void): Project => produce(good, f);
  const move = (refs: string[], x: number, y: number) => change((d) => refs.forEach((r, i) => Object.assign(d.board.components.find((c) => c.ref === r)!, { x: x + i * 4, y })));

  it('has nothing to say about a good one, and is part of the rule check', () => {
    expect(found(good)).toEqual([]);
    expect(runDrc(good).filter((v) => v.code !== 'silk-on-pad')).toEqual([]);
    const bad = change((d) => { d.board.zones = []; });
    expect(runDrc(bad).some((v) => v.code === 'ground-plane')).toBe(true);
  });

  it('notices an input capacitor far from its pins', () => {
    const u = good.board.components.find((c) => c.ref === 'U1')!;
    const away = u.x > 20 ? 3 : 30;
    const v = found(move(['C1', 'C2'], away, 3)).filter((q) => q.code === 'hot-loop');
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/^C[12], the closest large capacitor on \+5V, is \d+\.\d mm from U1\.4 and its ground side \d+\.\d mm from U1\.2/);
    expect(v[0].severity).toBe('warning');
    // Its supply pad alone at the pin does not do: the current comes back through ground.
    const x = u.x > 20 ? 3 : 37;
    const turned = produce(stepDownGood(), (d) => { Object.assign(d.board.components.find((c) => c.ref === 'D1')!, { x, y: 4 }); });
    expect(found(turned).find((q) => q.code === 'hot-loop')!.message).toMatch(/^C1, .* is [0-4]\.\d mm from U1\.7 and its ground side \d+\.\d mm from D1\.2/);
    // One in the right place is enough, and the small one beside the chip does not replace it.
    expect(codes(move(['C1'], away, 3))).not.toContain('hot-loop');
  });

  it('notices a spread-out switch node', () => {
    const u = good.board.components.find((c) => c.ref === 'U1')!;
    const v = found(move(['L1'], u.x > 20 ? 4 : 36, 26)).filter((q) => q.code === 'switch-node');
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/^L1 is \d+\.\d mm from U1\.3/);
    const at = pad(good, 'L1', '1');
    const via = found(change((d) => { d.board.vias.push({ id: 'v', net: 'SW', x: at.x, y: at.y, dia: 0.6, drill: 0.3 }); }));
    expect(via.map((q) => q.code)).toEqual(['switch-node']);
    expect(via[0].message).toMatch(/SW changes layer/);
    const wandering = found(change((d) => {
      for (let i = 0; i < 4; i++) d.board.tracks.push({ id: `t${i}`, net: 'SW', layer: 'F.Cu', width: 0.5, x1: at.x, y1: at.y, x2: at.x + 6, y2: at.y + i });
    }));
    expect(wandering.some((q) => q.code === 'switch-node' && /add up to 2\d\.\d mm/.test(q.message))).toBe(true);
  });

  it('notices feedback parts far away, and a feedback track in the noise', () => {
    const u = good.board.components.find((c) => c.ref === 'U1')!;
    const far = found(move(['R1', 'R2', 'C6'], u.x > 20 ? 3 : 27, 27)).filter((q) => q.code === 'feedback');
    expect(far.some((q) => /nearest feedback part is \d+\.\d mm from U1\.5/.test(q.message))).toBe(true);
    // A track under the inductor, on the other side of the board.
    const a = pad(good, 'L1', '1'), b = pad(good, 'L1', '2');
    const under = (net: string, layer: Track['layer']) => change((d) => { d.board.tracks.push({ id: 'n', net, layer, width: 0.25, x1: a.x, y1: a.y, x2: b.x, y2: b.y }); });
    expect(found(under('FB', 'B.Cu')).map((q) => q.message).join()).toMatch(/feedback track \(FB\) runs \d\.\d mm beside the switch node or below L1/);
    expect(codes(under('GND', 'B.Cu'))).toEqual([]);
  });

  it('notices thin tracks where the current flows, unless the width was chosen', () => {
    const thin = change((d) => { for (const t of d.board.tracks) t.width = Math.min(t.width, 0.25); });
    const v = found(thin);
    expect([...new Set(v.map((q) => q.code))]).toEqual(['thin-power']);
    expect(v.some((q) => /track only 0\.25 mm wide/.test(q.message))).toBe(true);
    const nets = v.map((q) => /Make (\S+) at/.exec(q.message)![1]);
    expect(new Set(nets).size).toBe(nets.length);
    const chosen = produce(thin, (d) => { d.board.rules.netWidths = { [nets[0]]: 0.25 }; });
    expect(found(chosen)).toHaveLength(v.length - 1);
    // A pour carries the current instead of the tracks.
    const poured = produce(thin, (d) => {
      const { pts } = d.board.outline;
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      for (const n of nets) {
        const on = d.board.components.flatMap((c) => placedPads(c, findFootprint(thin, c.footprintId)).filter((q) => q.net === n));
        const x1 = Math.max(Math.min(...xs), Math.min(...on.map((q) => q.x)) - 1.5), x2 = Math.min(Math.max(...xs), Math.max(...on.map((q) => q.x)) + 1.5);
        const y1 = Math.max(Math.min(...ys), Math.min(...on.map((q) => q.y)) - 1.5), y2 = Math.min(Math.max(...ys), Math.max(...on.map((q) => q.y)) + 1.5);
        d.board.zones.unshift({ id: `p${n}`, net: n, layer: 'F.Cu', pts: [x1, y1, x2, y1, x2, y2, x1, y2] });
      }
    });
    expect(found(poured).filter((q) => q.code === 'thin-power').length).toBeLessThan(v.length);
  });

  it('asks for a ground pour, but only once there is copper', () => {
    const bare = change((d) => { d.board.zones = []; });
    expect(codes(bare)).toEqual(['ground-plane']);
    expect(codes(produce(bare, (d) => { d.board.tracks = []; d.board.vias = []; }))).toEqual([]);
  });

  it('keeps quiet about parts still beside the board, and about boards without such a chip', () => {
    for (const make of Object.values(SUPPLIES)) expect(found(make())).toEqual([]);
    expect(found(move(['U1'], 120, 10)).filter((v) => v.code === 'switch-node' || v.code === 'feedback')).toEqual([]);
    expect(found(sampleProject())).toEqual([]);
  });

  it('measures the loop of a step-up converter from its diode', () => {
    const p = stepUp([40, 30]);
    const q = produce(p, (d) => applyLayout(d, autolayout(p)));
    expect(found(q)).toEqual([]);
    const d1 = q.board.components.find((c) => c.ref === 'D1')!;
    const bad = produce(q, (d) => { for (const [i, r] of ['C2', 'C3'].entries()) Object.assign(d.board.components.find((c) => c.ref === r)!, { x: d1.x > 20 ? 3 : 34, y: 3 + i * 4 }); });
    expect(found(bad).find((v) => v.code === 'hot-loop')!.message).toMatch(/from D1\.1 and its ground side .* from U1\.2/);
  });
});
