// The assistant's way to try a circuit out: simulate it and read what happens.
import type Anthropic from '@anthropic-ai/sdk';
import type { SimSettings, Wave } from '../core/types';
import { doc } from '../core/store';
import { defaultProbes, findingsOf, responseOf, rhythmOf, statsOf } from '../sim/findings';
import { si } from '../sim/format';
import { planSimulation } from '../sim/plan';
import { simulate, sweepOf } from '../sim/session';
import { edit, type Handler, type Input, num, obj, str, ToolError } from './toolkit';

const list = (items: Record<string, unknown>, required: string[], description: string) => ({ type: 'array', description, items: { type: 'object', properties: items, required, additionalProperties: false } });

export const SIM_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'simulate',
    description:
      'Simulate the schematic and report what happens: whether every supply reaches its voltage and how fast, ripple, overshoot, what each supply has to deliver, LED currents, parts that get more voltage, current or heat than they stand, how fast oscillators run. ' +
      'Everything is worked out from the circuit (supplies from net names such as +5V and from connectors, loads from stated net currents and from the chips, signals for inputs nothing drives), so call it without arguments first and read "assumed" in the answer; give arguments only to correct an assumption or to try a case, such as unplugging a supply or a load that jumps. ' +
      'It knows resistors, capacitors, inductors, beads, diodes, LEDs, Zener diodes, transistors and MOSFETs, linear regulators, switching regulators built round a chip with an inductor, the 555, op-amps and comparators, TPS2121, TP4056 and DRV8833. Microcontrollers, sensors, memories and other chips only draw current; their pins do nothing. Crystals do not oscillate. ' +
      'Parts follow typical datasheet figures, and the board (track resistance, noise from the layout) is not part of it: it shows how the circuit as drawn ought to behave, not that a built board will. The settings you give are kept, so the person sees the same case on the Simulation page.',
    input_schema: obj({
      duration_ms: num('How long to simulate, in milliseconds. Leave out to let it choose: long enough for start-up and a few periods of whatever repeats.'),
      start: { type: 'string', enum: ['off', 'settled'], description: '"off" (default): everything discharged, supplies come on at the start. "settled": begin when the circuit has settled, to look at an event.' },
      supplies: list({ net: str('Net the supply feeds'), volts: num('Its voltage'), off: { type: 'boolean', description: 'Not connected at all' }, unplug_at_ms: num('Moment it is unplugged') }, ['net'], 'Supplies from outside, to correct what was assumed or to unplug one'),
      loads: list({ net: str('Net the current is drawn from'), amps: num('Current drawn'), then_amps: num('Current drawn later on'), from_ms: num('Moment it changes to then_amps') }, ['net', 'amps'], 'Current drawn from nets by whatever is connected there'),
      signals: list({
        net: str('Net the signal is fed into'), kind: { type: 'string', enum: ['none', 'steady', 'pulse', 'sine'] },
        volts: num('steady: the voltage'), low: num('pulse: low level, default 0'), high: num('pulse: high level'), hertz: num('pulse and sine: frequency'), duty: num('pulse: share of the time it is high, 0 to 1, default 0.5'),
        offset: num('sine: voltage it swings around'), amplitude: num('sine: how far it swings each way'),
      }, ['net', 'kind'], 'Signals fed into inputs'),
      buttons: list({ ref: str('Reference of the push button'), at_ms: num('Moment it is pressed'), for_ms: num('How long it is held') }, ['ref', 'at_ms', 'for_ms'], 'Buttons pressed during the run'),
      measure: { type: 'array', items: { type: 'string' }, description: 'Nets (voltage) and part references (current) to report figures for. Default: supplies, outputs and signals.' },
      frequency: obj({ input: str('Net the small signal goes in at'), from_hz: num('Lowest frequency, default 10'), to_hz: num('Highest frequency, default 1e6') }, ['input']),
      try_only: { type: 'boolean', description: 'Do not keep these settings in the project. Default false.' },
    }),
  },
];

const ms = (v: unknown): number | undefined => (typeof v === 'number' ? v / 1000 : undefined);

/** The settings a call asks for, on top of those in the project. */
function settingsOf(i: Input, before: SimSettings | undefined): SimSettings {
  const s: SimSettings = structuredClone(before ?? {});
  if (typeof i.duration_ms === 'number') s.duration = i.duration_ms / 1000;
  if (i.start === 'settled') s.start = 'settled';
  else if (i.start === 'off') delete s.start;
  for (const k of (i.supplies as Input[] | undefined) ?? []) {
    const o = ((s.supplies ??= {})[String(k.net)] ??= {});
    if (typeof k.volts === 'number') o.volts = k.volts;
    if (typeof k.off === 'boolean') o.off = k.off;
    if (typeof k.unplug_at_ms === 'number') o.offAt = k.unplug_at_ms / 1000;
  }
  for (const k of (i.loads as Input[] | undefined) ?? []) {
    const o: NonNullable<SimSettings['loads']>[string] = { amps: Number(k.amps) };
    if (typeof k.then_amps === 'number') Object.assign(o, { stepTo: k.then_amps, stepAt: ms(k.from_ms) ?? 0 });
    (s.loads ??= {})[String(k.net)] = o;
  }
  for (const k of (i.signals as Input[] | undefined) ?? []) {
    const n = (v: unknown, d: number): number => (typeof v === 'number' ? v : d);
    const wave: Wave | null = k.kind === 'none' ? null
      : k.kind === 'steady' ? { kind: 'steady', volts: n(k.volts, 0) }
      : k.kind === 'pulse' ? { kind: 'pulse', low: n(k.low, 0), high: n(k.high, 3.3), period: 1 / n(k.hertz, 1000), duty: Math.min(0.99, Math.max(0.01, n(k.duty, 0.5))) }
      : { kind: 'sine', offset: n(k.offset, 0), amplitude: n(k.amplitude, 0.1), hertz: n(k.hertz, 1000) };
    (s.signals ??= {})[String(k.net)] = wave;
  }
  for (const k of (i.buttons as Input[] | undefined) ?? []) (s.buttons ??= {})[String(k.ref)] = { at: Number(k.at_ms) / 1000, for: Number(k.for_ms) / 1000 };
  const f = i.frequency as Input | undefined;
  if (f) Object.assign(s, { mode: 'frequency', input: String(f.input), ...(typeof f.from_hz === 'number' && { from: f.from_hz }), ...(typeof f.to_hz === 'number' && { to: f.to_hz }) });
  else delete s.mode;
  return s;
}

export const simHandlers: Record<string, Handler> = {
  async simulate(i, ctx) {
    const before = doc.get(), settings = settingsOf(i, before.sim), given = Object.keys(i).some((k) => k !== 'measure' && k !== 'try_only');
    const project = { ...before, sim: settings }, plan = planSimulation(project);
    if (plan.problem) throw new ToolError(plan.problem);
    for (const kind of ['supplies', 'loads', 'signals'] as const) {
      for (const net of Object.keys(settings[kind] ?? {})) if (!plan.nets.includes(net)) throw new ToolError(`There is no net called ${net}. Nets: ${plan.nets.filter((n) => !/^Net-/.test(n)).join(', ')}.`);
    }
    const sweep = settings.mode === 'frequency' ? sweepOf(plan, settings) ?? undefined : undefined;
    const r = await simulate({ plan, frequency: sweep });
    if (!r) throw new ToolError('The simulation was stopped.');
    if (given && !i.try_only) edit(ctx, (d) => { d.sim = { ...settings, ...(d.sim?.probes ? { probes: d.sim.probes } : {}) }; });
    const assumed = {
      supplies: plan.supplies.filter((s) => !s.off).map((s) => `${s.net}: ${s.volts} V${s.battery ? ' (battery)' : ''}${s.assumed ? ' (guessed, nothing on the schematic says so)' : ''}${s.offAt !== undefined ? `, unplugged at ${si(s.offAt, 's')}` : ''}`),
      loads: plan.loads.map((l) => `${l.net}: ${si(l.amps, 'A')}${l.stepAt !== undefined ? `, then ${si(l.stepTo ?? 0, 'A')} from ${si(l.stepAt, 's')}` : ''} (${l.why})`),
      signals: plan.signals.filter((s) => s.wave).map((s) => `${s.net}: ${JSON.stringify(s.wave)}${s.assumed ? ' (assumed, to make ' + s.why + ' do something)' : ''}`),
    };
    const notes = plan.notes.map((n) => `${n.text}${n.refs.length ? `: ${n.refs.join(', ')}` : ''}`);
    const wanted = Array.isArray(i.measure) && i.measure.length ? i.measure.map(String) : defaultProbes(plan);
    if (r.mode === 'frequency') {
      const measured: Record<string, unknown> = {};
      for (const name of wanted) {
        const f = responseOf(r, name);
        if (!f) continue;
        measured[name] = {
          at_lowest: `${f.low.toFixed(1)} dB`, at_highest: `${f.high.toFixed(1)} dB`, most: `${f.most.toFixed(1)} dB at ${si(f.mostAt, 'Hz')}`,
          ...(f.below !== undefined && { falls_3_dB_below: si(f.below, 'Hz') }), ...(f.above !== undefined && { falls_3_dB_above: si(f.above, 'Hz') }),
        };
      }
      return { simulated: `response to a small signal on ${r.input}, ${si(r.hertz[0], 'Hz')} to ${si(r.hertz[r.hertz.length - 1], 'Hz')}; 0 dB means unchanged`, assumed, measured, left_out: notes };
    }
    const measured: Record<string, unknown> = {}, end = r.time[r.time.length - 1] ?? 0;
    for (const name of wanted) {
      const key = name in r.volts ? null : name in r.amps ? name : Object.keys(r.amps).find((k) => k.startsWith(`${name} `));
      const y = key ? r.amps[key] : r.volts[name], unit = key ? 'A' : 'V';
      if (!y) continue;
      const all = statsOf(r.time, y), late = statsOf(r.time, y, end * 0.8), rhythm = rhythmOf(r.time, y, end * 0.2);
      measured[key ? `current through ${key}` : name] = {
        lowest: si(all.min, unit), highest: si(all.max, unit), at_the_end: late.max - late.min > 0.01 * Math.max(Math.abs(late.max), Math.abs(late.min), 1e-9) ? `${si(late.min, unit)} to ${si(late.max, unit)}, ${si(late.mean, unit)} on average` : si(late.mean, unit),
        ...(rhythm && { repeats: `${si(rhythm.hertz, 'Hz')}, up ${Math.round(rhythm.duty * 100)} % of the time` }),
      };
    }
    const found = findingsOf(plan, r);
    return {
      simulated: `${si(plan.duration, 's')} ${plan.start === 'off' ? 'from switch-on' : 'after the circuit has settled'}`,
      assumed,
      problems: found.filter((f) => f.level === 'bad').map((f) => f.text),
      to_check: found.filter((f) => f.level === 'warn').map((f) => f.text),
      fine: found.filter((f) => f.level === 'good').map((f) => f.text),
      for_information: found.filter((f) => f.level === 'info').map((f) => f.text),
      measured,
      left_out: notes,
      tell_the_user: 'These figures come from typical datasheet values and leave the board out. Say what was assumed, and that the built circuit still has to be measured.',
    };
  },
};
