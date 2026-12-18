// What a simulation shows, in plain words: does every supply reach its voltage,
// does anything get more than it can stand, how fast does what oscillates go.
import type { SimPart } from './identify';
import { si } from './format';
import type { PartFacts, SimPlan } from './plan';
import type { FrequencyResult, TimeResult } from './run';

export interface Finding {
  level: 'bad' | 'warn' | 'good' | 'info';
  text: string;
  /** Curves that show it: net names or references. */
  probes: string[];
}

export interface Stats {
  min: number;
  max: number;
  mean: number;
  rms: number;
}

/** Least, greatest, average and effective value between two moments, weighted by time. */
export function statsOf(time: ArrayLike<number>, v: ArrayLike<number>, from = -Infinity, to = Infinity): Stats {
  let min = Infinity, max = -Infinity, sum = 0, square = 0, total = 0;
  for (let i = 0; i < time.length; i++) {
    if (time[i] < from || time[i] > to) continue;
    const a = v[i];
    if (a < min) min = a;
    if (a > max) max = a;
    if (!i || time[i - 1] < from) continue;
    const h = time[i] - time[i - 1], b = v[i - 1];
    sum += ((a + b) / 2) * h;
    square += ((a * a + a * b + b * b) / 3) * h;
    total += h;
  }
  if (min === Infinity) return { min: NaN, max: NaN, mean: NaN, rms: NaN };
  return total > 0 ? { min, max, mean: sum / total, rms: Math.sqrt(square / total) } : { min, max, mean: (min + max) / 2, rms: Math.abs((min + max) / 2) };
}

/** How often something swings, and for how much of the time it is up; null when it does not repeat. */
export function rhythmOf(time: ArrayLike<number>, v: ArrayLike<number>, from = -Infinity, to = Infinity): { hertz: number; duty: number } | null {
  const { min, max } = statsOf(time, v, from, to), swing = max - min;
  if (!(swing > 1e-6)) return null;
  const lo = min + swing * 0.4, hi = min + swing * 0.6, ups: number[] = [];
  let up: boolean | null = null, since = 0, high = 0, done = 0;
  for (let i = 0; i < time.length; i++) {
    if (time[i] < from || time[i] > to) continue;
    if (up !== true && v[i] > hi) {
      if (up === false) {
        ups.push(time[i]);
        done = high;
      }
      up = true;
      since = time[i];
    } else if (up !== false && v[i] < lo) {
      if (up && ups.length) high += time[i] - since;
      up = false;
    }
  }
  if (ups.length < 3) return null;
  const span = ups[ups.length - 1] - ups[0], gaps = ups.slice(1).map((t, i) => t - ups[i]), mean = span / gaps.length;
  // Regular, not just some ringing.
  if (Math.max(...gaps) > 2.2 * mean) return null;
  return { hertz: 1 / mean, duty: done / span };
}

const volt = (v: number): string => si(v, 'V'), amp = (v: number): string => si(v, 'A');

/** Voltage between two nets, as a curve. */
function between(r: TimeResult, a: string, b: string): Float32Array {
  const x = r.volts[a], y = r.volts[b], out = new Float32Array(r.time.length);
  for (let i = 0; i < out.length; i++) out[i] = (x ? x[i] : 0) - (y ? y[i] : 0);
  return out;
}
const times = (a: ArrayLike<number>, b: ArrayLike<number>): Float32Array => Float32Array.from(a, (v, i) => v * b[i]);

export function findingsOf(plan: SimPlan, r: TimeResult): Finding[] {
  const out: Finding[] = [], add = (level: Finding['level'], text: string, ...probes: string[]): void => void out.push({ level, text, probes });
  const { time } = r, end = time[time.length - 1] ?? 0;
  if (r.cut) add('warn', r.cut);
  // The last part of the run, after anything that was made to happen, shows how it settles.
  const events = [...plan.supplies.map((s) => s.offAt), ...plan.loads.map((l) => l.stepAt)].filter((t): t is number => t !== undefined && t < end);
  const late = Math.max(end * 0.8, ...events.map((t) => t + (end - t) * 0.5)), calm = Math.min(end, ...events);
  const stats = (v: Float32Array, from = late, to = Infinity): Stats => statsOf(time, v, from, to);
  const name = (f: PartFacts | undefined, ref: string): string => (f?.value && f.value !== ref ? `${ref} (${f.value})` : ref);
  const part = (ref: string): SimPart | undefined => plan.parts.find((p) => p.ref === ref);

  // ------------------------------------------------------------------ supplies
  for (const rail of plan.rails) {
    const v = r.volts[rail.net];
    if (!v) continue;
    const s = stats(v), whole = stats(v, 0), before = stats(v, calm * 0.8, calm), off = (s.mean - rail.volts) / rail.volts, by = rail.by ? part(rail.by) : undefined;
    const ripple = s.max - s.min, wanted = `meant for ${volt(rail.volts)}`;
    if (Math.abs(off) > 0.05) {
      let why = '';
      if (by?.kind === 'ldo') {
        const i = stats(between(r, by.in, by.gnd)).mean;
        if (i < 1) why = ` ${rail.by} gets no voltage at its input.`;
        else if (i - s.mean < by.model.drop + 0.1 + by.model.dropOhms * 0.1 || i < rail.volts) why = ` ${rail.by} has only ${volt(i)} at its input, which is too little for it.`;
        else if (stats(r.amps[by.ref]).max > by.model.limit * 0.95) why = ` ${rail.by} is at its current limit of ${amp(by.model.limit)}.`;
      } else if (by?.kind === 'converter') {
        const i = stats(r.volts[by.in] ?? new Float32Array(time.length)).mean;
        if (i < by.model.starts) why = ` ${rail.by} starts at ${volt(by.model.starts)} and has only ${volt(i)} at its input.`;
        else if (by.model.kind === 'step-down' && i < rail.volts * 1.05) why = ` A step-down converter cannot make that from ${volt(i)}.`;
        else if (r.overloaded.includes(by.ref)) why = ` ${rail.by} runs into its current limit: more is asked of it than it can deliver.`;
        else if (end < by.model.softStart * 1.5) why = ' The time simulated is shorter than its start-up.';
      }
      add(Math.abs(off) > 0.1 ? 'bad' : 'warn', `${rail.net} ends up at ${volt(s.mean)}, ${wanted}.${why}`, rail.net);
    } else {
      const level = 0.95 * Math.abs(before.mean), at = plan.start === 'off' ? time[v.findIndex((x) => Math.abs(x) >= level)] : undefined;
      const up = at !== undefined && at > end * 0.002 ? ` after ${si(at, 's', 2)}` : '';
      add('good', `${rail.net} reaches ${volt(s.mean)}${up} (${wanted})${ripple > 5e-4 && ripple <= 0.02 * Math.abs(s.mean) ? `, with a ripple of ${si(ripple, 'V', 2)}` : ''}.`, rail.net);
    }
    if (ripple > 0.02 * Math.abs(s.mean) && Math.abs(off) <= 0.1) add(ripple > 0.05 * Math.abs(s.mean) ? 'bad' : 'warn', `${rail.net} is not steady: it moves between ${volt(s.min)} and ${volt(s.max)}. More capacitance on it helps.`, rail.net);
    if (Math.abs(whole.max) > Math.abs(rail.volts) * 1.07 && whole.max > s.max + 0.02 * Math.abs(rail.volts)) add(whole.max > rail.volts * 1.1 ? 'bad' : 'warn', `${rail.net} overshoots to ${volt(whole.max)}.`, rail.net);
    for (const e of events) {
      const was = stats(v, e * 0.8, e).mean, after = statsOf(time, v, e, e + (end - e) * 0.5), what = plan.supplies.find((x) => x.offAt === e) ? `${plan.supplies.find((x) => x.offAt === e)!.net} is unplugged` : `the load on ${plan.loads.find((x) => x.stepAt === e)!.net} changes`;
      if (!(Math.abs(was) > 0.5 * Math.abs(rail.volts))) continue;
      const dip = was - after.min;
      if (stats(v).mean < 0.8 * was) add('bad', `When ${what}, ${rail.net} goes down to ${volt(stats(v).mean)} and stays there.`, rail.net);
      else if (dip > 0.1 * was) add('warn', `When ${what}, ${rail.net} dips to ${volt(after.min)} for a moment.`, rail.net);
      else add('good', `When ${what}, ${rail.net} stays up; the lowest is ${volt(after.min)}.`, rail.net);
    }
  }
  for (const ref of r.overloaded) {
    if (!plan.rails.some((k) => k.by === ref && out.some((f) => f.level !== 'good' && f.probes.includes(k.net)))) add('warn', `${name(plan.facts[ref], ref)} reaches its current limit at times.`, ref);
  }
  for (const s of plan.supplies) {
    const i = r.amps[`supply ${s.net}`];
    if (!i) continue;
    const a = s.offAt !== undefined && s.offAt < end ? stats(i, s.offAt * 0.5, s.offAt) : stats(i), w = stats(i, 0);
    if (s.battery && a.mean < -1e-3) add('info', `The battery on ${s.net} is charged with ${amp(-a.mean)}.`, `supply ${s.net}`);
    else if (Math.abs(w.max) > 1e-6) add('info', `${s.net} (${volt(s.volts)}) has to deliver ${amp(a.mean)} on average${w.max > 3 * Math.abs(a.mean) + 0.1 ? `, and up to ${amp(w.max)} at the start` : ''}.`, `supply ${s.net}`);
  }

  // --------------------------------------------------------------------- parts
  for (const p of plan.parts) {
    const ref = p.ref.split(' ')[0], f = plan.facts[ref], i = r.amps[p.ref], who = name(f, ref);
    if (!i) continue;
    const half = Math.min(end * 0.5, late);
    if (p.kind === 'resistor' && f?.watts) {
      const w = stats(Float32Array.from(i, (x) => x * x * p.ohms), half).mean;
      if (w > f.watts * 0.85) add(w > f.watts * 1.2 ? 'bad' : 'warn', `${who} turns ${si(w, 'W', 2)} into heat; size ${f.packageName} takes ${si(f.watts, 'W')}.`, ref);
    } else if (p.kind === 'capacitor' && f) {
      const s = stats(between(r, p.a, p.b), 0), top = Math.max(s.max, -s.min);
      if (f.ratings.volts && top > f.ratings.volts) add('bad', `${who} gets ${volt(top)} but is made for ${volt(f.ratings.volts)}.`, p.a === '0' ? p.b : p.a);
      if (p.esr > 0.01 && s.min < -1) add('bad', `${who} is charged the wrong way round (${volt(s.min)}): electrolytic capacitors do not survive that.`, p.a === '0' ? p.b : p.a);
    } else if (p.kind === 'inductor' && f) {
      const s = stats(i, 0), top = Math.max(s.max, -s.min);
      if (f.ratings.amps && top > f.ratings.amps) add('warn', `${who} carries up to ${amp(top)} but is made for ${amp(f.ratings.amps)}; above that it stops working as a coil.`, ref);
      else if (!f.ratings.amps && top > 0.1) add('info', `${who} carries up to ${amp(top)}: choose one that is made for it.`, ref);
    } else if (p.kind === 'diode' && f) {
      const s = stats(i, half), across = between(r, p.k, p.a), back = stats(across, 0).max;
      if (f.kind === 'led') {
        const on = s.max;
        if (on > 0.03) add('bad', `${who} gets ${amp(on)}. Most small LEDs stand 20 mA: use a larger resistor.`, ref);
        else if (on > 0.021) add('warn', `${who} gets ${amp(on)}, a little more than the 20 mA most small LEDs are made for.`, ref);
        else if (on < 5e-5) add('info', `${who} stays dark.`, ref);
        else add('info', `${who} ${on < 8e-4 ? 'glows faintly' : 'lights'} with ${amp(on)}${s.max > 4 * Math.max(s.min, 0) + 1e-4 && s.mean < 0.9 * s.max ? ' while it is on' : ''}.`, ref);
      }
      if (f.ratings.volts && back > f.ratings.volts) add('bad', `${who} gets ${volt(back)} the wrong way; it stands ${volt(f.ratings.volts)}.`, ref);
      if (f.kind === 'diode' && f.ratings.amps && s.mean > f.ratings.amps) add('bad', `${who} carries ${amp(s.mean)} on average but is made for ${amp(f.ratings.amps)}.`, ref);
      if (f.kind !== 'led') heat(f, stats(times(between(r, p.a, p.k), i), half).mean, who, ref);
    } else if ((p.kind === 'mosfet' || p.kind === 'bjt') && f) {
      const hi = p.kind === 'mosfet' ? p.d : p.c, lo = p.kind === 'mosfet' ? p.s : p.e, v = between(r, hi, lo), s = stats(v, 0), top = Math.max(s.max, -s.min);
      if (f.ratings.volts && top > f.ratings.volts) add('bad', `${who} gets ${volt(top)} but stands only ${volt(f.ratings.volts)}. A diode across the load catches the voltage of a coil.`, ref, hi);
      if (p.kind === 'mosfet') {
        const g = stats(between(r, p.g, p.s), 0), gs = Math.max(g.max, -g.min);
        if (f.ratings.gate && gs > f.ratings.gate) add('bad', `The gate of ${who} gets ${volt(gs)} but stands only ${volt(f.ratings.gate)}.`, p.g);
      }
      const c = stats(i, 0), most = Math.max(c.max, -c.min);
      if (f.ratings.amps && Math.abs(stats(i, half).mean) > f.ratings.amps) add('bad', `${who} carries ${amp(most)} but is made for ${amp(f.ratings.amps)}.`, ref);
      heat(f, stats(times(v, i), half).mean, who, ref);
    } else if (p.kind === 'ldo' && f) {
      heat(f, stats(times(between(r, p.in, p.out), i), half).mean, who, ref);
    } else if (p.kind === 'timer') {
      const v = r.volts[p.pins.out], k = v && rhythmOf(time, v, end * 0.15);
      if (k) {
        const s = stats(v, half);
        add('info', `${p.pins.out} swings between ${volt(s.min)} and ${volt(s.max)} at ${si(k.hertz, 'Hz')} (period ${si(1 / k.hertz, 's')}), up ${Math.round(k.duty * 100)} % of the time.`, p.pins.out);
      } else if (v) add('info', `${who} does not oscillate within this time.`, p.pins.out);
    } else if (p.kind === 'opamp') {
      const v = r.volts[p.out], vp = r.volts[p.vp], sig = plan.signals.find((s) => s.wave?.kind === 'sine');
      if (v && vp && sig?.wave?.kind === 'sine') {
        const s = stats(v), top = stats(vp).mean - p.model.top, cut = s.max > top - 0.01, gain = (s.max - s.min) / (2 * sig.wave.amplitude);
        if (cut) add('warn', `The output of ${who} is cut off at ${volt(s.max)}: the signal is too large for its supply.`, p.out, sig.net);
        else if (gain > 1e-3) add('info', `${p.out} is ${Number(gain.toPrecision(3))} times the signal on ${sig.net} (${si(sig.wave.hertz, 'Hz')}).`, p.out, sig.net);
      }
    } else if (p.kind === 'motor') {
      const s = stats(i, half);
      add('info', Math.max(s.max, -s.min) < 1e-4 ? `The motor on ${p.a} gets no current.` : `The motor on ${p.a} gets ${amp(Math.abs(s.mean))} on average, at most ${amp(Math.max(s.max, -s.min))}.`, p.ref);
    }
  }
  function heat(f: PartFacts, watts: number, who: string, ref: string): void {
    if (f.watts && watts > f.watts) add(watts > 1.5 * f.watts ? 'bad' : 'warn', `${who} turns ${si(watts, 'W', 2)} into heat; a ${f.packageName} gets rid of about ${si(f.watts, 'W', 2)}.`, ref);
  }
  const order = { bad: 0, warn: 1, good: 2, info: 3 };
  return out.map((f, k) => ({ f, k })).sort((a, b) => order[a.f.level] - order[b.f.level] || a.k - b.k).map((x) => x.f);
}

/** Curves worth looking at when the person has not chosen any. */
export function defaultProbes(plan: SimPlan): string[] {
  const out: string[] = [], add = (...n: (string | undefined)[]): void => {
    for (const k of n) if (k && k !== '0' && !out.includes(k)) out.push(k);
  };
  for (const s of plan.signals) if (s.wave && s.wave.kind !== 'steady') add(s.net);
  for (const p of plan.parts) {
    if (p.kind === 'timer') add(p.pins.out, p.pins.thr);
    if (p.kind === 'opamp') add(p.out);
    if (p.kind === 'mux') add(p.pins.in1, p.pins.in2);
    if (p.kind === 'bridge') add(p.pins.out1);
    if (p.kind === 'mosfet' && plan.signals.length) add(p.d);
    if (p.kind === 'bjt' && plan.signals.length) add(p.c);
  }
  for (const r of plan.rails) add(r.net);
  for (const s of plan.supplies) if (!s.off) add(s.net);
  if (!out.length) add(...plan.nets.filter((n) => !/^Net-/.test(n)));
  return out.slice(0, 4);
}

export interface ResponseFigures {
  /** Level at the lowest frequency, dB. */
  low: number;
  high: number;
  /** The most it passes, and where. */
  most: number;
  mostAt: number;
  /** Frequencies at which it has fallen 3 dB below its most, below and above that point. */
  below?: number;
  above?: number;
}

/** The figures people ask of a frequency response: how much gets through, and from where to where. */
export function responseOf(r: FrequencyResult, net: string): ResponseFigures | null {
  const db = r.db[net];
  if (!db?.length) return null;
  let peak = 0;
  for (let k = 1; k < db.length; k++) if (db[k] > db[peak]) peak = k;
  // Between the last point above the mark and the first below it.
  const cross = (k: number, step: number): number | undefined => {
    for (let i = k; i >= 0 && i < db.length; i += step) {
      if (db[i] >= db[peak] - 3) continue;
      const a = i - step, t = (db[a] - (db[peak] - 3)) / (db[a] - db[i]);
      return r.hertz[a] * (r.hertz[i] / r.hertz[a]) ** t;
    }
    return undefined;
  };
  return { low: db[0], high: db[db.length - 1], most: db[peak], mostAt: r.hertz[peak], below: cross(peak, -1), above: cross(peak, 1) };
}
