// What an assistant can say to the board check: this warning is harmless here, this pin only measures,
// the board is ordered with this copper. And what the check then says back.
import { beforeEach, describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project, SymbolDef, Track } from '../core/types';
import { copperItems, syncBoard } from '../core/board';
import { addComponent, connectPinToNet } from '../core/build';
import { warningName } from '../core/accept';
import { runDrc } from '../core/drc';
import { rectOutline } from '../core/geom';
import { newProject } from '../core/project';
import { doc } from '../core/store';
import { findSymbol } from '../library';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';

let ctx: ToolContext;
async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}
async function fails(name: string, input: unknown = {}): Promise<string> {
  const before = doc.get();
  const out = await executeTool(name, input, ctx);
  expect(out.isError, `${name} ${JSON.stringify(input)} should fail, got ${out.content}`).toBe(true);
  expect(doc.get(), 'a refused call changes nothing').toBe(before);
  return out.content;
}

/**
 * A supply of 3 A comes in at J1 and goes to J2 on 0.2 mm ("thin"), and from J2 on to pin 5 of a chip,
 * called VCC, on 0.2 mm too ("tap"). A track of another net lies across "thin": a short.
 */
function design(bare = false): Project {
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  const chip: SymbolDef = { ...base, id: 'Chip', name: 'Chip', pins: base.pins.map((p) => ({ ...p, name: p.number === '5' ? 'VCC' : p.number === '2' ? 'GND' : `P${p.number}`, type: 'unspecified' })) };
  const placed = produce(newProject('check'), (d) => {
    const sid = d.sheets[0].id;
    d.symbols.Chip = chip;
    const put = (symbolId: string, ref: string, footprintId: string, nets: Record<string, string>) => {
      const c = addComponent(d, sid, { symbolId, ref, value: ref, footprintId, x: 50 + d.sheets[0].components.length * 40, y: 50 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
    };
    // `bare`: nothing but the supply, so that nothing is left to route.
    const ground: Record<string, string> = bare ? {} : { 2: 'GND' };
    put('Conn_01x02', 'J1', 'PinHeader_1x02_P2.54', { 1: 'RAIL', ...ground });
    put('Conn_01x02', 'J2', 'PinHeader_1x02_P2.54', { 1: 'RAIL', ...ground });
    put('Chip', 'U1', 'SOT-23-5', { 5: 'RAIL', ...ground });
    d.board.rules.netCurrents = { RAIL: 3 };
    d.board.outline = rectOutline(0, 0, 100, 60, 0);
    syncBoard(d);
    for (const [ref, x, y] of [['J1', 10, 20], ['J2', 60, 20], ['U1', 90, 20]] as const) Object.assign(d.board.components.find((c) => c.ref === ref)!, { x, y, rot: 0 });
  });
  const at = (label: string) => copperItems(placed).find((i) => i.label === label)!;
  const spot = (v: string | [number, number]): [number, number] => (typeof v === 'string' ? [at(v).x, at(v).y] : v);
  const line = (id: string, from: string | [number, number], to: string | [number, number], width: number): Track => ({ id, net: 'RAIL', layer: 'F.Cu', width, x1: spot(from)[0], y1: spot(from)[1], x2: spot(to)[0], y2: spot(to)[1] });
  return produce(placed, (d) => {
    d.board.tracks = [line('thin', 'J1.1', 'J2.1', 0.2), line('tap', 'J2.1', [95, 16], 0.2), line('tap2', [95, 16], 'U1.5', 0.2), ...(bare ? [] : [{ id: 'x', net: 'OTHER', layer: 'F.Cu' as const, width: 0.2, x1: 30, y1: 15, x2: 30, y2: 25 }])];
  });
}

interface Checked { ready: boolean; errors: string[]; warnings: string[]; accepted_warnings?: string[] }
const check = () => call<Checked>('check_board');
const current = async (): Promise<string[]> => (await check()).warnings.filter((w) => w.startsWith('RAIL'));
const nameOf = (line: string): string => /\[(w[0-9a-z]{7})\]$/.exec(line)![1];

const open = (p: Project): void => {
  doc.load(p);
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
};
beforeEach(() => open(design()));

describe('the tools', () => {
  it('are offered and say what they do', () => {
    const names = TOOLS.map((t) => t.name);
    for (const n of ['accept_warnings', 'set_pin_use', 'check_board', 'set_design_rules']) expect(names).toContain(n);
    expect(describeCall('accept_warnings', { warnings: ['w1'], reason: 'x' })).toBe('Accepting 1 warning as harmless here');
    expect(describeCall('accept_warnings', { warnings: ['w1', 'w2'], bring_back: true })).toBe('Making accepted warnings count again');
    expect(describeCall('set_pin_use', { pins: ['U1.5'], use: 'sense' })).toBe('Noting what U1.5 is for');
  });
});

describe('accepting a warning', () => {
  it('takes the name the check gives, wants a reason, and sets it aside', async () => {
    const before = await check();
    const thin = before.warnings.find((w) => w.includes('a track only 0.20 mm wide'))!;
    expect(thin).toMatch(/^RAIL: up to 3 A go through J2\.1, and the copper between it and J1\.1 is good for about 1 A: .* \(near 35, 18\.73\) \[w[0-9a-z]{7}\]$/);
    expect(before.accepted_warnings).toBeUndefined();

    expect(await fails('accept_warnings', { warnings: [nameOf(thin)] })).toMatch(/Say why/);
    expect(await fails('accept_warnings', { warnings: [nameOf(thin)], reason: 'ok' })).toMatch(/Say why/);
    expect(await fails('accept_warnings', { warnings: [], reason: 'a reason that is long enough' })).toMatch(/Name the warnings/);
    expect(await fails('accept_warnings', { warnings: ['w0000000'], reason: 'a reason that is long enough' })).toMatch(/No warning is called w0000000/);

    const r = await call<{ accepted: string[]; warnings_left: number; accepted_in_all: number }>('accept_warnings', { warnings: [nameOf(thin)], reason: 'J2 is a test point that takes nothing' });
    expect(r.accepted).toHaveLength(1);
    expect(r.accepted[0]).toMatch(/^RAIL: up to 3 A go through J2\.1/);
    expect(r.accepted_in_all).toBe(1);
    const after = await check();
    expect(after.warnings).toHaveLength(before.warnings.length - 1);
    expect(after.warnings.some((w) => w.includes(nameOf(thin)))).toBe(false);
    expect(after.accepted_warnings).toEqual([expect.stringMatching(/^RAIL: up to 3 A go through J2\.1.* \[w[0-9a-z]{7}\] Accepted: J2 is a test point that takes nothing$/)]);
    expect(r.warnings_left).toBe(after.warnings.filter((w) => /\[w[0-9a-z]{7}\]$/.test(w)).length);
  });

  it('takes the name in brackets too, and several at once', async () => {
    const all = (await check()).warnings.filter((w) => /\[w[0-9a-z]{7}\]$/.test(w));
    expect(all.length).toBeGreaterThan(1);
    await call('accept_warnings', { warnings: all.map((w) => `[${nameOf(w)}]`), reason: 'looked at every one of them' });
    expect((await check()).warnings.filter((w) => /\[w[0-9a-z]{7}\]$/.test(w))).toEqual([]);
    expect((await check()).accepted_warnings).toHaveLength(all.length);
  });

  it('cannot be done to an error, which has no name to call it by', async () => {
    const c = await check();
    expect(c.errors.some((e) => e.startsWith('Short'))).toBe(true);
    expect(c.errors.some((e) => /\[w[0-9a-z]{7}\]/.test(e))).toBe(false);
    expect(c.ready).toBe(false);
    // Nor does the name it would have, worked out behind the tool's back.
    const short = runDrc(doc.get()).find((v) => v.code === 'short')!;
    expect(await fails('accept_warnings', { warnings: [warningName(short)], reason: 'a reason that is long enough' })).toMatch(/No warning is called/);
    // Accepting every warning does not make a board with a short ready.
    await call('accept_warnings', { warnings: c.warnings.filter((w) => /\[w/.test(w)).map(nameOf), reason: 'looked at every one of them' });
    const after = await check();
    expect(after.errors).toEqual(c.errors);
    expect(after.ready).toBe(false);
  });

  it('gives a warning its new reason when it is accepted again, and brings back only what was accepted', async () => {
    const [thin] = await current();
    await call('accept_warnings', { warnings: [nameOf(thin)], reason: 'the first reason given' });
    const again = await call<{ accepted: string[]; accepted_in_all: number }>('accept_warnings', { warnings: [nameOf(thin)], reason: 'a better reason, given later' });
    expect(again.accepted).toHaveLength(1);
    expect(again.accepted_in_all).toBe(1);
    expect((await check()).accepted_warnings).toEqual([expect.stringMatching(/Accepted: a better reason, given later$/)]);
    expect(doc.get().board.accepted).toHaveLength(1);
    // A warning that was never accepted cannot be brought back: nothing is said to count again.
    const other = (await check()).warnings.find((w) => /\[w/.test(w))!;
    const back = await call<{ count_again: string[]; accepted_in_all: number }>('accept_warnings', { warnings: [nameOf(other)], bring_back: true });
    expect(back.count_again).toEqual([]);
    expect(back.accepted_in_all).toBe(1);
  });

  it('is taken back by bring_back and by undo', async () => {
    const thin = (await current())[0];
    await call('accept_warnings', { warnings: [nameOf(thin)], reason: 'a reason that is long enough' });
    expect(await current()).toHaveLength(0);
    const back = await call<{ count_again: string[] }>('accept_warnings', { warnings: [nameOf(thin)], bring_back: true });
    expect(back.count_again).toHaveLength(1);
    expect(await current()).toEqual([thin]);
    expect(doc.get().board.accepted).toBeUndefined();
    await call('accept_warnings', { warnings: [nameOf(thin)], reason: 'a reason that is long enough' });
    await call('undo');
    expect(await current()).toEqual([thin]);
  });

  it('makes a board ready that has no other trouble', async () => {
    open(design(true));
    const c = await check();
    expect(c.errors).toEqual([]);
    expect(c.warnings).toHaveLength(1);
    expect(c.ready).toBe(false);
    await call('accept_warnings', { warnings: c.warnings.map(nameOf), reason: 'J2 is a test point that takes nothing' });
    const after = await check();
    expect(after).toMatchObject({ ready: true, errors: [], warnings: [] });
    expect(after.accepted_warnings).toHaveLength(1);
  });
});

describe('what the check held the ground to', () => {
  interface Judged { ground_judged_for?: string[]; ground_judged_means?: string }

  it('is said with the answer: the parts whose current comes back through ground for certain', async () => {
    // The two connectors carry the supply between them. The chip is not among them: nothing certain is known of what it takes.
    const r = await call<Judged>('check_board');
    expect(r.ground_judged_for).toEqual(['J1: 3 A', 'J2: 3 A']);
    expect(r.ground_judged_means).toMatch(/The ground pins of other parts were not judged/);
    // Once its supply pin is said to carry the current, it is.
    await call('set_pin_use', { pins: ['U1.5'], use: 'power' });
    expect((await call<Judged>('check_board')).ground_judged_for).toEqual(['J1: 3 A', 'J2: 3 A', 'U1: 3 A']);
  });

  it('is left out where nothing comes back through ground that is known', async () => {
    open(design(true));
    const r = await call<Judged>('check_board');
    expect(r.ground_judged_for).toBeUndefined();
    expect(r.ground_judged_means).toBeUndefined();
  });
});

describe('saying what a pin is for', () => {
  it('takes a pin that only measures out of the check, and gives it back', async () => {
    // J1 and J2 are judged between themselves; the chip does not count beside two connectors.
    expect(await current()).toHaveLength(1);
    // With J2 said to take nothing, the supply goes from J1 to the chip: all of it on 0.2 mm.
    const r = await call<{ pins: string[]; now: string }>('set_pin_use', { pins: ['J2.1'], use: 'sense' });
    expect(r.now).toMatch(/only measures/);
    expect((await current())[0]).toMatch(/^RAIL: up to 3 A go through J1\.1, and the copper from there to U1 is good for about 1 A/);
    // With the chip's pin said to measure too, nothing is left that takes the current.
    await call('set_pin_use', { pins: ['U1.5'], use: 'sense' });
    expect(await current()).toEqual([]);
    const pins = (await call<{ pins: { number: string; use?: string }[] }>('get_pins', { ref: 'U1' })).pins;
    expect(pins.find((p) => p.number === '5')!.use).toBe('sense');
    expect(pins.find((p) => p.number === '2')!.use).toBeUndefined();
    // "auto" takes a mark back, and leaves no empty record behind.
    await call('set_pin_use', { pins: ['U1.5', 'J2.1'], use: 'auto' });
    expect(await current()).toHaveLength(1);
    expect(doc.get().sheets.flatMap((s) => s.components).some((c) => c.pinUse)).toBe(false);
  });

  it('takes a pin said to carry the current as a part the current goes through', async () => {
    await call('set_pin_use', { pins: ['U1.5'], use: 'power' });
    const got = await current();
    // Now three parts carry it for certain: J2 hangs on J1 by 0.2 mm, and so does the chip on J2.
    expect(got).toHaveLength(2);
    expect(got.some((w) => w.includes('go through U1.5'))).toBe(true);
    expect(doc.get().sheets[0].components.find((c) => c.ref === 'U1')!.pinUse).toEqual({ 5: 'power' });
  });

  it('refuses what is no pin, and what is no use', async () => {
    expect(await fails('set_pin_use', { pins: ['U1.9'], use: 'sense' })).toMatch(/There is no pin U1\.9/);
    expect(await fails('set_pin_use', { pins: ['U7.1'], use: 'sense' })).toMatch(/There is no pin U7\.1/);
    expect(await fails('set_pin_use', { pins: ['U1'], use: 'sense' })).toMatch(/Write a pin as REF\.PIN/);
    expect(await fails('set_pin_use', { pins: ['U1.5'], use: 'ground' })).toMatch(/must be one of sense, power, auto/);
    expect(await fails('set_pin_use', { pins: [], use: 'sense' })).toMatch(/at least one pin/);
    // One wrong pin among right ones changes none of them.
    expect(await fails('set_pin_use', { pins: ['U1.5', 'U1.9'], use: 'sense' })).toMatch(/U1\.9/);
  });
});

describe('the copper the board is ordered with', () => {
  it('is part of the design rules, and the check goes by it', async () => {
    // Widen both tracks to 0.9 mm: good for 3 A in one ounce.
    doc.update((d) => { for (const t of d.board.tracks) if (t.net === 'RAIL') t.width = 0.9; });
    expect(await current()).toEqual([]);
    const board = await call<{ rules: { copper_oz: Record<string, number> } }>('get_board');
    expect(board.rules.copper_oz).toEqual({ outside: 1 });
    const r = await call<{ copper_oz: Record<string, number> }>('set_design_rules', { copper_oz: 0.5 });
    expect(r.copper_oz).toEqual({ outside: 0.5 });
    expect(doc.get().board.rules.copperOz).toBe(0.5);
    // In half an ounce 0.9 mm is good for 1.8 A.
    expect((await current())[0]).toMatch(/good for about 1\.8 A: a track only 0\.90 mm wide/);
    await call('set_design_rules', { copper_oz: 2 });
    expect(await current()).toEqual([]);
  });
  it('says the inside copper of a board that has an inside', async () => {
    const r = await call<{ copper_oz: Record<string, number> }>('set_design_rules', { copper_layers: 4, inner_copper_oz: 1 });
    expect(r.copper_oz).toEqual({ outside: 1, inside: 1 });
    expect((await call<{ rules: { copper_oz: Record<string, number> } }>('get_board')).rules.copper_oz).toEqual({ outside: 1, inside: 1 });
    expect(doc.get().board.rules).toMatchObject({ innerCopperOz: 1 });
    expect(doc.get().board.rules.copperOz).toBeUndefined();
  });
  it('is refused where no board is made that way', async () => {
    expect(await fails('set_design_rules', { copper_oz: 0 })).toMatch(/ounces/);
    expect(await fails('set_design_rules', { inner_copper_oz: 10 })).toMatch(/ounces/);
    expect(await fails('set_design_rules', { copper_oz: 'thick' })).toMatch(/must be number/);
  });
});
