// From a schematic to a simulation and what it finds, on circuits whose behaviour
// can be worked out by hand, and on the example projects.
import { produce } from 'immer';
import { describe, expect, it } from 'vitest';
import { addComponent, connectPinToNet } from '../core/build';
import { newProject, normalizeProject, serializeProject } from '../core/project';
import { sampleProject } from '../core/sample';
import type { Project, SimSettings } from '../core/types';
import { SUPPLIES } from '../examples/supplies';
import { defaultProbes, type Finding, findingsOf, responseOf, rhythmOf, statsOf } from './findings';
import { readSi, si } from './format';
import { capVolts, coilAmps, faradsOf, henriesOf, ohmsOf, regulatorVolts } from './identify';
import { planSimulation } from './plan';
import { Recorder, runPlan, runResponse, type TimeResult, waveAt } from './run';

type Row = [ref: string, symbol: string, value: string, nets: Record<string, string>, footprint?: string];

/** A schematic from a list of parts and the nets of their pins. */
function circuit(rows: Row[], sim?: SimSettings, currents?: Record<string, number>): Project {
  return produce(newProject('test'), (d) => {
    const sid = d.sheets[0].id;
    rows.forEach(([ref, symbolId, value, nets, footprintId], i) => {
      const c = addComponent(d, sid, { symbolId, value, ref, footprintId, x: (i % 8) * 25.4, y: Math.floor(i / 8) * 25.4 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net, { style: 'label' });
    });
    if (sim) d.sim = sim;
    if (currents) d.board.rules.netCurrents = currents;
  });
}
const plug = (ref: string, a: string, b = 'GND'): Row => [ref, 'Conn_01x02', a, { '1': a, '2': b }];
const R = (ref: string, value: string, a: string, b: string, fp = 'R_0603'): Row => [ref, 'R', value, { '1': a, '2': b }, fp];
const C = (ref: string, value: string, a: string, b = 'GND'): Row => [ref, 'C', value, { '1': a, '2': b }];
/** Pin 1 of a diode is its cathode. */
const D = (ref: string, symbol: string, value: string, anode: string, cathode: string): Row => [ref, symbol, value, { '1': cathode, '2': anode }];

function run(p: Project): { plan: ReturnType<typeof planSimulation>; r: TimeResult; found: Finding[]; late: (name: string, amps?: boolean) => ReturnType<typeof statsOf> } {
  const plan = planSimulation(p);
  expect(plan.problem).toBeUndefined();
  const r = runPlan(plan), end = r.time[r.time.length - 1];
  expect(r.cut).toBeUndefined();
  return { plan, r, found: findingsOf(plan, r), late: (name, amps) => statsOf(r.time, (amps ? r.amps : r.volts)[name], end * 0.8) };
}
const texts = (f: Finding[], level?: Finding['level']): string => f.filter((x) => !level || x.level === level).map((x) => x.text).join('\n');

describe('reading values', () => {
  const part = (value: string, description?: string) => ({ value, part: description ? { description } : undefined }) as never;
  it('reads resistors, capacitors and inductors as people write them', () => {
    expect([ohmsOf(part('10k')), ohmsOf(part('4k7')), ohmsOf(part('330')), ohmsOf(part('0.1')), ohmsOf(part('2R2')), ohmsOf(part('50mR')), ohmsOf(part('0603WAF1002T5E', '10kΩ ±1% 100mW 0603'))]).toEqual([1e4, 4700, 330, 0.1, 2.2, 0.05, 1e4]);
    expect([faradsOf(part('100n')), faradsOf(part('10u 16V')), faradsOf(part('4u7')), faradsOf(part('CL10A106KP8NNNC', '10uF 10V X5R'))]).toEqual([100e-9, 10e-6, 4.7e-6, 10e-6].map((v) => expect.closeTo(v, 12)));
    expect([henriesOf(part('2.2u')), henriesOf(part('4u7')), henriesOf(part('10uH 3A')), henriesOf(part('4R7')), henriesOf(part('SWPA4030S100MT', '10uH 2A'))]).toEqual([2.2e-6, 4.7e-6, 10e-6, 4.7e-6, 10e-6].map((v) => expect.closeTo(v, 12)));
    expect(ohmsOf(part('TPS54202'))).toBeNull();
    expect([capVolts(part('10u 16V')), capVolts(part('100n')), coilAmps(part('10uH 3A'))]).toEqual([16, null, 3]);
  });
  it('reads the voltage of a regulator off its name', () => {
    const names: [string, number | null][] = [['AMS1117-3.3', 3.3], ['AP2112K-3.3TRG1', 3.3], ['L7805', 5], ['78L12', 12], ['XC6206P332MR', 3.3], ['HT7333', 3.3], ['ME6211C33M5G', 3.3], ['AMS1117-5.0', 5], ['MCP1700T-3302E', 3.3], ['LM317', null]];
    for (const [name, v] of names) expect([name, regulatorVolts(name)]).toEqual([name, v]);
  });
  it('writes and reads numbers with units', () => {
    expect([si(0.0123, 'A'), si(3.3, 'V'), si(1.5e6, 'Hz'), si(0, 'V'), si(-0.00072, 'A', 2), si(0.99996, 'A')]).toEqual(['12.3 mA', '3.3 V', '1.5 MHz', '0 V', '-720 µA', '1 A']);
    expect([readSi('500m'), readSi('1.5 ms'), readSi('10k'), readSi('3V3'), readSi('2,5'), readSi('20 kHz'), readSi('abc'), readSi('')]).toEqual([0.5, 0.0015, 1e4, 3.3, 2.5, 2e4, null, null]);
  });
});

describe('what is found in a run', () => {
  it('measures averages and rhythm', () => {
    const t = Float64Array.from({ length: 2001 }, (_, i) => i * 1e-5), square = Float32Array.from(t, (x) => ((x * 1000) % 1 < 0.25 ? 5 : 0));
    const s = statsOf(t, square), k = rhythmOf(t, square)!;
    expect([s.min, s.max]).toEqual([0, 5]);
    expect(s.mean).toBeCloseTo(1.25, 1);
    expect(k.hertz).toBeCloseTo(1000, -1);
    expect(k.duty).toBeCloseTo(0.25, 1);
    expect(rhythmOf(t, Float32Array.from(t, (x) => x))).toBeNull();
    expect(statsOf(t, square, 0.5, 0.6).mean).toBeNaN();
  });
  it('keeps peaks when a long run has to be thinned out', () => {
    const rec = new Recorder(2, 400);
    for (let i = 0; i < 5000; i++) rec.add(i, (c) => (c === 0 ? (i === 3333 ? 99 : i === 1234 ? -99 : i === 77 ? 55 : i === 150 ? -55 : Math.sin(i)) : i));
    const { time, data } = rec.done();
    expect(time.length).toBeLessThan(450);
    expect(time.length).toBeGreaterThan(90);
    expect(Math.max(...data[0])).toBe(99);
    expect(Math.min(...data[0])).toBe(-99);
    // Also those that were already kept one by one when room ran out.
    expect([...data[0]]).toEqual(expect.arrayContaining([55, -55]));
    expect([...time]).toEqual([...time].sort((a, b) => a - b));
    // The peak is still where it was, to within the stretch it was summed up with.
    expect(Math.abs(time[data[0].indexOf(99)] - 3333)).toBeLessThan(5000 / 90);
  });
  it('gives pulses edges and the right share of the time', () => {
    const w = { kind: 'pulse', low: 0, high: 3, period: 1e-3, duty: 0.25 } as const;
    expect([waveAt(w, 1e-4), waveAt(w, 5e-4), waveAt(w, 1.1e-3), waveAt(w, -0.9e-3)]).toEqual([3, 0, 3, 3]);
    expect(waveAt({ kind: 'sine', offset: 1, amplitude: 2, hertz: 50 }, 0.005)).toBeCloseTo(3, 9);
  });
});

describe('circuits worked out by hand', () => {
  it('555: frequency, duty and LED current of the demo', () => {
    const { plan, r, found, late } = run(sampleProject());
    expect(plan.supplies.map((s) => [s.net, s.volts, s.assumed])).toEqual([['+5V', 5, false]]);
    expect(plan.duration).toBe(5);
    const k = rhythmOf(r.time, r.volts.OUT, 1)!;
    // 1.44 / ((R1 + 2 R2) C) with 10 k, 47 k and 10 uF.
    expect(k.hertz / (1.4427 / (104e3 * 10e-6))).toBeGreaterThan(0.97);
    expect(k.hertz / (1.4427 / (104e3 * 10e-6))).toBeLessThan(1.03);
    expect(k.duty).toBeCloseTo(57 / 104, 1);
    expect(texts(found)).toMatch(/OUT swings between .* at 1\.3\d Hz/);
    expect(texts(found)).toMatch(/D1 \(Red\) lights with 5\.\d+ mA while it is on/);
    expect(late('CTRL').mean).toBeCloseTo(10 / 3, 2);
    expect(defaultProbes(plan).slice(0, 2)).toEqual(['OUT', 'TIMING']);
  });

  it('RC filter: its corner by frequency, its time constant over time', () => {
    const p = circuit([plug('J1', 'IN'), R('R1', '1k', 'IN', 'OUT'), C('C1', '100n', 'OUT')], { mode: 'frequency', input: 'IN' });
    const plan = planSimulation(p);
    expect(plan.problem).toBeUndefined();
    const f = runResponse(plan, 'IN', 10, 1e6), corner = 1 / (2 * Math.PI * 1e3 * 100e-9);
    const at = (hz: number): number => f.db.OUT[[...f.hertz].findIndex((x) => x >= hz)];
    expect(at(10)).toBeCloseTo(0, 1);
    expect(at(corner)).toBeCloseTo(-3.01, 0);
    expect(Math.abs(at(corner * 100) + 40)).toBeLessThan(1.2);
    expect(f.phase.OUT[f.phase.OUT.length - 1]).toBeCloseTo(-90, 0);
    const fig = responseOf(f, 'OUT')!;
    expect(fig.above! / corner).toBeCloseTo(1, 2);
    expect([fig.below, Math.round(fig.most) + 0, Math.round(fig.high)]).toEqual([undefined, 0, -56]);
    // Without a signal there is nothing to see over time, and it says so.
    expect(planSimulation(circuit([plug('J1', 'IN'), R('R1', '1k', 'IN', 'OUT'), C('C1', '100n', 'OUT')])).problem).toMatch(/Nothing feeds/);
    const { r } = run(circuit([plug('J1', 'IN'), R('R1', '1k', 'IN', 'OUT'), C('C1', '100n', 'OUT')], { signals: { IN: { kind: 'pulse', low: 0, high: 1, period: 2e-3, duty: 0.5 } } }));
    const i = r.time.findIndex((t) => t >= 1e-4);
    // One time constant after the edge (which takes a microsecond itself).
    expect(r.volts.OUT[i]).toBeCloseTo(1 - Math.exp(-1), 1);
  });

  it('three filters in a row turn the phase by three quarters, without a jump in the curve', () => {
    const p = circuit([plug('J1', 'IN'), R('R1', '1k', 'IN', 'A'), C('C1', '100n', 'A'), R('R2', '10k', 'A', 'B'), C('C2', '10n', 'B'), R('R3', '100k', 'B', 'OUT'), C('C3', '1n', 'OUT')], { mode: 'frequency', input: 'IN' });
    const f = runResponse(planSimulation(p), 'IN', 10, 1e7), phase = f.phase.OUT;
    expect(phase[0]).toBeGreaterThan(-5);
    expect(phase[phase.length - 1]).toBeLessThan(-262);
    expect(phase[phase.length - 1]).toBeGreaterThan(-270);
    for (let i = 1; i < phase.length; i++) expect(Math.abs(phase[i] - phase[i - 1])).toBeLessThan(15);
    // Each stage hardly loads the one before, so it falls by 60 dB for every tenfold step far above the corners.
    expect(f.db.OUT[f.db.OUT.length - 1] - f.db.OUT[f.db.OUT.length - 41]).toBeCloseTo(-60, 0);
  });

  it('op-amp: amplifies by its resistors, and says so', () => {
    const { plan, found, late } = run(circuit([
      plug('J1', '+12V'), plug('J2', 'IN'),
      ['U1', 'LM358', 'LM358', { '3': 'IN', '2': 'FB', '1': 'OUT', '8': '+12V', '4': 'GND' }],
      R('R1', '1k', 'FB', 'GND'), R('R2', '10k', 'OUT', 'FB'), R('R3', '10k', 'OUT', 'GND'),
    ]));
    expect(plan.signals).toMatchObject([{ net: 'IN', assumed: true, wave: { kind: 'sine', offset: 0.5, amplitude: 0.1 } }]);
    const out = late('OUT');
    expect(out.mean).toBeCloseTo(5.5, 1);
    expect((out.max - out.min) / 0.2).toBeCloseTo(11, 0);
    expect(texts(found)).toMatch(/OUT is 1[01](\.\d+)? times the signal on IN/);
    // The other half of the package is not used and does not get in the way.
    expect(plan.parts.filter((p) => p.kind === 'opamp')).toHaveLength(1);
  });

  it('transistor switch: an LED on a signal', () => {
    const { plan, r, found } = run(circuit([
      plug('J1', '+5V'), plug('J2', 'CTRL'),
      R('R1', '10k', 'CTRL', 'BASE'), ['Q1', 'Q_NPN_BEC', 'MMBT3904', { '1': 'BASE', '2': 'GND', '3': 'COL' }],
      R('R2', '330', '+5V', 'LED_A'), D('D1', 'LED', 'Red', 'LED_A', 'COL'),
    ]));
    expect(plan.signals).toMatchObject([{ net: 'CTRL', wave: { kind: 'pulse', high: 3.3 }, why: 'the base of Q1' }]);
    const on = r.time.findIndex((t) => t > 2.2e-3), off = r.time.findIndex((t) => t > 2.8e-3);
    expect(r.volts.COL[on]).toBeLessThan(0.3);
    expect(r.amps.D1[on]).toBeCloseTo((5 - 2.0 - 0.1) / 330, 3);
    expect(r.amps.D1[off]).toBeLessThan(1e-5);
    expect(texts(found)).toMatch(/D1 \(Red\) lights with 8\.\d+ mA while it is on/);
    expect(texts(found, 'bad')).toBe('');
  });

  it('MOSFET switch: a load on a connector is taken to be there', () => {
    const { plan, r } = run(circuit([
      plug('J1', '+12V'), plug('J2', '+12V', 'DRAIN'),
      ['Q1', 'Q_NMOS_GSD', 'AO3400A', { '1': 'GATE', '2': 'GND', '3': 'DRAIN' }], R('R1', '100', 'ON', 'GATE'), R('R2', '100k', 'GATE', 'GND'),
    ], undefined, { DRAIN: 2 }));
    expect(plan.signals.map((s) => s.net)).toEqual(['ON']);
    expect(plan.parts.find((p) => p.ref === 'load on J2')).toMatchObject({ kind: 'resistor', ohms: 6 });
    const on = r.time.findIndex((t) => t > 2.25e-3);
    // 2 A through its resistance: 24 milliohms at 4.5 V on the gate, half as much again at the 3.3 V it gets here.
    expect(r.volts.DRAIN[on]).toBeCloseTo(2 * 0.024 * ((4.5 - 1.05) / (3.3 - 1.05)), 2);
    expect(r.amps.Q1[on]).toBeCloseTo(2, 1);
  });

  it('Zener diode holds its voltage; a diode drops its own', () => {
    const { late } = run(circuit([plug('J1', '+12V'), R('R1', '1k', '+12V', 'Z'), D('D1', 'D_Zener', '5V1', 'GND', 'Z'), D('D2', 'D_Schottky', 'SS14', '+12V', 'A'), R('R2', '120', 'A', 'GND', 'R_1206')]));
    expect(late('Z').mean).toBeGreaterThan(5);
    expect(late('Z').mean).toBeLessThan(5.3);
    expect(12 - late('A').mean).toBeGreaterThan(0.25);
    expect(12 - late('A').mean).toBeLessThan(0.45);
  });

  it('a button does what it is told, when it is told', () => {
    const { r } = run(circuit([plug('J1', '+5V'), ['SW1', 'SW_Push', 'GO', { '1': '+5V', '2': 'N' }], R('R1', '10k', 'N', 'GND')], { buttons: { SW1: { at: 2e-3, for: 1e-3 } }, duration: 5e-3 }));
    const at = (t: number): number => r.volts.N[r.time.findIndex((x) => x >= t)];
    expect([at(1.9e-3), at(2.5e-3), at(3.5e-3)].map((v) => Math.round(v))).toEqual([0, 5, 0]);
    expect([...r.time]).toEqual(expect.arrayContaining([2e-3, 3e-3]));
  });
});

describe('what it complains about', () => {
  const supply = plug('J1', '+5V');
  it('an LED with too small a resistor', () => {
    const { found } = run(circuit([supply, R('R1', '47', '+5V', 'A'), D('D1', 'LED', 'Red', 'A', 'GND')]));
    expect(texts(found, 'bad')).toMatch(/D1 \(Red\) gets 5\d(\.\d)? mA\. Most small LEDs stand 20 mA/);
  });
  it('a resistor that gets too hot', () => {
    const { found } = run(circuit([supply, R('R1', '10', '+5V', 'GND')]));
    expect(texts(found, 'bad')).toMatch(/R1 \(10\) turns 2\.5 W into heat; size 0603 takes 100 mW/);
    expect(texts(run(circuit([supply, R('R1', '1k', '+5V', 'GND')])).found, 'bad')).toBe('');
  });
  it('a capacitor on more than it is made for', () => {
    const { found } = run(circuit([plug('J1', '+12V'), C('C1', '10u 6.3V', '+12V')]));
    expect(texts(found, 'bad')).toMatch(/C1 \(10u 6\.3V\) gets 12 V but is made for 6\.3 V/);
    expect(texts(run(circuit([plug('J1', '+12V'), C('C1', '10u 25V', '+12V')])).found, 'bad')).toBe('');
  });
  it('a regulator that gets too little', () => {
    const rows = (vin: string): Row[] => [plug('J1', vin), ['U1', 'Regulator_SOT223', 'AMS1117-3.3', { '3': vin, '2': '+3V3', '1': 'GND' }], C('C1', '10u', vin), C('C2', '22u', '+3V3'), R('R1', '33', '+3V3', 'GND', 'R_2512')];
    const low = run(circuit(rows('VBAT')));
    expect(low.plan.supplies).toMatchObject([{ net: 'VBAT', volts: 3.7, assumed: true }]);
    expect(texts(low.found)).toMatch(/\+3V3 ends up at 2\.\d+ V, meant for 3\.3 V\. U1 has only 3\.\d+ V at its input, which is too little for it/);
    const fine = run(circuit(rows('+5V')));
    expect(fine.late('+3V3').mean).toBeCloseTo(3.3, 1.5);
    expect(texts(fine.found, 'good')).toMatch(/\+3V3 reaches 3\.3\d? V/);
    // 1.7 V at 100 mA is no problem for it; at ten times that it is.
    expect(texts(fine.found)).not.toMatch(/into heat/);
    expect(texts(run(circuit(rows('+12V').map((r) => (r[0] === 'R1' ? R('R1', '4.7', '+3V3', 'GND', 'R_2512') : r)))).found)).toMatch(/U1 \(AMS1117-3\.3\) turns \d(\.\d)? W into heat; a SOT-223 gets rid of about 1 W/);
  });
  it('a transistor on more voltage than it stands, without a diode across the coil', () => {
    const rows = (diode: boolean): Row[] => [
      plug('J1', '+12V'), plug('J2', 'ON'), R('R1', '100', 'ON', 'G'), ['Q1', 'Q_NMOS_GSD', 'AO3400A', { '1': 'G', '2': 'GND', '3': 'DR' }],
      ['L1', 'L', '10m', { '1': '+12V', '2': 'DR' }], ...(diode ? [D('D1', 'D_Schottky', 'SS14', 'DR', '+12V')] : []),
    ];
    expect(texts(run(circuit(rows(false))).found, 'bad')).toMatch(/Q1 \(AO3400A\) gets \d+(\.\d+)? k?V but stands only 30 V\. A diode across the load/);
    expect(texts(run(circuit(rows(true))).found, 'bad')).toBe('');
  });
  it('says why nothing can be simulated', () => {
    expect(planSimulation(newProject('empty')).problem).toMatch(/nothing on the schematic/);
    expect(planSimulation(circuit([R('R1', '1k', 'A', 'B')])).problem).toMatch(/no ground/);
    expect(planSimulation(circuit([R('R1', '1k', 'A', 'GND')])).problem).toMatch(/Nothing feeds/);
  });
});

describe('what the person sets', () => {
  const rows: Row[] = [plug('J1', '+5V'), ['U1', 'Regulator_SOT23-5', 'AP2112K-3.3', { '1': '+5V', '2': 'GND', '3': '+5V', '5': '+3V3' }], C('C1', '1u', '+5V'), C('C2', '1u', '+3V3'), plug('J2', '+3V3')];
  it('is used in place of what was worked out, and only that is kept', () => {
    const auto = planSimulation(circuit(rows));
    expect(auto.loads).toMatchObject([{ net: '+3V3', amps: 0.1, assumed: true }]);
    expect(auto.autoDuration).toBe(true);
    const own = planSimulation(circuit(rows, { supplies: { '+5V': { volts: 4 } }, loads: { '+3V3': { amps: 0.3, stepAt: 1e-3, stepTo: 0.5 } }, duration: 4e-3 }));
    expect(own.supplies).toMatchObject([{ net: '+5V', volts: 4, assumed: false }]);
    expect(own.loads).toMatchObject([{ net: '+3V3', amps: 0.3, stepAt: 1e-3, stepTo: 0.5, assumed: false }]);
    expect([own.duration, own.autoDuration]).toEqual([4e-3, false]);
    // The current stated for a net on the board counts too.
    expect(planSimulation(circuit(rows, undefined, { '+3V3': 0.25 })).loads).toMatchObject([{ amps: 0.25, assumed: false }]);
    const kept = normalizeProject(JSON.parse(serializeProject(circuit(rows, { duration: 4e-3 }))));
    expect(kept.sim).toEqual({ duration: 4e-3 });
    expect('sim' in normalizeProject(JSON.parse(serializeProject(circuit(rows))))).toBe(false);
  });
  it('a load that jumps shows in the result', () => {
    const { r, found } = run(circuit(rows, { loads: { '+3V3': { amps: 0.05, stepAt: 2e-3, stepTo: 0.5 } }, duration: 4e-3 }));
    const i = r.amps['load +3V3'];
    expect(i[r.time.findIndex((t) => t > 1.9e-3)]).toBeCloseTo(0.05, 3);
    expect(i[i.length - 1]).toBeCloseTo(0.5, 2);
    expect(texts(found)).toMatch(/When the load on \+3V3 changes, \+3V3 (stays up|dips)/);
  });
  it('a supply that is unplugged takes its rails down', () => {
    const { found, late } = run(circuit(rows, { supplies: { '+5V': { offAt: 2e-3 } }, duration: 6e-3 }));
    expect(late('+3V3').mean).toBeLessThan(0.5);
    expect(texts(found, 'bad')).toMatch(/When \+5V is unplugged, \+3V3 goes down to .* and stays there/);
  });
  it('can begin with the circuit settled', () => {
    const { r } = run(circuit(rows, { start: 'settled' }));
    expect(r.volts['+3V3'][0]).toBeCloseTo(3.3, 2);
    const off = run(circuit(rows));
    expect(off.r.volts['+3V3'][0]).toBe(0);
  });
});

describe('the example supplies', () => {
  const wanted: Record<string, [net: string, volts: number]> = { 'step-down': ['+3V3', 3.25], 'step-up': ['+5V', 5.1], 'step-down with a diode': ['+5V', 5], 'step-up/down': ['+3V3', 3.3] };
  for (const [name, make] of Object.entries(SUPPLIES)) {
    it(`${name}: starts by itself and reaches its voltage`, () => {
      const { plan, r, found, late } = run(make());
      const [net, volts] = wanted[name];
      expect(plan.parts.filter((p) => p.kind === 'converter')).toHaveLength(1);
      expect(plan.loads).toMatchObject([{ net, amps: 0.5, assumed: true }]);
      expect(late(net).mean / volts).toBeGreaterThan(0.985);
      expect(late(net).mean / volts).toBeLessThan(1.015);
      expect(late(net).max - late(net).min).toBeLessThan(0.03);
      // Nothing above its voltage on the way up.
      expect(statsOf(r.time, r.volts[net]).max).toBeLessThan(volts * 1.04);
      expect(texts(found, 'bad')).toBe('');
      expect(texts(found, 'good')).toContain(`${net} reaches`);
      expect(r.overloaded).toEqual([]);
    });
  }
  it('step-down: ripple of the coil current as the formula says, and an overload is named', () => {
    const p = SUPPLIES['step-down']();
    const { r } = run(p), end = r.time[r.time.length - 1], i = statsOf(r.time, r.amps.L1, end * 0.98);
    // V (1 - D) / (L f): 3.3 V from 5 V, 2.2 uH, 1.5 MHz.
    expect((i.max - i.min) / ((3.31 * (1 - 3.31 / 4.98)) / (2.2e-6 * 1.5e6))).toBeGreaterThan(0.9);
    expect((i.max - i.min) / ((3.31 * (1 - 3.31 / 4.98)) / (2.2e-6 * 1.5e6))).toBeLessThan(1.1);
    const hard = run(produce(p, (d) => { d.sim = { loads: { '+3V3': { amps: 5 } } }; }));
    expect(hard.r.overloaded).toEqual(['U1']);
    expect(texts(hard.found, 'bad')).toMatch(/U1 runs into its current limit/);
  });
});
