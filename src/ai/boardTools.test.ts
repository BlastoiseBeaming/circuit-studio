// Drives the board tools the way the model would: no network, no editor.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import { analyzeConnectivity, copperItems, courtyardBBox } from '../core/board';
import { runDrc } from '../core/drc';
import { runErc } from '../core/netlist';
import { fpToWorld } from '../core/geom';
import { findFootprint } from '../library';
import { zoneFills } from '../core/zones';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';
import { BOARD_TOOLS } from './boardTools';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    return new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 });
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
async function fails(name: string, input: unknown = {}): Promise<string> {
  const before = doc.get();
  const out = await executeTool(name, input, ctx);
  expect(out.isError, `${name} ${JSON.stringify(input)} should fail, got ${out.content}`).toBe(true);
  expect(out.content, 'a refusal in words, not a crash').not.toMatch(/failed:/);
  expect(doc.get()).toBe(before);
  return out.content;
}

const part = (ref: string) => doc.get().board.components.find((c) => c.ref === ref)!;
const box = (ref: string) => courtyardBBox(part(ref), findFootprint(doc.get(), part(ref).footprintId));

/** Three resistors in a row between +5V and GND, an LED and a 2-pin header, carried to the board. */
async function smallCircuit(): Promise<void> {
  for (let i = 0; i < 3; i++) await call('add_component', { device: 'R', value: '1k' });
  await call('add_component', { device: 'LED' });
  await call('add_component', { device: 'Conn_01x02', value: 'IN' });
  await call('connect', { net: '+5V', pins: ['J1.1', 'R1.1'] });
  await call('connect', { net: 'A', pins: ['R1.2', 'R2.1'] });
  await call('connect', { net: 'B', pins: ['R2.2', 'R3.1'] });
  await call('connect', { net: 'LED', pins: ['R3.2', 'D1.2'] });
  await call('connect', { net: 'GND', pins: ['D1.1', 'J1.2'] });
  await call('update_board');
}

describe('laying out a board through the tools alone', () => {
  it('goes from an empty project to a finished USB-C powered 3.3 V supply', async () => {
    await call('place_block', { block: 'usb_c_power', params: { data: 'no' } });
    // Left at its default the regulator listens on +5V, which nothing here makes: the tools must say so.
    const stray = await call<{ nothing_supplies_yet?: string[]; supply_hint?: string; components: string[] }>('place_block', { block: 'ldo_ams1117' });
    expect(stray.nothing_supplies_yet).toEqual(['+5V']);
    expect(stray.supply_hint).toMatch(/VBUS/);
    expect((await call<{ warnings: string[] }>('run_checks')).warnings.join('\n')).toMatch(/Net \+5V powers U1\.3 but nothing supplies it/);
    for (const ref of stray.components) await call('remove_component', { ref });
    const ldo = await call<{ nothing_supplies_yet?: string[] }>('place_block', { block: 'ldo_ams1117', params: { in_net: 'VBUS' } });
    expect(ldo.nothing_supplies_yet).toBeUndefined();
    await call('place_block', { block: 'led_indicator', params: { from_net: '+3V3', voltage: '3.3' } });
    const out = await call<{ ref: string }>('add_component', { device: 'Conn_01x03', value: '3V3 OUT' });
    await call('connect', { net: '+3V3', pins: [`${out.ref}.1`] });
    await call('connect', { net: 'GND', pins: [`${out.ref}.2`, `${out.ref}.3`] });
    for (let i = 0; i < 4; i++) await call('add_component', { device: 'MountingHole', value: 'M3' });
    const erc = await call<{ errors: string[]; warnings: string[] }>('run_checks');
    expect(erc).toEqual({ errors: [], warnings: [] });

    const up = await call<{ parked_off_board: string[]; size_that_fits_everything_mm: number[]; warnings: string[] }>('update_board');
    expect(up.warnings).toEqual([]);
    expect(up.parked_off_board.length).toBe(doc.get().board.components.length);
    await call('set_board_outline', { shape: 'rectangle', width: 45, height: 30, corner_radius: 2 });
    const usb = await call<{ ref: string; x: number; problems?: string[] }>('place_part', { ref: 'USBC1', edge: 'left' });
    expect(usb.problems).toBeUndefined();
    const j = await call<{ problems?: string[] }>('place_part', { ref: out.ref, edge: 'right' });
    expect(j.problems).toBeUndefined();
    const placed = await call<{ placed: unknown[]; did_not_fit?: string[] }>('auto_place');
    expect(placed.did_not_fit).toBeUndefined();
    const amps = await call<{ width_mm: number }>('calculate', { kind: 'track_width', current_a: 1 });
    expect(amps.width_mm).toBeCloseTo(0.3, 1);
    await call('set_net_width', { nets: ['VBUS', '+3V3'], width: 0.5 });
    await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
    await call('add_copper_pour', { net: 'GND', layer: 'F.Cu' });
    const routed = await call<{ still_unrouted: string[] }>('autoroute');
    expect(routed.still_unrouted).toEqual([]);
    const check = await call<{ ready: boolean; errors: string[]; warnings: string[] }>('check_board');
    expect(check).toMatchObject({ ready: true, errors: [], warnings: [], unrouted: [] });

    // And not only by the tools' own word for it.
    const p = doc.get();
    expect(runErc(p)).toEqual([]);
    expect(runDrc(p)).toEqual([]);
    expect(analyzeConnectivity(p).ratsnest).toEqual([]);
    expect(p.board.tracks.filter((t) => t.net === 'VBUS').every((t) => t.width === 0.5)).toBe(true);
    expect(p.board.components.length).toBe(up.parked_off_board.length);
    // The sockets are where they were put: USB flush with the left edge, header by the right one.
    expect(part('USBC1').x).toBeCloseTo(usb.x, 2);
    expect(box('USBC1').x1).toBeLessThan(0.5);
    expect(45 - box(out.ref).x2).toBeLessThan(1);
    // One undo takes the whole turn back.
    doc.commit();
    doc.undo();
    expect(doc.get().board.components).toEqual([]);
  }, 30_000);
});

describe('the RP2040 board', () => {
  it('goes from an empty project to a routed board with USB, regulator, flash, crystal and debug header', async () => {
    await call('place_block', { block: 'usb_c_power' });
    await call('place_block', { block: 'ldo_ams1117', params: { in_net: 'VBUS' } });
    await call('place_block', { block: 'rp2040_minimal' });
    const gpio = (await call<{ pins: { number: string; name: string; net: string | null }[] }>('get_pins', { ref: 'U2' })).pins.filter((q) => /^GPIO/.test(q.name));
    expect(gpio).toHaveLength(30);
    await call('mark_no_connect', { pins: gpio.map((q) => `U2.${q.number}`) });
    expect(await call('run_checks')).toEqual({ errors: [], warnings: [] });

    const up = await call<{ size_that_fits_everything_mm: [number, number] }>('update_board');
    const [width, height] = up.size_that_fits_everything_mm;
    expect(width * height).toBeLessThan(60 * 40);
    await call('set_board_outline', { shape: 'rectangle', width, height, corner_radius: 1 });
    await call('place_part', { ref: 'USBC1', edge: 'left' });
    await call('set_design_rules', { clearance: 0.15, track_width: 0.2 });
    await call('set_net_width', { nets: ['VBUS'], width: 0.5 });
    await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
    await call('add_copper_pour', { net: 'GND', layer: 'F.Cu' });
    const usb = { ...part('USBC1') };
    const out = await call<{ did_not_fit?: string[]; still_unrouted: string[]; problems?: string[] }>('auto_layout', { seed: 6 });
    // The app tries several arrangements side by side. Here they run one after another, so the
    // test starts at the first one that is known to come out complete (of 1 to 16 those are all but 2, 8, 9, 11 and 13).
    expect(out.did_not_fit).toBeUndefined();
    expect(out.problems).toBeUndefined();
    expect(out.still_unrouted).toEqual([]);
    expect(part('USBC1')).toMatchObject({ x: usb.x, y: usb.y, rot: usb.rot });

    const p = doc.get();
    expect(runDrc(p).filter((v) => v.code !== 'via-in-pad').map((v) => v.message)).toEqual([]);
    expect(analyzeConnectivity(p).ratsnest).toEqual([]);
    expect(p.board.components).toHaveLength(up ? p.sheets[0].components.filter((c) => !c.ref.startsWith('#')).length : 0);
    // Every supply pin of the chip has a bypass capacitor of its net close by.
    const pads = copperItems(p).filter((i) => i.kind === 'pad');
    const caps = pads.filter((i) => /^C\d+\./.test(i.label));
    for (const pin of pads.filter((i) => i.label.startsWith('U2.') && (i.net === '+3V3' || i.net === '+1V1'))) {
      const near = Math.min(...caps.filter((c) => c.net === pin.net).map((c) => Math.hypot(c.x - pin.x, c.y - pin.y)));
      expect(near, `${pin.label} (${pin.net})`).toBeLessThan(6);
    }
  }, 240_000);
});

describe('a switching supply', () => {
  it('goes from "5 V to 3.3 V with a power LED, low noise" to a board its datasheet would accept', async () => {
    const buck = await call<{ components: string[]; tell_the_user: string[] }>('place_block', { block: 'buck_tps54202', params: { vin_max: '5.5', vout: '3.3', iout: '1.5', in_net: '+5V', out_net: '+3V3' } });
    await call('place_block', { block: 'led_indicator', params: { from_net: '+3V3' } });
    for (const [value, net] of [['5V IN', '+5V'], ['3V3 OUT', '+3V3']]) {
      const j = await call<{ ref: string }>('add_component', { device: 'Conn_01x02', value });
      await call('connect', { net, pins: [`${j.ref}.1`] });
      await call('connect', { net: 'GND', pins: [`${j.ref}.2`] });
    }
    const up = await call<{ size_that_fits_everything_mm: [number, number] }>('update_board');
    const [width, height] = up.size_that_fits_everything_mm;
    await call('set_board_outline', { shape: 'rectangle', width, height });
    for (const layer of ['B.Cu', 'F.Cu']) await call('add_copper_pour', { net: 'GND', layer });
    const out = await call<{ still_unrouted: string[]; did_not_fit?: string[] }>('auto_layout');
    expect(out.still_unrouted).toEqual([]);
    expect(out.did_not_fit).toBeUndefined();
    expect(await call('check_board')).toMatchObject({ ready: true, errors: [], warnings: [], unrouted: [] });
    // Moved away by hand, the capacitors are missed at once, and by name.
    const caps = buck.components.filter((r) => /^C/.test(r) && part(r).value.startsWith('10u'));
    expect(caps).toHaveLength(1);
    const u = part(buck.components.find((r) => /^U/.test(r))!);
    const moved = await call<{ problems?: string[] }>('place_part', { ref: caps[0], x: u.x > width / 2 ? 3 : width - 3, y: u.y > height / 2 ? 3 : height - 3 });
    expect(moved.problems!.join()).toMatch(new RegExp(`${caps[0]}, the closest large capacitor on \\+5V, is \\d+\\.\\d mm from`));
    expect((await call<{ ready: boolean; warnings: string[] }>('check_board')).warnings.join()).toMatch(/closest large capacitor/);
  }, 60_000);
});

describe('board tools', () => {
  it('have a label for the chat', () => {
    for (const t of BOARD_TOOLS) {
      expect(TOOLS.some((x) => x.name === t.name)).toBe(true);
      expect(describeCall(t.name, {}), t.name).not.toBe(t.name);
    }
  });

  it('tidy the labels, and say how many there are and how many were moved', async () => {
    await smallCircuit();
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    await call('auto_place');
    interface Tidied { labels: number; moved: number; moved_labels_of?: string[] }
    const first = await call<Tidied>('tidy_labels');
    expect(first.labels).toBeGreaterThan(0);
    expect(first.labels).toBeLessThanOrEqual(doc.get().board.components.length);
    expect(first.moved_labels_of ?? []).toHaveLength(first.moved);
    // Asked a second time, all of them are looked at again and none is moved.
    expect(await call<Tidied>('tidy_labels')).toEqual({ labels: first.labels, moved: 0 });
    // One that is then put on top of its own part is moved off again, and the answer says whose it was.
    doc.update((d) => { const c = d.board.components.find((q) => q.ref === 'R1')!; c.label = { ...c.label, x: 0, y: 0 }; });
    expect(await call<Tidied>('tidy_labels')).toEqual({ labels: first.labels, moved: 1, moved_labels_of: ['R1'] });
    expect((await call<Tidied>('tidy_labels')).moved).toBe(0);
  });

  it('read the board back: parked parts, boxes, missing footprints', async () => {
    await smallCircuit();
    await call('add_component', { device: 'L', value: '10u' });
    doc.update((d) => {
      delete d.sheets[0].components.find((c) => c.ref === 'L1')!.footprintId;
    });
    const up = await call<{ warnings: string[] }>('update_board');
    expect(up.warnings.join()).toMatch(/L1 has no footprint/);
    await call('place_part', { ref: 'R1', x: 10, y: 8, rotation: 90 });
    const b = await call<{ parts: { ref: string; x: number; rotation: number; parked?: boolean; box: number[] }[]; missing_from_board: string[] }>('get_board');
    const r1 = b.parts.find((c) => c.ref === 'R1')!;
    expect(r1).toMatchObject({ x: 10, y: 8, rotation: 90 });
    expect(r1.parked).toBeUndefined();
    expect(r1.box[3] - r1.box[1]).toBeGreaterThan(r1.box[2] - r1.box[0]);
    expect(b.parts.filter((c) => c.parked).map((c) => c.ref).sort()).toEqual(['D1', 'J1', 'R2', 'R3']);
    expect(b.missing_from_board.join()).toMatch(/L1 10u: no footprint/);
    const check = await call<{ ready: boolean; missing_from_board: string[]; parked_off_board: string[] }>('check_board');
    expect(check.ready).toBe(false);
    expect(check.missing_from_board.length).toBe(1);
    expect(check.parked_off_board.length).toBe(4);
  });

  it('say what is wrong with a bad spot', async () => {
    await smallCircuit();
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    const ok = await call<{ problems?: string[] }>('place_part', { ref: 'R1', x: 10, y: 10, rotation: 0 });
    expect(ok.problems).toBeUndefined();
    const over = await call<{ problems?: string[] }>('place_part', { ref: 'R2', x: 10.5, y: 10, rotation: 0 });
    expect(over.problems!.join()).toMatch(/R1 and R2 overlap|R2 and R1 overlap/);
    const out = await call<{ problems?: string[] }>('place_part', { ref: 'R2', x: 60, y: 10 });
    expect(out.problems!.join()).toMatch(/outside/);
    const edge = await call<{ problems?: string[] }>('place_part', { ref: 'R2', x: 0.6, y: 10, rotation: 0 });
    expect(edge.problems!.length).toBeGreaterThan(0);
  });

  it('set a connector on each edge, opening outward, and slide along to a free spot', async () => {
    await call('place_block', { block: 'usb_c_power', params: { data: 'no', vbus_net: 'VBUS1' } });
    await call('place_block', { block: 'usb_c_power', params: { data: 'no', vbus_net: 'VBUS2' } });
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 40, height: 30 });
    const gap = { left: () => box('USBC1').x1, right: () => 40 - box('USBC1').x2, top: () => box('USBC1').y1, bottom: () => 30 - box('USBC1').y2 };
    const rot = new Set<number>();
    for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
      const r = await call<{ problems?: string[]; rotation: number }>('place_part', { ref: 'USBC1', edge });
      expect(r.problems, edge).toBeUndefined();
      const wrong = await call<{ problems?: string[] }>('place_part', { ref: 'USBC1', x: 20, y: 15 });
      expect(wrong.problems!.join(), edge).toMatch(/opens onto the board/);
      await call('place_part', { ref: 'USBC1', edge });
      expect(Math.abs(gap[edge]()), edge).toBeLessThan(1.2);
      rot.add(r.rotation);
      // The contacts are at the back of the socket, so they must be further in than the shell's middle.
      const fp = findFootprint(doc.get(), part('USBC1').footprintId)!;
      const contacts = fp.pads.filter((q) => q.type === 'smd').map((q) => fpToWorld(part('USBC1'), q.x, q.y));
      const mean = { x: contacts.reduce((a, q) => a + q.x, 0) / contacts.length, y: contacts.reduce((a, q) => a + q.y, 0) / contacts.length };
      const b = box('USBC1');
      const inward = { left: mean.x - (b.x1 + b.x2) / 2, right: (b.x1 + b.x2) / 2 - mean.x, top: mean.y - (b.y1 + b.y2) / 2, bottom: (b.y1 + b.y2) / 2 - mean.y };
      expect(inward[edge], edge).toBeGreaterThan(1);
    }
    expect(rot.size).toBe(4);
    // Both on the left: the second finds room beside the first.
    await call('place_part', { ref: 'USBC1', edge: 'left', along: 10 });
    const second = await call<{ problems?: string[]; y: number }>('place_part', { ref: 'USBC2', edge: 'left', along: 10 });
    expect(second.problems).toBeUndefined();
    expect(Math.abs(second.y - part('USBC1').y)).toBeGreaterThan(8);
    // And a board edge with no room left says so.
    await call('set_board_outline', { shape: 'rectangle', width: 40, height: 12 });
    await call('place_part', { ref: 'USBC1', edge: 'left' });
    expect(await fails('place_part', { ref: 'USBC2', edge: 'left' })).toMatch(/does not fit anywhere along the left edge/);
  });

  it('shape the board: rectangle, circle, polygon', async () => {
    await smallCircuit();
    await call('auto_place');
    await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
    const round = await call<{ width: number; height: number }>('set_board_outline', { shape: 'circle', diameter: 40 });
    expect(round).toMatchObject({ width: 40, height: 40 });
    await call('auto_place', { rearrange: true });
    await call('autoroute');
    expect(runDrc(doc.get())).toEqual([]);
    // The pour followed the new outline.
    const fill = [...zoneFills(doc.get()).values()][0];
    const xs = fill.flat(1).flatMap((ring) => ring.filter((_, i) => i % 2 === 0));
    expect(Math.max(...xs)).toBeGreaterThan(39);

    await call('clear_routing');
    const tri = await call<{ now_outside_the_board?: string[]; width: number }>('set_board_outline', { shape: 'polygon', points: [100, 100, 160, 100, 100, 150] });
    expect(tri.width).toBe(60);
    const again = await call<{ did_not_fit?: string[] }>('auto_place', { rearrange: true });
    expect(again.did_not_fit).toBeUndefined();
    await call('autoroute');
    expect(runDrc(doc.get())).toEqual([]);
    for (const ref of ['R1', 'R2', 'R3', 'D1', 'J1']) {
      const b = box(ref);
      expect(b.x2 / 60 + b.y2 / 50, ref).toBeLessThan(1);
    }
  });

  it('move only what they are asked to', async () => {
    await smallCircuit();
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    await call('place_part', { ref: 'J1', x: 5, y: 10 });
    await call('auto_place');
    const before = new Map(doc.get().board.components.map((c) => [c.ref, { ...c }]));
    expect(before.get('J1')).toMatchObject({ x: 5, y: 10 });
    expect(await call('auto_place')).toMatchObject({ placed: [] });
    await call('auto_place', { rearrange: true, keep: ['J1', 'D1'], seed: 9 });
    expect(part('J1')).toEqual(before.get('J1'));
    expect(part('D1')).toEqual(before.get('D1'));
    const moved = await call<{ placed: { ref: string }[] }>('auto_place', { refs: ['R2'], seed: 4 });
    expect(moved.placed.map((m) => m.ref)).toEqual(['R2']);
  });

  it('take the tracks along when a part is moved, warn about those left behind otherwise, and clear them', async () => {
    await smallCircuit();
    await call('auto_place');
    await call('autoroute');
    expect(analyzeConnectivity(doc.get()).ratsnest).toEqual([]);
    const at = { x: part('R2').x, y: part('R2').y };
    const r = await call<{ routing?: string }>('place_part', { ref: 'R2', x: at.x + 0.5, y: at.y });
    expect(r.routing).toBeUndefined();
    expect(part('R2').x).toBeCloseTo(at.x + 0.5, 3);
    expect(analyzeConnectivity(doc.get()).ratsnest).toEqual([]);
    // On the other side of the board its tracks no longer reach it.
    const under = await call<{ routing?: string }>('place_part', { ref: 'R2', ...at, side: 'bottom' });
    expect(under.routing).toMatch(/clear_routing/);
    const nets = [...new Set(Object.values(part('R2').padNets))];
    const others = doc.get().board.tracks.filter((t) => !nets.includes(t.net)).length;
    const c = await call<{ tracks_removed: number }>('clear_routing', { nets });
    expect(c.tracks_removed).toBeGreaterThan(0);
    expect(doc.get().board.tracks.length).toBe(others);
    await call('clear_routing');
    expect(doc.get().board.tracks).toEqual([]);
    expect(doc.get().board.vias).toEqual([]);
  });

  it('print, move and remove silkscreen text, and notice what it covers', async () => {
    await smallCircuit();
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    await call('place_part', { ref: 'R1', x: 10, y: 10, rotation: 0 });
    expect((await call<{ problems?: string[] }>('add_board_text', { text: 'POWER', x: 20, y: 5 })).problems).toBeUndefined();
    expect((await call<{ problems?: string[] }>('add_board_text', { text: 'POWER', x: 10, y: 10 })).problems!.join()).toMatch(/R1\.1/);
    expect((await call<{ problems?: string[] }>('add_board_text', { text: 'POWER', x: 29, y: 5 })).problems!.join()).toMatch(/edge/);
    expect(doc.get().board.graphics.filter((g) => g.kind === 'text').length).toBe(1);
    await call('add_board_text', { text: 'POWER', remove: true });
    expect(doc.get().board.graphics).toEqual([]);
  });

  it('set the design rules, within what can be made', async () => {
    await call('set_design_rules', { clearance: 0.15, track_width: 0.2 });
    expect(doc.get().board.rules).toMatchObject({ clearance: 0.15, trackWidth: 0.2, viaDia: 0.6, viaDrill: 0.3 });
    expect(await fails('set_design_rules', { clearance: 0.02 })).toMatch(/clearance/);
    expect(await fails('set_design_rules', { track_width: 0.05 })).toMatch(/track_width/);
    expect(await fails('set_design_rules', { via_diameter: 0.35 })).toMatch(/ring/);
    expect(await fails('set_design_rules', { via_drill: 0.1 })).toMatch(/via_drill/);
  });

  it('set how many copper layers the board has, and do not drop layers that still hold copper', async () => {
    expect(doc.get().board.copperLayers).toBe(2);
    // Nothing said about layers leaves them as they are.
    expect(await call<{ copper_layers: number; layers?: string }>('set_design_rules', { clearance: 0.2 })).toMatchObject({ copper_layers: 2 });
    const four = await call<{ copper_layers: number; layers?: string }>('set_design_rules', { copper_layers: 4 });
    expect(four.copper_layers).toBe(4);
    expect(four.layers).toMatch(/^F\.Cu, In1\.Cu, In2\.Cu, B\.Cu\./);
    expect(doc.get().board.copperLayers).toBe(4);
    // The other rules stay as they were, and it is one step to undo.
    expect(doc.get().board.rules).toMatchObject({ clearance: 0.2, trackWidth: 0.25 });
    expect(await fails('set_design_rules', { copper_layers: 3 })).toMatch(/copper_layers.*2.*4/);
    expect(await fails('set_design_rules', { copper_layers: 6 })).toMatch(/copper_layers.*2.*4/);
    expect(doc.get().board.copperLayers).toBe(4);
    // With copper on an inner layer the board cannot go back to two layers.
    doc.update((d) => void d.board.zones.push({ id: 'plane', net: 'GND', layer: 'In1.Cu', pts: [0, 0, 20, 0, 20, 20, 0, 20] }));
    expect(await fails('set_design_rules', { copper_layers: 2 })).toBe('There is copper on the inner layers (1 pour). Take it away first (clear_routing, remove_copper_pour), or keep four layers.');
    doc.update((d) => void d.board.tracks.push({ id: 'inner', net: 'GND', layer: 'In2.Cu', width: 0.25, x1: 1, y1: 1, x2: 5, y2: 1 }));
    expect(await fails('set_design_rules', { copper_layers: 2 })).toMatch(/^There is copper on the inner layers \(1 piece of track and 1 pour\)/);
    expect(doc.get().board.copperLayers).toBe(4);
    doc.update((d) => {
      d.board.tracks = [];
      d.board.zones = [];
    });
    expect(await call<{ copper_layers: number; layers?: string }>('set_design_rules', { copper_layers: 2 })).toMatchObject({ copper_layers: 2, layers: 'F.Cu, B.Cu' });
    expect(doc.get().board.copperLayers).toBe(2);
  });

  it('refuse bad requests in words, changing nothing', async () => {
    expect(await fails('auto_place')).toMatch(/update_board/);
    expect(await fails('autoroute')).toMatch(/update_board/);
    expect(await fails('check_board')).toMatch(/update_board/);
    await smallCircuit();
    expect(await fails('autoroute')).toMatch(/No part is on the board/);
    expect(await fails('place_part', { ref: 'R9', x: 1, y: 1 })).toMatch(/no part R9/);
    await call('add_component', { device: 'R' });
    expect(await fails('place_part', { ref: 'R4', x: 1, y: 1 })).toMatch(/on the schematic but not on the board/);
    expect(await fails('place_part', { ref: 'R1' })).toMatch(/x and y, or an edge/);
    expect(await fails('place_part', { ref: 'R1', x: 1, y: 1, edge: 'left' })).toMatch(/not both/);
    expect(await fails('place_part', { ref: 'R1', edge: 'middle' })).toMatch(/one of/);
    expect(await fails('set_net_width', { nets: ['NOPE'], width: 0.5 })).toMatch(/"NOPE"/);
    expect(await fails('set_net_width', { nets: ['GND'], width: 0.01 })).toMatch(/between/);
    expect(await fails('set_board_outline', { shape: 'rectangle', width: 30 })).toMatch(/height/);
    expect(await fails('set_board_outline', { shape: 'polygon', points: [0, 0, 10, 10, 10, 0, 0, 10] })).toMatch(/cross/);
    expect(await fails('set_board_outline', { shape: 'polygon', points: [0, 0, 10, 10] })).toMatch(/three corners/);
    expect(await fails('add_copper_pour', { net: 'GND', layer: 'In1.Cu' })).toMatch(/2 copper layers/);
    expect(await fails('remove_copper_pour', { net: 'GND' })).toMatch(/no GND pour/);
    expect(await fails('auto_place', { keep: ['R1'] })).toMatch(/rearrange/);
    expect(await fails('auto_place', { refs: ['R1'], rearrange: true })).toMatch(/not both/);
    expect(await fails('add_board_text', { text: 'X' })).toMatch(/x and y/);
  });
});
