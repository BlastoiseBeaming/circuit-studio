// The solver against results that can be worked out on paper.
import { describe, expect, it } from 'vitest';
import { GROUND, Sim, VT } from './engine';
import { Bjt, Capacitor, Diode, diodeAt, Formula, Inductor, Load, mosAt, Mosfet, Resistor, Source, Switch } from './devices';
import { Matrix, solveComplex } from './matrix';
import { Ldo } from './chips';

const R = (s: Sim, n: string, a: string, b: string, ohms: number) => s.add(new Resistor(n, s.node(a), s.node(b), ohms));
const C = (s: Sim, n: string, a: string, b: string, f: number, esr = 0) => s.add(new Capacitor(n, s.node(a), s.node(b), f, esr));
const L = (s: Sim, n: string, a: string, b: string, h: number, ohms = 0) => s.add(new Inductor(n, s.node(a), s.node(b), h, ohms));
const V = (s: Sim, n: string, a: string, volts: number | ((t: number) => number), ohms = 0) => s.add(new Source(n, s.node(a), GROUND, typeof volts === 'number' ? () => volts : volts, ohms));
/** Run and keep the time and the voltage of some nodes. */
const trace = (s: Sim, end: number, nodes: string[], limits = {}) => {
  const t: number[] = [], v: number[][] = nodes.map(() => []);
  const ids = nodes.map((n) => s.node(n));
  expect(s.run(end, () => { t.push(s.t); ids.forEach((i, k) => v[k].push(s.v(i))); }, limits)).toBe('done');
  return { t, v };
};
const worst = (t: number[], v: number[], f: (t: number) => number) => Math.max(...t.map((x, i) => Math.abs(v[i] - f(x))));

describe('matrix', () => {
  it('solves random sparse systems, also with zeros on the diagonal, and again with other numbers', () => {
    let seed = 3;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let round = 0; round < 20; round++) {
      const n = 4 + Math.floor(rnd() * 30), m = new Matrix(), at: [number, number, number][] = [];
      for (let i = 0; i < n; i++) at.push([i, (i + 1) % n, 0]);
      for (let k = 0; k < n * 2; k++) at.push([Math.floor(rnd() * n), Math.floor(rnd() * n), 0]);
      for (const e of at) e[2] = m.slot(e[0], e[1]);
      m.freeze(n);
      for (let again = 0; again < 4; again++) {
        m.clear();
        for (const [, , s] of at) m.add(s, (rnd() - 0.5) * 10 ** Math.floor(rnd() * 5 - 2));
        const b = Float64Array.from({ length: n }, () => rnd()), x = new Float64Array(n), full = m.dense();
        if (!m.factor()) continue;
        m.solve(b, x);
        const size = Math.max(...x.map(Math.abs));
        for (let i = 0; i < n; i++) {
          let sum = 0;
          for (let j = 0; j < n; j++) sum += full[i * n + j] * x[j];
          expect(Math.abs(sum - b[i])).toBeLessThan(1e-9 * (1 + size * 100));
        }
      }
    }
  });
  it('says which unknown nothing determines', () => {
    const m = new Matrix(), s = m.slot(0, 0);
    m.slot(1, 1);
    m.freeze(2);
    m.add(s, 1);
    expect(m.factor()).toBe(false);
    expect(m.stuck).toBe(1);
  });
  it('solves random complex systems', () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (const n of [2, 3, 7, 12]) {
      const re = Float64Array.from({ length: n * n }, rnd), im = Float64Array.from({ length: n * n }, rnd);
      const br = Float64Array.from({ length: n }, rnd), bi = Float64Array.from({ length: n }, rnd);
      const [a, b, xr, xi] = [re.slice(), im.slice(), br.slice(), bi.slice()];
      expect(solveComplex(re, im, xr, xi, n)).toBe(true);
      for (let i = 0; i < n; i++) {
        let sr = 0, si = 0;
        for (let j = 0; j < n; j++) {
          sr += a[i * n + j] * xr[j] - b[i * n + j] * xi[j];
          si += a[i * n + j] * xi[j] + b[i * n + j] * xr[j];
        }
        expect(sr).toBeCloseTo(br[i], 9);
        expect(si).toBeCloseTo(bi[i], 9);
      }
    }
  });
  it('solves complex systems', () => {
    // (1+i) x + 2y = 3, x - iy = 0 -> x = iy; y((1+i)i + 2) = 3 -> y = 3 / (1 + i)
    const re = Float64Array.from([1, 2, 1, 0]), im = Float64Array.from([1, 0, 0, -1]), br = Float64Array.from([3, 0]), bi = new Float64Array(2);
    expect(solveComplex(re, im, br, bi, 2)).toBe(true);
    expect([br[0], bi[0], br[1], bi[1]]).toEqual([1.5, 1.5, 1.5, -1.5].map((v) => expect.closeTo(v, 12)));
  });
});

describe('at rest', () => {
  it('divides voltages, and lets coils through and capacitors not', () => {
    const s = new Sim();
    V(s, 'V', 'in', 12);
    R(s, 'R1', 'in', 'a', 1000);
    L(s, 'L', 'a', 'b', 1e-3);
    R(s, 'R2', 'b', '0', 2000);
    C(s, 'C', 'b', 'c', 1e-6);
    R(s, 'R3', 'c', '0', 500);
    s.rest();
    expect(s.v(s.node('b'))).toBeCloseTo(8, 6);
    expect(s.v(s.node('c'))).toBeCloseTo(0, 6);
  });
  it('finds the current of a diode: 5 V, 1 k', () => {
    const s = new Sim(), m = diodeAt(0.7, 0.01, 1.8, 0.5);
    V(s, 'V', 'in', 5);
    R(s, 'R', 'in', 'a', 1000);
    const d = s.add(new Diode('D', s.node('a'), GROUND, m));
    s.rest();
    const v = s.v(s.node('a')), i = (5 - v) / 1000;
    expect(d.current(s)).toBeCloseTo(i, 8);
    expect(m.is * (Math.exp((v - i * m.rs) / (m.n * VT)) - 1)).toBeCloseTo(i, 6);
    expect(v).toBeGreaterThan(0.6);
    expect(v).toBeLessThan(0.7);
  });
  it('holds a Zener diode at its voltage', () => {
    const s = new Sim();
    V(s, 'V', 'in', 12);
    R(s, 'R', 'in', 'z', 1000);
    s.add(new Diode('Z', GROUND, s.node('z'), diodeAt(0.75, 0.01, 1.5, 1, { bv: 5.1 })));
    s.rest();
    expect(s.v(s.node('z'))).toBeGreaterThan(5);
    expect(s.v(s.node('z'))).toBeLessThan(5.35);
  });
  it('biases a transistor stage as by hand', () => {
    // Divider 47k/10k from 12 V, 1 k in the emitter, 4.7 k in the collector.
    const s = new Sim();
    V(s, 'V', 'vcc', 12);
    R(s, 'R1', 'vcc', 'b', 47e3);
    R(s, 'R2', 'b', '0', 10e3);
    R(s, 'RC', 'vcc', 'c', 4700);
    R(s, 'RE', 'e', '0', 1000);
    s.add(new Bjt('Q', s.node('c'), s.node('b'), s.node('e'), { is: 6.7e-15, bf: 200, br: 4, va: 100, cbe: 8e-12, cbc: 4e-12 }, true));
    s.rest();
    const vb = s.v(s.node('b')), ve = s.v(s.node('e')), vc = s.v(s.node('c'));
    expect(vb - ve).toBeGreaterThan(0.6);
    expect(vb - ve).toBeLessThan(0.72);
    // Currents balance at the base, with the gain given.
    const ib = (12 - vb) / 47e3 - vb / 10e3, ic = (12 - vc) / 4700;
    expect(ic / ib).toBeGreaterThan(195);
    expect(ic / ib).toBeLessThan(225);
    expect(ve / 1000).toBeCloseTo(ic + ib, 7);
  });
  it('gives a MOSFET the resistance it was made for, and turns it off', () => {
    for (const [vg, n] of [[4.5, true], [0, true], [0, false], [5, false]] as const) {
      const s = new Sim(), m = mosAt(1, 0.05, 4.5, [1e-9, 1e-10, 1e-10]);
      V(s, 'VG', 'g', vg);
      V(s, 'VD', 'v', 5);
      if (n) {
        R(s, 'R', 'v', 'd', 10);
        s.add(new Mosfet('Q', s.node('d'), s.node('g'), GROUND, m, true));
      } else {
        s.add(new Mosfet('Q', s.node('d'), s.node('g'), s.node('v'), m, false));
        R(s, 'R', 'd', '0', 10);
      }
      s.rest();
      const across = n ? s.v(s.node('d')) : 5 - s.v(s.node('d'));
      if ((n && vg > 1) || (!n && vg < 4)) expect(across).toBeCloseTo((5 * 0.05) / 10.05, n ? 2 : 1.5);
      else expect(across).toBeGreaterThan(4.99);
    }
  });
  it('a pnp transistor conducts the other way round', () => {
    // Emitter on the supply, base pulled down: it switches the supply through to its collector.
    const s = new Sim(), m = { is: 1e-14, bf: 150, br: 4, va: 80, cbe: 8e-12, cbc: 4e-12 };
    V(s, 'V', 'vcc', 5);
    R(s, 'RB', 'b', '0', 10e3);
    R(s, 'RL', 'c', '0', 1000);
    const q = s.add(new Bjt('Q', s.node('c'), s.node('b'), s.node('vcc'), m, false));
    s.rest();
    expect(s.v(s.node('c'))).toBeGreaterThan(4.8);
    expect(5 - s.v(s.node('b'))).toBeGreaterThan(0.6);
    expect(5 - s.v(s.node('b'))).toBeLessThan(0.8);
    // Current comes out of the collector of a pnp.
    expect(q.current(s)).toBeCloseTo(-s.v(s.node('c')) / 1000, 6);
  });
  it('a MOSFET conducts backwards through its body, whatever its gate says', () => {
    for (const n of [true, false]) {
      const s = new Sim(), m = mosAt(1.5, 0.05, 4.5, [1e-9, 1e-10, 1e-10]);
      V(s, 'V', 'v', n ? -5 : 5);
      R(s, 'R', 'v', 'd', 100);
      // Gate tied to the source: off. The drain is on the wrong side of the source.
      s.add(new Mosfet('Q', s.node('d'), GROUND, GROUND, m, n));
      s.rest();
      const across = Math.abs(s.v(s.node('d')));
      expect(across).toBeGreaterThan(0.6);
      expect(across).toBeLessThan(0.9);
    }
  });
  it('names the node that hangs in the air only when nothing at all holds it', () => {
    const s = new Sim();
    V(s, 'V', 'a', 1);
    V(s, 'W', 'a', 2);
    expect(() => s.rest()).toThrow();
  });
});

describe('circuits that are hard to start', () => {
  // Each of these defeats the plain search in its own way. What matters is the answer; which help it took is
  // checked too, so that every kind of help stays in use. If a better search makes one unnecessary, find a harder circuit.
  const led = diodeAt(3, 0.01, 3, 12), zener = (bv: number) => diodeAt(0.8, 0.01, 1.5, 2, { bv });
  const string = (n: number, volts: number | ((t: number) => number)) => (s: Sim) => {
    V(s, 'V', 'in', volts);
    R(s, 'R', 'in', 'd0', 1000);
    for (let i = 0; i < n; i++) s.add(new Diode(`D${i}`, s.node(`d${i}`), i === n - 1 ? GROUND : s.node(`d${i + 1}`), led));
  };
  const cases: [name: string, make: (s: Sim) => void, how: Sim['foundBy'], want: Record<string, number>][] = [
    // 10 mA through each LED at its 3 V, by construction.
    ['thirty LEDs in a row', string(30, 100), 'rising', { d0: 90 }],
    ['a hundred and twenty LEDs in a row', string(120, 400), 'settling', { d0: 380.29 }],
    // At rest means: as things are at the start. What the supply does later is not part of it.
    ['the same on a supply that is switched off later', string(120, (t) => (t < 0.5 ? 400 : 0)), 'settling', { d0: 380.29 }],
    ['three LEDs in a row', string(3, 12), 'leaking', { d0: 8.52 }],
    ['Zener diodes in a row', (s) => {
      V(s, 'V', 'in', 400);
      R(s, 'R', 'in', 'z0', 47e3);
      for (let i = 0; i < 6; i++) s.add(new Diode(`Z${i}`, i === 5 ? GROUND : s.node(`z${i + 1}`), s.node(`z${i}`), zener(51)));
    }, 'rising', { z0: 306.19 }],
    ['a transistor on two Zener diodes', (s) => {
      V(s, 'V', 'in', 60);
      R(s, 'R', 'in', 'z', 4700);
      s.add(new Diode('Z1', s.node('z2'), s.node('z'), zener(24)));
      s.add(new Diode('Z2', GROUND, s.node('z2'), zener(24)));
      s.add(new Bjt('Q', s.node('in'), s.node('z'), s.node('e'), { is: 1e-14, bf: 200, br: 4, va: 80, cbe: 8e-12, cbc: 4e-12 }, true));
      R(s, 'RL', 'e', '0', 470);
    }, 'leaking', { z: 48.07, e: 47.3 }],
    ['three regulators, each feeding the next', (s) => {
      V(s, 'V', 'in', 24, 0.1);
      const m = (volts: number) => ({ volts, limit: 0.5, drop: 0.05, dropOhms: 0.5, quiescent: 5e-5 });
      s.add(new Ldo('U1', { in: s.node('in'), out: s.node('a'), gnd: GROUND }, m(12)));
      s.add(new Ldo('U2', { in: s.node('a'), out: s.node('b'), gnd: GROUND }, m(5)));
      s.add(new Ldo('U3', { in: s.node('b'), out: s.node('c'), gnd: GROUND }, m(3.3)));
      R(s, 'R', 'c', '0', 33);
      R(s, 'R2', 'b', '0', 100);
    }, 'at once', { a: 12, b: 5, c: 3.3 }],
  ];
  for (const [name, make, how, want] of cases) {
    it(name, () => {
      const s = new Sim();
      make(s);
      s.rest();
      for (const [node, volts] of Object.entries(want)) expect(s.v(s.node(node))).toBeCloseTo(volts, 1);
      expect(s.foundBy).toBe(how);
    });
  }
});

describe('over time', () => {
  it('charges a capacitor', () => {
    const s = new Sim();
    V(s, 'V', 'in', 5);
    R(s, 'R', 'in', 'c', 1000);
    C(s, 'C', 'c', '0', 1e-6);
    s.empty();
    const { t, v } = trace(s, 5e-3, ['c']);
    expect(worst(t, v[0], (x) => 5 * (1 - Math.exp(-x / 1e-3)))).toBeLessThan(0.004);
    expect(t.length).toBeLessThan(400);
  });
  it('takes small steps where things happen fast, however long the run', () => {
    // A time constant of a microsecond in a run of a millisecond: the longest step allowed is five of them.
    const s = new Sim();
    V(s, 'V', 'in', 5);
    R(s, 'R', 'in', 'c', 1000);
    C(s, 'C', 'c', '0', 1e-9);
    s.empty();
    const { t, v } = trace(s, 1e-3, ['c']);
    const early = t.filter((x) => x > 0 && x < 5e-6);
    expect(early.length).toBeGreaterThan(8);
    expect(worst(t, v[0], (x) => 5 * (1 - Math.exp(-x / 1e-6)))).toBeLessThan(0.01);
    // And long ones once nothing happens any more.
    expect(t.length).toBeLessThan(300);
  });
  it('gives a capacitor the step of its series resistance', () => {
    const s = new Sim(), load = s.add(new Load('I', s.node('a'), GROUND, 0));
    V(s, 'V', 'in', 5, 0);
    R(s, 'R', 'in', 'a', 1000);
    C(s, 'C', 'a', '0', 100e-6, 0.5);
    s.at(1e-3, () => { load.amps = 1; });
    s.rest();
    const { t, v } = trace(s, 1.01e-3, ['a']);
    const i = t.findIndex((x) => x > 1e-3);
    // One ampere through half an ohm, at once; the charge itself has hardly changed yet.
    expect(5 - v[0][i]).toBeCloseTo(0.5, 2);
  });
  it('gives the same answer with ten times less error allowed', () => {
    const run = (tol: number) => {
      const s = new Sim();
      s.reltol = tol;
      V(s, 'V', 'in', (x) => 10 * Math.sin(2 * Math.PI * 50 * x));
      s.add(new Diode('D', s.node('in'), s.node('out'), diodeAt(0.7, 0.1, 1.8, 0.05)));
      C(s, 'C', 'out', '0', 100e-6);
      R(s, 'R', 'out', '0', 1000);
      s.empty();
      const { t, v } = trace(s, 0.05, ['out']);
      return (x: number) => { const k = t.findIndex((q) => q >= x); return v[0][k - 1] + ((v[0][k] - v[0][k - 1]) * (x - t[k - 1])) / (t[k] - t[k - 1]); };
    };
    const a = run(1e-3), b = run(1e-4);
    for (let x = 0.002; x < 0.05; x += 0.0017) expect(Math.abs(a(x) - b(x))).toBeLessThan(0.02);
  });
  it('lets a coil and a capacitor ring at the right pitch and die away at the right rate', () => {
    const s = new Sim(), l = 10e-6, c = 100e-9, r = 2;
    V(s, 'V', 'in', 1);
    R(s, 'R', 'in', 'a', r);
    L(s, 'L', 'a', 'b', l);
    C(s, 'C', 'b', '0', c);
    s.empty();
    const a = r / (2 * l), w = Math.sqrt(1 / (l * c) - a * a);
    const { t, v } = trace(s, 30e-6, ['b']);
    expect(worst(t, v[0], (x) => 1 - Math.exp(-a * x) * (Math.cos(w * x) + (a / w) * Math.sin(w * x)))).toBeLessThan(0.01);
  });
  it('keeps the energy of a circuit without losses', () => {
    const s = new Sim(), l = 1e-3, c = 1e-6;
    L(s, 'L', 'a', '0', l);
    C(s, 'C', 'a', '0', c);
    const push = s.add(new Source('V', s.node('a'), GROUND, () => 10, 0.001));
    s.rest();
    push.connected = false;
    // A coil at rest is a wire, so start from the capacitor instead.
    const q = new Sim();
    V(q, 'V', 'p', (x) => (x <= 0 ? 10 : 10), 0.001);
    const sw = q.add(new Switch('S', q.node('p'), q.node('a'), 0.001, 1e12, true));
    const sl = q.add(new Switch('T', q.node('a'), q.node('b'), 0.0001, 1e12, false));
    L(q, 'L', 'b', '0', l);
    C(q, 'C', 'a', '0', c);
    q.rest();
    expect(q.v(q.node('a'))).toBeCloseTo(10, 3);
    q.at(1e-9, () => { sw.on = false; sl.on = true; });
    const { v } = trace(q, 2e-3, ['a'], { maxStep: 2e-6 });
    const late = v[0].slice(-120);
    expect(Math.max(...late)).toBeGreaterThan(9.85);
    expect(Math.max(...late)).toBeLessThan(10.05);
  });
  it('follows a sine through a rectifier', () => {
    const s = new Sim(), f = 50;
    V(s, 'V', 'in', (t) => 10 * Math.sin(2 * Math.PI * f * t));
    s.add(new Diode('D', s.node('in'), s.node('out'), diodeAt(0.7, 0.1, 1.8, 0.05)));
    C(s, 'C', 'out', '0', 100e-6);
    R(s, 'R', 'out', '0', 1000);
    s.empty();
    const { t, v } = trace(s, 0.1, ['out']);
    const last = v[0].filter((_, i) => t[i] > 0.06);
    // Peak less a diode, sagging by I t / C between peaks.
    expect(Math.max(...last)).toBeGreaterThan(9.25);
    expect(Math.max(...last)).toBeLessThan(9.5);
    expect(Math.max(...last) - Math.min(...last)).toBeCloseTo((9.4 / 1000) * (0.017 / 100e-6), 0);
  });
  it('does things at their time, to the moment', () => {
    const s = new Sim();
    const load = s.add(new Load('I', s.node('a'), GROUND, 0.001));
    V(s, 'V', 'in', 5);
    R(s, 'R', 'in', 'a', 100);
    s.at(1e-4, () => { load.amps = 0.01; });
    s.rest();
    const { t, v } = trace(s, 2e-4, ['a']);
    expect(t).toContain(1e-4);
    for (let i = 0; i < t.length; i++) expect(v[0][i]).toBeCloseTo(t[i] <= 1e-4 ? 4.9 : 4, 5);
  });
  it('finds the moment a value is passed and goes on from there', () => {
    // A relaxation oscillator: charge through R to 2 V, discharge to 1 V. Period = RC (ln(4/3) + ln 2).
    const s = new Sim();
    V(s, 'V', 'in', 5);
    R(s, 'R', 'in', 'c', 1000);
    C(s, 'C', 'c', '0', 1e-6);
    const sw = s.add(new Switch('S', s.node('c'), GROUND, 1e-9 + 1, 1e9));
    const c = s.node('c'), flips: number[] = [];
    s.watch({ value: (q) => (sw.on ? -1 : q.v(c) - 2), fire: (q) => { sw.on = true; flips.push(q.t); } });
    s.watch({ value: (q) => (sw.on ? 1 - q.v(c) : -1), fire: (q) => { sw.on = false; flips.push(q.t); } });
    s.empty();
    trace(s, 5e-3, ['c']);
    const up = flips.filter((_, i) => i % 2 === 0), period = (up[up.length - 1] - up[1]) / (up.length - 2);
    // Discharge through 1 ohm against 5 V over 1 k.
    const g = 1 + 1 / 1000, end = 0.005 / g, down = (1e-6 / g) * Math.log((2 - end) / (1 - end));
    expect(Math.abs(period / (1e-3 * Math.log(4 / 3) + down) - 1)).toBeLessThan(2e-3);
    expect(up.length).toBeGreaterThan(14);
  });
});

describe('for small signals', () => {
  it('gives the corner of an RC filter and the peak of a resonance', () => {
    const s = new Sim(), src = V(s, 'V', 'in', 0);
    R(s, 'R', 'in', 'c', 1000);
    C(s, 'C', 'c', '0', 1e-7);
    R(s, 'R2', 'in', 'x', 10);
    L(s, 'L', 'x', 'y', 1e-3);
    C(s, 'C2', 'y', '0', 1e-9);
    s.rest();
    const fc = 1 / (2 * Math.PI * 1e-4), f0 = 1 / (2 * Math.PI * Math.sqrt(1e-12));
    const [a, b] = s.response(src.row, [fc / 100, fc, fc * 100, f0], [s.node('c'), s.node('y')]);
    const mag = (z: typeof a, i: number) => Math.hypot(z.re[i], z.im[i]);
    expect(mag(a, 0)).toBeCloseTo(1, 3);
    expect(mag(a, 1)).toBeCloseTo(Math.SQRT1_2, 6);
    expect((Math.atan2(a.im[1], a.re[1]) * 180) / Math.PI).toBeCloseTo(-45, 4);
    expect(mag(a, 2)).toBeCloseTo(0.01, 4);
    expect(mag(b, 3)).toBeCloseTo(Math.sqrt(1e-3 / 1e-9) / 10, 0);
  });
  it('handles a capacitor between two nodes: a high-pass and its corner', () => {
    const s = new Sim(), src = V(s, 'V', 'in', 0);
    C(s, 'C', 'in', 'a', 1e-7);
    R(s, 'R', 'a', '0', 1000);
    // And a divider of capacitors, which no resistor decides: 100 n over 300 n gives a quarter.
    C(s, 'C1', 'in', 'b', 1e-7);
    C(s, 'C2', 'b', '0', 3e-7);
    s.rest();
    const fc = 1 / (2 * Math.PI * 1e-4);
    const [a, b] = s.response(src.row, [fc / 100, fc, fc * 100], [s.node('a'), s.node('b')]);
    const mag = (z: typeof a, i: number) => Math.hypot(z.re[i], z.im[i]);
    expect(mag(a, 0)).toBeCloseTo(0.01, 4);
    expect(mag(a, 1)).toBeCloseTo(Math.SQRT1_2, 6);
    expect((Math.atan2(a.im[1], a.re[1]) * 180) / Math.PI).toBeCloseTo(45, 4);
    expect(mag(a, 2)).toBeCloseTo(1, 3);
    expect(mag(b, 2)).toBeCloseTo(0.25, 4);
  });
  it('amplifies with the slope of a transistor', () => {
    const s = new Sim();
    const src = V(s, 'VB', 'b', 0.65);
    V(s, 'VC', 'v', 10);
    R(s, 'RC', 'v', 'c', 1000);
    const q = s.add(new Bjt('Q', s.node('c'), s.node('b'), GROUND, { is: 1e-14, bf: 100, br: 1, va: 1e6, cbe: 1e-12, cbc: 1e-15 }, true));
    s.rest();
    const gain = s.response(src.row, [10], [s.node('c')])[0].re[0];
    expect(gain).toBeCloseTo((-q.current(s) / VT) * 1000, 1);
  });
});

describe('against the same circuits worked out another way', () => {
  // The numbers come from checks/sim_reference.py: plain differential equations stepped with Runge-Kutta
  // at 0.2 us, sharing no code with the simulator.
  const at = (t: number[], v: number[], x: number): number => {
    const k = t.findIndex((q) => q >= x);
    return k <= 0 ? v[0] : v[k - 1] + ((v[k] - v[k - 1]) * (x - t[k - 1])) / (t[k] - t[k - 1]);
  };
  it('a rectifier with its capacitor', () => {
    const s = new Sim();
    V(s, 'V', 'in', (t) => 10 * Math.sin(2 * Math.PI * 50 * t));
    s.add(new Diode('D', s.node('in'), s.node('out'), diodeAt(0.7, 0.1, 1.8, 0.05)));
    C(s, 'C', 'out', '0', 100e-6);
    R(s, 'R', 'out', '0', 1000);
    s.empty();
    const { t, v } = trace(s, 0.046, ['out']);
    const want = [[0.003, 7.35457], [0.005, 9.37074], [0.008, 9.14457], [0.012, 8.786], [0.02, 8.1105], [0.0235, 8.18742], [0.025, 9.37074], [0.03, 8.96349], [0.04, 8.1105], [0.045, 9.37074]];
    for (const [x, y] of want) expect([x, Math.abs(at(t, v[0], x) - y) < 0.02]).toEqual([x, true]);
  });
  it('a transistor driven hard, with a capacitor on its collector', () => {
    const s = new Sim();
    V(s, 'VCC', 'vcc', 12);
    V(s, 'VIN', 'in', (t) => 2 + Math.sin(2 * Math.PI * 1000 * t));
    R(s, 'RB', 'in', 'b', 47e3);
    R(s, 'RC', 'vcc', 'c', 4700);
    C(s, 'C', 'c', '0', 10e-9);
    s.add(new Bjt('Q', s.node('c'), s.node('b'), GROUND, { is: 1e-14, bf: 100, br: 1, va: 100, cbe: 1e-18, cbc: 1e-18 }, true));
    s.empty();
    const { t, v } = trace(s, 2.05e-3, ['c']);
    const want = [[0.0001, 0.13313], [0.00025, 0.12155], [0.0005, 0.17515], [0.00075, 7.51427], [0.001, 1.22099], [0.00125, 0.12155], [0.0015, 0.17515], [0.00175, 7.51427], [0.002, 1.22099]];
    for (const [x, y] of want) expect([x, Math.abs(at(t, v[0], x) - y) < 0.02 + 0.01 * y]).toEqual([x, true]);
  });
});

it('takes formulas as devices', () => {
  const s = new Sim();
  V(s, 'V', 'a', 3);
  R(s, 'R', 'a', 'b', 100);
  // i = v^2 / 100
  s.add(new Formula('sq', [s.node('b'), GROUND], (u, i) => { i[0] = (u[0] * u[0]) / 100; i[1] = -i[0]; }));
  s.rest();
  const v = s.v(s.node('b'));
  expect(v + v * v).toBeCloseTo(3, 6);
});
