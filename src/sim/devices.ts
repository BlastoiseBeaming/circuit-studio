// The parts circuits are made of, as the simulator sees them. Chips are in chips.ts.
import { type Device, type Sim, type Stored, VT } from './engine';

type Slots = [number, number, number, number];

export class Resistor implements Device {
  readonly linear = true;
  private s!: Slots;
  private g: number;
  constructor(readonly name: string, private a: number, private b: number, ohms: number) {
    this.g = 1 / Math.max(1e-4, ohms);
  }
  init(sim: Sim): void {
    this.s = sim.pair(this.a, this.b);
  }
  stamp(sim: Sim): void {
    sim.addPair(this.s, this.g);
  }
  current(sim: Sim): number {
    return (sim.v(this.a) - sim.v(this.b)) * this.g;
  }
}

/** A capacitor with its series resistance. */
export class Capacitor implements Device {
  readonly linear = true;
  private s!: Slots;
  private q!: Stored;
  constructor(readonly name: string, private a: number, private b: number, readonly farads: number, private esr = 0, private floor = 1e-4) {}
  init(sim: Sim): void {
    this.s = sim.pair(this.a, this.b);
    this.q = sim.stored(this.farads, this.floor);
  }
  stamp(sim: Sim): void {
    if (sim.stage === 'rest') return;
    const kc = sim.k * this.farads, d = 1 + kc * this.esr;
    sim.addPair(this.s, kc / d);
    sim.flow(this.a, this.b, this.q.hist / d);
  }
  store(sim: Sim): void {
    this.q.q = this.farads * (sim.v(this.a) - sim.v(this.b) - this.current(sim) * this.esr);
  }
  current(sim: Sim): number {
    if (sim.stage === 'rest') return 0;
    const kc = sim.k * this.farads;
    return (kc * (sim.v(this.a) - sim.v(this.b)) + this.q.hist) / (1 + kc * this.esr);
  }
}

/** A coil with the resistance of its wire. */
export class Inductor implements Device {
  readonly linear = true;
  private i = 0;
  private s: number[] = [];
  private flux!: Stored;
  constructor(readonly name: string, private a: number, private b: number, readonly henries: number, private ohms = 1e-3) {}
  init(sim: Sim): void {
    this.i = sim.unknown(`current of ${this.name}`, false);
    this.s = [sim.slot(this.a, this.i), sim.slot(this.b, this.i), sim.slot(this.i, this.a), sim.slot(this.i, this.b), sim.slot(this.i, this.i)];
    this.flux = sim.stored(this.henries, 1e-5);
  }
  stamp(sim: Sim): void {
    const m = sim.matrix, [ai, bi, ia, ib, ii] = this.s;
    m.add(ai, 1);
    m.add(bi, -1);
    m.add(ia, 1);
    m.add(ib, -1);
    m.add(ii, -this.ohms - (sim.stage === 'rest' ? 0 : sim.k * this.henries));
    if (sim.stage !== 'rest') sim.rhs(this.i, this.flux.hist);
  }
  store(sim: Sim): void {
    this.flux.q = this.henries * sim.x[this.i];
  }
  current(sim: Sim): number {
    return sim.x[this.i];
  }
}

/** A supply with its inner resistance. It can be disconnected while the circuit runs. */
export class Source implements Device {
  readonly linear = true;
  /** Row of its current: where a small signal is put in for frequency response. */
  row = 0;
  connected = true;
  private s: number[] = [];
  constructor(readonly name: string, private a: number, private b: number, private volts: (t: number) => number, private ohms = 0) {}
  init(sim: Sim): void {
    this.row = sim.unknown(`current of ${this.name}`, false);
    this.s = [sim.slot(this.a, this.row), sim.slot(this.b, this.row), sim.slot(this.row, this.a), sim.slot(this.row, this.b), sim.slot(this.row, this.row)];
  }
  stamp(sim: Sim): void {
    const m = sim.matrix, [ai, bi, ia, ib, ii] = this.s;
    m.add(ai, 1);
    m.add(bi, -1);
    if (!this.connected) {
      m.add(ii, 1);
      return;
    }
    m.add(ia, 1);
    m.add(ib, -1);
    m.add(ii, -this.ohms);
    sim.rhs(this.row, this.volts(sim.t) * sim.drive);
  }
  /** Positive when it feeds the circuit. */
  current(sim: Sim): number {
    return -sim.x[this.row];
  }
}

/** Draws a steady current once there is voltage for it, as a chip or a module does. */
export class Load implements Device {
  private s!: Slots;
  private v = 0;
  constructor(readonly name: string, private a: number, private b: number, public amps: number, private knee = 0.4) {}
  init(sim: Sim): void {
    this.s = sim.pair(this.a, this.b);
  }
  stamp(sim: Sim): void {
    this.v = sim.v(this.a) - sim.v(this.b);
    const th = Math.tanh(this.v / this.knee), i = this.amps * th, g = (this.amps / this.knee) * (1 - th * th);
    sim.addPair(this.s, g);
    sim.flow(this.a, this.b, i - g * this.v);
  }
  current(sim: Sim): number {
    return this.amps * Math.tanh((sim.v(this.a) - sim.v(this.b)) / this.knee);
  }
}

/** A contact or a fully driven transistor: one resistance when on, another when off. */
export class Switch implements Device {
  readonly linear = true;
  private s!: Slots;
  constructor(readonly name: string, private a: number, private b: number, private onOhms: number, private offOhms = 1e8, public on = false) {}
  init(sim: Sim): void {
    this.s = sim.pair(this.a, this.b);
  }
  stamp(sim: Sim): void {
    sim.addPair(this.s, 1 / (this.on ? this.onOhms : this.offOhms));
  }
  current(sim: Sim): number {
    return (sim.v(this.a) - sim.v(this.b)) / (this.on ? this.onOhms : this.offOhms);
  }
}

// ------------------------------------------------------------ semiconductors

/** Hold back the voltage of a junction from one iteration to the next, or its exponential runs away. */
function holdBack(now: number, last: number, vt: number, critical: number): number {
  if (now <= critical || Math.abs(now - last) <= 2 * vt) return now;
  if (last <= 0) return vt * Math.log(Math.max(1.01, now / vt));
  const a = 1 + (now - last) / vt;
  return a > 0 ? last + vt * Math.log(a) : critical;
}
const criticalOf = (is: number, vt: number): number => vt * Math.log(vt / (Math.SQRT2 * is));
/** An exponential that goes on as a straight line where it would overflow. */
const exp = (x: number): number => (x > 80 ? Math.exp(80) * (1 + x - 80) : Math.exp(x));

export interface DiodeModel {
  is: number;
  n: number;
  /** Resistance in series, ohms. */
  rs: number;
  /** Voltage at which it conducts backwards; absent for none. */
  bv?: number;
}

/** A diode that has `vf` volts across it at `amps`, with `rs` ohms in series. */
export const diodeAt = (vf: number, amps: number, n: number, rs: number, more: Partial<DiodeModel> = {}): DiodeModel => ({ is: amps / (Math.exp((vf - amps * rs) / (n * VT)) - 1), n, rs, ...more });

export class Diode implements Device {
  private s!: Slots;
  private r!: Slots;
  private inner = 0;
  private last = 0;
  private critical: number;
  private vt: number;
  constructor(readonly name: string, private a: number, private k: number, private m: DiodeModel) {
    this.vt = m.n * VT;
    this.critical = criticalOf(m.is, this.vt);
  }
  init(sim: Sim): void {
    this.inner = this.m.rs > 0 ? sim.unknown(`inside of ${this.name}`, true) : this.a;
    this.s = sim.pair(this.inner, this.k);
    if (this.m.rs > 0) this.r = sim.pair(this.a, this.inner);
  }
  private law(v: number): [i: number, g: number] {
    const { is, bv } = this.m, e = exp(v / this.vt);
    let i = is * (e - 1), g = (is / this.vt) * e;
    if (bv !== undefined) {
      const r = exp(-(v + bv) / this.vt) * 1e-3;
      i -= r;
      g += r / this.vt;
    }
    return [i, g];
  }
  stamp(sim: Sim): void {
    if (this.m.rs > 0) sim.addPair(this.r, 1 / this.m.rs);
    const now = sim.v(this.inner) - sim.v(this.k), { bv } = this.m;
    let v = holdBack(now, this.last, this.vt, this.critical);
    if (bv !== undefined && now < -bv + 10 * this.vt) v = -holdBack(-(now + bv), -(this.last + bv), this.vt, 3 * this.vt) - bv;
    if (Math.abs(v - now) > 1e-9) sim.limited = true;
    this.last = v;
    const [i, g] = this.law(v);
    sim.addPair(this.s, g);
    sim.flow(this.inner, this.k, i - g * v);
  }
  current(sim: Sim): number {
    return this.m.rs > 0 ? (sim.v(this.a) - sim.v(this.inner)) / this.m.rs : this.law(sim.v(this.a) - sim.v(this.k))[0];
  }
}

export interface BjtModel {
  is: number;
  bf: number;
  br: number;
  /** Early voltage. */
  va: number;
  cbe: number;
  cbc: number;
}

/** Bipolar transistor after Ebers and Moll, with the Early effect. */
export class Bjt implements Device {
  private s: number[] = [];
  private be = 0;
  private bc = 0;
  private sign: number;
  private critical: number;
  constructor(readonly name: string, private c: number, private b: number, private e: number, private m: BjtModel, npn: boolean) {
    this.sign = npn ? 1 : -1;
    this.critical = criticalOf(m.is, VT);
  }
  init(sim: Sim): void {
    const { c, b, e } = this;
    this.s = [c, b, e].flatMap((i) => [c, b, e].map((j) => sim.slot(i, j)));
    sim.add(new Capacitor(`${this.name} base-emitter`, b, e, this.m.cbe, 0, 1e-2));
    sim.add(new Capacitor(`${this.name} base-collector`, b, c, this.m.cbc, 0, 1e-2));
  }
  private law(be: number, bc: number) {
    const { is, bf, br, va } = this.m, ef = exp(be / VT), er = exp(bc / VT);
    const f = is * (ef - 1), r = is * (er - 1), gf = (is / VT) * ef, gr = (is / VT) * er;
    const early = Math.max(0.1, 1 - bc / va), de = early > 0.1 ? -1 / va : 0;
    return {
      ic: (f - r) * early - r / br, ib: f / bf + r / br,
      cBe: gf * early, cBc: -gr * early + (f - r) * de - gr / br, bBe: gf / bf, bBc: gr / br,
    };
  }
  stamp(sim: Sim): void {
    const { c, b, e, sign } = this;
    const nbe = sign * (sim.v(b) - sim.v(e)), nbc = sign * (sim.v(b) - sim.v(c));
    const be = holdBack(nbe, this.be, VT, this.critical), bc = holdBack(nbc, this.bc, VT, this.critical);
    if (Math.abs(be - nbe) > 1e-9 || Math.abs(bc - nbc) > 1e-9) sim.limited = true;
    this.be = be;
    this.bc = bc;
    const q = this.law(be, bc), m = sim.matrix;
    // Rows collector, base, emitter; columns the same. Voltages enter as differences from the base.
    const row = (at: number, gBe: number, gBc: number): void => {
      m.add(this.s[at * 3], -gBc);
      m.add(this.s[at * 3 + 1], gBe + gBc);
      m.add(this.s[at * 3 + 2], -gBe);
    };
    row(0, q.cBe, q.cBc);
    row(1, q.bBe, q.bBc);
    row(2, -q.cBe - q.bBe, -q.cBc - q.bBc);
    const ic = sign * (q.ic - q.cBe * be - q.cBc * bc), ib = sign * (q.ib - q.bBe * be - q.bBc * bc);
    sim.rhs(c, -ic);
    sim.rhs(b, -ib);
    sim.rhs(e, ic + ib);
  }
  /** Into the collector. */
  current(sim: Sim): number {
    return this.sign * this.law(this.sign * (sim.v(this.b) - sim.v(this.e)), this.sign * (sim.v(this.b) - sim.v(this.c))).ic;
  }
}

export interface MosModel {
  /** Threshold, V (positive for both kinds). */
  vth: number;
  /** Transconductance factor, A/V2. */
  beta: number;
  /** Rise of the current with the drain voltage, 1/V. */
  lambda: number;
  cgs: number;
  cgd: number;
  cds: number;
  body: DiodeModel;
}

/** A MOSFET with `ohms` between drain and source at `vgs`. */
export const mosAt = (vth: number, ohms: number, vgs: number, caps: [number, number, number]): MosModel =>
  ({ vth, beta: 1 / (ohms * (vgs - vth)), lambda: 0.01, cgs: caps[0], cgd: caps[1], cds: caps[2], body: diodeAt(0.85, 1, 1.1, 0.05) });

/** Field-effect transistor: one smooth law from cut-off through saturation to fully on, in both directions. */
export class Mosfet implements Device {
  private s: number[] = [];
  private gs = 0;
  private gd = 0;
  private sign: number;
  constructor(readonly name: string, private d: number, private g: number, private src: number, private m: MosModel, n: boolean) {
    this.sign = n ? 1 : -1;
  }
  init(sim: Sim): void {
    const { d, g, src: s, m, name } = this;
    this.s = [d, s].flatMap((i) => [d, g, s].map((j) => sim.slot(i, j)));
    sim.add(new Capacitor(`${name} gate-source`, g, s, m.cgs, 0, 1e-2));
    sim.add(new Capacitor(`${name} gate-drain`, g, d, m.cgd, 0, 1e-2));
    sim.add(new Capacitor(`${name} drain-source`, d, s, m.cds, 0, 1e-2));
    sim.add(this.sign > 0 ? new Diode(`${name} body`, s, d, m.body) : new Diode(`${name} body`, d, s, m.body));
  }
  /** Drain current and its slopes with the gate-source and gate-drain voltages. */
  private law(gs: number, gd: number): [i: number, gGs: number, gGd: number] {
    const { vth, beta, lambda } = this.m;
    const half = (v: number): [f: number, df: number] => {
      const u = (v - vth) / (2 * VT), l = u > 40 ? u : Math.log1p(Math.exp(u)), sg = u > 40 ? 1 : 1 / (1 + Math.exp(-u));
      return [l * l, (l * sg) / VT];
    };
    const [f, df] = half(gs), [r, dr] = half(gd), p = 2 * beta * VT * VT, ds = gs - gd, w = 1 + lambda * Math.abs(ds), dw = lambda * Math.sign(ds);
    return [p * (f - r) * w, p * (df * w + (f - r) * dw), p * (-dr * w - (f - r) * dw)];
  }
  stamp(sim: Sim): void {
    const { d, g, src: s, sign } = this, m = sim.matrix;
    const hold = (now: number, last: number): number => (Math.abs(now - last) <= 2 ? now : last + 2 * Math.sign(now - last));
    const ngs = sign * (sim.v(g) - sim.v(s)), ngd = sign * (sim.v(g) - sim.v(d));
    const gs = hold(ngs, this.gs), gd = hold(ngd, this.gd);
    if (gs !== ngs || gd !== ngd) sim.limited = true;
    this.gs = gs;
    this.gd = gd;
    const [i, a, b] = this.law(gs, gd);
    m.add(this.s[0], -b);
    m.add(this.s[1], a + b);
    m.add(this.s[2], -a);
    m.add(this.s[3], b);
    m.add(this.s[4], -a - b);
    m.add(this.s[5], a);
    sim.flow(d, s, sign * (i - a * gs - b * gd));
  }
  /** Into the drain. */
  current(sim: Sim): number {
    const { d, g, src: s, sign } = this;
    return sign * this.law(sign * (sim.v(g) - sim.v(s)), sign * (sim.v(g) - sim.v(d)))[0];
  }
}

/**
 * A device given by a formula: from the voltages of its pins to the currents into
 * them. Slopes are taken numerically. The formula has to be smooth.
 */
export class Formula implements Device {
  private s: number[] = [];
  private u: Float64Array;
  private i: Float64Array;
  private j: Float64Array;
  constructor(readonly name: string, private pins: number[], private law: (u: Float64Array, i: Float64Array, t: number) => void, private shown = 0) {
    this.u = new Float64Array(pins.length);
    this.i = new Float64Array(pins.length);
    this.j = new Float64Array(pins.length);
  }
  init(sim: Sim): void {
    this.s = this.pins.flatMap((p) => this.pins.map((q) => sim.slot(p, q)));
  }
  stamp(sim: Sim): void {
    const { pins, u, i, j, s } = this, n = pins.length, m = sim.matrix;
    for (let p = 0; p < n; p++) u[p] = sim.v(pins[p]);
    i.fill(0);
    this.law(u, i, sim.t);
    const at = Float64Array.from(i);
    for (let q = 0; q < n; q++) {
      if (pins[q] < 0) continue;
      const was = u[q], d = 1e-7 * Math.max(1, Math.abs(was));
      u[q] = was + d;
      j.fill(0);
      this.law(u, j, sim.t);
      u[q] = was;
      for (let p = 0; p < n; p++) {
        const g = (j[p] - i[p]) / d;
        if (g === 0) continue;
        m.add(s[p * n + q], g);
        at[p] -= g * was;
      }
    }
    for (let p = 0; p < n; p++) sim.rhs(pins[p], -at[p]);
  }
  current(sim: Sim): number {
    for (let p = 0; p < this.pins.length; p++) this.u[p] = sim.v(this.pins[p]);
    this.i.fill(0);
    this.law(this.u, this.i, sim.t);
    return this.i[this.shown];
  }
}
