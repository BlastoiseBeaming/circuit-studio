// The newer ready-made circuits: every pin against the makers' tables, the sums behind their values, and what they refuse.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { fpToWorld, outlineBBox, polyBBox } from '../core/geom';
import { schematicHeat } from '../core/heat';
import { keepoutAreas } from '../core/keepout';
import { buildNetlist, runErc } from '../core/netlist';
import { newProject } from '../core/project';
import { doc } from '../core/store';
import { findFootprint } from '../library';
import { executeTool, newToolContext, type ToolContext } from './tools';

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
interface Block { components: string[]; nets: Record<string, string>; tell_the_user: string[] }
const place = (block: string, params: Record<string, string> = {}) => call<Block>('place_block', { block, params });
const refused = async (block: string, params: Record<string, string>): Promise<string> => {
  const r = await executeTool('place_block', { block, params }, ctx);
  expect(r.isError).toBe(true);
  expect(doc.get().sheets[0].components).toEqual([]);
  return r.content;
};
const comps = () => doc.get().sheets[0].components.filter((c) => !c.ref.startsWith('#'));
const chip = () => comps().find((c) => c.ref === 'U1')!;
const netOf = (pin: string) => buildNetlist(doc.get()).netlist.pinNet[pin];
/** What else is on the net of a pin. */
const others = (pin: string) => buildNetlist(doc.get()).netlist.nets.find((n) => n.name === netOf(pin))!.pins.map((p) => `${p.ref}.${p.pin}`).filter((p) => p !== pin).sort();
const value = (ref: string) => comps().find((c) => c.ref === ref)!.value;
/** Warnings other than nets that are meant to go on to the rest of the design. */
const problems = () => runErc(doc.get()).filter((v) => v.code !== 'single-pin-net' && !(v.code === 'unconnected-pin' && / \(IO\d+\) /.test(v.message))).map((v) => v.message);

describe('battery charger', () => {
  it('is wired as in the datasheet', async () => {
    const out = await place('battery_charger_tp4056');
    expect(['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((p) => netOf(`U1.${p}`))).toEqual(['GND', 'U1_PROG', 'GND', 'VBUS', 'VBAT', 'U1_STDBY', 'U1_CHRG', 'VBUS', 'GND']);
    const [prog] = others('U1.2');
    expect(value(prog.split('.')[0])).toBe('2.4k'); // 0.5 A, from the datasheet's table
    // Supply, LED, 1 k, status pin: the red one lights while charging.
    for (const [pin, color] of [['7', 'Red'], ['6', 'Green']]) {
      const r = others(`U1.${pin}`)[0].split('.')[0];
      expect(value(r)).toBe('1k');
      const led = others(`${r}.1`)[0];
      expect(value(led.split('.')[0])).toBe(color);
      expect(led.endsWith('.1')).toBe(true); // cathode
      expect(netOf(`${led.split('.')[0]}.2`)).toBe('VBUS');
    }
    expect(problems()).toEqual([]);
    expect(out.nets).toMatchObject({ input_5v: 'VBUS', battery: 'VBAT' });
    expect(out.tell_the_user.join(' ')).toMatch(/about 0\.50 A.*protection circuit.*polarity/);
  });
  it.each([['1', '1.2k'], ['0.9', '1.5k'], ['0.25', '5.1k'], ['0.13', '10k']])('never charges with more than %s A when that is asked for', async (amps, r) => {
    await place('battery_charger_tp4056', { charge_current: amps, connector: 'no' });
    const prog = others('U1.2')[0].split('.')[0];
    expect(value(prog)).toBe(r);
    expect(1200 / (Number(r.slice(0, -1)) * 1000)).toBeLessThanOrEqual(Number(amps) + 1e-9);
    expect(comps().some((c) => c.ref.startsWith('J'))).toBe(false);
  });
  it('refuses what the chip cannot do', async () => {
    for (const a of ['2', '0.05', 'fast']) expect(await refused('battery_charger_tp4056', { charge_current: a })).toMatch(/between 0\.13 and 1 A/);
  });
});

describe('ESP32-S3 module', () => {
  it('has supply, reset, boot, USB and serial on the right pins', async () => {
    const out = await place('esp32_s3');
    expect(['1', '2', '3', '40', '41'].map((p) => netOf(`U1.${p}`))).toEqual(['GND', '+3V3', 'U1_EN', 'GND', 'GND']);
    const partsOn = (pin: string) => others(pin).map((p) => value(p.split('.')[0])).sort();
    expect(partsOn('U1.3')).toEqual(['10k', '1u', 'RESET']);
    expect(partsOn('U1.27')).toEqual(['10k', 'BOOT']);
    // D- is IO19 on pin 13, D+ IO20 on pin 14, each through 22 ohm.
    for (const [pin, net] of [['14', 'USB_D+'], ['13', 'USB_D-']]) {
      const r = others(`U1.${pin}`)[0].split('.')[0];
      expect(value(r)).toBe('22');
      expect(netOf(`${r}.2`)).toBe(net);
    }
    const tx = others('U1.37')[0].split('.')[0], j = comps().find((c) => c.value === 'SERIAL')!.ref;
    expect(value(tx)).toBe('499');
    expect(['1', '2', '3', '4'].map((p) => netOf(`${j}.${p}`))).toEqual(['+3V3', 'U1_TX', 'U1_RX', 'GND']);
    expect(netOf('U1.36')).toBe('U1_RX');
    expect(problems()).toEqual([]);
    // Every other GPIO is free, the strapping pins among them.
    const open = runErc(doc.get()).filter((v) => v.code === 'unconnected-pin');
    expect(open).toHaveLength(31);
    expect(out.tell_the_user.join(' ')).toMatch(/0\.5 A.*antenna.*IO45/);
  });
  it('leaves USB and serial out when asked', async () => {
    await place('esp32_s3', { usb: 'no', serial_header: 'no' });
    expect(comps().some((c) => ['22', '499', 'SERIAL'].includes(c.value))).toBe(false);
  });
  it('brings the copper-free area of its antenna, which ends before the first pads', async () => {
    await place('esp32_s3');
    const fp = findFootprint(doc.get(), chip().footprintId)!;
    const b = polyBBox(fp.keepouts![0]), top = Math.min(...fp.pads.map((p) => p.y - p.h / 2));
    expect(b.x2 - b.x1).toBeCloseTo(18, 1);
    expect(b.y2 - b.y1).toBeGreaterThan(5.5);
    expect(b.y2 - b.y1).toBeLessThan(7);
    expect(b.y2).toBeLessThan(top);
  });
});

describe('motor driver', () => {
  it('is wired as TI shows it', async () => {
    const out = await place('motor_driver_drv8833');
    const u = 'U1';
    const want: Record<string, string> = { 1: 'SLEEP', 2: 'AOUT1', 3: 'AISEN', 4: 'AOUT2', 5: 'BOUT2', 6: 'BISEN', 7: 'BOUT1', 8: 'FAULT', 9: 'BIN1', 10: 'BIN2', 11: 'VCP', 14: 'VINT', 15: 'AIN2', 16: 'AIN1' };
    for (const [pin, name] of Object.entries(want)) expect(netOf(`${u}.${pin}`), pin).toBe(`U1_${name}`);
    expect([netOf('U1.12'), netOf('U1.13'), netOf('U1.17')]).toEqual(['VM', 'GND', 'GND']);
    // The charge pump capacitor goes to the motor supply, that of the inner supply to ground.
    const far = (pin: string) => { const c = others(pin)[0].split('.')[0]; return [value(c), netOf(`${c}.1`) === netOf(pin) ? netOf(`${c}.2`) : netOf(`${c}.1`)]; };
    expect(far('U1.11')).toEqual(['10n 25V', 'VM']);
    expect(far('U1.14')).toEqual(['2.2u 10V', 'GND']);
    for (const pin of ['U1.3', 'U1.6']) expect(far(pin)).toEqual(['0.2', 'GND']); // 200 mV / 0.2 ohm = 1 A
    for (const pin of ['U1.1', 'U1.8']) expect(far(pin)).toEqual(['10k', '+3V3']);
    expect(doc.get().board.rules.netCurrents).toEqual({ VM: 2 });
    expect(out.nets).toMatchObject({ ain1: 'U1_AIN1', bout2: 'U1_BOUT2' });
    expect(problems().filter((m) => !/nothing supplies/.test(m) && !/only inputs/.test(m))).toEqual([]);
  });
  it('sizes the sense resistors for the current, and their package for the heat', async () => {
    const out = await place('motor_driver_drv8833', { current_limit: '1.5', motor_volts: '7.4' });
    const r = others('U1.3')[0].split('.')[0], c = comps().find((k) => k.ref === r)!;
    expect(c.value).toBe('0.13');
    expect(c.footprintId).toBe('R_2512');
    expect(out.tell_the_user.join(' ')).toMatch(/limited to about 1\.54 A/);
  });
  it('refuses voltages and currents beyond the chip', async () => {
    expect(await refused('motor_driver_drv8833', { motor_volts: '12' })).toMatch(/2\.7 to 10\.8 V/);
    expect(await refused('motor_driver_drv8833', { current_limit: '3' })).toMatch(/1\.5 A per motor/);
  });
});

describe('sensor', () => {
  it('is on I2C at the address asked for', async () => {
    await place('sensor_bme280');
    expect(['1', '2', '3', '4', '5', '6', '7', '8'].map((p) => netOf(`U1.${p}`))).toEqual(['GND', '+3V3', 'SDA', 'SCL', 'GND', '+3V3', 'GND', '+3V3']);
    expect(comps().filter((c) => c.value === '4.7k')).toHaveLength(2);
    await place('sensor_bme280', { address: '0x77', pull_ups: 'no' });
    expect(netOf('U2.5')).toBe('+3V3');
    expect(comps().filter((c) => c.value === '4.7k')).toHaveLength(2);
    expect(problems()).toEqual([]);
  });
  it('has pins that run clockwise from the top right, as Bosch numbers them', async () => {
    await place('sensor_bme280');
    const pads = new Map(findFootprint(doc.get(), chip().footprintId)!.pads.map((p) => [p.number, p]));
    for (const n of ['1', '2', '3', '4']) expect(pads.get(n)!.x).toBeGreaterThan(0);
    for (const n of ['5', '6', '7', '8']) expect(pads.get(n)!.x).toBeLessThan(0);
    expect(pads.get('1')!.y).toBeLessThan(pads.get('4')!.y);
    expect(pads.get('8')!.y).toBeLessThan(pads.get('5')!.y);
  });
  it('knows no other address', async () => {
    expect(await refused('sensor_bme280', { address: '0x40' })).toMatch(/0x76 or 0x77/);
  });
});

describe('load switch', () => {
  it('switches the ground side, is off by itself, and has its diode the right way round', async () => {
    await place('mosfet_switch');
    expect([netOf('Q1.1'), netOf('Q1.2'), netOf('Q1.3')]).toEqual(['Q1_G', 'GND', 'Q1_LOAD']);
    expect([netOf('D1.1'), netOf('D1.2')]).toEqual(['+12V', 'Q1_LOAD']);
    expect([netOf('J1.1'), netOf('J1.2')]).toEqual(['+12V', 'Q1_LOAD']);
    const gate = others('Q1.1').map((p) => value(p.split('.')[0])).sort();
    expect(gate).toEqual(['100', '100k']);
    const down = comps().find((c) => c.value === '100k')!.ref;
    expect(netOf(`${down}.2`)).toBe('GND');
    expect(schematicHeat(doc.get())).toEqual([]);
  });
  it('says what leaving the diode out means, and refuses loads it cannot take', async () => {
    const out = await place('mosfet_switch', { diode: 'no', load_current: '0.3' });
    expect(comps().some((c) => c.ref.startsWith('D'))).toBe(false);
    expect(out.tell_the_user.join(' ')).toMatch(/do not connect anything with a coil/);
    doc.load(newProject('t'));
    ctx = newToolContext();
    expect(await refused('mosfet_switch', { load_current: '5' })).toMatch(/up to 2 A/);
    expect(await refused('mosfet_switch', { load_volts: '48' })).toMatch(/up to 24 V/);
  });
});

describe('currents', () => {
  it('are noted by the regulators and weighed at once', async () => {
    const r = await executeTool('place_block', { block: 'ldo_ams1117', params: { load_current: '2' } }, ctx);
    expect(r.content).toMatch(/at most 1 A/);
    await place('ldo_ams1117', { load_current: '0.9' });
    expect(doc.get().board.rules.netCurrents).toEqual({ '+3V3': 0.9 });
    expect((await call<{ warnings: string[] }>('run_checks')).warnings.join()).toMatch(/U1.*too hot/);
    const eased = await call<{ net_currents: unknown; too_hot?: string[] }>('set_net_current', { nets: ['+3V3'], amps: 0.2 });
    expect(eased).toEqual({ net_currents: { '+3V3': 0.2 } });
    expect((await call<{ too_hot: string[] }>('set_net_current', { nets: ['+3V3'], amps: 1 })).too_hot).toHaveLength(1);
    await call('set_net_current', { nets: ['+3V3'], amps: 0 });
    expect(doc.get().board.rules.netCurrents).toEqual({});
    for (const [input, why] of [[{ nets: ['NOPE'], amps: 1 }, /no net "NOPE"/], [{ nets: ['GND'], amps: 1 }, /Ground needs no figure/], [{ nets: [], amps: 1 }, /at least one/], [{ nets: ['+3V3'], amps: 500 }, /between/]] as const) {
      const bad = await executeTool('set_net_current', input, ctx);
      expect(bad.isError).toBe(true);
      expect(bad.content).toMatch(why);
    }
  });
});

describe('a Wi-Fi sensor board', () => {
  it('goes from nothing to a routed board with its antenna over the edge and no copper near it', async () => {
    await place('usb_c_power');
    await place('ldo_ams1117', { in_net: 'VBUS', load_current: '0.15' });
    await place('esp32_s3', { serial_header: 'no' });
    await place('sensor_bme280', { sda_net: 'SDA', scl_net: 'SCL' });
    const u = comps().find((c) => /ESP32/.test(c.value))!.ref;
    await call('connect', { net: 'SDA', pins: [`${u}.12`] });
    await call('connect', { net: 'SCL', pins: [`${u}.17`] });
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 55, height: 45 });
    for (const layer of ['B.Cu', 'F.Cu']) await call('add_copper_pour', { net: 'GND', layer });
    const seat = await call<{ problems?: string[]; rotation: number }>('place_part', { ref: u, edge: 'top' });
    expect(seat.problems).toBeUndefined();
    const out = await call<{ still_unrouted: string[]; did_not_fit?: string[] }>('auto_layout');
    expect(out.did_not_fit).toBeUndefined();
    expect(out.still_unrouted).toEqual([]);
    const p = doc.get();
    expect(analyzeConnectivity(p).ratsnest).toEqual([]);
    expect(runDrc(p).filter((v) => v.severity === 'error').map((v) => v.message)).toEqual([]);
    const c = p.board.components.find((k) => k.ref === u)!, edge = outlineBBox(p.board.outline);
    // The whole antenna is off the board, all the pads are on it.
    const [area] = keepoutAreas(p);
    expect(area.ref).toBe(u);
    expect(polyBBox(area.pts).y2).toBeLessThanOrEqual(edge.y1 + 0.01);
    for (const pad of findFootprint(p, c.footprintId)!.pads) expect(fpToWorld(c, pad.x, pad.y).y).toBeGreaterThan(edge.y1);
    expect(copperItems(p).length).toBeGreaterThan(100);
    // An edge part is a chip all the same: its small capacitor stands at its supply pin.
    const pin = copperItems(p).find((i) => i.label === `${u}.2`)!;
    const near = copperItems(p).filter((i) => i.kind === 'pad' && i.net === '+3V3' && /^C/.test(i.label)).map((i) => Math.hypot(i.x - pin.x, i.y - pin.y)).sort((a, b) => a - b);
    expect(near[0]).toBeLessThan(5);
  }, 240_000);

  it('seats the module by itself, and complains when its antenna is over the board', async () => {
    await place('esp32_s3', { serial_header: 'no', usb: 'no' });
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 50, height: 45 });
    await call('auto_place');
    const p = doc.get(), b = polyBBox(keepoutAreas(p)[0].pts), e = outlineBBox(p.board.outline);
    const off = Math.max(e.x1 - b.x1, b.x2 - e.x2, e.y1 - b.y1, b.y2 - e.y2);
    expect(off).toBeGreaterThan(5);
    const bad = await call<{ problems: string[] }>('place_part', { ref: 'U1', x: 25, y: 28, rotation: 0 });
    expect(bad.problems.join()).toMatch(/its antenna is over the board/);
  }, 60_000);
});
