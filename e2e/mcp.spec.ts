// An assistant outside the app, working in the page through the real MCP server: the process
// that Claude Code starts (server/mcp.mjs), the app's own server, and the page in the browser.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, menu, panel, project, saved, tab, test } from './app';

/** The MCP server, talked to the way Claude Code does: a line of JSON in, a line of JSON out. */
class Mcp {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private waiting = new Map<number, (m: { result?: unknown; error?: unknown }) => void>();
  private serial = 0;
  constructor() {
    this.proc = spawn(process.execPath, [join(process.cwd(), 'server', 'mcp.mjs')], { env: { ...process.env, CIRCUIT_STUDIO_PORT: '5199' } });
    this.proc.stdout.on('data', (d: Buffer) => {
      this.buffer += d.toString('utf8');
      for (let i = this.buffer.indexOf('\n'); i >= 0; i = this.buffer.indexOf('\n')) {
        const m = JSON.parse(this.buffer.slice(0, i)) as { id: number; result?: unknown; error?: unknown };
        this.buffer = this.buffer.slice(i + 1);
        this.waiting.get(m.id)?.(m);
        this.waiting.delete(m.id);
      }
    });
  }
  ask(method: string, params?: unknown): Promise<{ result?: unknown; error?: unknown }> {
    const id = ++this.serial;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
  }
  async tool(name: string, args: unknown = {}): Promise<{ text: string; isError: boolean }> {
    const r = (await this.ask('tools/call', { name, arguments: args })).result as { content: { text: string }[]; isError: boolean };
    return { text: r.content[0].text, isError: r.isError };
  }
  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

/** Give the project a name of its own: other tests have tabs open on the same server. */
async function named(app: Page, name: string): Promise<void> {
  await app.evaluate((n) => {
    const w = window as unknown as { __circuit: { doc: { update(fn: (d: { name: string }) => void): void } }; __circuitTurnPause: number };
    w.__circuit.doc.update((d) => { d.name = n; });
    // A turn ends after a pause of twelve seconds; here after a fraction of one.
    w.__circuitTurnPause = 400;
  }, name);
  await expect(app.locator('.project-name')).toHaveText(name);
}

test('lets an assistant outside the app build a circuit in the open project', async ({ app }, info) => {
  const mcp = new Mcp();
  try {
    const name = `outside ${Date.now()}`;
    await named(app, name);
    const init = (await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result as { serverInfo: { name: string }; instructions: string };
    expect(init.serverInfo.name).toBe('circuit-studio');
    expect(init.instructions).toMatch(/^Circuit Studio is a program on this computer/);
    const { tools } = (await mcp.ask('tools/list')).result as { tools: { name: string }[] };
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['app_status', 'get_design', 'place_block', 'auto_layout', 'simulate']));

    // Which project: the page said its new name at once, without waiting for its next question.
    await expect.poll(async () => (await mcp.tool('use_project', { name })).text).toBe(JSON.stringify({ working_on: name }));
    const status = JSON.parse((await mcp.tool('app_status')).text) as { running: boolean; open_projects: { name: string; tools_work_here?: boolean }[] };
    expect(status.running).toBe(true);
    expect(status.open_projects.find((p) => p.tools_work_here)!.name).toBe(name);

    // Read the design, then build something in it.
    const before = JSON.parse((await mcp.tool('get_design')).text) as { project: string };
    expect(before.project).toBe(name);
    const placed = await mcp.tool('place_block', { block: 'led_indicator', params: { from_net: '+5V' } });
    expect(placed.isError).toBe(false);
    await expect(app.locator('.toast', { hasText: 'An assistant outside Circuit Studio is working on this project' })).toBeVisible();
    const p = await project(app);
    expect(p.sheets[0].components.filter((c) => !c.ref.startsWith('#')).map((c) => c.ref).sort()).toEqual(['D1', 'R1']);
    // So far the pins carry name tags: the drawing comes when the turn is over.
    const tags = p.sheets[0].labels.length;
    expect(tags).toBeGreaterThan(0);
    // What a tool cannot do comes back as words the assistant can act on.
    const wrong = await mcp.tool('add_component', { device: 'no-such-part' });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toMatch(/no-such-part/);
    const bad = await mcp.tool('connect', { pins: 'R1.1' });
    expect(bad).toEqual({ text: expect.stringMatching(/^Invalid input for connect/), isError: true });
    const checks = await mcp.tool('run_checks');
    expect(checks.isError).toBe(false);
    expect(JSON.parse(checks.text)).toBeTruthy();

    // After a pause the turn is over: what was added is drawn with wires in place of the name tags.
    await expect(app.locator('.sch-ref', { hasText: /^R1$/ })).toBeVisible();
    await expect.poll(async () => (await project(app)).sheets[0].labels.length).toBeLessThan(tags);
    await expect(app.locator('footer.statusbar')).not.toContainText('Arranging and wiring');
    // All of it is one undo step, and it takes nothing else along: the name given before stays.
    await app.keyboard.press('Control+z');
    await expect.poll(async () => (await project(app)).sheets[0].components.length).toBe(0);
    expect((await project(app)).name).toBe(name);
    expect((await project(app)).sheets[0].wires).toEqual([]);
    await app.keyboard.press('Control+y');
    await expect.poll(async () => (await project(app)).sheets[0].components.filter((c) => !c.ref.startsWith('#')).length).toBe(2);
    expect((await project(app)).sheets[0].labels.length).toBeLessThan(tags);

    // Undo in the middle of a turn takes back what was done so far and nothing more; what comes after is a step of its own.
    await app.keyboard.press('Control+z');
    await expect.poll(async () => (await project(app)).sheets[0].components.length).toBe(0);
    expect((await mcp.tool('place_block', { block: 'led_indicator', params: { from_net: '+5V' } })).isError).toBe(false);
    await app.keyboard.press('Control+z');
    await expect.poll(async () => (await project(app)).sheets[0].components.length).toBe(0);
    expect((await project(app)).name).toBe(name);
    expect((await mcp.tool('place_block', { block: 'led_indicator', params: { from_net: '+3V3' } })).isError).toBe(false);
    await expect.poll(async () => (await project(app)).sheets[0].labels.length).toBeLessThan(tags);

    // The person is shown another page, and a new project is started without losing this one.
    expect((await mcp.tool('show_view', { view: 'pcb' })).isError).toBe(false);
    await expect(app.locator('svg.canvas.pcb')).toBeVisible();
    expect(await mcp.tool('show_view', { view: 'kitchen' })).toEqual({ text: expect.stringMatching(/^Invalid input for show_view/), isError: true });

    // A board, and its one connection finished by hand: looked at, drawn round the pads, taken back, then left to the router.
    type Board = { board: { tracks: { net: string }[] } };
    expect((await mcp.tool('update_board')).isError).toBe(false);
    expect((await mcp.tool('set_board_outline', { shape: 'rectangle', width: 30, height: 20 })).isError).toBe(false);
    expect((await mcp.tool('place_part', { ref: 'R1', x: 8, y: 10 })).isError).toBe(false);
    expect((await mcp.tool('place_part', { ref: 'D1', x: 20, y: 10 })).isError).toBe(false);
    const seen = JSON.parse((await mcp.tool('look_at_board', { at: 'R1', radius: 14 })).text) as { pads: { pad: string; net: string; at: [number, number] }[]; picture: { rows: string[]; nets: Record<string, string> }; open_connections: string[] };
    const of = (ref: string) => seen.pads.filter((q) => q.pad.startsWith(`${ref}.`));
    const from = of('R1').find((q) => of('D1').some((k) => k.net === q.net))!;
    const to = of('D1').find((k) => k.net === from.net)!;
    expect(seen.open_connections).toHaveLength(1);
    expect(Object.values(seen.picture.nets)).toContain(from.net);
    // Straight across would run over the other pad of one of the parts, which is refused in words.
    const across = await mcp.tool('route_track', { net: from.net, layer: 'F.Cu', points: [6, 10, 22, 10] });
    expect(across).toEqual({ text: expect.stringMatching(/^Not placed, nothing was changed: .* would touch pad /), isError: true });
    const drawn = JSON.parse((await mcp.tool('route_track', { from: from.pad, to: to.pad, points: [from.at[0], 8, to.at[0], 8] })).text) as { pieces: string[]; open_connections_of_net: { before: number; now: number } };
    expect(drawn.open_connections_of_net).toEqual({ before: 1, now: 0 });
    expect((await project(app) as unknown as Board).board.tracks).toHaveLength(3);
    expect(JSON.parse((await mcp.tool('undo')).text)).toMatchObject({ taken_back: ['route_track'] });
    expect((await project(app) as unknown as Board).board.tracks).toHaveLength(0);
    // The same connection closed by a piece of copper round the two pads: said in the answer, shown on the board, and taken away again.
    const area = JSON.parse((await mcp.tool('add_copper_area', { net: from.net, around: [from.pad, to.pad], margin: 1 })).text) as { id: string; layer: string; joins: string[]; unrouted_connections: number; flows_round?: string[] };
    expect(area.layer).toBe('F.Cu');
    expect([...area.joins].sort()).toEqual([from.pad, to.pad].sort());
    expect(area.unrouted_connections).toBe(0);
    // Pads of other nets lie in it: the copper goes round them.
    expect(area.flows_round!.length).toBeGreaterThan(0);
    await expect(app.locator('.pcb-zone-fill')).toHaveAttribute('d', /^M/);
    await app.screenshot({ path: info.outputPath('area.png') });
    expect(JSON.parse((await mcp.tool('remove_copper_pour', { id: area.id })).text)).toMatchObject({ unrouted_connections: 1 });
    await expect(app.locator('.pcb-zone-fill')).toHaveCount(0);
    // The router works in its own thread of the page, and keeps what it finds because that is better than nothing.
    expect(JSON.parse((await mcp.tool('autoroute', { again: true, seed: 2 })).text)).toMatchObject({ kept: 'the new routing', open_connections_before: 1, open_connections: 0 });
    expect((await project(app) as unknown as Board).board.tracks.every((t) => t.net === from.net)).toBe(true);
    const fresh = await mcp.tool('new_project', { name: `${name} two` });
    expect(JSON.parse(fresh.text)).toMatchObject({ project: `${name} two` });
    await expect(app.locator('.project-name')).toHaveText(`${name} two`);
    expect((await project(app)).sheets[0].components).toEqual([]);
    // The chosen tab is still the one worked in, under its new name.
    expect(JSON.parse((await mcp.tool('get_design')).text)).toMatchObject({ project: `${name} two` });
    await menu(app, 'Projects');
    // The project that was worked on before is kept (the new one is listed once something is in it).
    await expect(app.locator('.project-row strong', { hasText: new RegExp(`^${name}$`) })).toHaveCount(1);
  } finally {
    mcp.close();
  }
});

test('keeps a board state through a reload, follows the copper between two pads, and saves files when asked', async ({ app }) => {
  const mcp = new Mcp();
  try {
    const name = `states ${Date.now()}`;
    await named(app, name);
    await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const here = async (): Promise<void> => {
      await expect.poll(async () => (await mcp.tool('use_project', { name })).text).toBe(JSON.stringify({ working_on: name }));
    };
    const ask = async <T>(tool: string, args: unknown = {}): Promise<T> => {
      const r = await mcp.tool(tool, args);
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text) as T;
    };
    await here();
    await ask('place_block', { block: 'led_indicator', params: { from_net: '+5V' } });
    await ask('update_board');
    await ask('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
    await ask('place_part', { ref: 'R1', x: 8, y: 10 });
    await ask('place_part', { ref: 'D1', x: 20, y: 10 });
    expect(await ask<{ open_connections: number }>('autoroute')).toMatchObject({ open_connections: 0 });

    // The copper between the two pads that share a net, piece by piece: it starts and ends on them.
    const seen = await ask<{ pads: { pad: string; net: string }[] }>('look_at_board', { at: 'R1', radius: 14, picture: false });
    const of = (ref: string) => seen.pads.filter((q) => q.pad.startsWith(`${ref}.`));
    const from = of('R1').find((q) => of('D1').some((k) => k.net === q.net))!;
    const to = of('D1').find((k) => k.net === from.net)!;
    const way = await ask<{ joined: boolean; way: Record<string, unknown>[]; this_way_carries_a: number }>('copper_between', { from: from.pad, to: to.pad });
    expect(way.joined).toBe(true);
    expect(way.way[0]).toMatchObject({ pad: from.pad });
    expect(way.way[way.way.length - 1]).toMatchObject({ pad: to.pad });
    expect(way.this_way_carries_a).toBeGreaterThan(0);

    // The board as it is now, kept beside the project in the browser; then the routing is cleared away.
    const tracks = (await project(app)).board.tracks.length;
    expect(tracks).toBeGreaterThan(0);
    expect((await ask<{ note: string }>('save_board', { name: 'routed' })).note).toMatch(/^Kept in this browser beside the project/);
    await ask('clear_routing');
    expect((await project(app)).board.tracks).toHaveLength(0);
    await saved(app);

    // The page is loaded anew, as after closing the program: the state is still there, and brings the tracks back.
    await app.reload();
    await expect(app.locator('.project-name')).toHaveText(name);
    await here();
    const board = await ask<{ saved_board_states: { name: string; saved_at: string; tracks: number }[] }>('get_board');
    expect(board.saved_board_states).toEqual([{ name: 'routed', saved_at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d$/), tracks, vias: expect.any(Number) }]);
    expect(await ask<{ restored: string; board_now: { tracks: number } }>('restore_board')).toMatchObject({ restored: 'routed', board_now: { tracks } });
    await expect.poll(async () => (await project(app)).board.tracks.length).toBe(tracks);

    // Asked for the files, the page saves them as the menu would: the browser gets a download of the name the answer gives.
    const [kicad, said] = await Promise.all([app.waitForEvent('download'), ask<{ saved: string; files: string[] }>('export_files', { what: 'kicad' })]);
    expect(said.saved).toMatch(/-kicad\.zip$/);
    expect(kicad.suggestedFilename()).toBe(said.saved);
    expect(said.files.some((f) => f.endsWith('.kicad_pcb'))).toBe(true);
    const [fab, made] = await Promise.all([app.waitForEvent('download'), ask<{ saved: string; ready_to_order: boolean; board_check: { errors: number; open_connections: number } }>('export_files', { what: 'fabrication' })]);
    expect(fab.suggestedFilename()).toBe(made.saved);
    expect(made).toMatchObject({ ready_to_order: true, board_check: { errors: 0, open_connections: 0 } });
  } finally {
    mcp.close();
  }
});

test('says when a strip of copper is too thin for its current, in the board check and in the panel, no longer once it is wider, and says it of the way back through ground', async ({ app }, info) => {
  const mcp = new Mcp();
  try {
    const name = `strip ${Date.now()}`;
    await named(app, name);
    await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    await expect.poll(async () => (await mcp.tool('use_project', { name })).text).toBe(JSON.stringify({ working_on: name }));
    const ask = async <T>(tool: string, args: unknown = {}): Promise<T> => {
      const r = await mcp.tool(tool, args);
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text) as T;
    };
    // Two connectors with 5 A between them, at either end of the board, and no track: a strip of copper joins them.
    for (const ref of ['J1', 'J2']) await ask('add_component', { device: 'Conn_01x02', ref });
    await ask('connect', { net: '+5V', pins: ['J1.1', 'J2.1'] });
    await ask('connect', { net: 'GND', pins: ['J1.2', 'J2.2'] });
    await ask('update_board');
    await ask('set_board_outline', { shape: 'rectangle', width: 46, height: 20 });
    await ask('place_part', { ref: 'J1', x: 7, y: 10 });
    await ask('place_part', { ref: 'J2', x: 39, y: 10 });
    await ask('set_net_current', { nets: ['+5V'], amps: 5 });
    type Seen = { pads: { pad: string; at: [number, number] }[] };
    const pads = [...(await ask<Seen>('look_at_board', { at: 'J1', radius: 6, picture: false })).pads, ...(await ask<Seen>('look_at_board', { at: 'J2', radius: 6, picture: false })).pads];
    const at = (pad: string): [number, number] => pads.find((q) => q.pad === pad)!.at;
    // Out of each connector away from its ground pin, and straight across from the one to the other.
    const out = (ref: string): number[] => {
      const [x, y] = at(`${ref}.1`), [gx, gy] = at(`${ref}.2`), far = 3 / Math.hypot(x - gx, y - gy);
      return [x + (x - gx) * far, y + (y - gy) * far];
    };
    const along = [...at('J1.1'), ...out('J1'), ...out('J2'), ...at('J2.1')];
    const thin = await ask<{ id: string; joins: string[]; for_its_current: string }>('add_copper_area', { net: '+5V', layer: 'F.Cu', along, width: 0.8 });
    expect([...thin.joins].sort()).toEqual(['J1.1', 'J2.1']);
    expect(thin.for_its_current).toMatch(/good for about 2\.\d A: too little, and check_board warns of it/);
    const warned = (await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('the +5V pour on F.Cu'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^\+5V: up to 5 A go through J\d\.1, and the copper between it and J\d\.1 is good for about 2\.\d A: the \+5V pour on F\.Cu, which has only 0\.80 mm of copper across there for about \d\d mm\. It takes about 1\.\d\d mm across in all: /);

    // The panel says the same, and a click on the warning selects the pour it is about.
    await tab(app, 'PCB');
    await panel(app, 'Checks');
    const row = app.locator('.check-row.warning', { hasText: 'the +5V pour on F.Cu' });
    await expect(row).toHaveCount(1);
    await row.click();
    expect(await app.evaluate(() => (window as unknown as { __circuit: { ui: { get(): { selection: string[] } } } }).__circuit.ui.get().selection)).toEqual([thin.id]);
    await app.screenshot({ path: info.outputPath('strip.png') });

    // As wide as the current asks for, in the place of the thin one: nothing is said any more.
    const wide = await ask<{ id: string; for_its_current: string }>('add_copper_area', { net: '+5V', layer: 'F.Cu', along, width: 2, instead_of: thin.id });
    expect(wide.for_its_current).toBe('5 A asks for 1.85 mm of copper on F.Cu: it is that wide everywhere between what it joins.');
    expect((await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('pour on'))).toEqual([]);
    await expect(row).toHaveCount(0);

    // What goes out comes back: ground joined by a thin track, on the far side of the connectors, is said as soon as it is joined.
    const away = (ref: string): number[] => {
      const [x, y] = at(`${ref}.2`), [px, py] = at(`${ref}.1`), far = 3 / Math.hypot(x - px, y - py);
      return [x + (x - px) * far, y + (y - py) * far];
    };
    expect((await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('come back'))).toEqual([]);
    await ask('route_track', { from: 'J1.2', to: 'J2.2', layer: 'B.Cu', points: [...away('J1'), ...away('J2')], width: 0.3 });
    const back = (await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('come back'));
    expect(back).toHaveLength(1);
    expect(back[0]).toMatch(/^GND: up to 5 A come back through J\d\.2, and the copper between it and J\d\.2 is good for about 1\.4 A: a track only 0\.30 mm wide\. Make it about 1\.85 mm wide, or use a copper pour/);
    await expect(app.locator('.check-row.warning', { hasText: 'GND: up to 5 A come back through' })).toHaveCount(1);

    // Whose way back was judged is said with the answer of the check.
    expect((await ask<{ ground_judged_for: string[] }>('check_board')).ground_judged_for).toEqual(['J1: 5 A', 'J2: 5 A']);
    // Room for a via, found on every layer at once: the place the tool names takes the via.
    const room = await ask<{ net: string; fits: { at: [number, number]; to_spare_mm: number }[] }>('via_room', { x: away('J1')[0], y: away('J1')[1], net: 'GND', radius: 1 });
    expect(room.net).toBe('GND');
    expect(room.fits.length).toBeGreaterThan(0);
    expect(room.fits[0].to_spare_mm).toBeGreaterThanOrEqual(0);
    const put = await ask<{ via: string }>('place_via', { x: room.fits[0].at[0], y: room.fits[0].at[1], net: 'GND' });
    // A via of the other net does not fit on that track, and the answer says what is in the way.
    const none = await ask<{ fits: unknown[]; none: { in_the_way: string }; says: string; at_the_point: { in_the_way: string } }>('via_room', { x: away('J1')[0], y: away('J1')[1], net: '+5V', radius: 0.2 });
    expect(none.fits).toEqual([]);
    expect(none.none.in_the_way).toMatch(/^a (track|via) of GND/);
    expect(none.says).toMatch(/^No via of [\d./]+ fits within 0\.2 mm\./);
    // What stands at the very point that was asked about is said too, and a via that is to be moved is not in
    // its own way: the tool finds where it may go, and the move says whether its hole is clear of the pads then.
    expect(none.at_the_point.in_the_way).toMatch(/of GND/);
    const where = await ask<{ moving: string; net: string; fits: { at: [number, number] }[] }>('via_room', { moving: put.via, radius: 1 });
    expect(where).toMatchObject({ moving: put.via, net: 'GND' });
    expect(where.fits[0].at).toEqual(room.fits[0].at);
    const to = where.fits.find((q) => q.at[0] !== room.fits[0].at[0] || q.at[1] !== room.fits[0].at[1])!;
    const moved = await ask<{ moved: { via: string }; hole: string }>('move_copper', { id: put.via, x: to.at[0], y: to.at[1] });
    expect(moved).toMatchObject({ moved: { via: put.via }, hole: 'clear of every solder pad' });
    // One net read by itself: its pads, who carries its current, its copper and what of it is open.
    const net = await ask<{ net: string; stated_current_a: number; pads: { pad: string }[]; current_goes_through: string[]; copper: { tracks: number; vias: number }; open_connections: string[] }>('get_net', { pad: 'J1.1' });
    expect(net).toMatchObject({ net: '+5V', stated_current_a: 5 });
    expect(net.pads.map((q) => q.pad).sort()).toEqual(['J1.1', 'J2.1']);
    expect(net.current_goes_through).toEqual(['J1 (pin 1): 5 A', 'J2 (pin 1): 5 A']);
    const ground = await ask<{ net: string; current_comes_back_through: string[]; copper: { tracks: number; vias: number } }>('get_net', { net: 'GND' });
    expect(ground.current_comes_back_through).toEqual(['J1 (J1.2): 5 A', 'J2 (J2.2): 5 A']);
    // (The track from pad to pad was drawn along two points: three pieces.)
    expect(ground.copper).toMatchObject({ tracks: 3, vias: 1 });
  } finally {
    mcp.close();
  }
});

test('says where a pin that measures a current is joined away from its resistor, in the board check and in the panel, and lists copper that is a little short of its current', async ({ app }, info) => {
  const mcp = new Mcp();
  try {
    const name = `sense ${Date.now()}`;
    await named(app, name);
    await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    await expect.poll(async () => (await mcp.tool('use_project', { name })).text).toBe(JSON.stringify({ working_on: name }));
    const ask = async <T>(tool: string, args: unknown = {}): Promise<T> => {
      const r = await mcp.tool(tool, args);
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text) as T;
    };
    // 3 A come in at J1, go through a resistor of 10 milliohms and leave at J2; an amplifier measures across it.
    for (const ref of ['J1', 'J2']) await ask('add_component', { device: 'Conn_01x02', ref });
    await ask('add_component', { device: 'R', ref: 'R1', value: '10m', footprint: 'R_2512' });
    await ask('add_component', { device: 'Opamp_SOT23-5', ref: 'U1' });
    await ask('connect', { net: 'VIN', pins: ['J1.1', 'R1.1', 'U1.3'] });
    await ask('connect', { net: 'VLOAD', pins: ['R1.2', 'J2.1', 'U1.4'] });
    await ask('connect', { net: 'GND', pins: ['J1.2', 'J2.2', 'U1.2'] });
    await ask('update_board');
    await ask('set_board_outline', { shape: 'rectangle', width: 50, height: 24 });
    await ask('place_part', { ref: 'J1', x: 6, y: 14 });
    await ask('place_part', { ref: 'R1', x: 25, y: 14 });
    await ask('place_part', { ref: 'J2', x: 44, y: 14 });
    await ask('place_part', { ref: 'U1', x: 25, y: 6 });
    await ask('set_net_current', { nets: ['VIN', 'VLOAD'], amps: 3 });
    type Seen = { pads: { pad: string; at: [number, number] }[] };
    const pads = (await Promise.all(['J1', 'R1', 'J2', 'U1'].map((at) => ask<Seen>('look_at_board', { at, radius: 6, picture: false })))).flatMap((q) => q.pads);
    const at = (pad: string): [number, number] => pads.find((q) => q.pad === pad)!.at;
    // The copper of the current: 0.6 mm where 3 A ask for 0.9, good for 2.8 A between two pads 16 mm apart, which
    // the check lets pass; and 0.9 mm behind the resistor.
    await ask('route_track', { from: 'J1.1', to: 'R1.1', width: 0.6 });
    await ask('route_track', { from: 'R1.2', to: 'J2.1', width: 0.9 });
    const first = await ask<{ warnings: string[]; short_of_the_stated_current?: string[]; short_means?: string }>('check_board');
    expect(first.warnings.filter((w) => /^VIN|^VLOAD|measures/.test(w))).toEqual([]);
    expect(first.short_of_the_stated_current).toHaveLength(1);
    expect(first.short_of_the_stated_current![0]).toMatch(/^VIN: up to 3 A go through [JR]\d\.1, and the copper between it and [JR]\d\.1 is good for about 2\.8 A: a track only 0\.60 mm wide\. Make it about 0\.90 mm wide, or use a copper pour \(near [\d.]+, [\d.]+\)$/);
    expect(first.short_means).toMatch(/^No warnings: /);

    // Pin 3 of the amplifier, led onto that track 8 mm before the resistor: it measures those 8 mm too.
    const [jx, jy] = at('J1.1'), [rx, ry] = at('R1.1'), back = 8 / Math.hypot(rx - jx, ry - jy);
    const tap = [Math.round((rx + (jx - rx) * back) * 100) / 100, Math.round((ry + (jy - ry) * back) * 100) / 100];
    const wrong = await ask<{ pieces: string[] }>('route_track', { from: 'U1.3', points: tap });
    const said = (await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('measures the current'));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^U1\.3 measures the current through R1 by the voltage across it, and its copper joins VIN about [67](\.\d)? mm of track before the pad of the resistor: about [56](\.\d)? mΩ of copper that the current goes through are measured with the 10 mΩ of R1, which reads up to [56]\d % too much\. Lead it to R1\.1 by a track of its own that joins nothing else of VIN on the way \(near [\d.]+, [\d.]+\) \[w[0-9a-z]{7}\]$/);
    await tab(app, 'PCB');
    await panel(app, 'Checks');
    const row = app.locator('.check-row.warning', { hasText: 'U1.3 measures the current through R1' });
    await expect(row).toHaveCount(1);
    await app.screenshot({ path: info.outputPath('sense.png') });

    // Taken away and led to the pad of the resistor itself: nothing is said any more.
    await ask('remove_copper', { ids: wrong.pieces });
    await ask('route_track', { from: 'U1.3', to: 'R1.1', width: 0.2 });
    await ask('route_track', { from: 'U1.4', to: 'R1.2', width: 0.2 });
    expect((await ask<{ warnings: string[] }>('check_board')).warnings.filter((w) => w.includes('measures the current'))).toEqual([]);
    await expect(row).toHaveCount(0);
  } finally {
    mcp.close();
  }
});
