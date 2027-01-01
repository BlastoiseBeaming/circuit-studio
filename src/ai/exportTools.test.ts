// The design handed out as files by a tool: the same files as the menu and the Fabrication page
// make, saved the same way, with a word on the state the board is in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';
import { EXPORT_TOOLS, exporting } from './exportTools';

let ctx: ToolContext;
let saved: { name: string; data: Uint8Array; mime: string }[];
const save = exporting.save;

async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}
const refused = async (name: string, input: unknown = {}): Promise<string> => {
  const out = await executeTool(name, input, ctx);
  expect(out.isError, out.content).toBe(true);
  return out.content;
};
/** The names of the files in a zip, folders left out. */
const inZip = (data: Uint8Array): string[] => Object.keys(unzipSync(data)).filter((n) => !n.endsWith('/')).sort();

/** Two resistors in a row between +5V and GND, and a two-pin header. */
async function circuit(): Promise<void> {
  for (let i = 0; i < 2; i++) await call('add_component', { device: 'R', value: '1k' });
  await call('add_component', { device: 'Conn_01x02', value: 'IN' });
  await call('connect', { net: '+5V', pins: ['J1.1', 'R1.1'] });
  await call('connect', { net: 'MID', pins: ['R1.2', 'R2.1'] });
  await call('connect', { net: 'GND', pins: ['R2.2', 'J1.2'] });
}
async function boardOf(): Promise<void> {
  await call('update_board');
  await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
  await call('place_part', { ref: 'J1', x: 6, y: 10 });
  await call('place_part', { ref: 'R1', x: 15, y: 7 });
  await call('place_part', { ref: 'R2', x: 15, y: 13 });
}

beforeEach(() => {
  doc.load(newProject('My Board'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
  saved = [];
  exporting.save = async (name, data, mime) => void saved.push({ name, data, mime });
  // The supplier is not there to be asked.
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
});
afterEach(() => {
  exporting.save = save;
  vi.unstubAllGlobals();
});

describe('the design as a KiCad project', () => {
  it('is saved as one zip, and the answer lists what is in it', async () => {
    await circuit();
    const r = await call<{ saved: string; in: string; project: string; holds: string; files: string[]; to_open_it: string }>('export_files', { what: 'kicad' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'My_Board-kicad.zip', mime: 'application/zip' });
    expect(r).toMatchObject({ saved: 'My_Board-kicad.zip', in: "the browser's downloads folder", project: 'My Board' });
    // The very files that are in the zip.
    expect([...r.files].sort()).toEqual(inZip(saved[0].data).map((n) => n.replace(/^[^/]+\//, '')).sort());
    expect(r.files).toEqual(expect.arrayContaining(['My_Board.kicad_pro', 'My_Board.kicad_sch', 'My_Board.kicad_sym']));
    expect(r.files.some((f) => f.endsWith('.kicad_pcb'))).toBe(false);
    expect(r.holds).toBe('the schematic (1 sheet), its symbols and footprints; no board, because the board has no parts yet');
    expect(r.to_open_it).toBe('Unzip it and open My_Board.kicad_pro in KiCad 7 or later.');
    expect(describeCall('export_files', { what: 'kicad' })).toBe('Saving the design as a KiCad project');
  });

  it('holds the board once the board has parts', async () => {
    await circuit();
    await boardOf();
    const r = await call<{ holds: string; files: string[] }>('export_files', { what: 'kicad' });
    expect(r.files).toContain('My_Board.kicad_pcb');
    expect(r.holds).toBe('the schematic (1 sheet), its symbols and footprints, and the board');
    expect(inZip(saved[0].data).some((n) => n.endsWith('My_Board.kicad_pcb'))).toBe(true);
  });
});

describe('the fabrication files', () => {
  interface Fab { saved: string; project: string; files: string[]; said_while_writing?: string[]; board_check: { errors: number; open_connections: number; parts_not_on_the_board?: number; warnings: number }; ready_to_order: boolean; note: string }

  it('are not made where there is no board', async () => {
    await circuit();
    expect(await refused('export_files', { what: 'fabrication' })).toBe('There is no board yet, so there is nothing to make: update_board puts the parts on it.');
    expect(saved).toEqual([]);
  });

  it('are saved as one zip, with a plain word that the board is not finished', async () => {
    await circuit();
    await boardOf();
    const r = await call<Fab>('export_files', { what: 'fabrication' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'My_Board-fabrication.zip', mime: 'application/zip' });
    expect(r).toMatchObject({ saved: 'My_Board-fabrication.zip', project: 'My Board', ready_to_order: false });
    // Every file in the zip is named, with what it is.
    expect(r.files.map((f) => f.split(': ')[0]).sort()).toEqual(inZip(saved[0].data));
    expect(r.files.every((f) => /^[^:]+: \S/.test(f))).toBe(true);
    expect(r.files.join('\n')).toMatch(/F_Cu|F\.Cu|top copper/i);
    expect(r.files.join('\n')).toMatch(/\.drl: /);
    // Three connections are still open, and it says so.
    expect(r.board_check).toMatchObject({ errors: 0, open_connections: 3 });
    expect(r.board_check.parts_not_on_the_board).toBeUndefined();
    expect(r.note).toBe('These are files of an unfinished board: check_board says what is wrong. Tell the person so; they should not be ordered as they are.');
    expect(describeCall('export_files', { what: 'fabrication' })).toBe('Saving the fabrication files');
  });

  it('hold the copper of a pour, which is nowhere in the project and has to be worked out', async () => {
    await circuit();
    await boardOf();
    await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
    await call<Fab>('export_files', { what: 'fabrication' });
    const back = strFromU8(unzipSync(saved[0].data)['My_Board-B_Cu.gbl']);
    // A filled region: the header's ground pin is on the back and feeds the pour.
    expect(back).toMatch(/G36\*/);
  });

  it('count parts that are still beside the board as unfinished too', async () => {
    await circuit();
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    const r = await call<Fab>('export_files', { what: 'fabrication' });
    expect(r.board_check.parts_not_on_the_board).toBe(3);
    expect(r.ready_to_order).toBe(false);
  });

  it('take a part beside the board for unfinished though nothing else is wrong', async () => {
    // One resistor that is joined to nothing, placed; and a mounting hole that is still parked: no error, nothing to route.
    await call('add_component', { device: 'R', value: '1k' });
    await call('add_component', { device: 'MountingHole', value: 'M3' });
    await call('update_board');
    await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    await call('place_part', { ref: 'R1', x: 15, y: 10 });
    const r = await call<Fab>('export_files', { what: 'fabrication' });
    expect(r.board_check).toEqual({ errors: 0, open_connections: 0, parts_not_on_the_board: 1, warnings: 0 });
    expect(r.ready_to_order).toBe(false);
    expect(r.note).toMatch(/unfinished board/);
  });

  it('say so when the board check has nothing left against the board', async () => {
    await circuit();
    await boardOf();
    const routed = await call<{ still_unrouted: string[] }>('autoroute');
    expect(routed.still_unrouted).toEqual([]);
    const r = await call<Fab>('export_files', { what: 'fabrication' });
    expect(r.board_check).toMatchObject({ errors: 0, open_connections: 0 });
    expect(r.ready_to_order).toBe(true);
    expect(r.note).toMatch(/^The board check has no error and nothing is left to route.*The person should still look the files over in the board house's viewer before ordering\.$/);
    // An error of the rule check makes it unfinished again, connected or not.
    doc.update((d) => { d.board.tracks.push({ id: 'short', net: '+5V', layer: 'F.Cu', width: 0.25, x1: 15, y1: 7, x2: 15, y2: 13 }); });
    const broken = await call<Fab>('export_files', { what: 'fabrication' });
    expect(broken.board_check.errors).toBeGreaterThan(0);
    expect(broken.ready_to_order).toBe(false);
    expect(broken.note).toMatch(/unfinished board/);
  });
});

describe('the tool for files', () => {
  it('is one of the assistant\'s tools, and takes one of two kinds', async () => {
    expect(EXPORT_TOOLS.map((t) => t.name)).toEqual(['export_files']);
    expect(TOOLS.some((t) => t.name === 'export_files')).toBe(true);
    expect(await refused('export_files', {})).toMatch(/Invalid input for export_files/);
    expect(await refused('export_files', { what: 'step' })).toMatch(/Invalid input for export_files/);
    expect(saved).toEqual([]);
  });
});
