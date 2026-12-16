// Taking one pin off a net must leave everybody else on it connected, under the
// same name, however the net is drawn.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { addComponent, addLabel, addWire, connectPinToNet } from '../core/build';
import { buildNetlist, componentPins, runErc } from '../core/netlist';
import type { Project, SchComponent } from '../core/types';
import { arrangeSheet } from './arrange';
import { detachPin } from './detach';

const nets = (p: Project) => new Map(buildNetlist(p).netlist.nets.filter((n) => n.pins.length > 1 || n.named).map((n) => [n.name, n.pins.map((q) => `${q.ref}.${q.pin}`)]));
const pinAt = (p: Project, ref: string, pin: string) => {
  const c = p.sheets[0].components.find((k) => k.ref === ref)!;
  return componentPins(p, c).find((q) => q.pin.number === pin)!;
};
const detach = (p: Project, ref: string, pin: string): Project => produce(p, (d) => {
  const q = pinAt(p, ref, pin);
  detachPin(d, d.sheets[0], q.x, q.y);
});

/** Three resistors side by side whose upper pins are joined by one straight wire. */
function row(name?: string): Project {
  return produce(newProject('row'), (d) => {
    const sid = d.sheets[0].id;
    const r = [0, 1, 2].map((i) => addComponent(d, sid, { symbolId: 'R', x: 50 + i * 20, y: 50, value: `${i + 1}k`, rot: 0 }));
    const top = (c: SchComponent) => componentPins(d, c).find((q) => q.pin.number === '1')!;
    addWire(d, sid, top(r[0]).x, top(r[0]).y, top(r[2]).x, top(r[2]).y);
    if (name) addLabel(d, sid, top(r[0]).x, top(r[0]).y, name, 180);
    r.forEach((c, i) => connectPinToNet(d, sid, c.id, '2', `X${i}`));
  });
}

describe('taking a pin off its net', () => {
  it('removes the tag of a pin that has one to itself', () => {
    const p = sampleProject();
    const q = detach(p, 'R1', '1');
    expect(nets(q).get('+5V')).toEqual(nets(p).get('+5V')!.filter((x) => x !== 'R1.1'));
    expect(q.sheets[0].wires).toHaveLength(p.sheets[0].wires.length - 1);
    expect(q.sheets[0].components).toHaveLength(p.sheets[0].components.length - 1);
  });

  it('frees a pin that a wire runs through, and keeps both sides joined', () => {
    const q = detach(row(), 'R2', '1');
    const joined = [...nets(q).values()].filter((l) => l.length > 1);
    expect(joined).toEqual([['R1.1', 'R3.1']]);
  });

  it('keeps the name when the tag was on the pin that leaves', () => {
    const q = detach(row('BUS'), 'R1', '1');
    expect(nets(q).get('BUS')).toEqual(['R2.1', 'R3.1']);
    expect(runErc(q).map((v) => v.code)).not.toContain('dangling-wire');
  });

  it('leaves no stump behind at the end of a wire', () => {
    const q = detach(row('BUS'), 'R3', '1');
    expect(nets(q).get('BUS')).toEqual(['R1.1', 'R2.1']);
    const r2 = pinAt(q, 'R2', '1');
    expect(Math.max(...q.sheets[0].wires.filter((w) => w.y1 === r2.y && w.y2 === r2.y).map((w) => Math.max(w.x1, w.x2)))).toBeCloseTo(r2.x);
  });

  it('works for every pin of a drawn sheet, one at a time', () => {
    const demo = sampleProject();
    const p = arrangeSheet(demo, demo.sheets[0].id)!.project;
    const before = nets(p);
    let tried = 0;
    for (const [name, pins] of before) {
      for (const pin of pins) {
        const [ref, number] = pin.split('.');
        const q = detach(p, ref, number);
        const after = nets(q);
        for (const [n, list] of before) {
          const want = n === name ? list.filter((x) => x !== pin) : list;
          // A net that nobody is left on simply ends.
          expect(after.get(n) ?? [], `${pin} off ${name}: net ${n}`).toEqual(want);
        }
        expect([...after.values()].flat()).not.toContain(pin);
        tried++;
      }
    }
    expect(tried).toBeGreaterThan(20);
  });
});
