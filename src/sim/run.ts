// Runs a planned simulation and keeps what was seen. Knows nothing of projects or
// screens, so that it can work in a worker.
import type { Wave } from '../core/types';
import { Bridge, Charger, Converter, Ldo, Opamp, PowerMux, Timer555 } from './chips';
import { Bjt, Capacitor, Diode, Inductor, Load, Mosfet, Resistor, Source, Switch } from './devices';
import { type Device, GROUND, Sim, SimError } from './engine';
import type { SimPlan } from './plan';

export interface TimeResult {
  mode: 'time';
  /** Seconds. */
  time: Float64Array;
  /** Voltage of every net, by name. */
  volts: Record<string, Float32Array>;
  /** Current through every part, by reference: from its first to its second pin, into the collector or drain, out of the output. */
  amps: Record<string, Float32Array>;
  /** Why it stopped short of the whole time, in words; absent when it did not. */
  cut?: string;
  steps: number;
  ms: number;
  /** Converters that ran into their current limit. */
  overloaded: string[];
}

export interface FrequencyResult {
  mode: 'frequency';
  input: string;
  hertz: Float64Array;
  /** Ratio to the input, in decibels, and phase in degrees. */
  db: Record<string, Float32Array>;
  phase: Record<string, Float32Array>;
  ms: number;
}

export type SimResult = TimeResult | FrequencyResult;

/** Supplies come on within this time, s. */
const RAMP = 1e-4;
const SIGNAL_OHMS = 50;
/** More numbers than this are not kept: from there on neighbouring steps are summed up. */
const KEEP = 8e6;

/** Keeps every step while there is room, and the least and greatest of several when there is not. */
export class Recorder {
  private time: number[] = [];
  private data: number[][];
  private group = 1;
  private count = 0;
  private from = 0;
  private low: Float64Array;
  private high: Float64Array;
  private lowAt: Float64Array;
  private highAt: Float64Array;
  constructor(private channels: number, private keep = KEEP) {
    this.data = Array.from({ length: channels }, () => []);
    this.low = new Float64Array(channels);
    this.high = new Float64Array(channels);
    this.lowAt = new Float64Array(channels);
    this.highAt = new Float64Array(channels);
  }
  add(t: number, read: (i: number) => number): void {
    const { channels: n, data, low, high, lowAt, highAt } = this;
    if (this.group === 1) {
      this.time.push(t);
      for (let i = 0; i < n; i++) data[i].push(read(i));
      if (this.time.length * n > this.keep) this.squeeze();
      return;
    }
    if (!this.count) this.from = t;
    for (let i = 0; i < n; i++) {
      const v = read(i);
      if (!this.count || v < low[i]) {
        low[i] = v;
        lowAt[i] = t;
      }
      if (!this.count || v > high[i]) {
        high[i] = v;
        highAt[i] = t;
      }
    }
    if (++this.count < this.group) return;
    this.count = 0;
    this.time.push(this.from, t);
    for (let i = 0; i < n; i++) data[i].push(...(lowAt[i] < highAt[i] ? [low[i], high[i]] : [high[i], low[i]]));
    if (this.time.length * n > this.keep) this.squeeze();
  }
  /** Four entries become two: the least and the greatest, in the order they came. */
  private squeeze(): void {
    const m = Math.floor(this.time.length / 4);
    const time: number[] = [];
    for (let k = 0; k < m; k++) time.push(this.time[4 * k], this.time[4 * k + 3]);
    this.time = time;
    this.data = this.data.map((d) => {
      const out: number[] = [];
      for (let k = 0; k < m; k++) {
        let lo = 4 * k, hi = lo;
        for (let j = lo + 1; j < 4 * k + 4; j++) {
          if (d[j] < d[lo]) lo = j;
          if (d[j] > d[hi]) hi = j;
        }
        out.push(d[Math.min(lo, hi)], d[Math.max(lo, hi)]);
      }
      return out;
    });
    this.group = this.group === 1 ? 4 : this.group * 2;
  }
  done(): { time: Float64Array; data: Float32Array[] } {
    return { time: Float64Array.from(this.time), data: this.data.map((d) => Float32Array.from(d)) };
  }
}

interface Built {
  sim: Sim;
  shown: { name: string; device: Device }[];
  sources: Map<string, Source>;
  converters: Converter[];
  /** Things to happen, in seconds after the start of what is shown. */
  events: { t: number; fire: () => void }[];
}

/** Value of a wave at a moment. Edges of pulses take a little time. */
export function waveAt(w: Wave, t: number): number {
  if (w.kind === 'steady') return w.volts;
  if (w.kind === 'sine') return w.offset + w.amplitude * Math.sin(2 * Math.PI * w.hertz * t);
  const edge = edgeOf(w), x = ((t % w.period) + w.period) % w.period, on = w.duty * w.period;
  if (x < edge) return w.low + ((w.high - w.low) * x) / edge;
  if (x < on) return w.high;
  return x < on + edge ? w.high - ((w.high - w.low) * (x - on)) / edge : w.low;
}
const edgeOf = (w: Extract<Wave, { kind: 'pulse' }>): number => Math.min(1e-6, w.period * Math.min(w.duty, 1 - w.duty) * 0.1) || 1e-9;

function build(plan: SimPlan, ramped: boolean, shift: number): Built {
  const sim = new Sim(), n = (net: string): number => sim.node(net);
  const shown: Built['shown'] = [], sources: Built['sources'] = new Map(), converters: Converter[] = [], events: Built['events'] = [];
  const show = <T extends Device>(name: string, d: T): T => {
    shown.push({ name, device: d });
    return sim.add(d);
  };
  for (const p of plan.parts) {
    switch (p.kind) {
      case 'resistor': show(p.ref, new Resistor(p.ref, n(p.a), n(p.b), p.ohms)); break;
      case 'capacitor': show(p.ref, new Capacitor(p.ref, n(p.a), n(p.b), p.farads, p.esr)); break;
      case 'inductor': case 'motor': show(p.ref, new Inductor(p.ref, n(p.a), n(p.b), p.henries, p.ohms)); break;
      case 'bead':
        // A coil at low frequencies, a resistor at high ones.
        show(p.ref, new Inductor(p.ref, n(p.a), n(p.b), p.ohms / (2 * Math.PI * 3e7), Math.min(0.3, 0.02 + p.ohms * 5e-4)));
        sim.add(new Resistor(p.ref, n(p.a), n(p.b), p.ohms));
        break;
      case 'diode': show(p.ref, new Diode(p.ref, n(p.a), n(p.k), p.model)); break;
      case 'bjt': show(p.ref, new Bjt(p.ref, n(p.c), n(p.b), n(p.e), p.model, p.npn)); break;
      case 'mosfet': show(p.ref, new Mosfet(p.ref, n(p.d), n(p.g), n(p.s), p.model, p.n)); break;
      case 'button': {
        const sw = show(p.ref, new Switch(p.ref, n(p.a), n(p.b), 0.05)), b = plan.buttons.find((k) => k.ref === p.ref);
        if (b?.at !== undefined) {
          events.push({ t: b.at, fire: () => { sw.on = true; } });
          if (b.for) events.push({ t: b.at + b.for, fire: () => { sw.on = false; } });
        }
        break;
      }
      case 'ldo': show(p.ref, new Ldo(p.ref, { in: n(p.in), out: n(p.out), gnd: n(p.gnd), en: p.en === undefined ? undefined : n(p.en) }, p.model)); break;
      case 'opamp': show(p.ref, new Opamp(p.ref, { plus: n(p.plus), minus: n(p.minus), out: n(p.out), vp: n(p.vp), vm: n(p.vm) }, p.model)); break;
      case 'timer': {
        const q = p.pins;
        show(p.ref, new Timer555(p.ref, { gnd: n(q.gnd), trig: n(q.trig), out: n(q.out), reset: n(q.reset), ctrl: n(q.ctrl), thr: n(q.thr), dis: n(q.dis), vcc: n(q.vcc) }, p.cmos));
        break;
      }
      case 'converter': {
        const opt = (net?: string): number | undefined => (net === undefined ? undefined : n(net));
        converters.push(show(p.ref, new Converter(p.ref, { in: n(p.in), sw: n(p.sw), gnd: GROUND, fb: n(p.fb), en: opt(p.en), out: opt(p.out), sw2: opt(p.sw2) }, p.model)));
        break;
      }
      case 'mux': {
        const q = p.pins;
        show(p.ref, new PowerMux(p.ref, { in1: n(q.in1), in2: n(q.in2), out: n(q.out), pr1: n(q.pr1), cp2: n(q.cp2), ov1: n(q.ov1), ov2: n(q.ov2), st: n(q.st), gnd: GROUND }, { limit: p.limit, slew: p.slew, ohms: 0.056 }));
        break;
      }
      case 'charger': {
        const q = p.pins;
        show(p.ref, new Charger(p.ref, { vcc: n(q.vcc), bat: n(q.bat), prog: n(q.prog), gnd: GROUND, ce: n(q.ce), chrg: n(q.chrg), stdby: n(q.stdby) }));
        break;
      }
      case 'bridge': {
        const q = p.pins;
        show(p.ref, new Bridge(p.ref, { vm: n(q.vm), in1: n(q.in1), in2: n(q.in2), out1: n(q.out1), out2: n(q.out2), sense: n(q.sense), gnd: GROUND, sleep: n(q.sleep) }, p.ohms));
        break;
      }
    }
  }
  for (const s of plan.supplies) {
    if (s.off) continue;
    const src = show(`supply ${s.net}`, new Source(`supply ${s.net}`, n(s.net), GROUND, (t) => s.volts * (ramped ? Math.min(1, t / RAMP) : 1), s.ohms));
    sources.set(s.net, src);
    if (s.offAt !== undefined) events.push({ t: s.offAt, fire: () => { src.connected = false; } });
  }
  for (const l of plan.loads) {
    const load = show(`load ${l.net}`, new Load(`load ${l.net}`, n(l.net), GROUND, l.amps));
    if (l.stepAt !== undefined && l.stepTo !== undefined) events.push({ t: l.stepAt, fire: () => { load.amps = l.stepTo!; } });
  }
  for (const s of plan.signals) {
    if (!s.wave || sources.has(s.net)) continue;
    const w = s.wave;
    sources.set(s.net, show(`signal ${s.net}`, new Source(`signal ${s.net}`, n(s.net), GROUND, (t) => waveAt(w, t - shift), SIGNAL_OHMS)));
  }
  return { sim, shown, sources, converters, events };
}

export function runPlan(plan: SimPlan, opts: { budgetMs?: number; onProgress?: (done: number) => void } = {}): TimeResult {
  const began = Date.now(), { duration } = plan;
  // Chips with a memory have to be started; the rest of the circuit can be worked out at rest.
  const starts = plan.parts.some((p) => ['converter', 'timer', 'mux', 'charger'].includes(p.kind)), settled = plan.start === 'settled';
  const before = settled && starts ? startUp(plan) : 0, ramped = !settled || starts;
  const { sim, shown, converters, events } = build(plan, ramped, before);
  if (ramped) sim.empty();
  else sim.rest();
  for (const e of events) sim.at(before + e.t, e.fire);
  let maxStep = duration / 400;
  for (const s of plan.signals) {
    if (s.wave?.kind === 'sine') maxStep = Math.min(maxStep, 1 / (s.wave.hertz * 60));
    if (s.wave?.kind !== 'pulse') continue;
    const w = s.wave, edge = edgeOf(w);
    for (const corner of [0, edge, w.duty * w.period, w.duty * w.period + edge]) {
      const again = (q: Sim): void => {
        if (q.t + w.period < before + duration) q.at(q.t + w.period, again);
      };
      sim.at(before + corner, again);
    }
  }
  if (ramped) sim.at(RAMP, () => undefined);
  if (before) sim.at(before, () => undefined);
  const nodes = plan.nets.filter((n) => sim.hasNode(n)).map((n) => sim.node(n)), names = plan.nets.filter((n) => sim.hasNode(n));
  const rec = new Recorder(names.length + shown.length);
  let cut: string | undefined;
  const until = (): string => `${Number(((sim.t - before) * 1000).toPrecision(3))} ms`;
  try {
    const end = sim.run(before + duration, (q) => {
      if (q.t < before) return;
      rec.add(q.t - before, (i) => (i < nodes.length ? q.v(nodes[i]) : shown[i - nodes.length].device.current!(q)));
    }, { maxStep, maxSteps: 1_500_000, budgetMs: opts.budgetMs ?? 60_000, onProgress: opts.onProgress });
    if (end !== 'done') cut = `It was stopped after ${until()} because it took too long. Choose a shorter time.`;
  } catch (e) {
    if (!(e instanceof SimError) || sim.t <= before) throw e;
    cut = `It broke off after ${until()}: ${e.message}`;
  }
  const { time, data } = rec.done(), volts: TimeResult['volts'] = {}, amps: TimeResult['amps'] = {};
  names.forEach((n, i) => { volts[n] = data[i]; });
  shown.forEach((s, i) => { amps[s.name] = data[names.length + i]; });
  return { mode: 'time', time, volts, amps, cut, steps: sim.steps, ms: Date.now() - began, overloaded: converters.filter((c) => c.overloaded).map((c) => c.name) };
}

/** Time the chips of a circuit need to come up, s. */
function startUp(plan: SimPlan): number {
  let t = 1e-3;
  for (const p of plan.parts) {
    if (p.kind === 'converter') t = Math.max(t, 2 * p.model.softStart + 1000 / p.model.hertz);
    if (p.kind === 'mux') t = Math.max(t, (1.3 * Math.max(0, ...plan.supplies.map((s) => s.volts))) / p.slew);
  }
  return t;
}

/** How the circuit passes on a small signal, from one frequency to another. */
export function runResponse(plan: SimPlan, input: string, from: number, to: number): FrequencyResult {
  const began = Date.now();
  if (plan.switching.length) throw new SimError(`${plan.switching.join(', ')} switch${plan.switching.length > 1 ? '' : 'es'} on and off, so there is no frequency response of this circuit`);
  const at = (w: Wave | null): number => (!w ? 0 : w.kind === 'steady' ? w.volts : w.kind === 'sine' ? w.offset : w.low);
  const signals = plan.signals.map((s) => ({ ...s, wave: { kind: 'steady' as const, volts: at(s.wave) } }));
  if (!signals.some((s) => s.net === input) && !plan.supplies.some((s) => s.net === input && !s.off)) signals.push({ net: input, wave: { kind: 'steady', volts: 0 }, assumed: true, why: 'input' });
  const { sim, sources } = build({ ...plan, signals }, false, 0);
  sim.rest();
  const names = plan.nets.filter((n) => sim.hasNode(n)), points = Math.max(2, Math.round(Math.log10(to / from) * 40) + 1);
  const hertz = Float64Array.from({ length: points }, (_, i) => from * (to / from) ** (i / (points - 1)));
  const out = sim.response(sources.get(input)!.row, [...hertz], names.map((n) => sim.node(n)));
  const db: FrequencyResult['db'] = {}, phase: FrequencyResult['phase'] = {};
  // Against the voltage on the input net itself, not against the source behind its own resistance.
  const ref = out[names.indexOf(input)];
  names.forEach((name, k) => {
    const re = Float64Array.from(out[k].re), im = Float64Array.from(out[k].im);
    for (let i = 0; ref && i < re.length; i++) {
      const a = ref.re[i], b = ref.im[i], d = a * a + b * b;
      if (d < 1e-24) continue;
      [re[i], im[i]] = [(re[i] * a + im[i] * b) / d, (im[i] * a - re[i] * b) / d];
    }
    db[name] = Float32Array.from(re, (x, i) => 20 * Math.log10(Math.max(1e-12, Math.hypot(x, im[i]))));
    let last = 0;
    phase[name] = Float32Array.from(re, (x, i) => {
      let a = (Math.atan2(im[i], x) * 180) / Math.PI;
      // No jumps from -180 to 180.
      if (i) a += 360 * Math.round((last - a) / 360);
      return (last = a);
    });
  });
  return { mode: 'frequency', input, hertz, db, phase, ms: Date.now() - began };
}
