// The chip models against what their datasheets promise and what can be worked out by hand.
import { describe, expect, it } from 'vitest';
import { GROUND, Sim } from './engine';
import { Capacitor, Diode, diodeAt, Inductor, Load, Resistor, Source, Switch } from './devices';
import { Bridge, Charger, Converter, type ConverterModel, Ldo, Opamp, PowerMux, Timer555 } from './chips';

const R = (s: Sim, n: string, a: string, b: string, ohms: number) => s.add(new Resistor(n, s.node(a), s.node(b), ohms));
const C = (s: Sim, n: string, a: string, b: string, f: number, esr = 5e-3) => s.add(new Capacitor(n, s.node(a), s.node(b), f, esr));
const L = (s: Sim, n: string, a: string, b: string, h: number, ohms = 0.05) => s.add(new Inductor(n, s.node(a), s.node(b), h, ohms));
const V = (s: Sim, n: string, a: string, volts: number | ((t: number) => number), ohms = 0.05) => s.add(new Source(n, s.node(a), GROUND, typeof volts === 'number' ? () => volts : volts, ohms));
const trace = (s: Sim, end: number, nodes: string[], limits = {}) => {
  const t: number[] = [], v: number[][] = nodes.map(() => []), ids = nodes.map((n) => s.node(n));
  expect(s.run(end, () => { t.push(s.t); ids.forEach((i, k) => v[k].push(s.v(i))); }, limits)).toBe('done');
  return { t, v };
};
/** Mean, least and greatest after a moment, weighted by time. */
const after = (t: number[], v: number[], from: number) => {
  let sum = 0, time = 0, min = Infinity, max = -Infinity;
  for (let i = 1; i < t.length; i++) {
    if (t[i] < from) continue;
    sum += ((v[i] + v[i - 1]) / 2) * (t[i] - t[i - 1]);
    time += t[i] - t[i - 1];
    min = Math.min(min, v[i]);
    max = Math.max(max, v[i]);
  }
  return { mean: sum / time, min, max };
};

describe('linear regulator', () => {
  const model = { volts: 3.3, limit: 0.5, drop: 0.05, dropOhms: 0.5, quiescent: 5e-5 };
  const build = (vin: number, amps: number) => {
    const s = new Sim(), load = s.add(new Load('I', s.node('out'), GROUND, amps));
    V(s, 'V', 'in', vin);
    C(s, 'C1', 'in', '0', 1e-6);
    C(s, 'C2', 'out', '0', 1e-6);
    const u = s.add(new Ldo('U', { in: s.node('in'), out: s.node('out'), gnd: GROUND }, model));
    return { s, load, u };
  };
  it('holds its voltage, loses it when the input is too low, and stops at its limit', () => {
    for (const [vin, amps, want] of [[5, 0.1, 3.3], [5, 0.4, 3.3], [3.4, 0.2, 3.4 - 0.01 - 0.05 - 0.1]] as const) {
      const { s } = build(vin, amps);
      s.rest();
      expect(s.v(s.node('out'))).toBeCloseTo(want, 1.7);
    }
    const { s, u } = build(5, 0.9);
    s.rest();
    expect(s.v(s.node('out'))).toBeLessThan(0.6);
    expect(u.current(s)).toBeLessThan(0.52);
  });
  it('is switched by its enable pin', () => {
    for (const [en, want] of [[0, 0], [5, 3.3]]) {
      const s = new Sim();
      s.add(new Load('I', s.node('out'), GROUND, 0.05));
      V(s, 'V', 'in', 5);
      V(s, 'E', 'en', en);
      R(s, 'R', 'out', '0', 1000);
      s.add(new Ldo('U', { in: s.node('in'), out: s.node('out'), gnd: GROUND, en: s.node('en') }, model));
      s.rest();
      expect(s.v(s.node('out'))).toBeCloseTo(want, 1.5);
    }
  });
  it('comes up without overshoot and takes a load step', () => {
    const { s, load } = build(5, 0.01);
    s.at(1e-3, () => { load.amps = 0.3; });
    s.empty();
    const { t, v } = trace(s, 3e-3, ['out']);
    expect(Math.max(...v[0])).toBeLessThan(3.45);
    expect(after(t, v[0], 0.5e-3).min).toBeGreaterThan(3.0);
    expect(v[0][v[0].length - 1]).toBeCloseTo(3.3, 2);
  });
});

describe('operational amplifier', () => {
  const model = { gbw: 1e6, slew: 0.5e6, top: 1.5, bottom: 0.02, ohms: 50, limit: 0.03, quiescent: 5e-4 };
  const stage = (input: number | ((t: number) => number), fb: number) => {
    const s = new Sim(), src = V(s, 'VI', 'i', input, 0);
    V(s, 'V', 'vcc', 12, 0);
    R(s, 'R1', 'm', '0', 1000);
    R(s, 'R2', 'm', 'o', fb);
    s.add(new Opamp('U', { plus: s.node('i'), minus: s.node('m'), out: s.node('o'), vp: s.node('vcc'), vm: GROUND }, model));
    return { s, src };
  };
  it('amplifies by the resistors and stops below its supply', () => {
    const { s } = stage(0.5, 9000);
    s.rest();
    expect(s.v(s.node('o'))).toBeCloseTo(5, 2);
    const { s: high } = stage(3, 9000);
    high.rest();
    expect(high.v(high.node('o'))).toBeGreaterThan(10.3);
    expect(high.v(high.node('o'))).toBeLessThan(10.6);
  });
  it('loses gain where its bandwidth ends', () => {
    const { s, src } = stage(0.5, 9000);
    s.rest();
    const [o] = s.response(src.row, [100, 1e5, 1e6], [s.node('o')]);
    const mag = (i: number) => Math.hypot(o.re[i], o.im[i]);
    expect(mag(0)).toBeCloseTo(10, 1);
    expect(mag(1)).toBeCloseTo(10 / Math.SQRT2, 0.5);
    expect(mag(2)).toBeLessThan(1.1);
  });
  it('cannot be faster than its slew rate', () => {
    const { s } = stage((t) => (t < 1e-6 ? 1 : 5), 1);
    s.rest();
    const { t, v } = trace(s, 20e-6, ['o']);
    const a = t.findIndex((_, i) => v[0][i] > 2), b = t.findIndex((_, i) => v[0][i] > 4);
    expect((v[0][b] - v[0][a]) / (t[b] - t[a])).toBeCloseTo(0.5e6, -5);
  });
});

it('555: oscillates at 1.44 / ((R1 + 2 R2) C)', () => {
  const s = new Sim();
  V(s, 'V', 'vcc', 5);
  R(s, 'R1', 'vcc', 'd', 10e3);
  R(s, 'R2', 'd', 'c', 47e3);
  C(s, 'C1', 'c', '0', 10e-9);
  C(s, 'C2', 'ctrl', '0', 10e-9);
  R(s, 'RL', 'o', '0', 1000);
  const n = (x: string) => s.node(x);
  s.add(new Timer555('U', { gnd: GROUND, trig: n('c'), out: n('o'), reset: n('vcc'), ctrl: n('ctrl'), thr: n('c'), dis: n('d'), vcc: n('vcc') }, false));
  s.empty();
  const { t, v } = trace(s, 10e-3, ['o', 'c']);
  const rises = t.filter((x, i) => i > 0 && x > 2e-3 && v[0][i] > 2 && v[0][i - 1] <= 2);
  const period = (rises[rises.length - 1] - rises[0]) / (rises.length - 1);
  expect(period / (Math.LN2 * 104e3 * 10e-9)).toBeGreaterThan(0.985);
  expect(period / (Math.LN2 * 104e3 * 10e-9)).toBeLessThan(1.015);
  const late = after(t, v[1], 3e-3);
  expect(late.min).toBeCloseTo(5 / 3, 1);
  expect(late.max).toBeCloseTo(10 / 3, 1);
  // High for (R1 + R2) of (R1 + 2 R2).
  expect(after(t, v[0], rises[0]).max).toBeCloseTo(3.6, 0);
});

it('555: held by its reset pin', () => {
  const s = new Sim(), n = (x: string) => s.node(x);
  V(s, 'V', 'vcc', 5);
  V(s, 'RST', 'rst', (t) => (t > 4e-3 && t < 7e-3 ? 0 : 5));
  R(s, 'R1', 'vcc', 'd', 10e3);
  R(s, 'R2', 'd', 'c', 47e3);
  C(s, 'C1', 'c', '0', 10e-9);
  R(s, 'RL', 'o', '0', 1000);
  s.add(new Timer555('U', { gnd: GROUND, trig: n('c'), out: n('o'), reset: n('rst'), ctrl: n('ctrl'), thr: n('c'), dis: n('d'), vcc: n('vcc') }, false));
  for (const at of [4e-3, 7e-3]) s.at(at, () => undefined);
  s.empty();
  const { t, v } = trace(s, 10e-3, ['o', 'c']);
  // Low and discharged while reset is low, running before and after.
  expect(after(t, v[0], 4.2e-3).min).toBeLessThan(0.1);
  expect(Math.max(...v[0].filter((_, i) => t[i] > 4.2e-3 && t[i] < 7e-3))).toBeLessThan(0.1);
  // The capacitor empties through the 47 k, which takes half a millisecond each time it falls to a third.
  expect(Math.max(...v[1].filter((_, i) => t[i] > 6.5e-3 && t[i] < 7e-3))).toBeLessThan(0.1);
  for (const [from, to] of [[0, 4e-3], [7e-3, 10e-3]]) expect(v[0].filter((x, i) => i > 0 && t[i] > from && t[i] < to && x > 2 && v[0][i - 1] <= 2).length).toBeGreaterThan(2);
});

const buck: ConverterModel = { kind: 'step-down', hertz: 1.5e6, vref: 0.6, limit: 3, ohms: 0.1, ohms2: 0.08, softStart: 1e-3, starts: 2.5, gain: 70, integral: 1e5, slope: 4e5 };
const stepDown = (amps: number, m: Partial<ConverterModel> = {}) => {
  const s = new Sim(), load = s.add(new Load('I', s.node('out'), GROUND, amps));
  V(s, 'V', 'in', 5);
  C(s, 'C1', 'in', '0', 10e-6);
  L(s, 'L', 'sw', 'out', 2.2e-6);
  C(s, 'C2', 'out', '0', 22e-6);
  R(s, 'R1', 'out', 'fb', 45e3);
  R(s, 'R2', 'fb', '0', 10e3);
  const u = s.add(new Converter('U', { in: s.node('in'), sw: s.node('sw'), gnd: GROUND, fb: s.node('fb') }, { ...buck, ...m }));
  return { s, load, u };
};

describe('step-down converter', () => {
  it('regulates, with the ripple the coil and the capacitor give', () => {
    const { s } = stepDown(1);
    s.empty();
    const { t, v } = trace(s, 3e-3, ['out']);
    const late = after(t, v[0], 2.5e-3);
    expect(late.mean).toBeCloseTo(3.3, 1.7);
    expect(Math.max(...v[0])).toBeLessThan(3.45);
    // dI = V (1 - D) / (L f); dV = dI / (8 f C) + dI * ESR
    const di = (3.3 * (1 - 3.3 / 5)) / (2.2e-6 * 1.5e6), dv = di / (8 * 1.5e6 * 22e-6) + di * 5e-3;
    expect(late.max - late.min).toBeGreaterThan(dv * 0.5);
    expect(late.max - late.min).toBeLessThan(dv * 3.5);
  });
  it('skips pulses at a light load, and stays in range', () => {
    const { s } = stepDown(1e-3);
    s.empty();
    const { t, v } = trace(s, 4e-3, ['out']);
    const late = after(t, v[0], 2.5e-3);
    expect(late.mean).toBeGreaterThan(3.25);
    expect(late.mean).toBeLessThan(3.4);
    expect(late.max - late.min).toBeLessThan(0.08);
  });
  it('takes a load step and recovers', () => {
    const { s, load } = stepDown(0.2);
    s.at(2e-3, () => { load.amps = 1.5; });
    s.empty();
    const { t, v } = trace(s, 3.5e-3, ['out']);
    const dip = after(t, v[0], 2e-3);
    expect(dip.min).toBeGreaterThan(3.1);
    expect(after(t, v[0], 3e-3).mean).toBeCloseTo(3.3, 1.7);
  });
  it('loses the voltage when asked for more than it can give', () => {
    const { s, u } = stepDown(4);
    s.empty();
    const { t, v } = trace(s, 3e-3, ['out']);
    expect(after(t, v[0], 2.5e-3).mean).toBeLessThan(2.9);
    expect(u.overloaded).toBe(true);
  });
  it('works with an outside diode', () => {
    const { s } = stepDown(1, { ohms2: 0, hertz: 500e3, vref: 0.6 });
    s.add(new Diode('D', GROUND, s.node('sw'), diodeAt(0.4, 1, 1.05, 0.05)));
    s.empty();
    const { t, v } = trace(s, 3e-3, ['out']);
    expect(after(t, v[0], 2.5e-3).mean).toBeCloseTo(3.3, 1.5);
  });
});

describe('step-up converters', () => {
  it('5 V to 12 V with a diode', () => {
    const s = new Sim();
    s.add(new Load('I', s.node('out'), GROUND, 0.2));
    V(s, 'V', 'in', 5);
    C(s, 'C1', 'in', '0', 22e-6);
    L(s, 'L', 'in', 'sw', 10e-6);
    s.add(new Diode('D', s.node('sw'), s.node('out'), diodeAt(0.4, 1, 1.05, 0.05)));
    C(s, 'C2', 'out', '0', 22e-6);
    R(s, 'R1', 'out', 'fb', 190e3);
    R(s, 'R2', 'fb', '0', 10e3);
    s.add(new Converter('U', { in: s.node('in'), sw: s.node('sw'), gnd: GROUND, fb: s.node('fb') }, { kind: 'step-up', hertz: 1.2e6, vref: 0.6, limit: 4, ohms: 0.08, ohms2: 0, softStart: 2e-3, starts: 2, gain: 8, integral: 1e4, slope: 4e5 }));
    s.empty();
    const { t, v } = trace(s, 6e-3, ['out']);
    const late = after(t, v[0], 5e-3);
    expect(late.mean).toBeGreaterThan(11.85);
    expect(late.mean).toBeLessThan(12.15);
    expect(Math.max(...v[0])).toBeLessThan(12.8);
  });
  it('3.3 V from 2.5 V and from 4.2 V, up and down', () => {
    for (const vin of [2.5, 4.2]) {
      const s = new Sim();
      s.add(new Load('I', s.node('out'), GROUND, 0.3));
      V(s, 'V', 'in', vin);
      C(s, 'C1', 'in', '0', 10e-6);
      L(s, 'L', 'l1', 'l2', 1.5e-6);
      C(s, 'C2', 'out', '0', 22e-6);
      R(s, 'R1', 'out', 'fb', 560e3);
      R(s, 'R2', 'fb', '0', 100e3);
      s.add(new Converter('U', { in: s.node('in'), sw: s.node('l1'), sw2: s.node('l2'), out: s.node('out'), gnd: GROUND, fb: s.node('fb') }, { kind: 'step-up/down', hertz: 1.5e6, vref: 0.5, limit: 1.8, ohms: 0.1, ohms2: 0.1, softStart: 1e-3, starts: 1.9, gain: 5, integral: 1e4, slope: 4e5 }));
      s.empty();
      const { t, v } = trace(s, 4e-3, ['out']);
      expect(after(t, v[0], 3e-3).mean).toBeCloseTo(3.3, 1);
      expect(Math.max(...v[0])).toBeLessThan(3.6);
    }
  });
});

it('TPS2121: takes over when the first input goes away, with little of a dip', () => {
  const s = new Sim(), n = (x: string) => s.node(x);
  const one = V(s, 'V1', 'a', 5), two = V(s, 'V2', 'b', 5);
  for (const x of ['a', 'b']) {
    C(s, `C${x}`, x, '0', 10e-6);
    // Divider on the sense pins: 5 V gives 1.5 V and 1.2 V, as in the design with two USB inputs.
    R(s, `R${x}1`, x, `${x}s`, 100e3);
    R(s, `R${x}2`, `${x}s`, '0', x === 'a' ? 42e3 : 31e3);
    R(s, `R${x}3`, `${x}o`, '0', 1000);
  }
  C(s, 'CO', 'o', '0', 100e-6, 0.05);
  s.add(new Load('I', n('o'), GROUND, 1));
  R(s, 'RS', 'a', 'st', 10e3);
  s.add(new PowerMux('U', { in1: n('a'), in2: n('b'), out: n('o'), pr1: n('as'), cp2: n('bs'), ov1: n('ao'), ov2: n('bo'), st: n('st'), gnd: GROUND }, { limit: 3, slew: 2000, ohms: 0.056 }));
  s.at(10e-3, () => { one.connected = false; });
  s.empty();
  const { t, v } = trace(s, 20e-3, ['o']);
  expect(after(t, v[0], 8e-3).max).toBeGreaterThan(4.85);
  const dip = after(t, v[0], 9.9e-3);
  // Takes over at 4 V on the first input (that is what the dividers say), 5 us later, less what the switch and the capacitor drop.
  expect(dip.min).toBeGreaterThan(3.8);
  expect(after(t, v[0], 10.3e-3).min).toBeGreaterThan(4.8);
  expect(v[0][v[0].length - 1]).toBeGreaterThan(4.85);
  expect(two.current(s)).toBeCloseTo(1, 1);
});

it('TPS2121: lets nothing flow back into an input that collapses', () => {
  // Input 1 is not just unplugged but pulled down hard. The output must not be dragged along.
  const s = new Sim(), n = (x: string) => s.node(x);
  const one = V(s, 'V1', 'a', 5);
  V(s, 'V2', 'b', 5);
  for (const x of ['a', 'b']) {
    C(s, `C${x}`, x, '0', 10e-6);
    R(s, `R${x}1`, x, `${x}s`, 100e3);
    R(s, `R${x}2`, `${x}s`, '0', x === 'a' ? 42e3 : 31e3);
    R(s, `R${x}3`, `${x}o`, '0', 1000);
  }
  const short = s.add(new Switch('SHORT', n('a'), GROUND, 1, 1e9));
  C(s, 'CO', 'o', '0', 100e-6, 0.05);
  s.add(new Load('I', n('o'), GROUND, 1));
  R(s, 'RS', 'a', 'st', 10e3);
  const u = s.add(new PowerMux('U', { in1: n('a'), in2: n('b'), out: n('o'), pr1: n('as'), cp2: n('bs'), ov1: n('ao'), ov2: n('bo'), st: n('st'), gnd: GROUND }, { limit: 3, slew: 2000, ohms: 0.056 }));
  s.at(10e-3, () => { one.connected = false; short.on = true; });
  s.empty();
  let least = Infinity;
  expect(s.run(12e-3, (q) => { if (q.t > 5e-3) least = Math.min(least, u.current(q)); })).toBe('done');
  expect(least).toBeGreaterThan(-0.01);
  expect(s.v(n('a'))).toBeLessThan(0.1);
  expect(s.v(n('o'))).toBeGreaterThan(4.85);
});

it('TP4056: charges with 1200 / Rprog, less as the battery nears 4.2 V, and stops below a tenth', () => {
  // At 4.15 V behind 50 milliohms the battery takes what brings its terminal just short of 4.2 V: 375 mA.
  for (const [bat, amps] of [[3.7, 1], [2.5, 0.13], [4.15, 0.375], [4.19, 0]] as const) {
    const s = new Sim(), n = (x: string) => s.node(x);
    V(s, 'V', 'in', 5);
    C(s, 'C', 'in', '0', 10e-6);
    R(s, 'RP', 'prog', '0', 1200);
    const b = V(s, 'B', 'bat', bat, 0.05);
    R(s, 'R1', 'in', 'ch', 1000);
    R(s, 'R2', 'in', 'st', 1000);
    s.add(new Charger('U', { vcc: n('in'), bat: n('bat'), prog: n('prog'), gnd: GROUND, ce: n('in'), chrg: n('ch'), stdby: n('st') }));
    s.empty();
    trace(s, 5e-3, ['bat']);
    const lit = (net: string): boolean => s.v(n(net)) < 1;
    if (amps) expect(-b.current(s) / amps).toBeCloseTo(1, 0.9);
    else expect(Math.abs(b.current(s))).toBeLessThan(0.001);
    // Red while it charges, green when it is done.
    expect([lit('ch'), lit('st')]).toEqual(amps ? [true, false] : [false, true]);
  }
});

it('DRV8833: turns a motor both ways and limits its current', () => {
  for (const [a, b, sense, want] of [[3.3, 0, 0.001, 0.4], [0, 3.3, 0.001, -0.4], [3.3, 3.3, 0.001, 0], [0, 0, 0.001, 0], [3.3, 0, 0.5, 0.4], [3.3, 0, 2, 0.1]] as const) {
    const s = new Sim(), n = (x: string) => s.node(x);
    V(s, 'V', 'vm', 6);
    V(s, 'A', 'a', a);
    V(s, 'B', 'b', b);
    V(s, 'S', 'nslp', 3.3);
    C(s, 'C', 'vm', '0', 10e-6);
    const motor = L(s, 'M', 'o1', 'o2', 1e-3, 14.6);
    R(s, 'RS', 'se', '0', sense);
    s.add(new Bridge('U', { vm: n('vm'), in1: n('a'), in2: n('b'), out1: n('o1'), out2: n('o2'), sense: n('se'), gnd: GROUND, sleep: n('nslp') }, 0.36));
    s.empty();
    const supply = (s as unknown as { devices: { name: string; current: (q: Sim) => number }[] }).devices.find((d) => d.name === 'V')!;
    trace(s, 2e-3, ['o1']);
    expect(motor.current(s)).toBeCloseTo(want, 1.2);
    // Never both switches of one side at once: the supply gives what the motor takes, and nothing when it brakes.
    expect(supply.current(s)).toBeLessThan(Math.abs(want) + 0.01);
  }
});

it('puts no more out than goes in', () => {
  // Energy over a whole run of the step-down converter: the source gives what the load, the losses and the capacitors take.
  const { s } = stepDown(1);
  const src = (s as unknown as { devices: { name: string; current: (q: Sim) => number }[] }).devices.find((d) => d.name === 'V')!;
  s.empty();
  let given = 0, used = 0, last = 0;
  s.run(3e-3, (q) => {
    const h = q.t - last;
    last = q.t;
    if (q.t < 1.5e-3) return;
    given += h * src.current(q) * q.v(q.node('in'));
    used += h * q.v(q.node('out')) * 1;
  });
  expect(used / given).toBeGreaterThan(0.85);
  expect(used / given).toBeLessThan(1);
});

it('a switch with nothing connected to it does no harm', () => {
  const s = new Sim();
  V(s, 'V', 'a', 1);
  s.add(new Switch('S', s.node('a'), s.node('b'), 0.1));
  s.rest();
  expect(s.v(s.node('b'))).toBeCloseTo(1, 1);
});
