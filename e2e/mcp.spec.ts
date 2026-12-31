// An assistant outside the app, working in the page through the real MCP server: the process
// that Claude Code starts (server/mcp.mjs), the app's own server, and the page in the browser.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, menu, project, test } from './app';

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
