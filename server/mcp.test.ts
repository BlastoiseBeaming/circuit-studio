// The MCP server (mcp.mjs): what it offers is the assistant's own tool list, and it speaks the
// protocol to whoever starts it, passing calls on to the app's server and from there to a page.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OUTSIDE_INSTRUCTIONS, OUTSIDE_TOOLS, SERVER_TOOLS } from '../src/ai/outsideTools';
import { TOOLS } from '../src/ai/tools';
import { announce, Bridge, type Call, handleBridge } from './bridge';

const FILE = join(process.cwd(), 'server', 'mcp-tools.json');
const offered = () => ({
  instructions: OUTSIDE_INSTRUCTIONS,
  tools: [...OUTSIDE_TOOLS, ...TOOLS].map(({ name, description, input_schema }) => ({ name, description, input_schema })),
});

describe('what the MCP server offers', () => {
  it('is the tool list of the assistant inside the app, word for word', () => {
    // The MCP server runs without the app's code, so it reads the list from a file.
    // WRITE_MCP_TOOLS=1 npx vitest run server/mcp.test.ts   writes that file anew after the tools changed.
    if (process.env.WRITE_MCP_TOOLS) writeFileSync(FILE, `${JSON.stringify(offered(), null, 1)}\n`);
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual(JSON.parse(JSON.stringify(offered())));
  });

  it('fits what Claude Code takes: names it accepts, no name twice, texts short enough to be shown whole', () => {
    const { tools, instructions } = offered();
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of tools) {
      expect(t.name, t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect((t.description ?? '').length, t.name).toBeGreaterThan(20);
      expect((t.description ?? '').length, t.name).toBeLessThanOrEqual(4096);
      expect(t.input_schema.type, t.name).toBe('object');
    }
    expect(instructions.length).toBeLessThanOrEqual(4096);
    for (const name of SERVER_TOOLS) expect(tools.some((t) => t.name === name), name).toBe(true);
    for (const name of ['get_design', 'place_block', 'connect', 'run_checks', 'simulate', 'update_board', 'auto_layout', 'new_project', 'show_view']) expect(tools.some((t) => t.name === name), name).toBe(true);
  });
});

/** One MCP server process, talked to the way a client does: a line of JSON in, a line of JSON out. */
class Client {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private waiting = new Map<number, (m: Record<string, unknown>) => void>();
  private serial = 0;
  readonly stray: string[] = [];
  constructor(port: number) {
    this.proc = spawn(process.execPath, [join(process.cwd(), 'server', 'mcp.mjs')], { env: { ...process.env, CIRCUIT_STUDIO_PORT: String(port) } });
    this.proc.stdout.on('data', (d: Buffer) => {
      this.buffer += d.toString('utf8');
      for (let i = this.buffer.indexOf('\n'); i >= 0; i = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        const m = JSON.parse(line) as Record<string, unknown>;
        const take = typeof m.id === 'number' ? this.waiting.get(m.id) : undefined;
        if (take) {
          this.waiting.delete(m.id as number);
          take(m);
        } else this.stray.push(line);
      }
    });
  }
  raw(line: string): void {
    this.proc.stdin.write(`${line}\n`);
  }
  ask(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const id = ++this.serial;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.raw(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    });
  }
  async tool(name: string, args: unknown = {}): Promise<{ text: string; isError: boolean }> {
    const r = (await this.ask('tools/call', { name, arguments: args })).result as { content: { type: string; text: string }[]; isError: boolean };
    expect(r.content).toHaveLength(1);
    expect(r.content[0].type).toBe('text');
    return { text: r.content[0].text, isError: r.isError };
  }
  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

describe('the MCP server at work', () => {
  let server: Server, port = 0, forget = () => {};
  const bridge = new Bridge();
  const got: { tab: string; call: Call }[] = [];
  let open = true;
  /** A page that takes calls and answers them: what the browser tab does. */
  const page = async (tab: string, project: string, active: number, reply: (c: Call) => { content: string; isError: boolean }): Promise<void> => {
    while (open) {
      const call = await bridge.next(tab, project, active);
      if (!call) continue;
      got.push({ tab, call });
      bridge.result(tab, call.id, reply(call));
    }
  };
  let client: Client;

  beforeAll(async () => {
    server = createServer((req, res) => void handleBridge(bridge, 'the-word', req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    forget = announce(process.cwd(), port, 'the-word');
    client = new Client(port);
  });
  afterAll(() => {
    open = false;
    client.close();
    forget();
    server.closeAllConnections();
    server.close();
  });

  it('introduces itself and lists its tools the way the protocol asks', async () => {
    const init = (await client.ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result as Record<string, unknown>;
    expect(init.protocolVersion).toBe('2025-03-26');
    expect(init.capabilities).toEqual({ tools: {} });
    expect(init.serverInfo).toMatchObject({ name: 'circuit-studio' });
    expect(init.instructions).toBe(OUTSIDE_INSTRUCTIONS);
    // A version it does not know is answered with the newest it does.
    expect(((await client.ask('initialize', { protocolVersion: '1999-01-01' })).result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
    // A notice gets no answer.
    client.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect((await client.ask('ping')).result).toEqual({});
    const { tools } = (await client.ask('tools/list')).result as { tools: { name: string; description: string; inputSchema: { type: string } }[] };
    expect(tools.map((t) => t.name)).toEqual(offered().tools.map((t) => t.name));
    expect(tools.find((t) => t.name === 'place_block')!.inputSchema).toEqual(JSON.parse(JSON.stringify(TOOLS.find((t) => t.name === 'place_block')!.input_schema)));
    expect(tools.every((t) => t.inputSchema.type === 'object' && t.description.length > 0)).toBe(true);
    expect(client.stray).toEqual([]);
  });

  it('says so when Circuit Studio has no tab open', async () => {
    expect(await client.tool('app_status')).toEqual({ text: expect.stringMatching(/no tab of it is open in a browser/), isError: true });
    expect(await client.tool('get_design')).toEqual({ text: expect.stringMatching(/no tab of it is open in a browser.*http:\/\/127\.0\.0\.1:\d+\//), isError: true });
  });

  it('passes a call on to the page and its answer back', async () => {
    void page('tab-lamp1', 'Lamp', 2000, (c) => (c.tool === 'add_component' ? { content: 'There is no device "nothing".', isError: true } : { content: JSON.stringify({ tool: c.tool, input: c.input }), isError: false }));
    await new Promise((r) => setTimeout(r, 30));
    expect(await client.tool('get_design')).toEqual({ text: '{"tool":"get_design","input":{}}', isError: false });
    expect(await client.tool('place_block', { block: 'led_indicator', params: { from_net: '+5V' } })).toEqual({ text: '{"tool":"place_block","input":{"block":"led_indicator","params":{"from_net":"+5V"}}}', isError: false });
    // What a tool could not do comes back as an error the assistant can read, not as a failure of the protocol.
    expect(await client.tool('add_component', { device: 'nothing' })).toEqual({ text: 'There is no device "nothing".', isError: true });
    expect(got.map((g) => [g.tab, g.call.tool])).toEqual([['tab-lamp1', 'get_design'], ['tab-lamp1', 'place_block'], ['tab-lamp1', 'add_component']]);
    expect(await client.tool('no_such_tool')).toEqual({ text: 'Unknown tool "no_such_tool".', isError: true });
  });

  it('tells which projects are open, and works in the one that is chosen', async () => {
    void page('tab-radio', 'Radio', 5000, (c) => ({ content: `radio:${c.tool}`, isError: false }));
    await new Promise((r) => setTimeout(r, 30));
    const s = JSON.parse((await client.tool('app_status')).text) as { open_projects: { name: string; tools_work_here?: boolean }[]; note: string };
    // The tab that was used last comes first; the tools are where they have been working.
    expect(s.open_projects.map((p) => [p.name, !!p.tools_work_here])).toEqual([['Radio', false], ['Lamp', true]]);
    expect(s.note).toMatch(/More than one tab/);
    expect((await client.tool('run_checks')).text).toBe('{"tool":"run_checks","input":{}}');
    expect(await client.tool('use_project', { name: 'Piano' })).toEqual({ text: 'No open tab shows a project called "Piano". Open: "Radio", "Lamp".', isError: true });
    expect(await client.tool('use_project', { name: 'radio' })).toEqual({ text: '{"working_on":"Radio"}', isError: false });
    expect((await client.tool('run_checks')).text).toBe('radio:run_checks');
    const again = JSON.parse((await client.tool('app_status')).text) as typeof s;
    expect(again.open_projects.map((p) => [p.name, !!p.tools_work_here])).toEqual([['Radio', true], ['Lamp', false]]);
  });

  it('answers what it does not know and what it cannot read as the protocol says', async () => {
    expect((await client.ask('resources/list')).error).toMatchObject({ code: -32601 });
    client.raw('this is not json');
    await new Promise((r) => setTimeout(r, 50));
    expect(client.stray.map((l) => JSON.parse(l) as { error: { code: number } }).map((m) => m.error.code)).toEqual([-32700]);
  });

  it('says how to start Circuit Studio when it is not running, and when what runs there is something else', async () => {
    const nobody = new Client(1);
    expect(await nobody.tool('get_design')).toEqual({ text: expect.stringMatching(/Circuit Studio is not running on this computer.*desktop icon/), isError: true });
    expect(await nobody.tool('app_status')).toEqual({ text: expect.stringMatching(/not running/), isError: true });
    nobody.close();
    // A server that started anew has another word: the one written down no longer fits.
    const other = createServer((req, res) => void handleBridge(new Bridge(), 'another-word', req, res));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const at = (other.address() as AddressInfo).port;
    const stale = announce(process.cwd(), at, 'an-old-word');
    const lost = new Client(at);
    expect(await lost.tool('get_design')).toEqual({ text: expect.stringMatching(/does not take requests from here/), isError: true });
    lost.close();
    stale();
    other.close();
  });
});

// An assistant in the middle of a job must stay in the project it works on. The tools used to go, on every call, to
// the tab the person had used last: a second tab opened meanwhile, and the next tool ran in another project.
describe('the tab the MCP server works in', () => {
  let server: Server, port = 0, forget = () => {};
  // Pages that stop asking count as closed after a moment here, not after most of a minute.
  const bridge = new Bridge(() => Date.now(), { hold: 200, gone: 150, patience: 60_000 });
  const pages = new Map<string, { project: string; active: number; open: boolean }>();
  const ran: string[] = [];
  /** A browser tab with a project in it: answers every call with its tab and what it was asked. */
  const open = (tab: string, project: string, active: number): void => {
    const me = { project, active, open: true };
    pages.set(tab, me);
    void (async () => {
      while (me.open) {
        const call = await bridge.next(tab, me.project, me.active);
        if (!call || !me.open) continue;
        ran.push(`${tab}:${call.tool}`);
        // A new project is started in the tab, as the app does it; everything else is answered with the project and the tool.
        if (call.tool === 'new_project') me.project = String((call.input as { name: string }).name);
        bridge.result(tab, call.id, { content: call.tool === 'new_project' ? JSON.stringify({ project: me.project }) : `${me.project}:${call.tool}`, isError: false });
      }
    })();
  };
  const close = async (tab: string): Promise<void> => {
    pages.get(tab)!.open = false;
    bridge.hungUp(tab);
    await new Promise((r) => setTimeout(r, 400));
  };
  const settle = () => new Promise((r) => setTimeout(r, 40));
  let client: Client;

  beforeAll(async () => {
    server = createServer((req, res) => void handleBridge(bridge, 'the-word', req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    forget = announce(process.cwd(), port, 'the-word');
  });
  beforeEach(() => {
    client = new Client(port);
  });
  afterEach(async () => {
    client.close();
    for (const tab of [...pages.keys()].filter((t) => pages.get(t)!.open)) await close(tab);
    pages.clear();
    ran.length = 0;
  });
  afterAll(() => {
    forget();
    server.closeAllConnections();
    server.close();
  });

  it('is the one it was first used in, whichever tab the person uses afterwards', async () => {
    open('tab-ups', 'Supply', 1000);
    await settle();
    expect((await client.tool('get_design')).text).toBe('Supply:get_design');
    // A second tab is opened and looked at: it is the one used last now.
    open('tab-other', 'Blinker', 9000);
    await settle();
    expect((await client.tool('add_component')).text).toBe('Supply:add_component');
    expect((await client.tool('run_checks')).text).toBe('Supply:run_checks');
    expect(ran).toEqual(['tab-ups:get_design', 'tab-ups:add_component', 'tab-ups:run_checks']);
    // And says so when asked, although the other tab comes first as the one used last.
    const s = JSON.parse((await client.tool('app_status')).text) as { open_projects: { name: string; tools_work_here?: boolean }[]; note: string };
    expect(s.open_projects.map((p) => [p.name, !!p.tools_work_here])).toEqual([['Blinker', false], ['Supply', true]]);
    expect(s.note).toMatch(/stay there, whichever tab the person uses; use_project chooses another/);
    // Told otherwise, it goes there and stays there.
    expect((await client.tool('use_project', { name: 'Blinker' })).text).toBe('{"working_on":"Blinker"}');
    pages.get('tab-ups')!.active = 20_000;
    await new Promise((r) => setTimeout(r, 260));
    expect((await client.tool('run_checks')).text).toBe('Blinker:run_checks');
  });

  it('is the one app_status named, even if another tab is used before the first tool', async () => {
    open('tab-a', 'Alpha', 5000);
    open('tab-b', 'Beta', 1000);
    await settle();
    const s = JSON.parse((await client.tool('app_status')).text) as { open_projects: { name: string; tools_work_here?: boolean }[] };
    expect(s.open_projects.map((p) => [p.name, !!p.tools_work_here])).toEqual([['Alpha', true], ['Beta', false]]);
    pages.get('tab-b')!.active = 30_000;
    await new Promise((r) => setTimeout(r, 260));
    expect((await client.tool('get_design')).text).toBe('Alpha:get_design');
  });

  it('goes on in the same project when its page was loaded anew, and does nothing in another project when its tab was closed', async () => {
    open('tab-1', 'Supply', 1000);
    open('tab-x', 'Blinker', 500);
    await settle();
    expect((await client.tool('get_design')).text).toBe('Supply:get_design');
    // The page is loaded again: another tab to the server, the same project to the person.
    await close('tab-1');
    open('tab-2', 'Supply', 700);
    await settle();
    expect(await client.tool('add_component')).toEqual({ text: 'Supply:add_component', isError: false });
    expect(ran.at(-1)).toBe('tab-2:add_component');
    // Closed for good: the tab that is left shows another project, and nothing is done there.
    await close('tab-2');
    const refused = await client.tool('add_component');
    expect(refused).toEqual({ text: 'Nothing was done: the tab these tools were working in ("Supply") has been closed. Open now: "Blinker". Call use_project to go on in one of them.', isError: true });
    expect(ran.filter((r) => r.startsWith('tab-x'))).toEqual([]);
    // Until it is told to go on there.
    expect((await client.tool('use_project', { name: 'Blinker' })).isError).toBe(false);
    expect((await client.tool('add_component')).text).toBe('Blinker:add_component');
  });

  it('does not guess between two tabs that show a project of the same name', async () => {
    open('tab-1', 'Supply', 1000);
    await settle();
    expect((await client.tool('get_design')).text).toBe('Supply:get_design');
    await close('tab-1');
    // Two copies of it are open now (a backup opened beside the project, say): which one was meant cannot be told.
    open('tab-2', 'Supply', 700);
    open('tab-3', 'Supply', 600);
    await settle();
    expect(await client.tool('add_component')).toEqual({ text: 'Nothing was done: the tab these tools were working in ("Supply") has been closed. Open now: "Supply", "Supply". Call use_project to go on in one of them.', isError: true });
    expect(ran).toEqual(['tab-1:get_design']);
  });

  it('does nothing when the tab it works in shows another project than before, until it is told to go on there', async () => {
    open('tab-1', 'Supply', 1000);
    open('tab-x', 'Blinker', 500);
    await settle();
    expect((await client.tool('get_design')).text).toBe('Supply:get_design');
    // The person opens another project in that same tab.
    pages.get('tab-1')!.project = 'Radio';
    await new Promise((r) => setTimeout(r, 260));
    const refused = await client.tool('add_component');
    expect(refused).toEqual({ text: 'Nothing was done: the tab these tools were working in now shows "Radio"; it showed "Supply" before. Call use_project with "Radio" to go on in it, or with another open project ("Blinker").', isError: true });
    expect((await client.tool('run_checks')).isError).toBe(true);
    expect(ran).toEqual(['tab-1:get_design']);
    expect((await client.tool('use_project', { name: 'Radio' })).text).toBe('{"working_on":"Radio"}');
    expect((await client.tool('add_component')).text).toBe('Radio:add_component');
  });

  it('goes on in a new project that it started itself', async () => {
    open('tab-1', 'Supply', 1000);
    await settle();
    expect((await client.tool('get_design')).text).toBe('Supply:get_design');
    expect((await client.tool('new_project', { name: 'Supply two' })).text).toBe('{"project":"Supply two"}');
    // At once, and after the page has told the server its new name.
    expect((await client.tool('get_design')).text).toBe('Supply two:get_design');
    await new Promise((r) => setTimeout(r, 260));
    expect((await client.tool('add_component')).text).toBe('Supply two:add_component');
  });
});

