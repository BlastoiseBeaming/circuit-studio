// The pads that carry none of their net's current for certain: copper to them needs no width.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { idlePads } from './heat';
import { findSwitchers } from './switcher';
import { powerPads } from '../pcb/powerCopper';
import { stepDown, stepDownDiode } from '../examples/supplies';

/** 12 V to 5 V with a catch diode and a boot capacitor; its enable pin is tied to the input. */
const loaded = produce(stepDownDiode(), (d) => { d.board.rules.netCurrents = { '+12V': 1.5, PHASE: 3, '+5V': 3 }; });

describe('pads that carry none of the current of their net', () => {
  it('are the pins that measure or switch, large resistors and the boot capacitor, and never a part the current goes through', () => {
    const idle = idlePads(loaded);
    // The enable pin on the input, the feedback divider on the output, the boot capacitor on the switch node.
    expect([...idle].sort()).toEqual(['+12V|U1.2', '+5V|R1.1', 'PHASE|C3.2']);
    // Not the chip's supply pin, the coil, the diode, the connectors, or the capacitors of the supplies.
    for (const live of ['+12V|U1.7', '+12V|J1.1', '+12V|C1.1', 'PHASE|L1.1', 'PHASE|D1.1', 'PHASE|U1.1', '+5V|L1.2', '+5V|C5.1', '+5V|J2.1']) expect(idle.has(live), live).toBe(false);
  });

  it('are none where no current is stated, and none on ground', () => {
    expect(idlePads(stepDownDiode()).size).toBe(0);
    // With the output's current stated, the input's follows from it, and nothing is known of the switch node.
    const some = produce(stepDownDiode(), (d) => { d.board.rules.netCurrents = { '+5V': 3 }; });
    expect([...idlePads(some)].sort()).toEqual(['+12V|U1.2', '+5V|R1.1']);
    // A current too small to be judged states nothing.
    const little = produce(stepDownDiode(), (d) => { d.board.rules.netCurrents = { '+5V': 0.1 }; });
    expect(idlePads(little).size).toBe(0);
    expect([...idlePads(loaded)].some((k) => k.startsWith('GND|'))).toBe(false);
  });

  it('go by what somebody said of a pin before anything else', () => {
    const mark = (ref: string, pin: string, use: 'sense' | 'power') => produce(loaded, (d) => {
      for (const sheet of d.sheets) for (const c of sheet.components) if (c.ref === ref) c.pinUse = { ...c.pinUse, [pin]: use };
    });
    // The enable pin said to carry the current is no longer idle; a capacitor's pin said to measure is.
    expect(idlePads(mark('U1', '2', 'power')).has('+12V|U1.2')).toBe(false);
    expect(idlePads(mark('C2', '1', 'sense')).has('+12V|C2.1')).toBe(true);
    expect(idlePads(loaded).has('+12V|C2.1')).toBe(false);
  });

  it('take a chip\'s pin for one that measures by its name or by its kind, either alone', () => {
    const pin2 = (name: string, type: 'input' | 'passive') => produce(loaded, (d) => {
      const pin = d.symbols.MP1584.pins.find((q) => q.number === '2')!;
      Object.assign(pin, { name, type });
    });
    // Called EN, whatever its kind; an input, whatever it is called; neither, and it may take the current.
    expect(idlePads(pin2('EN', 'passive')).has('+12V|U1.2')).toBe(true);
    expect(idlePads(pin2('X2', 'input')).has('+12V|U1.2')).toBe(true);
    expect(idlePads(pin2('X2', 'passive')).has('+12V|U1.2')).toBe(false);
  });

  it('take a small resistor and a test point as they are', () => {
    // A resistor of 100 ohms and more cannot carry amperes; one of 10 ohms might.
    const small = produce(loaded, (d) => {
      for (const sheet of d.sheets) for (const c of sheet.components) if (c.ref === 'R1') c.value = '47';
      for (const c of d.board.components) if (c.ref === 'R1') c.value = '47';
    });
    expect(idlePads(small).has('+5V|R1.1')).toBe(false);
    const hundred = produce(loaded, (d) => { for (const c of d.board.components) if (c.ref === 'R1') c.value = '100'; });
    expect(idlePads(hundred).has('+5V|R1.1')).toBe(true);
    // A test point, by its reference.
    const probe = produce(loaded, (d) => {
      const c5 = d.board.components.find((c) => c.ref === 'C5')!;
      d.board.components.push({ ...c5, id: 'c-TP1', ref: 'TP1' });
    });
    expect(idlePads(probe).has('+5V|TP1.1')).toBe(true);
    expect(idlePads(probe).has('+5V|C5.1')).toBe(false);
  });
});

describe('the power pads of a switching regulator', () => {
  it('are everything on the switch node but the boot capacitor', () => {
    const p = stepDownDiode(), sw = findSwitchers(p);
    expect(sw).toHaveLength(1);
    expect(sw[0].boot).toEqual(['C3']);
    const isPad = powerPads(p, sw);
    expect(isPad('PHASE', 'C3.2')).toBe(false);
    for (const label of ['L1.1', 'D1.1', 'U1.1']) expect(isPad('PHASE', label), label).toBe(true);
    // A regulator without one has nothing left out.
    const plain = stepDown(), plainSw = findSwitchers(plain);
    expect(plainSw[0].boot).toEqual([]);
    const all = plain.board.components.flatMap((c) => Object.entries(c.padNets).filter(([, n]) => plainSw[0].switchNets.includes(n)).map(([pad, n]) => [n, `${c.ref}.${pad}`] as const));
    expect(all.length).toBeGreaterThan(1);
    for (const [net, label] of all) expect(powerPads(plain, plainSw)(net, label), label).toBe(true);
  });
});
