// Drives the assistant's tools the way the model would, with no network, and
// checks the circuit that comes out.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import { buildNetlist, runErc } from '../core/netlist';
import { findByRef } from '../core/build';
import { findSymbol } from '../library';
import { arrangeLoose } from './draw';
import { executeTool, newToolContext, TOOLS, validateInput, type ToolContext } from './tools';
import { BLOCKS, nearestStandard, tps2121Design, tps54202Design } from './blocks';

// Blocks built around real parts fetch them from the supplier; in tests the
// saved responses stand in for the network.
beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    const body = readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8');
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterAll(() => vi.unstubAllGlobals());

let ctx: ToolContext;

async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}

function netPins(name: string): string[] {
  const net = buildNetlist(doc.get()).netlist.nets.find((n) => n.name === name);
  return net ? net.pins.map((p) => `${p.ref}.${p.pin}`).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : [];
}

/** Reference of the single component with this value. */
function refOf(value: string): string {
  const hits = doc.get().sheets.flatMap((s) => s.components).filter((c) => c.value === value);
  expect(hits.length, `components with value ${value}`).toBe(1);
  return hits[0].ref;
}

beforeEach(() => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
});

describe('tool definitions', () => {
  it('are well formed and stream their inputs eagerly', () => {
    const names = new Set<string>();
    for (const t of TOOLS) {
      expect(names.has(t.name)).toBe(false);
      names.add(t.name);
      expect(t.description && t.description.length).toBeGreaterThan(30);
      expect(t.input_schema.type).toBe('object');
      expect(t.eager_input_streaming).toBe(true);
    }
  });
  it('validates inputs, since the server no longer does', () => {
    const connect = TOOLS.find((t) => t.name === 'connect')!.input_schema;
    expect(validateInput(connect, { net: 'GND', pins: ['R1.1'] })).toBeNull();
    expect(validateInput(connect, { net: 'GND' })).toMatch(/missing/);
    expect(validateInput(connect, { net: 'GND', pins: 'R1.1' })).toMatch(/array/);
    expect(validateInput(connect, { net: 'GND', pins: [1] })).toMatch(/string/);
    expect(validateInput(connect, { net: 'GND', pins: [], extra: 1 })).toMatch(/unknown/);
  });
  it('reports bad calls as errors instead of throwing', async () => {
    expect((await executeTool('nope', {}, ctx)).isError).toBe(true);
    expect((await executeTool('connect', { net: 'X', pins: ['R9.1'] }, ctx)).content).toMatch(/no component R9/);
    expect((await executeTool('add_component', { device: 'not-a-part' }, ctx)).isError).toBe(true);
    expect((await executeTool('get_pins', {}, ctx)).isError).toBe(true);
  });
});

describe('building by hand', () => {
  it('adds parts, connects them by net name and reads the result back', async () => {
    const r = await call<{ ref: string; pins: { number: string }[] }>('add_component', { device: 'R', value: '330' });
    const led = await call<{ ref: string }>('add_component', { device: 'LED', value: 'Green' });
    expect(r.ref).toBe('R1');
    expect(led.ref).toBe('D1');
    expect(r.pins.map((p) => p.number)).toEqual(['1', '2']);
    await call('connect', { net: '+5V', pins: ['R1.1'] });
    await call('connect', { net: 'LED_A', pins: ['R1.2', 'D1.2'] });
    await call('connect', { net: 'GND', pins: ['D1.1'] });
    expect(netPins('LED_A')).toEqual(['D1.2', 'R1.2']);
    expect(netPins('+5V')).toEqual(['R1.1']);
    expect(ctx.changed).toBe(true);

    const design = await call<{ components: { ref: string }[]; nets: { name: string }[] }>('get_design');
    expect(design.components.map((c) => c.ref).sort()).toEqual(['D1', 'R1']);
    expect(design.nets.map((n) => n.name).sort()).toEqual(['+5V', 'GND', 'LED_A']);

    // Connecting again is harmless; moving a pin needs an explicit disconnect.
    const again = await call<{ skipped?: string[] }>('connect', { net: 'LED_A', pins: ['R1.2'] });
    expect(again.skipped?.length).toBe(1);
    const moved = await executeTool('connect', { net: 'OTHER', pins: ['R1.2'] }, ctx);
    expect(moved.isError).toBe(true);
    expect(moved.content).toMatch(/already connected to net LED_A/);
    await call('disconnect', { pins: ['R1.2'] });
    expect(netPins('LED_A')).toEqual(['D1.2']);
    await call('connect', { net: 'OTHER', pins: ['R1.2'] });
    expect(netPins('OTHER')).toEqual(['R1.2']);

    // Removing a part takes its stubs, labels and power symbols with it.
    await call('remove_component', { ref: 'R1' });
    const sheet = doc.get().sheets[0];
    expect(findByRef(doc.get(), 'R1')).toBeUndefined();
    expect(sheet.labels.map((l) => l.name).sort()).toEqual(['LED_A']);
    expect(sheet.components.filter((c) => findSymbol(doc.get(), c.symbolId)?.power).map((c) => c.value)).toEqual(['GND']);
  });

  it('gives the pin list when a pin number is wrong', async () => {
    await call('add_component', { device: 'NE555' });
    const out = await executeTool('connect', { net: 'X', pins: ['U1.OUT'] }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/3=OUT/);
  });

  it('folds a whole turn into one undo step', async () => {
    await call('add_component', { device: 'R' });
    await call('add_component', { device: 'C' });
    await call('connect', { net: 'A', pins: ['R1.1', 'C1.1'] });
    doc.commit();
    expect(doc.get().sheets[0].components.length).toBe(2);
    doc.undo();
    expect(doc.get().sheets[0].components.length).toBe(0);
    expect(doc.canUndo()).toBe(false);
  });
});

describe('ready-made blocks', () => {
  it('places every block with defaults and passes the rule check with no errors', async () => {
    for (const b of BLOCKS) {
      doc.load(newProject('t'));
      ctx = newToolContext();
      ctx.sheetId = doc.get().sheets[0].id;
      const out = await call<{ components: string[] }>('place_block', { block: b.id });
      expect(out.components.length, b.id).toBeGreaterThan(1);
      const errors = runErc(doc.get()).filter((v) => v.severity === 'error');
      expect(errors.map((e) => e.message), b.id).toEqual([]);
      expect(buildNetlist(doc.get()).nameConflicts, b.id).toEqual([]);
    }
  });

  it('wires the RP2040 minimal system exactly as the reference design', async () => {
    await call('place_block', { block: 'rp2040_minimal' });
    const p = doc.get();
    const u = refOf('RP2040');
    const flash = refOf('W25Q16JVSSIQ');
    const xtal = refOf('12MHz');
    const pick = (net: string, ref: string) => netPins(net).filter((x) => x.startsWith(`${ref}.`));

    // Supplies on the microcontroller.
    expect(pick('+3V3', u)).toEqual(['1', '10', '22', '33', '42', '43', '44', '48', '49'].map((n) => `${u}.${n}`));
    expect(pick('+1V1', u)).toEqual(['23', '45', '50'].map((n) => `${u}.${n}`));
    expect(pick('GND', u)).toEqual([`${u}.19`, `${u}.57`]);
    // Cross-check the pin NAMES behind those numbers against the symbol.
    const sym = findSymbol(p, 'RP2040')!;
    const name = (n: string) => sym.pins.find((x) => x.number === n)!.name;
    for (const n of ['1', '10', '22', '33', '42', '49']) expect(name(n)).toBe('IOVDD');
    expect([name('23'), name('50'), name('45'), name('44'), name('48'), name('43'), name('19'), name('57')])
      .toEqual(['DVDD', 'DVDD', 'VREG_VOUT', 'VREG_VIN', 'USB_VDD', 'ADC_AVDD', 'TESTEN', 'GND']);

    // Flash: each QSPI line joins the same-named pins on both chips.
    const fsym = findSymbol(p, 'W25Q_Flash')!;
    const fname = (n: string) => fsym.pins.find((x) => x.number === n)!.name;
    const qspi: [string, string, string][] = [
      ['QSPI_SS', '56', '1'], ['QSPI_SCLK', '52', '6'], ['QSPI_SD0', '53', '5'], ['QSPI_SD1', '55', '2'], ['QSPI_SD2', '54', '3'], ['QSPI_SD3', '51', '7'],
    ];
    for (const [net, up, fp] of qspi) {
      expect(name(up)).toBe(net);
      expect(netPins(net)).toContain(`${u}.${up}`);
      expect(netPins(net)).toContain(`${flash}.${fp}`);
    }
    expect([fname('1'), fname('6'), fname('5'), fname('2'), fname('3'), fname('7'), fname('8'), fname('4')])
      .toEqual(['~{CS}', 'CLK', 'DI(IO0)', 'DO(IO1)', 'IO2', 'IO3', 'VCC', 'GND']);
    expect(netPins('QSPI_SCLK').length).toBe(2);
    expect(netPins('QSPI_SS').length).toBe(4); // chip, flash, pull-up, BOOTSEL resistor

    // Crystal: XIN straight to the crystal, XOUT through 1k.
    expect(name('20')).toBe('XIN');
    expect(name('21')).toBe('XOUT');
    expect(netPins('XIN').filter((x) => x.startsWith(u) || x.startsWith(xtal))).toEqual([`${u}.20`, `${xtal}.1`]);
    expect(netPins('XIN').length).toBe(3); // + load capacitor
    expect(netPins('XOUT').length).toBe(2); // chip + series resistor
    expect(netPins('XTAL_R')).toContain(`${xtal}.3`);
    expect(netPins('XTAL_R').length).toBe(3); // crystal, series resistor, load capacitor
    expect(netPins('GND')).toContain(`${xtal}.2`);
    expect(netPins('GND')).toContain(`${xtal}.4`);

    // USB, reset, debug.
    expect(name('47')).toBe('USB_DP');
    expect(name('46')).toBe('USB_DM');
    expect(netPins('USB_DP').length).toBe(2);
    expect(netPins('USB_DM').length).toBe(2);
    expect(netPins('USB_D+').length).toBe(1);
    expect(name('26')).toBe('RUN');
    expect(netPins('RUN').length).toBe(2);
    expect(netPins('SWCLK')).toContain(`${u}.24`);
    expect(netPins('SWDIO')).toContain(`${u}.25`);

    // One decoupling capacitor per supply pin: 9 on 3V3 (+1 for the flash), 3 on 1V1.
    const caps = (net: string) => netPins(net).filter((x) => x.startsWith('C')).length;
    expect(caps('+3V3')).toBe(10);
    expect(caps('+1V1')).toBe(3);

    // Every GPIO is still free, and nothing else on the chip is left floating.
    // An unconnected pin sits alone on a generated net.
    const { nets } = buildNetlist(p).netlist;
    const open = nets.filter((n) => !n.named && n.pins.length === 1 && n.pins[0].ref === u).map((n) => n.pins[0].pinName);
    expect(open.length).toBe(30);
    expect(open.every((n) => n.startsWith('GPIO'))).toBe(true);
  });

  it('builds the regulators with the right pins', async () => {
    await call('place_block', { block: 'ldo_ams1117', params: { vout: '3.3', in_net: 'VBUS' } });
    const u = refOf('AMS1117-3.3');
    expect(netPins('VBUS').filter((x) => x.startsWith(u))).toEqual([`${u}.3`]);
    expect(netPins('+3V3').filter((x) => x.startsWith(u))).toEqual([`${u}.2`]);
    expect(netPins('GND').filter((x) => x.startsWith(u))).toEqual([`${u}.1`]);
    await call('place_block', { block: 'ldo_sot23_5', params: { out_net: 'VDD' } });
    const v = refOf('AP2112K-3.3');
    expect(netPins('+5V').filter((x) => x.startsWith(v))).toEqual([`${v}.1`, `${v}.3`]);
    expect(netPins('VDD').filter((x) => x.startsWith(v))).toEqual([`${v}.5`]);
    const bad = await executeTool('place_block', { block: 'ldo_ams1117', params: { volts: '5' } }, ctx);
    expect(bad.content).toMatch(/no parameter volts/);
  });

  it('keeps blocks from landing on top of each other', async () => {
    await call('place_block', { block: 'ldo_ams1117' });
    await call('place_block', { block: 'led_indicator' });
    await call('add_component', { device: 'R' });
    const comps = doc.get().sheets[0].components;
    const seen = new Set<string>();
    for (const c of comps) {
      const k = `${c.x},${c.y}`;
      expect(seen.has(k), `two parts at ${k}`).toBe(false);
      seen.add(k);
    }
    // The LED block must not have been shorted into the regulator by a stray stub.
    expect(buildNetlist(doc.get()).nameConflicts).toEqual([]);
  });
});

describe('blocks built around real supplier parts', () => {
  it('sizes the TPS54202 design like the datasheet example', () => {
    // Datasheet typical application: 8-28 V in, 5 V 2 A out uses 15 uH and 100k / 13.3k.
    const d = tps54202Design(28, 5, 2);
    expect(d.inductorUh).toBe(15);
    expect(d.rTop).toBe(100000);
    expect(Math.abs(d.voutActual - 5) / 5).toBeLessThan(0.02);
    expect(d.peak).toBeGreaterThan(2);
    expect(d.peak).toBeLessThan(2.5);
    const v33 = tps54202Design(12, 3.3, 1);
    expect(v33.rBottom).toBe(22100);
    expect(v33.voutActual).toBeCloseTo(3.293, 2);
  });

  it('wires the buck converter per the reference circuit', async () => {
    const out = await call<{ components: string[]; nets: Record<string, string>; tell_the_user: string[] }>('place_block', { block: 'buck_tps54202', params: { vin_max: '12', vout: '5', iout: '1.5' } });
    const u = refOf('TPS54202DDCR');
    const l = doc.get().sheets[0].components.find((c) => c.symbolId === 'L')!;
    expect(l.value).toBe('15u');
    // 15 uH at 3 A and more: the 4 x 4 and 5 x 5 mm sizes do not take that.
    expect(l.footprintId).toBe('L_Power_6.0x6.0');
    expect(out.nets).toMatchObject({ input: 'VIN', output: '+5V', ground: 'GND' });
    const on = (net: string) => netPins(net);
    expect(on('VIN')).toContain(`${u}.3`);
    expect(on('GND')).toContain(`${u}.1`);
    // Switch node: SW pin, boot capacitor, inductor. Nothing else.
    const sw = on(`${u}_SW`);
    expect(sw).toContain(`${u}.2`);
    expect(sw).toContain(`${l.ref}.1`);
    expect(sw).toHaveLength(3);
    expect(on(`${u}_BOOT`)).toHaveLength(2);
    expect(on(`${u}_BOOT`)).toContain(`${u}.6`);
    // Feedback node: FB pin, both divider resistors, feed-forward capacitor.
    const fb = on(`${u}_FB`);
    expect(fb).toContain(`${u}.4`);
    expect(fb).toHaveLength(4);
    expect(on('+5V')).toContain(`${l.ref}.2`);
    // The divider really sets about 5 V.
    const res = doc.get().sheets[0].components.filter((c) => c.symbolId === 'R').map((c) => c.value).sort();
    expect(res).toEqual(['100k', '13.7k']);
    // EN is flagged as intentionally open, so there is nothing to complain about.
    expect(runErc(doc.get())).toEqual([]);
    expect(out.tell_the_user.join(' ')).toMatch(/15 uH\) needs a shielded power inductor rated for at least 3 A.*6\.0 x 6\.0 mm/);
    // The regulator carries its real supplier part and footprint.
    const comp = findByRef(doc.get(), u)!.comp;
    expect(comp.part?.sku).toBe('C191884');
    expect(comp.footprintId).toMatch(/^easyeda:SOT-23-6/);
  });

  it('refuses buck requests the part cannot meet, leaving nothing behind', async () => {
    for (const [params, why] of [
      [{ vin_max: '40' }, /at most 28 V/],
      [{ iout: '3' }, /at most 2 A/],
      [{ vin_max: '5', vout: '5' }, /at least 6\.5 V/],
      [{ vout: 'abc' }, /positive numbers/],
    ] as const) {
      const r = await executeTool('place_block', { block: 'buck_tps54202', params }, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(why);
    }
    expect(doc.get().sheets[0].components).toHaveLength(0);
    expect(doc.get().sheets[0].wires).toHaveLength(0);
  });

  it('wires the USB-C connector as a 5 V device', async () => {
    await call('place_block', { block: 'usb_c_power' });
    const j = refOf('TYPE-C-31-M-12');
    const on = (net: string) => netPins(net).filter((x) => x.startsWith(`${j}.`));
    expect(on('VBUS')).toEqual([`${j}.A4B9`, `${j}.B4A9`]);
    expect(on('USB_D+')).toEqual([`${j}.A6`, `${j}.B6`]);
    expect(on('USB_D-')).toEqual([`${j}.A7`, `${j}.B7`]);
    expect(on('GND')).toEqual([`${j}.1`, `${j}.2`, `${j}.3`, `${j}.4`, `${j}.A1B12`, `${j}.B1A12`]);
    // Each CC pin has its own 5.1k to ground: joining them would break detection with some cables.
    expect(netPins(`${j}_CC1`)).toHaveLength(2);
    expect(netPins(`${j}_CC2`)).toHaveLength(2);
    expect(netPins(`${j}_CC1`)).toContain(`${j}.A5`);
    expect(netPins(`${j}_CC2`)).toContain(`${j}.B5`);
    expect(doc.get().sheets[0].components.filter((c) => c.symbolId === 'R').map((c) => c.value)).toEqual(['5.1k', '5.1k']);
    const erc = runErc(doc.get());
    expect(erc.filter((v) => v.severity === 'error')).toEqual([]);
    // SBU pins carry no-connect flags, so no unconnected-pin warnings remain.
    expect(erc.filter((v) => v.code === 'unconnected-pin')).toEqual([]);
  });
});

describe('priority power multiplexer (TPS2121)', () => {
  const pinsOf = (ref: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const n of buildNetlist(doc.get()).netlist.nets) for (const p of n.pins) if (p.ref === ref) out[p.pin] = n.name;
    return out;
  };
  const byValue = (symbolId: string, value: string) => doc.get().sheets[0].components.filter((c) => c.symbolId === symbolId && c.value === value);

  it('sizes the dividers and current limit like the datasheet', () => {
    // Section 10.3, 12 V main and 5 V backup switching at 7.6 V, with the evaluation
    // board's 5 k bottom resistors: CP2 from 10.2 k / 5 k (1.64 V), PR1 from 18.2 k / 5 k.
    const ev = tps2121Design({ vin1: 12, vin2: 5, switchBelow: 7.6, load: 2, rBottom: 5000 });
    expect(ev.rCp2Top).toBe(10200);
    expect(ev.vCp2).toBeCloseTo(1.64, 2);
    expect(ev.rPr1Top).toBe(18200);
    expect(ev.switchBelow).toBeCloseTo(7.6, 1);
    // Section 7.5, typical current limits: 44.2 k gives 2.5 A, 22.1 k gives 4.5 A, 80 k gives 1.5 A.
    const at = (load: number) => tps2121Design({ vin1: 5, vin2: 5, switchBelow: 4.25, load });
    expect(at(2).rIlm).toBe(44200);
    expect(at(2).limit).toBeCloseTo(2.5, 1);
    expect(at(4).rIlm).toBe(22100);
    expect(at(4).limit).toBeCloseTo(4.5, 1);
    expect(at(1).rIlm).toBe(80600);
    expect(at(1).limit).toBeCloseTo(1.5, 1);
    // Equation 9: 59 k is 1.95 A.
    expect(65.2 / Math.pow(59, 0.861)).toBeCloseTo(1.95, 2);
    // The limit resistor always stays inside the 18 k to 100 k the datasheet allows.
    for (const load of [0.1, 0.5, 1, 2, 3, 4]) {
      expect(at(load).rIlm).toBeGreaterThanOrEqual(18000);
      expect(at(load).rIlm).toBeLessThanOrEqual(100000);
      expect(at(load).limit - 0.5).toBeGreaterThanOrEqual(Math.min(load, 4) - 0.05);
    }
  });

  it('gives two 5 V supplies a sensible switch point', () => {
    const d5 = tps2121Design({ vin1: 5, vin2: 5, switchBelow: 4.25, load: 2 });
    expect(d5.rBottom).toBe(10000);
    expect(d5.rCp2Top).toBe(20500);
    expect(d5.rPr1Top).toBe(15800);
    expect(d5.switchBelow).toBeCloseTo(4.23, 2);
    expect(d5.switchRatio).toBeCloseTo(0.846, 3);
    // CP2 stays above the 1.1 V worst-case reference, so fast switchover works, until the backup sags to 3.4 V.
    expect(d5.vCp2).toBeGreaterThan(1.6);
    expect(d5.fastAboveVin2).toBeLessThan(3.4);
    // With both supplies at 5 V, PR1 sits above CP2 by far more than the 40 mV comparator offset: input 1 wins.
    const vPr1 = (5 * d5.rBottom) / (d5.rBottom + d5.rPr1Top);
    expect(vPr1 - d5.vCp2).toBeGreaterThan(0.2);
    expect(vPr1).toBeLessThan(5.5);
    // Cut-off about 20 % up, above the 5.5 V a USB supply may legitimately reach even at the low end of the reference tolerance.
    expect(d5.rOv1Top).toBe(46400);
    expect(d5.ov1).toBeCloseTo(5.98, 2);
    expect((d5.ov1 * 1.01) / 1.06).toBeGreaterThan(5.5);
    expect(d5.bulkUf).toBe(220);
    expect(d5.cssNf).toBe(100);
    expect(d5.dip).toBeLessThan(0.05);
    expect(d5.inrush).toBeLessThan(0.25);
    expect(d5.senseMaxVin).toBeGreaterThan(14);
  });

  it('wires the chip as the datasheet priority circuit', async () => {
    const out = await call<{ components: string[]; nets: Record<string, string>; tell_the_user: string[] }>('place_block', {
      block: 'power_mux_tps2121', params: { in1_net: 'VBUS1', in2_net: 'VBUS2', out_net: '+5V' },
    });
    const u = refOf('TPS2121RUXR');
    expect(out.nets).toEqual({ input_1: 'VBUS1', input_2: 'VBUS2', output: '+5V', ground: 'GND', status: `${u}_ST` });
    // Every pin of the chip, against the datasheet pin table.
    expect(pinsOf(u)).toEqual({
      '1': '+5V', '2': 'VBUS2', '3': `${u}_CP2`, '4': `${u}_OV2`, '5': `${u}_OV1`, '6': `${u}_PR1`,
      '7': 'VBUS1', '8': '+5V', '9': `${u}_ST`, '10': `${u}_ILM`, '11': `${u}_SS`, '12': 'GND',
    });
    // Each divider hangs on its own input: PR1 and OV1 sense input 1, CP2 and OV2 sense input 2.
    const ends = (c: { ref: string }) => Object.values(pinsOf(c.ref)).sort();
    expect(ends(byValue('R', '15.8k')[0])).toEqual([`${u}_PR1`, 'VBUS1']);
    expect(ends(byValue('R', '20.5k')[0])).toEqual([`${u}_CP2`, 'VBUS2']);
    expect(byValue('R', '46.4k').map(ends).sort()).toEqual([[`${u}_OV1`, 'VBUS1'], [`${u}_OV2`, 'VBUS2']]);
    expect(byValue('R', '10k').map((c) => ends(c)[1]).sort()).toEqual([`${u}_CP2`, `${u}_OV1`, `${u}_OV2`, `${u}_PR1`]);
    expect(byValue('R', '10k').every((c) => ends(c)[0] === 'GND')).toBe(true);
    expect(ends(byValue('R', '44.2k')[0])).toEqual(['GND', `${u}_ILM`]);
    // Nothing else is on the sense nodes.
    for (const n of ['PR1', 'CP2', 'OV1', 'OV2']) expect(netPins(`${u}_${n}`), n).toHaveLength(3);
    for (const n of ['ILM', 'SS', 'ST']) expect(netPins(`${u}_${n}`), n).toHaveLength(2);
    // Bypass on both inputs, bulk on the output with its + on the rail.
    expect(byValue('C', '10u 10V').map((c) => ends(c)[1]).sort()).toEqual(['VBUS1', 'VBUS2']);
    const bulk = byValue('CP', '220u 10V')[0];
    expect(pinsOf(bulk.ref)).toEqual({ '1': '+5V', '2': 'GND' });
    expect(bulk.footprintId).toBe('CP_Radial_D6.3_P2.5');
    // Status light: from the output through 6.8 k and the LED into ST, cathode (pin 1) on ST.
    const led = doc.get().sheets[0].components.find((c) => c.symbolId === 'LED')!;
    expect(pinsOf(led.ref)['1']).toBe(`${u}_ST`);
    expect(ends(byValue('R', '6.8k')[0])).toContain('+5V');
    expect(ends(byValue('R', '6.8k')[0])).toContain(pinsOf(led.ref)['2']);
    const erc = runErc(doc.get());
    expect(erc.filter((v) => v.severity === 'error')).toEqual([]);
    expect(erc.filter((v) => v.code === 'unconnected-pin' || v.code === 'no-footprint')).toEqual([]);
    const comp = findByRef(doc.get(), u)!.comp;
    expect(comp.part?.sku).toBe('C485916');
    expect(comp.footprintId).toMatch(/^easyeda:VQFN-HR-12/);
    const said = out.tell_the_user.join(' ');
    expect(said).toMatch(/VBUS1 has priority/);
    expect(said).toMatch(/below about 4\.23 V/);
    expect(said).toMatch(/Current limit is about 2\.5 A/);
  });

  it('grounds what is switched off and drops the status light above 5.5 V', async () => {
    const out = await call<{ nets: Record<string, string>; tell_the_user: string[] }>('place_block', {
      block: 'power_mux_tps2121', params: { vin1: '12', vin2: '5', switch_below: '7.6', overvoltage: 'no' },
    });
    const u = refOf('TPS2121RUXR');
    const p = pinsOf(u);
    // Datasheet: connect OV1, OV2 and ST to GND when not required.
    expect([p['4'], p['5'], p['9']]).toEqual(['GND', 'GND', 'GND']);
    expect(out.nets.status).toBeUndefined();
    expect(doc.get().sheets[0].components.filter((c) => c.symbolId === 'LED')).toEqual([]);
    expect(doc.get().sheets[0].components.filter((c) => c.symbolId === 'R')).toHaveLength(5);
    // Input capacitors rated for the supply they sit on, with margin for hot-plug ringing.
    expect(byValue('C', '10u 25V')).toHaveLength(1);
    expect(byValue('C', '10u 10V')).toHaveLength(1);
    expect(out.tell_the_user.join(' ')).toMatch(/TVS/);
    expect(runErc(doc.get()).filter((v) => v.severity === 'error')).toEqual([]);
  });

  it('refuses requests the part cannot meet, leaving nothing behind', async () => {
    for (const [params, why] of [
      [{ vin1: '30' }, /2\.8 V to 22 V/],
      [{ vin2: '2' }, /2\.8 V to 22 V/],
      [{ load_current: '5' }, /up to 4 A/],
      [{ switch_below: '4.9' }, /switch_below must be between/],
      [{ vin1: '20', switch_below: '5' }, /switch_below must be between/],
      [{ vin2: 'x' }, /positive numbers/],
    ] as const) {
      const r = await executeTool('place_block', { block: 'power_mux_tps2121', params }, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(why);
    }
    expect(doc.get().sheets[0].components).toHaveLength(0);
    expect(doc.get().sheets[0].wires).toHaveLength(0);
  });

  it('builds a dual USB-C supply with failover from three blocks', async () => {
    await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS1', data: 'no' } });
    await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS2', data: 'no' } });
    await call('place_block', { block: 'power_mux_tps2121', params: { in1_net: 'VBUS1', in2_net: 'VBUS2', out_net: '+5V' } });
    const u = refOf('TPS2121RUXR');
    const js = doc.get().sheets[0].components.filter((c) => c.value === 'TYPE-C-31-M-12').map((c) => c.ref);
    expect(js).toHaveLength(2);
    for (const [i, j] of js.entries()) {
      const vbus = netPins(`VBUS${i + 1}`);
      // Both VBUS contacts of this connector, and nothing from the other one.
      expect(vbus.filter((x) => x.startsWith('USBC'))).toEqual([`${j}.A4B9`, `${j}.B4A9`]);
      expect(vbus).toContain(`${u}.${i === 0 ? '7' : '2'}`);
      // Its own pair of 5.1 k pull-downs: a shared CC net would stop one cable being detected.
      for (const cc of ['CC1', 'CC2']) {
        const pins = netPins(`${j}_${cc}`);
        expect(pins).toHaveLength(2);
        expect(pins.filter((x) => x.startsWith(`${j}.`))).toHaveLength(1);
      }
    }
    expect(doc.get().sheets[0].components.filter((c) => c.value === '5.1k')).toHaveLength(4);
    // Power only: no data nets exist at all.
    expect(netPins('USB_D+')).toEqual([]);
    expect(netPins('USB_D-')).toEqual([]);
    expect(buildNetlist(doc.get()).nameConflicts).toEqual([]);
    const erc = runErc(doc.get());
    expect(erc.filter((v) => v.severity === 'error')).toEqual([]);
    expect(erc.filter((v) => v.code === 'unconnected-pin' || v.code === 'no-footprint')).toEqual([]);
  });
});

describe('several sheets', () => {
  it('places parts on the sheet in use and joins nets by name across sheets', async () => {
    await call('use_sheet', { name: 'Power' });
    // The blank sheet of a new project is named, not left behind empty.
    expect(doc.get().sheets.map((s) => s.name)).toEqual(['Power']);
    await call('place_block', { block: 'ldo_ams1117' });
    const made = await call<{ created: boolean; sheets: { name: string; parts: number }[] }>('use_sheet', { name: 'Lights' });
    expect(made.created).toBe(true);
    const led = await call<{ components: string[] }>('place_block', { block: 'led_indicator', params: { from_net: '+3V3', voltage: '3.3' } });
    const [power, lights] = doc.get().sheets;
    expect(lights.components.filter((c) => led.components.includes(c.ref))).toHaveLength(2);
    expect(power.components.some((c) => led.components.includes(c.ref))).toBe(false);
    const rail = netPins('+3V3');
    expect(rail).toContain('U1.2');
    expect(rail.some((q) => q.startsWith('R'))).toBe(true);
    // Back to the first one, whatever the case of the letters; new parts land there, clear of the old.
    expect(await call('use_sheet', { name: 'power' })).toMatchObject({ created: false });
    const r = await call<{ ref: string }>('add_component', { device: 'R' });
    expect(doc.get().sheets[0].components.some((c) => c.ref === r.ref)).toBe(true);
    expect(await call('get_design')).toMatchObject({ sheets: ['Power', 'Lights'], current_sheet: 'Power' });
    // Parts from both sheets reach the board.
    await call('remove_component', { ref: r.ref });
    const up = await call<{ added: string[] }>('update_board');
    expect(up.added).toHaveLength(5);
  });
});

describe('calculators', () => {
  it('finds preferred values', () => {
    expect(nearestStandard(4800, 'E24').nearest).toBe(4700);
    expect(nearestStandard(4800, 'E12').above).toBe(5600);
    expect(nearestStandard(0.047, 'E12').nearest).toBeCloseTo(0.047);
    expect(nearestStandard(33200, 'E96').nearest).toBe(33200);
  });
  it('sizes a feedback divider and an LED resistor', async () => {
    const fb = await call<{ best: { r_top: number; r_bottom: number; vout: number; error_pct: number }[] }>('calculate', { kind: 'feedback_divider', vout: 3.3, vref: 0.768 });
    const b = fb.best[0];
    expect(Math.abs(b.error_pct)).toBeLessThan(0.5);
    expect(0.768 * (1 + b.r_top / b.r_bottom)).toBeCloseTo(b.vout, 3);
    const led = await call<{ resistor: string; actual_current_ma: number }>('calculate', { kind: 'led_resistor', supply: 5, vf: 2, current_ma: 10 });
    expect(led.resistor).toBe('300');
    expect(led.actual_current_ma).toBeCloseTo(10, 1);
    expect((await executeTool('calculate', { kind: 'led_resistor', supply: 2, vf: 3, current_ma: 5 }, ctx)).isError).toBe(true);
  });
});

describe('board hand-off', () => {
  it('carries the schematic to the board', async () => {
    await call('place_block', { block: 'ldo_ams1117' });
    const out = await call<{ added: string[]; unrouted_connections: number }>('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20, corner_radius: 1 });
    expect(out.added.length).toBe(3);
    expect(out.unrouted_connections).toBeGreaterThan(0);
    expect(doc.get().board.components.length).toBe(3);
    // A pour needs the net to exist on the board, and only one per net and layer.
    expect((await executeTool('add_copper_pour', { net: 'NOPE' }, ctx)).content).toMatch(/No pad on the board is on net "NOPE"/);
    const pour = await call<{ layer: string; copper_areas: number }>('add_copper_pour', { net: 'GND' });
    expect(pour.layer).toBe('B.Cu');
    expect(doc.get().board.zones).toHaveLength(1);
    expect((await executeTool('add_copper_pour', { net: 'GND' }, ctx)).content).toMatch(/already a GND pour/);
    expect((await executeTool('add_copper_pour', { net: 'GND', layer: 'In1.Cu' }, ctx)).content).toMatch(/no In1.Cu/);
  });
});

describe('when the person opens another project', () => {
  it('writes nothing into it, not even from a tool that was already waiting', async () => {
    await call('add_component', { device: 'R', value: '1k' });
    doc.load(newProject('another'));
    const out = await executeTool('add_component', { device: 'R', value: '2k' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/opened another project/);
    const block = await executeTool('place_block', { block: 'ldo_ams1117' }, ctx);
    expect(block.isError).toBe(true);
    expect(doc.get().sheets[0].components).toEqual([]);
  });
});

describe('drawing the schematic', () => {
  const drawn = () => {
    const s = doc.get().sheets[0];
    return { wires: s.wires.length, labels: s.labels.length };
  };
  const all = () => buildNetlist(doc.get()).netlist.nets.map((n) => `${n.name} ${n.pins.map((p) => `${p.ref}.${p.pin}`).join(' ')}`);

  it('wires what was added when the turn ends, without changing a connection', async () => {
    await call('place_block', { block: 'ldo_ams1117' });
    await call('place_block', { block: 'led_indicator' });
    expect(ctx.loose.size).toBe(1);
    const before = all();
    await arrangeLoose(ctx);
    expect(ctx.loose.size).toBe(0);
    expect(all()).toEqual(before);
    // R and LED of the indicator meet in a wire now, not in two labels of the same name.
    expect(doc.get().sheets[0].labels.filter((l) => l.name.endsWith('_LED'))).toHaveLength(1);
    const now = doc.get();
    await arrangeLoose(ctx);
    expect(doc.get()).toBe(now);
  });

  it('goes on working on a drawn sheet: connect, disconnect, remove', async () => {
    await call('place_block', { block: 'ldo_ams1117' });
    await call('place_block', { block: 'led_indicator' });
    const r = await call<{ arranged: number; joined_by_name: string[] }>('arrange_schematic');
    expect(r.arranged).toBe(5);
    const led = refOf('560');
    const rail = netPins('+3V3');
    expect(rail).toContain(`${led}.1`);
    await call('disconnect', { pins: [`${led}.1`] });
    expect(netPins('+3V3')).toEqual(rail.filter((x) => x !== `${led}.1`));
    await call('connect', { net: '+5V', pins: [`${led}.1`] });
    expect(netPins('+5V')).toContain(`${led}.1`);
    const cap = netPins('+3V3').find((x) => x.startsWith('C'))!.split('.')[0];
    await call('remove_component', { ref: cap });
    expect(netPins('+3V3')).toEqual(rail.filter((x) => x !== `${led}.1` && !x.startsWith(`${cap}.`)));
    expect(ctx.loose.size).toBe(1);
    await arrangeLoose(ctx);
    expect(netPins('+5V')).toContain(`${led}.1`);
  });

  it('leaves the person\'s own parts where they are unless told to arrange everything', async () => {
    await call('place_block', { block: 'ldo_ams1117' });
    doc.commit();
    ctx = newToolContext();
    expect((await executeTool('arrange_schematic', {}, ctx)).content).toMatch(/added no parts.*everything: true/);
    const at = () => Object.fromEntries(doc.get().sheets[0].components.filter((c) => !c.ref.startsWith('#')).map((c) => [c.ref, [c.x, c.y]]));
    const before = at();
    await call('place_block', { block: 'led_indicator' });
    await arrangeLoose(ctx);
    expect(at()).toMatchObject(before);
    const wires = drawn().wires;
    const r = await call<{ arranged: number }>('arrange_schematic', { everything: true });
    expect(r.arranged).toBe(5);
    expect(at()).not.toMatchObject(before);
    expect(wires).toBeGreaterThan(0);
  });
});
