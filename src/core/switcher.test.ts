import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { BoardComponent, Project } from './types';
import { sampleProject } from './sample';
import { findSwitchers, ownCaps } from './switcher';
import { stepDown, stepDownDiode, stepUp, stepUpDown, SUPPLIES } from '../examples/supplies';

const one = (p: Project) => {
  const all = findSwitchers(p);
  expect(all).toHaveLength(1);
  return all[0];
};
const part = (p: Project, ref: string): BoardComponent => p.board.components.find((c) => c.ref === ref)!;

describe('finding switching regulators', () => {
  it('knows a step-down converter and the job of each part round it', () => {
    const s = one(stepDown());
    expect(s).toMatchObject({ chip: 'U1', kind: 'step-down', inductor: 'L1', switchNets: ['SW'], ground: 'GND', input: '+5V', output: 'VBUCK' });
    expect(s.diode).toBeUndefined();
    // The enable pin is on +5V too, but no current flows there: pin 4 alone counts.
    expect(s.hot).toHaveLength(1);
    expect(s.hot[0]).toMatchObject({ net: '+5V', at: { ref: 'U1', pads: ['4'] }, ground: { ref: 'U1', pads: ['2'] } });
    expect(s.hot[0].caps.map((c) => c.ref)).toEqual(['C1', 'C2', 'C3']);
    expect(s.smooth).toMatchObject({ net: 'VBUCK', pad: '2' });
    expect(s.smooth!.caps.map((c) => c.ref)).toEqual(['C4', 'C5']);
    expect(s.feedback!.net).toBe('FB');
    expect([...s.feedback!.parts].sort()).toEqual(['C6', 'R1', 'R2']);
    expect(s.boot).toEqual([]);
  });

  it('knows a step-up converter, whose hot current flows through the diode', () => {
    const s = one(stepUp());
    expect(s).toMatchObject({ kind: 'step-up', chip: 'U1', inductor: 'L1', diode: 'D1', input: 'VBAT', output: '+5V', switchNets: ['LX'] });
    expect(s.hot[0]).toMatchObject({ net: '+5V', at: { ref: 'D1', pads: ['1'] }, ground: { ref: 'U1', pads: ['2'] } });
    expect(s.smooth!.caps.map((c) => c.ref)).toEqual(['C1']);
    expect([...s.feedback!.parts].sort()).toEqual(['R1', 'R2']);
  });

  it('brings the ground of the loop to the catch diode when there is one', () => {
    const s = one(stepDownDiode());
    expect(s).toMatchObject({ kind: 'step-down', diode: 'D1', input: '+12V', output: '+5V', boot: ['C3'] });
    expect(s.hot[0]).toMatchObject({ at: { ref: 'U1', pads: ['7'] }, ground: { ref: 'D1', pads: ['2'] } });
    expect(s.feedback!.net).toBe('FB');
  });

  it('knows a converter that does both, with its two switch nodes', () => {
    const s = one(stepUpDown());
    expect(s).toMatchObject({ kind: 'step-up/down', input: 'VBAT', output: '+3V3', smooth: null });
    expect([...s.switchNets].sort()).toEqual(['L_A', 'L_B']);
    expect(s.hot.map((h) => [h.net, h.at.pads, h.caps[0].ref])).toEqual([['VBAT', ['1'], 'C1'], ['+3V3', ['5'], 'C2']]);
  });

  it('closes the loop through the pin called PGND, not through a quiet ground or a mode pin tied to ground', () => {
    // The chip has its power ground on pin 3 and another ground on pin 7. "PG" is a power-good pin, and PGND is none.
    const grounds = (p: Project): string[][] => one(p).hot.map((h) => [h.ground.ref, ...h.ground.pads]);
    expect(grounds(stepUpDown())).toEqual([['U1', '3'], ['U1', '3']]);
    const named = (names: Record<string, string>) => produce(stepUpDown(), (d) => {
      for (const pin of d.symbols.TPS6300X.pins) if (names[pin.number]) pin.name = names[pin.number];
    });
    // The other ground is an analog ground, or a pin of two uses that is tied to ground: still the power ground alone.
    expect(grounds(named({ '7': 'AGND' }))).toEqual([['U1', '3'], ['U1', '3']]);
    expect(grounds(named({ '7': 'DITH/SYNC' }))).toEqual([['U1', '3'], ['U1', '3']]);
    expect(grounds(named({ '3': 'PGND1', '7': 'MODE' }))).toEqual([['U1', '3'], ['U1', '3']]);
    // A name that ends like a supply pin and begins like an input (a sync input) is an input, also where no pin
    // is called PGND and it is the power pins by name that are looked for.
    expect(grounds(named({ '7': 'SYNCIN' }))).toEqual([['U1', '3'], ['U1', '3']]);
    expect(one(named({ '8': 'SYNCIN' })).hot.map((h) => h.at.pads)).toEqual([['1'], ['5']]);
    // No pin is called PGND: every ground pin that is no control input counts, and one that is such an input does not.
    expect(grounds(named({ '3': 'GND' }))).toEqual([['U1', '3', '7'], ['U1', '3', '7']]);
    expect(grounds(named({ '3': 'GND', '7': 'DITH/SYNC' }))).toEqual([['U1', '3'], ['U1', '3']]);
    expect(grounds(named({ '3': 'GND', '7': 'PG' }))).toEqual([['U1', '3'], ['U1', '3']]);
    expect(grounds(named({ '3': 'GND', '7': 'PGOOD' }))).toEqual([['U1', '3'], ['U1', '3']]);
    // An enable pin of two uses on the input is no supply pin either, where no pin is called VIN to settle it.
    expect(one(named({ '1': 'SUPPLY', '8': 'BIAS' })).hot.map((h) => h.at.pads)).toEqual([['1', '8'], ['5']]);
    expect(one(named({ '1': 'SUPPLY', '8': 'EN/UVLO' })).hot.map((h) => h.at.pads)).toEqual([['1'], ['5']]);
  });

  it('goes by the pins called VIN and VOUT of such a chip, though a divider hangs on its input', () => {
    // The divider that sets the voltage a chip starts at looks like one that sets its output. Here it hangs on the
    // battery, and the output has none: the output is still the pin called VOUT, and no part is taken for feedback.
    const p = produce(stepUpDown(), (d) => { d.board.components.find((c) => c.ref === 'R1')!.padNets['1'] = 'VBAT'; });
    const s = one(p);
    expect(s).toMatchObject({ kind: 'step-up/down', input: 'VBAT', output: '+3V3', feedback: null });
    expect(s.hot.map((h) => [h.net, h.at.pads])).toEqual([['VBAT', ['1']], ['+3V3', ['5']]]);
  });

  it('tells up from down without a diode or a divider: by pin names', () => {
    // The same board with the parts round it swapped: the chip feeds a fixed output.
    const fixed = (pins: Record<string, string>): Project => produce(stepDown(), (d) => {
      d.board.components = d.board.components.filter((c) => !['R1', 'R2', 'C6'].includes(c.ref));
      const u = d.board.components.find((c) => c.ref === 'U1')!;
      u.padNets['5'] = 'VBUCK';
      const s = d.symbols.SY8089;
      for (const p of s.pins) p.name = pins[p.number] ?? p.name;
    });
    expect(one(fixed({}))).toMatchObject({ kind: 'step-down', feedback: null });
    expect(one(fixed({ '4': 'VOUT', '5': 'VIN' }))).toMatchObject({ kind: 'step-up', input: 'VBUCK', output: '+5V' });
    expect(one(fixed({ '4': 'X', '5': 'Y' })).kind).toBe('step-down');
  });

  it('works from the board alone, without a schematic to read pin names from', () => {
    for (const make of Object.values(SUPPLIES)) {
      const bare = produce(make(), (d) => {
        d.sheets[0].components = [];
      });
      const a = one(make()), b = one(bare);
      expect([b.kind, b.input, b.output, b.inductor, b.diode]).toEqual([a.kind, a.input, a.output, a.inductor, a.diode]);
    }
  });

  it('shares out the capacitors of a supply by the rows they are drawn in', () => {
    const p = produce(stepDown(), (d) => {
      const c4 = d.board.components.find((c) => c.ref === 'C4')!;
      const add = (ref: string, value: string, padNets: Record<string, string>) => d.board.components.push({ ...c4, id: ref, ref, value, padNets });
      add('U2', 'LOAD', { '1': 'VBUCK', '2': 'GND', '3': 'OUT' });
      for (const [ref, v] of [['C11', '100n'], ['C12', '100n'], ['C13', '10u']]) add(ref, v, { '1': 'VBUCK', '2': 'GND' });
    });
    const s = one(p);
    // L1 C4 C5 in a row, and from the other side U2 C11 C12 C13: C5 is closer to U2 than to L1.
    const at: Record<string, number> = { U1: -10, L1: 0, C4: 10, C5: 20, U2: 35, C11: 45, C12: 55, C13: 65 };
    const line = (a: string, b: string) => Math.abs(at[a] - at[b]);
    expect(ownCaps(p.board.components, s, 'VBUCK', s.smooth!.caps, ['U1', 'L1'], line, true).map((c) => c.ref)).toEqual(['C4', 'C5']);
    // However far it is, a converter is never left without one large capacitor.
    Object.assign(at, { C4: 37, C5: 38 });
    expect(ownCaps(p.board.components, s, 'VBUCK', s.smooth!.caps, ['U1', 'L1'], line, true).map((c) => c.ref)).toEqual(['C4']);
  });

  it('finds nothing where there is none', () => {
    expect(findSwitchers(sampleProject())).toEqual([]);
    const p = stepDown();
    const without = (change: (c: BoardComponent) => void, ref: string): Project => produce(p, (d) => change(d.board.components.find((c) => c.ref === ref)!));
    // A ferrite bead in a supply line, whatever it is called, is not a converter's inductor.
    expect(findSwitchers(without((c) => { c.value = '600R@100MHz'; }, 'L1'))).toEqual([]);
    // Nor is an inductor between a capacitor and a chip: that is a filter.
    const filter = produce(p, (d) => {
      d.board.components.push({ ...part(p, 'C1'), id: 'x', ref: 'C99', padNets: { '1': 'SW', '2': 'GND' } });
    });
    expect(findSwitchers(filter)).toEqual([]);
    // An antenna match: picofarads on the far side.
    const antenna = produce(p, (d) => {
      for (const c of d.board.components) if (c.ref === 'C4' || c.ref === 'C5') c.value = '1p';
    });
    expect(findSwitchers(antenna)).toEqual([]);
    // Separate transistors: the hot loop is not at the chip, so nothing is claimed.
    const discrete = produce(p, (d) => {
      d.board.components.push({ ...part(p, 'U1'), id: 'q', ref: 'Q1', footprintId: 'SOT-23', padNets: { '1': 'GATE', '2': 'SW', '3': '+5V' } });
    });
    expect(findSwitchers(discrete)).toEqual([]);
  });
});
