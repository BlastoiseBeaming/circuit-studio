// Chips, as far as their behaviour at the pins matters: what they regulate to, when
// they switch, how much they can deliver. They are built from the basic devices, a
// formula or two, and states that change when a threshold is passed.
//
// These are models of the function, made from datasheet figures. They show how a
// circuit starts, regulates, oscillates or overloads; they do not show what depends
// on the inside of a particular chip, such as its exact loop stability or its noise.
import { Capacitor, Diode, diodeAt, Formula, Resistor, Switch } from './devices';
import { type Device, GROUND, NEVER, type Sim } from './engine';

/** max(0, x), rounded off over a width w. */
const soft = (x: number, w: number): number => (x > 40 * w ? x : x < -40 * w ? 0 : w * Math.log1p(Math.exp(x / w)));
/** x held between 0 and top. */
const between = (x: number, top: number, w: number): number => soft(x, w) - soft(x - top, w);
const softMin = (a: number, b: number, w: number): number => b - soft(b - a, w);
/** 0 below a threshold, 1 above it. */
const gate = (x: number, w: number): number => (x > 40 * w ? 1 : x < -40 * w ? 0 : 1 / (1 + Math.exp(-x / w)));

const BODY = diodeAt(0.8, 1, 1.1, 0.03);

/** A part made of others. It only has to say which, and what to show as its current. */
abstract class Chip implements Device {
  constructor(readonly name: string) {}
  abstract init(sim: Sim): void;
  stamp(): void {
    // Its parts do that.
  }
  protected part<T extends Device>(sim: Sim, d: T): T {
    return sim.add(d);
  }
}

// --------------------------------------------------------- linear regulators

export interface LdoModel {
  volts: number;
  /** Current limit, A. */
  limit: number;
  /** What it needs above the output: a fixed part, and a part that grows with the current (ohms). */
  drop: number;
  dropOhms: number;
  /** Current it uses itself. */
  quiescent: number;
}

export class Ldo extends Chip {
  private law!: Formula;
  constructor(name: string, private p: { in: number; out: number; gnd: number; en?: number }, private m: LdoModel) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, m } = this, y = sim.unknown(`${this.name} control`, true, m.limit / 3), hold = 1e-6, w = m.limit * 2e-3;
    // Proportional and integral: reacts within microseconds, then removes the error altogether.
    const gain = 8 * m.limit, pull = gain * 2 * Math.PI * 12e3;
    this.part(sim, new Capacitor(`${this.name} control`, y, GROUND, hold, 0, 1e-3));
    this.law = this.part(sim, new Formula(this.name, [p.in, p.out, p.gnd, p.en ?? p.in, y], (u, i) => {
      const vin = u[0] - u[2], vout = u[1] - u[2], on = gate(u[3] - u[2] - 1, 0.04) * gate(vin - 1.6, 0.05);
      const error = m.volts - vout, wish = gain * error + u[4];
      const could = soft(vin - vout - m.drop, 5e-3) / m.dropOhms;
      const given = softMin(between(wish, m.limit, w), could, w) * on;
      i[0] = given + m.quiescent * gate(vin - 0.8, 0.1);
      i[1] = -given;
      i[2] = given - i[0];
      // When it cannot give what is asked for, the integral does not run away.
      i[4] = -hold * (pull * error + 4e5 * (given - wish));
    }, 0));
  }
  current(sim: Sim): number {
    return this.law.current(sim);
  }
}

// ----------------------------------------------------- operational amplifiers

export interface OpampModel {
  /** Gain-bandwidth product, Hz, and slew rate, V/s. */
  gbw: number;
  slew: number;
  /** How close the output comes to the upper and the lower supply. */
  top: number;
  bottom: number;
  ohms: number;
  limit: number;
  quiescent: number;
  /** A comparator whose output can only pull down. */
  openCollector?: boolean;
}

export class Opamp extends Chip {
  private law!: Formula;
  constructor(name: string, private p: { plus: number; minus: number; out: number; vp: number; vm: number }, private m: OpampModel) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, m } = this, z = sim.unknown(`${this.name} inside`, true, 2), c = 1e-9;
    const gm = 2 * Math.PI * m.gbw * c, most = m.slew * c, leak = gm / 1e5;
    this.part(sim, new Capacitor(`${this.name} inside`, z, GROUND, c, 0, 1e-4));
    this.part(sim, new Resistor(`${this.name} inputs`, p.plus, p.minus, 1e9));
    this.law = this.part(sim, new Formula(this.name, [p.plus, p.minus, p.out, p.vp, p.vm, z], (u, i) => {
      const d = u[0] - u[1], vp = u[3], vm = u[4], on = gate(vp - vm - 1.2, 0.05), mid = (vp + vm) / 2;
      const hi = Math.max(mid, vp - m.top), lo = Math.min(mid, vm + m.bottom);
      const asked = most * Math.tanh((gm * d) / most) * on;
      i[5] = -asked + leak * (u[5] - mid) + 1e-2 * (soft(u[5] - hi, 2e-3) - soft(lo - u[5], 2e-3));
      const both = m.limit * Math.tanh((u[5] - u[2]) / (m.ohms * m.limit)), out = m.openCollector ? -soft(-both, 1e-6) : both;
      i[2] = -out;
      i[3] = m.quiescent * on + soft(out, 1e-5);
      i[4] = -(i[2] + i[3]);
    }, 2));
  }
  /** Out of its output. */
  current(sim: Sim): number {
    return -this.law.current(sim);
  }
}

// ----------------------------------------------------------------- 555 timer

export class Timer555 extends Chip {
  private high = true;
  private law!: Formula;
  constructor(name: string, private p: { gnd: number; trig: number; out: number; reset: number; ctrl: number; thr: number; dis: number; vcc: number }, private cmos: boolean) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, cmos, name } = this, low = sim.unknown(`${name} lower threshold`, true), r = cmos ? 100e3 : 5000;
    this.part(sim, new Resistor(`${name} divider 1`, p.vcc, p.ctrl, r));
    this.part(sim, new Resistor(`${name} divider 2`, p.ctrl, low, r));
    this.part(sim, new Resistor(`${name} divider 3`, low, p.gnd, r));
    this.part(sim, new Resistor(`${name} reset`, p.reset, p.vcc, 1e6));
    const dis = this.part(sim, new Switch(`${name} discharge`, p.dis, p.gnd, 12, 1e9, false));
    const drop = cmos ? 0.05 : 1.3, up = cmos ? 60 : 13, down = cmos ? 20 : 6;
    this.law = this.part(sim, new Formula(name, [p.vcc, p.out, p.gnd], (u, i) => {
      const vcc = u[0] - u[2], out = u[1] - u[2], on = gate(vcc - 2, 0.1);
      const give = this.high ? (soft(vcc - drop, 0.02) - out) / up : 0, take = this.high ? 0 : (out - 0.03) / down;
      i[0] = on * give + on * (cmos ? 2e-4 : 3e-3);
      i[1] = on * (take - give) + out * 1e-6;
      i[2] = -i[0] - i[1];
    }, 1));
    const set = (high: boolean): void => {
      this.high = high;
      dis.on = !high;
    };
    const powered = (s: Sim): number => s.v(p.vcc) - s.v(p.gnd) - 2;
    const enabled = (s: Sim): number => s.v(p.reset) - s.v(p.gnd) - 0.7;
    sim.watch({ value: (s) => (this.high ? Math.min(s.v(p.thr) - s.v(p.ctrl), powered(s)) : NEVER), fire: () => set(false) });
    sim.watch({ value: (s) => (this.high ? Math.min(-enabled(s), powered(s)) : NEVER), fire: () => set(false) });
    sim.watch({ value: (s) => (this.high ? NEVER : Math.min(s.v(low) - s.v(p.trig), enabled(s), powered(s))), fire: () => set(true) });
  }
  /** Out of its output. */
  current(sim: Sim): number {
    return -this.law.current(sim);
  }
}

// ------------------------------------------------------ switching regulators

export interface ConverterModel {
  kind: 'step-down' | 'step-up' | 'step-up/down';
  /** Switching frequency, Hz. */
  hertz: number;
  /** Voltage the feedback pin is held at. */
  vref: number;
  /** Highest coil current, A. */
  limit: number;
  /** Switch resistances: the one to the supply (or to ground for step-up) and the second one; 0 when an outside diode does its work. */
  ohms: number;
  ohms2: number;
  /** Seconds the output takes to come up. */
  softStart: number;
  /** Goes on switching at no load instead of skipping pulses. */
  forced?: boolean;
  /** Input voltage it starts at. */
  starts: number;
  /** Gain from the feedback error to the coil current, A/V, and the frequency below which it integrates, rad/s. */
  gain: number;
  integral: number;
  /** Takes this off the current limit during a cycle, A/s: keeps it steady at large duty cycles. */
  slope: number;
}

/** Shortest time the switch stays on, s. */
const BLANK = 50e-9;

/**
 * A converter that sets the peak of the coil current anew in every cycle, by how far
 * the output is off. One switch charges the coil until that peak is reached, the
 * other, or a diode, passes the current on for the rest of the cycle.
 */
export class Converter extends Chip {
  private on = false;
  private since = 0;
  private from = 0;
  private enabled = false;
  private first!: Switch;
  /** True once the coil current has hit its limit after the start. */
  overloaded = false;
  constructor(name: string, private p: { in: number; sw: number; gnd: number; fb: number; en?: number; out?: number; sw2?: number }, private m: ConverterModel) {
    super(name);
  }
  private ref(t: number): number {
    return !this.enabled ? 0 : this.m.vref * Math.min(1, (t - this.from) / this.m.softStart);
  }
  init(sim: Sim): void {
    const { p, m, name } = this, y = sim.unknown(`${name} control`, true, m.limit / 3), hold = 1e-6;
    const wish = (s: Sim): number => m.gain * (this.ref(s.t) - s.v(p.fb) + s.v(p.gnd)) + s.v(y);
    this.part(sim, new Capacitor(`${name} control`, y, GROUND, hold, 0, 1e-3));
    this.part(sim, new Formula(`${name} control law`, [p.fb, p.gnd, y], (u, i, t) => {
      const e = this.ref(t) - (u[0] - u[1]), raw = m.gain * e + u[2], held = between(raw + 0.1 * m.limit, 1.1 * m.limit, m.limit * 0.01) - 0.1 * m.limit;
      i[2] = -hold * (m.gain * m.integral * e + 2e5 * (held - raw));
    }));
    this.part(sim, new Resistor(`${name} feedback`, p.fb, p.gnd, 50e6));
    this.part(sim, new Formula(`${name} supply`, [p.in, p.gnd], (u, i) => {
      i[0] = 5e-4 * gate(u[0] - u[1] - 1, 0.1);
      i[1] = -i[0];
    }));
    // Which switch charges the coil, and which passes the current on.
    let pass: Switch[], forward: (s: Sim) => number;
    const diode = (a: number, k: number, what: string): void => void this.part(sim, new Diode(`${name} ${what}`, a, k, BODY));
    if (m.kind === 'step-down') {
      this.first = this.part(sim, new Switch(`${name} upper switch`, p.in, p.sw, m.ohms));
      diode(p.sw, p.in, 'upper body');
      const low = this.part(sim, new Switch(`${name} lower switch`, p.gnd, p.sw, m.ohms2 || 1, 1e8));
      if (m.ohms2) diode(p.gnd, p.sw, 'lower body');
      pass = m.ohms2 ? [low] : [];
      forward = (s) => low.current(s);
    } else if (m.kind === 'step-up') {
      this.first = this.part(sim, new Switch(`${name} lower switch`, p.sw, p.gnd, m.ohms));
      diode(p.gnd, p.sw, 'lower body');
      const up = p.out !== undefined && m.ohms2 ? this.part(sim, new Switch(`${name} upper switch`, p.sw, p.out, m.ohms2, 1e8)) : null;
      if (up) diode(p.sw, p.out!, 'upper body');
      pass = up ? [up] : [];
      forward = (s) => up?.current(s) ?? 0;
    } else {
      const a = this.part(sim, new Switch(`${name} switch A`, p.in, p.sw, m.ohms)), d = this.part(sim, new Switch(`${name} switch D`, p.sw2!, p.gnd, m.ohms));
      const b = this.part(sim, new Switch(`${name} switch B`, p.gnd, p.sw, m.ohms2, 1e8)), c = this.part(sim, new Switch(`${name} switch C`, p.sw2!, p.out!, m.ohms2, 1e8));
      diode(p.gnd, p.sw, 'body B');
      diode(p.sw2!, p.out!, 'body C');
      this.first = a;
      pass = [b, c];
      forward = (s) => b.current(s);
      const was = a;
      // D goes with A.
      Object.defineProperty(d, 'on', { get: () => was.on });
    }
    const turn = (on: boolean, then: boolean): void => {
      this.on = on;
      this.first.on = on;
      for (const s of pass) s.on = then;
    };
    const supply = (s: Sim): number => s.v(p.in) - s.v(p.gnd), enable = (s: Sim): number => (p.en === undefined ? 1 : s.v(p.en) - s.v(p.gnd) - 1.2);
    sim.watch({
      value: (s) => (this.enabled ? NEVER : Math.min(supply(s) - m.starts, enable(s))),
      fire: (s) => {
        this.enabled = true;
        this.from = s.t;
      },
    });
    sim.watch({
      value: (s) => (this.enabled ? Math.max(0.9 * m.starts - supply(s), -enable(s) - 0.1) : NEVER),
      fire: () => {
        this.enabled = false;
        turn(false, false);
      },
    });
    // The peak is reached.
    sim.watch({
      value: (s) => {
        if (!this.on) return NEVER;
        const i = this.first.current(s), top = Math.min(m.limit, Math.max(wish(s), m.limit * 0.08)) - m.slope * (s.t - this.since);
        if (i >= m.limit * 0.97 && this.enabled && s.t > this.from + 1.2 * m.softStart) this.overloaded = true;
        // What charges the capacitance of the switch node in the first moment is not the coil's current.
        return Math.min(i - top, (s.t - this.since - BLANK) * 1e8);
      },
      fire: () => turn(false, true),
    });
    // The coil has run empty: the second switch acts as a diode.
    if (!m.forced) sim.watch({ value: (s) => (pass.length && pass[0].on ? -forward(s) : NEVER), fire: () => turn(false, false) });
    const tick = (s: Sim): void => {
      s.at(s.t + 1 / m.hertz, tick);
      if (!this.enabled) return;
      this.since = s.t;
      // Nothing is needed at the moment: leave this cycle out.
      if (this.on || (!m.forced && wish(s) < m.limit * 0.04)) return;
      turn(true, false);
    };
    sim.at(1 / m.hertz, tick);
  }
  current(sim: Sim): number {
    return this.first.current(sim);
  }
}

// --------------------------------------------------- switch between supplies

/** TPS2121: feeds its output from the first input while that is good enough, otherwise from the second. */
export class PowerMux extends Chip {
  private now = 0;
  private law!: Formula;
  private rampFrom = 0;
  private rampAt = 0;
  private slow = false;
  constructor(name: string, private p: { in1: number; in2: number; out: number; pr1: number; cp2: number; ov1: number; ov2: number; st: number; gnd: number }, private m: { limit: number; slew: number; ohms: number }) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, m, name } = this, w = 2e-3;
    this.law = this.part(sim, new Formula(name, [p.in1, p.in2, p.out, p.gnd], (u, i, t) => {
      if (!this.now) return;
      const from = this.now - 1, up = u[from] - u[2], ramp = this.slow ? this.rampFrom + m.slew * (t - this.rampAt) : Infinity;
      // Never backwards, never above the limit, and at first only as fast as the soft start allows.
      const could = soft(up, 1e-4) / m.ohms, may = Number.isFinite(ramp) ? softMin(could, soft(20 * (ramp - (u[2] - u[3])), w), w) : could;
      const given = between(may, m.limit, w);
      i[from] = given;
      i[2] = -given;
    }, 2));
    const st = this.part(sim, new Switch(`${name} status`, p.st, p.gnd, 60, 1e8));
    // Positive: this input cannot be used.
    const bad1 = (s: Sim): number => Math.max(2.6 - s.v(p.in1) + s.v(p.gnd), s.v(p.ov1) - s.v(p.gnd) - 1.06), bad2 = (s: Sim): number => Math.max(2.6 - s.v(p.in2) + s.v(p.gnd), s.v(p.ov2) - s.v(p.gnd) - 1.06);
    const prefers1 = (s: Sim): number => s.v(p.pr1) - s.v(p.cp2);
    const go = (to: number, s: Sim, wait: number): void => {
      this.now = 0;
      st.on = false;
      s.at(s.t + wait, (q) => {
        this.now = to;
        st.on = to === 2;
        this.rampFrom = q.v(p.out) - q.v(p.gnd);
        this.rampAt = q.t;
        this.slow = this.rampFrom < 1;
      });
    };
    let waiting = false;
    const start = (to: number, wait: number) => (s: Sim): void => {
      waiting = true;
      go(to, s, wait);
      s.at(s.t + wait, () => { waiting = false; });
    };
    sim.watch({ value: (s) => (this.now || waiting ? NEVER : -bad1(s)), fire: start(1, 1e-4) });
    sim.watch({ value: (s) => (this.now || waiting ? NEVER : Math.min(-bad2(s), bad1(s))), fire: start(2, 1e-4) });
    sim.watch({ value: (s) => (this.now === 1 ? Math.min(-bad2(s), Math.max(bad1(s), -prefers1(s))) : NEVER), fire: start(2, 5e-6) });
    sim.watch({ value: (s) => (this.now === 2 ? Math.min(-bad1(s), Math.max(bad2(s), prefers1(s) - 0.05 * s.v(p.cp2))) : NEVER), fire: start(1, 5e-6) });
    sim.watch({ value: (s) => (this.now ? Math.min(this.now === 1 ? bad1(s) : bad2(s), this.now === 1 ? bad2(s) : bad1(s)) : NEVER), fire: () => { this.now = 0; st.on = false; } });
  }
  /** Out of its output. */
  current(sim: Sim): number {
    return -this.law.current(sim);
  }
}

// ------------------------------------------------------------ battery charger

/** TP4056: constant current set by a resistor, then 4.2 V, then done. */
export class Charger extends Chip {
  private law!: Formula;
  private done = false;
  constructor(name: string, private p: { vcc: number; bat: number; prog: number; gnd: number; ce: number; chrg: number; stdby: number }) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, name } = this, w = 1e-3;
    const given = (vcc: number, bat: number, set: number): number => {
      const trickle = 0.13 + 0.87 * gate(bat - 2.9, 0.02);
      return softMin(softMin(soft((4.2 - bat) * 12, w), set * trickle, w), soft(vcc - bat - 0.05, 5e-3) / 0.35, w);
    };
    this.law = this.part(sim, new Formula(name, [p.vcc, p.bat, p.prog, p.gnd, p.ce], (u, i) => {
      const vcc = u[0] - u[3], bat = u[1] - u[3], on = gate(vcc - 3.8, 0.05) * gate(u[4] - u[3] - 1.2, 0.05) * (this.done ? 0 : 1);
      // One volt on PROG; the battery gets 1200 times the current that flows out of it.
      const prog = (on - (u[2] - u[3])) / 10, i1 = soft(given(vcc, bat, 1200 * Math.max(0, prog)), 1e-4) * on;
      i[2] = -prog;
      i[1] = -i1;
      i[0] = i1 + prog + 2e-4 * on;
      i[3] = -(i[0] + i[1] + i[2]);
    }, 1));
    const red = this.part(sim, new Switch(`${name} CHRG`, p.chrg, p.gnd, 30, 1e8)), green = this.part(sim, new Switch(`${name} STDBY`, p.stdby, p.gnd, 30, 1e8));
    const vcc = (s: Sim): number => s.v(p.vcc) - s.v(p.gnd) - 3.8;
    sim.watch({ value: (s) => (red.on || this.done ? NEVER : vcc(s)), fire: () => { red.on = true; } });
    // Full when, near its end voltage, the battery takes less than a tenth of the current that was set.
    // Not while the supply is still too low to charge at all: that is waiting, not being done.
    const set = (s: Sim): number => 1200 * Math.max(0, (1 - s.v(p.prog) + s.v(p.gnd)) / 10);
    const near = (s: Sim): boolean => s.v(p.bat) - s.v(p.gnd) > 4.05 && s.v(p.vcc) - s.v(p.bat) > 0.3;
    sim.watch({ value: (s) => (red.on && near(s) ? 0.1 * set(s) + this.law.current(s) : NEVER), fire: () => { red.on = false; green.on = true; this.done = true; } });
    sim.watch({ value: (s) => (this.done ? 4.05 - s.v(p.bat) + s.v(p.gnd) : NEVER), fire: () => { this.done = false; green.on = false; } });
  }
  /** Into the battery. */
  current(sim: Sim): number {
    return -this.law.current(sim);
  }
}

// --------------------------------------------------------------- motor bridge

/** One H-bridge of a DRV8833: two inputs, two outputs, current limited at the sense pin. */
export class Bridge extends Chip {
  private a = false;
  private b = false;
  private chop = false;
  private up!: Switch;
  constructor(name: string, private p: { vm: number; in1: number; in2: number; out1: number; out2: number; sense: number; gnd: number; sleep: number }, private ohms: number) {
    super(name);
  }
  init(sim: Sim): void {
    const { p, ohms, name } = this;
    const sw = (what: string, from: number, to: number): Switch => this.part(sim, new Switch(`${name} ${what}`, from, to, ohms / 2, 1e7));
    const h1 = sw('upper 1', p.vm, p.out1), l1 = sw('lower 1', p.out1, p.sense), h2 = sw('upper 2', p.vm, p.out2), l2 = sw('lower 2', p.out2, p.sense);
    this.up = h1;
    for (const o of [p.out1, p.out2]) {
      this.part(sim, new Diode(`${name} upper body`, o, p.vm, BODY));
      this.part(sim, new Diode(`${name} lower body`, p.sense, o, BODY));
    }
    for (const pin of [p.in1, p.in2, p.sleep]) this.part(sim, new Resistor(`${name} input`, pin, p.gnd, pin === p.sleep ? 500e3 : 150e3));
    let awake = false;
    const set = (): void => {
      const brake = this.chop || (this.a && this.b);
      h1.on = awake && !brake && this.a;
      l2.on = awake && (brake || this.a);
      h2.on = awake && !brake && this.b;
      l1.on = awake && (brake || this.b);
    };
    const follow = (pin: number, get: () => boolean, put: (v: boolean) => void): void => {
      sim.watch({ value: (s) => (get() ? NEVER : s.v(pin) - s.v(p.gnd) - 1.6), fire: () => { put(true); set(); } });
      sim.watch({ value: (s) => (get() ? 1 - s.v(pin) + s.v(p.gnd) : NEVER), fire: () => { put(false); set(); } });
    };
    follow(p.in1, () => this.a, (v) => { this.a = v; });
    follow(p.in2, () => this.b, (v) => { this.b = v; });
    follow(p.sleep, () => awake, (v) => { awake = v; });
    sim.watch({
      value: (s) => (awake && !this.chop && this.a !== this.b ? s.v(p.sense) - s.v(p.gnd) - 0.2 : NEVER),
      fire: (s) => {
        // Over the limit: let the current circulate for the rest of a 20 us cycle.
        this.chop = true;
        set();
        s.at(s.t + 12e-6, () => { this.chop = false; set(); });
      },
    });
  }
  /** From output 1 through the motor. */
  current(sim: Sim): number {
    return this.up.current(sim);
  }
}
