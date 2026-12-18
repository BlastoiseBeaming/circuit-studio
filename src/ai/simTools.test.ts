// The assistant's simulate tool, on the ready-made circuits: each has to behave as its description promises.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newProject } from '../core/project';
import { doc } from '../core/store';
import { drawDualUsbCSchematic } from '../examples/dualUsbC';
import { describeCall, executeTool, newToolContext, type ToolContext } from './tools';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    return m ? new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 }) : new Response('{}', { status: 404 });
  });
});
afterAll(() => vi.unstubAllGlobals());

let ctx: ToolContext;
beforeEach(() => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
});
async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}
interface Sim {
  simulated: string;
  assumed: { supplies: string[]; loads: string[]; signals: string[] };
  problems: string[];
  to_check: string[];
  fine: string[];
  for_information: string[];
  measured: Record<string, { lowest: string; highest: string; at_the_end: string; repeats?: string }>;
  left_out: string[];
}
const place = (block: string, params: Record<string, string> = {}) => call('place_block', { block, params });
const simulate = (input: unknown = {}) => call<Sim>('simulate', input);
const all = (s: Sim): string => [...s.problems, ...s.to_check, ...s.fine, ...s.for_information].join('\n');

describe('simulate', () => {
  it('needs no arguments, says what it assumed, and changes nothing by looking', async () => {
    await place('ldo_ams1117');
    doc.commit();
    const before = doc.get(), s = await simulate();
    expect(doc.get()).toBe(before);
    expect(s.simulated).toBe('1 ms from switch-on');
    expect(s.assumed.supplies).toEqual(['+5V: 5 V']);
    expect(s.assumed.loads).toEqual(['+3V3: 100 mA (whatever is connected there (assumed))']);
    expect(s.fine.join()).toMatch(/\+3V3 reaches 3\.3\d? V/);
    expect(s.problems).toEqual([]);
    expect(s.measured['+3V3'].at_the_end).toMatch(/^3\.3\d? V$/);
    expect(describeCall('simulate', {})).toBe('Simulating the circuit');
  });

  it('keeps the case it was given, as one step that can be undone, unless told to only try', async () => {
    await place('ldo_ams1117');
    doc.commit();
    const before = doc.get();
    await simulate({ loads: [{ net: '+3V3', amps: 0.2 }], try_only: true });
    expect(doc.get()).toBe(before);
    const s = await simulate({ supplies: [{ net: '+5V', volts: 4.2 }], loads: [{ net: '+3V3', amps: 0.8, then_amps: 0.1, from_ms: 0.5 }], duration_ms: 2 });
    expect(doc.get().sim).toEqual({ duration: 2e-3, supplies: { '+5V': { volts: 4.2 } }, loads: { '+3V3': { amps: 0.8, stepAt: 0.5e-3, stepTo: 0.1 } } });
    expect(s.assumed.loads).toEqual(['+3V3: 800 mA, then 100 mA from 500 µs (set by you)']);
    doc.commit();
    doc.undo();
    expect(doc.get().sim).toBeUndefined();
  });

  it('refuses nets that do not exist, and circuits it cannot run', async () => {
    const empty = await executeTool('simulate', {}, ctx);
    expect([empty.isError, empty.content]).toEqual([true, 'There is nothing on the schematic yet.']);
    await place('ldo_ams1117');
    const r = await executeTool('simulate', { loads: [{ net: '+9V', amps: 1 }] }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/There is no net called \+9V\. Nets: .*\+3V3/);
  });

  it('finds the fault in a circuit that has one', async () => {
    await place('ldo_ams1117');
    // Fed from 4 V it cannot hold 3.3 V at half an ampere.
    const s = await simulate({ supplies: [{ net: '+5V', volts: 4 }], loads: [{ net: '+3V3', amps: 0.5 }] });
    expect([...s.problems, ...s.to_check].join()).toMatch(/\+3V3 ends up at 2\.\d+ V, meant for 3\.3 V\. U1 has only 3\.\d+ V at its input/);
  });
});

describe('the ready-made circuits, simulated', () => {
  it('RP2040: the chip makes its own 1.1 V', async () => {
    await place('rp2040_minimal');
    const s = await simulate();
    expect(s.fine.join()).toMatch(/\+1V1 reaches 1\.1 V/);
    expect(s.left_out.join('\n')).toMatch(/only draw current from their supplies.*U1/);
    expect(s.left_out.join('\n')).toMatch(/Crystals do not oscillate here: Y1/);
    expect(s.problems).toEqual([]);
  });

  it('TPS54202: 5 V from an input it had to guess, at the current the block states', async () => {
    await place('buck_tps54202');
    const s = await simulate();
    expect(s.assumed.supplies.join()).toMatch(/VIN: \d+ V \(guessed/);
    expect(s.assumed.loads.join()).toMatch(/\+5V: \d(\.\d+)? A \(the current stated for this net\)/);
    expect(s.fine.join()).toMatch(/\+5V reaches (4\.9\d?|5(\.0\d?)?) V after 4\.\d ms/);
    expect(s.problems).toEqual([]);
    expect(s.to_check).toEqual([]);
  }, 60_000);

  it('TP4056: charges with the current its resistor sets', async () => {
    await place('battery_charger_tp4056');
    const s = await simulate();
    expect(s.assumed.supplies.join('; ')).toMatch(/VBAT: 3\.7 V \(battery\)/);
    expect(all(s)).toMatch(/The battery on VBAT is charged with (49\d|50\d) mA/);
    expect(all(s)).toMatch(/D1 \(Red\) lights/);
    expect(all(s)).toMatch(/D2 \(Green\) stays dark/);
  });

  it('DRV8833: a motor runs when an input is driven', async () => {
    await place('motor_driver_drv8833');
    const s = await simulate();
    expect(s.assumed.signals.join('\n')).toMatch(/U1_AIN1: \{"kind":"pulse"/);
    expect(s.left_out.join()).toMatch(/A small motor \(15 ohms, 1 mH\)/);
    expect(all(s)).toMatch(/The motor on U1_AOUT1 gets \d+ mA on average/);
    const idle = await simulate({ signals: [{ net: 'U1_AIN1', kind: 'steady', volts: 0 }, { net: 'U1_BIN1', kind: 'steady', volts: 0 }], try_only: true });
    expect(all(idle)).toMatch(/The motor on U1_AOUT1 gets no current/);
  });

  it('load switch: switches what is plugged in, and the diode keeps the transistor safe', async () => {
    await place('mosfet_switch');
    const s = await simulate({ measure: ['Q1_LOAD', 'Q1'] });
    expect(s.assumed.signals.join()).toMatch(/LOAD_ON: \{"kind":"pulse"/);
    expect(s.measured.Q1_LOAD.repeats).toMatch(/^1 kHz, up 50 %/);
    expect(s.measured['current through Q1'].highest).toMatch(/ (m)?A$/);
    expect(s.problems).toEqual([]);
  });

  it('two USB inputs: the second takes over when the first is unplugged', async () => {
    await drawDualUsbCSchematic(call);
    const s = await simulate();
    expect(s.assumed.supplies).toEqual(['VBUS1: 5 V', 'VBUS2: 5 V']);
    expect(s.fine.join()).toMatch(/\+5V reaches 4\.[78]\d? V/);
    expect(all(s)).toMatch(/VBUS1 \(5 V\) has to deliver (1\.9\d|2(\.0\d?)?) A on average/);
    const cut = await simulate({ supplies: [{ net: 'VBUS1', unplug_at_ms: 100 }], measure: ['+5V', 'supply VBUS2'] });
    expect(cut.simulated).toBe('200 ms from switch-on');
    expect(all(cut)).toMatch(/When VBUS1 is unplugged, \+5V (dips to [34]\.\d+ V for a moment|stays up)/);
    expect(cut.measured['+5V'].at_the_end).toMatch(/^4\.[78]\d? V$/);
    expect(cut.measured['current through supply VBUS2'].at_the_end).toMatch(/^(1\.9\d|2(\.0\d?)?) A$/);
    expect(all(cut)).not.toMatch(/stays there/);
  });
});

describe('by frequency', () => {
  it('gives the corner of a filter', async () => {
    await call('add_component', { device: 'R', value: '1k', ref: 'R1' });
    await call('add_component', { device: 'C', value: '100n', ref: 'C1' });
    await call('connect', { pins: ['R1.1'], net: 'IN' });
    await call('connect', { pins: ['R1.2', 'C1.1'], net: 'OUT' });
    await call('connect', { pins: ['C1.2'], net: 'GND' });
    const s = await call<{ simulated: string; measured: Record<string, Record<string, string>> }>('simulate', { frequency: { input: 'IN' }, measure: ['OUT'] });
    expect(s.simulated).toBe('response to a small signal on IN, 10 Hz to 1 MHz; 0 dB means unchanged');
    expect(s.measured.OUT.at_lowest).toBe('-0.0 dB');
    // 1 / (2 pi R C).
    expect(s.measured.OUT.falls_3_dB_above).toBe('1.59 kHz');
    expect(doc.get().sim).toMatchObject({ mode: 'frequency', input: 'IN' });
    expect(describeCall('simulate', { frequency: {} })).toBe('Simulating the circuit by frequency');
  });
});
