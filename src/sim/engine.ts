// The circuit simulator: works out every voltage and current of a circuit, at
// rest, over time, or for small signals of any frequency.
//
// It is built the way SPICE is (modified nodal analysis, Newton's method, steps as
// long as accuracy allows), with two differences that suit switching circuits:
// time is stepped with TR-BDF2, which does not ring after an edge, and devices may
// have states of their own (a switch that is on, a comparator that has tripped).
// The moment a state changes is located first and the step made to end on it.
//
// Unknowns are the node voltages and the currents of sources and coils. Ground is
// -1. Units are volts, amperes, seconds, farads, henries.
import { Matrix, solveComplex } from './matrix';

export const GROUND = -1;
/** Thermal voltage at 27 C. */
export const VT = 0.02585;

const GAMMA = 2 - Math.SQRT2;
const BDF_A = 1 / (GAMMA * (2 - GAMMA)), BDF_B = (1 - GAMMA) ** 2 / (GAMMA * (2 - GAMMA));
/** Constant of the local error of TR-BDF2. */
const ERROR_K = (-3 * GAMMA * GAMMA + 4 * GAMMA - 2) / (12 * (2 - GAMMA));

/** How a rate of change is expressed in the step being solved: at rest, one implicit step, or the two halves of TR-BDF2. */
type Stage = 'rest' | 'euler' | 'trapezoid' | 'bdf';

/**
 * A quantity that is stored and changes over time: the charge of a capacitor, the
 * flux of a coil. Within a step its rate is `k * q + hist`.
 */
export class Stored {
  q0 = 0;
  rate0 = 0;
  private qm = 0;
  private rateM = 0;
  hist = 0;
  /** Filled in by the owner after each solved stage. */
  q = 0;
  /** `unit` turns a quantity into volts or amperes (the capacitance, the inductance); `floor` is the error that never matters. */
  constructor(public unit: number, public floor: number) {}

  begin(sim: Sim): void {
    this.hist = sim.stage === 'rest' ? 0 : sim.stage === 'euler' ? -sim.k * this.q0 : sim.stage === 'trapezoid' ? -sim.k * this.q0 - this.rate0 : -sim.k * (BDF_A * this.qm - BDF_B * this.q0);
  }
  /** The stage is solved: keep what the next one needs. */
  middle(sim: Sim): void {
    this.qm = this.q;
    this.rateM = sim.k * this.q + this.hist;
  }
  /** Error of the step just solved, relative to what is allowed. */
  error(sim: Sim, h: number): number {
    const rate = sim.k * this.q + this.hist;
    const e = 2 * ERROR_K * h * (this.rate0 / GAMMA - this.rateM / (GAMMA * (1 - GAMMA)) + rate / (1 - GAMMA));
    return Math.abs(e / this.unit) / (this.floor + sim.reltol * Math.max(Math.abs(this.q), Math.abs(this.q0)) / this.unit);
  }
  accept(sim: Sim): void {
    this.rate0 = sim.stage === 'rest' ? 0 : sim.k * this.q + this.hist;
    this.q0 = this.q;
  }
}

export interface Device {
  readonly name: string;
  /** Its current is proportional to its voltage at any moment: one solution is enough. */
  readonly linear?: boolean;
  /** Ask for internal nodes, branch currents and matrix slots. */
  init(sim: Sim): void;
  /** Add what the device says about the currents and voltages, linearised at `sim.x`. */
  stamp(sim: Sim): void;
  /** Read stored quantities off the solution. */
  store?(sim: Sim): void;
  /** Called before the first step of a run. */
  start?(sim: Sim): void;
  /** Current into the first pin, for showing. */
  current?(sim: Sim): number;
}

/**
 * Something that happens when a value rises through zero, or is found above it once another event has
 * changed the circuit. While it cannot happen the value is `NEVER`.
 */
export interface Watch {
  value(sim: Sim): number;
  fire(sim: Sim): void;
}

export const NEVER = -Infinity;

export class SimError extends Error {}

export interface RunLimits {
  /** Give up after this many steps. */
  maxSteps?: number;
  /** Longest step, seconds. */
  maxStep?: number;
  /** Length the first step starts from, seconds. */
  firstStep?: number;
  /** Wall-clock limit in milliseconds. */
  budgetMs?: number;
  onProgress?: (done: number) => void;
}

export class Sim {
  readonly matrix = new Matrix();
  /** The solution being worked on: node voltages and branch currents. */
  x = new Float64Array(0);
  private b = new Float64Array(0);
  private next = new Float64Array(0);
  private names: string[] = [];
  /** 1 for node voltages, 0 for currents. */
  private isNode: boolean[] = [];
  /** How far an unknown may move from one iteration to the next. */
  private reach: number[] = [];
  private free = new Float64Array(0);
  private moved = new Float64Array(0);
  private nodes = new Map<string, number>();
  private devices: Device[] = [];
  private stores: Stored[] = [];
  private watches: Watch[] = [];
  private seen: number[] = [];
  private queue: { t: number; fire: (sim: Sim) => void }[] = [];
  private gminSlots: number[] = [];

  stage: Stage = 'rest';
  /** Factor of the stored quantity in its rate of change. */
  k = 0;
  /** Time the solution is for. */
  t = 0;
  /** Conductance from every node to ground, for what would otherwise float. */
  gmin = 1e-12;
  /** Scales all sources while the circuit at rest is being found. */
  drive = 1;
  /** Set by a device whose voltage had to be held back in this iteration. */
  limited = false;
  /** Error allowed in a step, relative to the size of what changes. */
  reltol = 1e-3;
  private restart = true;
  /** How the circuit at rest was found: straight away, with everything leaking to ground at first, or with the supplies rising slowly. */
  foundBy: 'at once' | 'leaking' | 'rising' | 'settling' = 'at once';
  /** Letting the circuit come to rest: supplies rise within a millisecond, and the clock of the sources stands still. */
  private still = false;
  private frozen = false;
  private linear = false;
  steps = 0;

  node(name: string): number {
    if (name === '0') return GROUND;
    let n = this.nodes.get(name);
    if (n === undefined) this.nodes.set(name, (n = this.unknown(name, true)));
    return n;
  }
  hasNode(name: string): boolean {
    return name === '0' || this.nodes.has(name);
  }
  /** `reach` keeps an unknown that little holds in place, such as the memory of a regulator, from running off during iteration. */
  unknown(name: string, isNode: boolean, reach = Infinity): number {
    if (this.frozen) throw new SimError('the circuit is already being solved');
    this.names.push(name);
    this.isNode.push(isNode);
    this.reach.push(reach);
    return this.names.length - 1;
  }
  add<T extends Device>(d: T): T {
    this.devices.push(d);
    return d;
  }
  stored(unit: number, floor: number): Stored {
    const s = new Stored(unit, floor);
    this.stores.push(s);
    return s;
  }
  watch(w: Watch): void {
    this.watches.push(w);
  }
  /** Do something at a given time; a step will end exactly there. */
  at(t: number, fire: (sim: Sim) => void): void {
    this.queue.push({ t, fire });
    this.queue.sort((a, b) => a.t - b.t);
  }
  v(node: number): number {
    return node < 0 ? 0 : this.x[node];
  }
  slot(i: number, j: number): number {
    return this.matrix.slot(i, j);
  }
  /** Slots for a conductance between two nodes. */
  pair(a: number, b: number): [number, number, number, number] {
    return [this.slot(a, a), this.slot(b, b), this.slot(a, b), this.slot(b, a)];
  }
  addPair(s: [number, number, number, number], g: number): void {
    const m = this.matrix;
    m.add(s[0], g);
    m.add(s[1], g);
    m.add(s[2], -g);
    m.add(s[3], -g);
  }
  /** Current i flows out of node a and into node b, through a device. */
  flow(a: number, b: number, i: number): void {
    if (a >= 0) this.b[a] -= i;
    if (b >= 0) this.b[b] += i;
  }
  rhs(row: number, v: number): void {
    if (row >= 0) this.b[row] += v;
  }

  private freeze(): void {
    if (this.frozen) return;
    for (let i = 0; i < this.devices.length; i++) this.devices[i].init(this);
    this.frozen = true;
    this.linear = this.devices.every((d) => d.linear);
    const n = this.names.length;
    this.gminSlots = this.isNode.flatMap((is, i) => (is ? [this.slot(i, i)] : []));
    this.matrix.freeze(n);
    this.x = new Float64Array(n);
    this.b = new Float64Array(n);
    this.next = new Float64Array(n);
    this.free = new Float64Array(n);
    this.moved = new Float64Array(n);
  }

  /** One linearised solution after another until they agree. False when they do not. */
  private newton(limit: number): boolean {
    const { matrix, x, b, next } = this;
    for (const s of this.stores) s.begin(this);
    // A node that nothing holds for the moment would jump by millions of volts.
    let most = this.linear ? Infinity : this.stage === 'rest' ? 5 : 20;
    const { free, moved } = this, patience = this.stage === 'rest' ? 4 : 12;
    for (let i = 0; i < free.length; i++) free[i] = this.isNode[i] ? Math.min(most, this.reach[i]) : Infinity;
    for (let round = 0; round < limit; round++) {
      if (round > 15) most *= 1.2;
      matrix.clear();
      b.fill(0);
      this.limited = false;
      for (const d of this.devices) d.stamp(this);
      for (const s of this.gminSlots) matrix.add(s, this.gmin);
      if (!matrix.factor()) return false;
      matrix.solve(b, next);
      let good = !this.limited;
      for (let i = 0; i < x.length; i++) {
        let v = next[i];
        if (!Number.isFinite(v)) return false;
        if (free[i] < Infinity) {
          // Still going back and forth after some rounds: take half the way back, and only little more each time.
          // Over time a jump of a node is normal and settles by itself, so more patience there.
          const way = v - x[i];
          free[i] = round > patience && way * moved[i] < 0 ? Math.abs(moved[i]) / 2 : Math.min(this.reach[i], most, free[i] * 1.3);
          if (Math.abs(way) > free[i]) {
            v = x[i] + free[i] * Math.sign(way);
            if (Math.abs(way) > 1e-6) good = false;
          }
          moved[i] = v - x[i];
        }
        if (good && Math.abs(v - x[i]) > 1e-4 * Math.max(Math.abs(v), Math.abs(x[i])) + (this.isNode[i] ? 2e-6 : 2e-8)) good = false;
        x[i] = v;
      }
      if (this.linear || (good && round > 0)) {
        for (const d of this.devices) d.store?.(this);
        return true;
      }
    }
    return false;
  }

  /** The circuit at rest: coils are wires, capacitors are gaps. */
  rest(): void {
    this.freeze();
    this.stage = 'rest';
    this.k = 0;
    const tryFrom = (): boolean => this.newton(300);
    const done = (how: Sim['foundBy']): void => {
      for (const s of this.stores) s.accept(this);
      this.restart = true;
      this.foundBy = how;
    };
    this.x.fill(0);
    if (tryFrom()) return done('at once');
    // Help it along: first with everything leaking to ground, then less and less.
    const gmin = this.gmin;
    this.x.fill(0);
    let ok = true;
    for (let g = 1e-2; ok && g > gmin; g /= 4) {
      this.gmin = g;
      ok = tryFrom();
    }
    this.gmin = gmin;
    if (ok && tryFrom()) return done('leaking');
    // Or with the supplies turned up slowly.
    this.x.fill(0);
    ok = true;
    for (this.drive = 0; ok && this.drive < 1; this.drive = Math.min(1, this.drive + 0.02)) ok = tryFrom();
    this.drive = 1;
    if (ok && tryFrom()) return done('rising');
    // Or the way a real circuit gets there: switched on, and left alone until nothing moves any more.
    if (this.settle()) return done('settling');
    throw new SimError(this.matrix.stuck >= 0 ? `nothing determines the voltage of ${this.names[this.matrix.stuck]}` : 'the circuit at rest could not be worked out');
  }

  /**
   * Switch the circuit on from nothing and let time pass until it has come to rest. Time-varying sources stay at
   * what they are at the start. Not for circuits with a clock or states of their own: those never rest.
   */
  private settle(): boolean {
    if (this.queue.length || this.watches.length) return false;
    this.empty();
    this.still = true;
    let ok: boolean;
    try {
      ok = this.run(1e6, () => undefined, { maxStep: Infinity, maxSteps: 20_000, firstStep: 1e-6 }) === 'done';
    } catch {
      ok = false;
    }
    this.still = false;
    this.drive = 1;
    this.t = 0;
    this.steps = 0;
    this.stage = 'rest';
    this.k = 0;
    return ok && this.newton(300);
  }

  /** Everything discharged and no current anywhere. */
  empty(): void {
    this.freeze();
    this.x.fill(0);
    this.stage = 'rest';
    for (const d of this.devices) d.store?.(this);
    for (const s of this.stores) {
      s.q = 0;
      s.q0 = 0;
      s.rate0 = 0;
    }
    this.restart = true;
  }

  /**
   * Run until `end`, calling `record` after every step. Begins from whatever is
   * stored now: after rest() from the circuit at rest, after empty() from nothing.
   */
  run(end: number, record: (sim: Sim) => void, limits: RunLimits = {}): 'done' | 'steps' | 'time' {
    this.freeze();
    const maxStep = limits.maxStep ?? end / 200, maxSteps = limits.maxSteps ?? 400_000;
    const began = Date.now();
    this.t = 0;
    this.steps = 0;
    for (const d of this.devices) d.start?.(this);
    const before = new Float64Array(this.x.length);
    let h = limits.firstStep ?? Math.min(maxStep, end) * 1e-3;
    let now = 0;
    // Right after an event the voltages are still those of before it. What they have become is known after
    // the next step, a tiny one, and whatever is true by then counts as having happened.
    const look = (): void => {
      this.seen = this.watches.map((w) => (this.restart ? NEVER : w.value(this)));
    };
    look();
    const happens = (): void => {
      while (this.queue.length && this.queue[0].t <= now + 1e-15 + now * 1e-12) {
        this.queue.shift()!.fire(this);
        this.restart = true;
      }
    };
    record(this);
    happens();
    while (now < end * (1 - 1e-12)) {
      if (this.steps >= maxSteps) return 'steps';
      if ((this.steps & 1023) === 1023) {
        if (limits.budgetMs && Date.now() - began > limits.budgetMs) return 'time';
        limits.onProgress?.(now / end);
      }
      before.set(this.x);
      const stop = Math.min(end, this.queue[0]?.t ?? Infinity);
      let step = Math.min(h, maxStep), euler = this.restart;
      // After a sudden change the rates of before mean nothing: a tiny plain step finds the new ones.
      if (euler) step = Math.max(1e-13, step * 1e-3);
      let error = 0, tries = 0, cuts = 0;
      for (;;) {
        // Do not leave a sliver before the next thing that happens.
        const left = stop - now;
        if (step >= left * 0.999) step = left;
        else if (step > left * 0.5) step = left * 0.5;
        const ok = this.advance(now, step, euler);
        if (ok) {
          error = 0;
          if (!euler) for (const s of this.stores) error = Math.max(error, s.error(this, step));
          if (error <= 1) {
            const cut = this.crossing(step, cuts);
            if (cut === null) break;
            step = cut;
            cuts++;
            this.x.set(before);
            if (++tries > 60) throw new SimError(`it could not get past ${now} s`);
            continue;
          }
        }
        this.x.set(before);
        tries++;
        if (step < 1e-16 + now * 1e-14 || tries > 60) throw new SimError(`it could not get past ${(now * 1000).toPrecision(4)} ms: the circuit changes too abruptly there`);
        step = ok ? step * Math.max(0.2, 0.9 * error ** (-1 / 3)) : step / 8;
        if (!ok && step < 1e-12) euler = true;
      }
      now += step;
      this.t = this.still ? 0 : now;
      for (const s of this.stores) s.accept(this);
      this.steps++;
      this.restart = false;
      record(this);
      this.react();
      happens();
      // Grow fast after a restart, with more care otherwise.
      h = euler ? step * 10 : step * Math.min(error < 0.01 ? 4 : 2.5, 0.9 * Math.max(error, 1e-4) ** (-1 / 3));
      if (this.restart) h = Math.max(h, Math.min(maxStep, step) * 0.1);
      look();
    }
    return 'done';
  }

  /** Solve one step of length h from time t0. */
  private advance(t0: number, h: number, euler: boolean): boolean {
    const at = (t: number): void => {
      this.t = this.still ? 0 : t;
      if (this.still) this.drive = Math.min(1, t / 1e-3);
    };
    if (euler) {
      this.stage = 'euler';
      this.k = 1 / h;
      at(t0 + h);
      return this.newton(60);
    }
    this.stage = 'trapezoid';
    this.k = 2 / (GAMMA * h);
    at(t0 + GAMMA * h);
    if (!this.newton(50)) return false;
    for (const s of this.stores) s.middle(this);
    this.stage = 'bdf';
    this.k = (2 - GAMMA) / ((1 - GAMMA) * h);
    at(t0 + h);
    return this.newton(50);
  }

  /** A shorter step that ends where the first watched value passes zero, or null when this one is fine. */
  private crossing(step: number, cuts: number): number | null {
    let first = 1;
    for (let i = 0; i < this.watches.length; i++) {
      // After a few cuts that all came out too late, lean towards the beginning: the value does not change evenly.
      const a = this.seen[i] * 0.5 ** Math.max(0, cuts - 1), b = this.watches[i].value(this);
      if (!(a < 0 && b >= 0) || a === NEVER) continue;
      // Aim a little beyond the crossing, so that the shorter step does see it.
      first = Math.min(first, (-a / (b - a)) * 1.002 + 1e-4);
    }
    return first < 0.99 && step * first > 1e-13 ? step * first : null;
  }

  private react(): void {
    // Judge all of them by the circuit as it was solved, before any of them changes it.
    const due = this.watches.filter((w, i) => this.seen[i] < 0 && w.value(this) >= 0);
    for (const w of due) {
      // An earlier one may have made this one pointless.
      if (w.value(this) === NEVER) continue;
      w.fire(this);
      this.restart = true;
    }
  }

  /**
   * Response to a small signal. `rest()` has to come first. `excite` is the row of
   * the source that carries the signal; the answer is given per unit of it.
   */
  response(excite: number, frequencies: number[], probes: number[]): { re: Float64Array; im: Float64Array }[] {
    const n = this.x.length;
    // Every stored quantity enters the matrix times k. So the matrix at k = 0 is what resists, and the difference at k = 1 what stores.
    const at = (stage: Stage, k: number): Float64Array => {
      this.stage = stage;
      this.k = k;
      this.matrix.clear();
      this.b.fill(0);
      for (const s of this.stores) s.begin(this);
      for (const d of this.devices) d.stamp(this);
      for (const s of this.gminSlots) this.matrix.add(s, this.gmin);
      return this.matrix.dense();
    };
    const g = at('rest', 0), c = at('euler', 1);
    for (let i = 0; i < c.length; i++) c[i] -= g[i];
    const out = probes.map(() => ({ re: new Float64Array(frequencies.length), im: new Float64Array(frequencies.length) }));
    frequencies.forEach((f, fi) => {
      const w = 2 * Math.PI * f, re = g.slice(), im = c.map((v) => v * w), bRe = new Float64Array(n), bIm = new Float64Array(n);
      bRe[excite] = 1;
      if (!solveComplex(re, im, bRe, bIm, n)) throw new SimError('the response could not be worked out');
      probes.forEach((p, i) => {
        out[i].re[fi] = p < 0 ? 0 : bRe[p];
        out[i].im[fi] = p < 0 ? 0 : bIm[p];
      });
    });
    return out;
  }

  /** Names of all unknowns, for messages and tests. */
  nameOf(i: number): string {
    return this.names[i];
  }
}
