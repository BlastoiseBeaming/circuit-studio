// The meeting point between the MCP server and the page: who gets which call, what happens when
// a page is slow or gone, and who is let in.
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bridge, fromTheMcpServer, handleBridge, NoPage } from './bridge';

describe('calls and pages', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const make = () => new Bridge(() => Date.now(), { hold: 25_000, gone: 40_000, patience: 600_000 });

  it('gives a call to the page that is waiting, and the answer to who called', async () => {
    const b = make();
    const asked = b.next('tab-a', 'Lamp', 100);
    const called = b.call('get_design', { a: 1 });
    const call = (await asked)!;
    expect(call).toMatchObject({ tool: 'get_design', input: { a: 1 } });
    expect(b.list()).toMatchObject([{ tab: 'tab-a', project: 'Lamp', busy: true }]);
    expect(b.result('tab-a', call.id, { content: 'ok', isError: false })).toBe(true);
    expect(await called).toEqual({ content: 'ok', isError: false });
    expect(b.list()[0].busy).toBe(false);
    // An answer nobody waits for any more, or from another page, is not taken.
    expect(b.result('tab-a', call.id, { content: 'again', isError: false })).toBe(false);
    expect(b.result('tab-x', 'nothing', { content: '', isError: false })).toBe(false);
  });

  it('takes the answer to a call only from the page that was given it', async () => {
    const b = make();
    const asked = b.next('tab-a', 'Lamp', 100);
    void b.next('tab-b', 'Radio', 50);
    const called = b.call('get_design', {});
    const call = (await asked)!;
    let answered = '';
    void called.then((o) => (answered = o.content));
    expect(b.result('tab-b', call.id, { content: 'not mine to answer', isError: false })).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(answered).toBe('');
    expect(b.result('tab-a', call.id, { content: 'the real one', isError: false })).toBe(true);
    expect((await called).content).toBe('the real one');
  });

  it('keeps a call for a page that is busy with the one before, in order', async () => {
    const b = make();
    const first = (await Promise.all([b.next('tab-a', 'Lamp', 1), Promise.resolve(void b.call('one', {}))]))[0]!;
    const two = b.call('two', {}), three = b.call('three', {});
    b.result('tab-a', first.id, { content: '1', isError: false });
    const second = (await b.next('tab-a', 'Lamp', 1))!;
    expect(second.tool).toBe('two');
    b.result('tab-a', second.id, { content: '2', isError: false });
    const third = (await b.next('tab-a', 'Lamp', 1))!;
    expect(third.tool).toBe('three');
    b.result('tab-a', third.id, { content: '3', isError: false });
    expect([await two, await three].map((o) => o.content)).toEqual(['2', '3']);
  });

  it('tells a page there is nothing after a while, so that it asks again', async () => {
    const b = make();
    const asked = b.next('tab-a', 'Lamp', 1);
    await vi.advanceTimersByTimeAsync(24_000);
    let settled = false;
    void asked.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await asked).toBeNull();
    // A page that asks twice gets an answer to the first question at once.
    const one = b.next('tab-a', 'Lamp', 1), two = b.next('tab-a', 'Lamp', 1);
    expect(await one).toBeNull();
    void b.call('x', {});
    expect((await two)!.tool).toBe('x');
  });

  it('works in the page that was used last, or in the one that is named', async () => {
    const b = make();
    const lamp = b.next('tab-lamp', 'Lamp', 1000), radio = b.next('tab-radio', 'Radio', 5000);
    expect(b.list().map((t) => t.project)).toEqual(['Radio', 'Lamp']);
    void b.call('here', {});
    expect((await radio)!.tool).toBe('here');
    void b.call('there', {}, 'tab-lamp');
    expect((await lamp)!.tool).toBe('there');
    // The person goes to the other tab: the next call follows them.
    const again = b.next('tab-lamp', 'Lamp renamed', 9000);
    expect(b.list().map((t) => t.project)).toEqual(['Lamp renamed', 'Radio']);
    void again;
  });

  it('says so when there is no page, or the named one is gone', async () => {
    const b = make();
    expect(() => b.call('x', {})).toThrow(NoPage);
    expect(() => b.call('x', {})).toThrow(/No tab of Circuit Studio is open/);
    void b.next('tab-a', 'Lamp', 1);
    expect(() => b.call('x', {}, 'tab-gone')).toThrow(/has been closed/);
    // A page whose connection broke is not given work, and after a while it counts as closed.
    b.hungUp('tab-a');
    await vi.advanceTimersByTimeAsync(41_000);
    expect(b.list()).toEqual([]);
    expect(() => b.call('x', {})).toThrow(NoPage);
  });

  it('does not take a page for closed while it works on a long call', async () => {
    const b = make();
    const asked = b.next('tab-a', 'Lamp', 1);
    const called = b.call('auto_layout', {});
    const call = (await asked)!;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(b.list()).toMatchObject([{ tab: 'tab-a', busy: true }]);
    b.result('tab-a', call.id, { content: 'done', isError: false });
    expect((await called).content).toBe('done');
  });

  it('gives a call up when the page never answers', async () => {
    const b = make();
    const asked = b.next('tab-a', 'Lamp', 1);
    const called = b.call('auto_layout', {});
    await asked;
    await vi.advanceTimersByTimeAsync(600_001);
    expect(await called).toEqual({ content: expect.stringMatching(/auto_layout did not finish in 10 minutes/), isError: true });
    expect(b.list()[0]?.busy ?? false).toBe(false);
  });
});

describe('the name of a tab\'s project', () => {
  it('is what the page said last, also when it says so with the result of a call', async () => {
    const bridge = new Bridge();
    const asked = bridge.next('tab-1', 'Supply', 1000);
    const called = bridge.call('new_project', { name: 'Supply two' });
    const call = (await asked)!;
    expect(bridge.list()[0].project).toBe('Supply');
    // The tool started a new project: the name comes with the answer, before the page asks for work again.
    expect(bridge.result('tab-1', call.id, { content: 'made', isError: false }, 'Supply two')).toBe(true);
    expect(await called).toEqual({ content: 'made', isError: false });
    expect(bridge.list()[0].project).toBe('Supply two');
    // An answer that names no project changes nothing.
    const again = bridge.next('tab-1', 'Supply two', 1000);
    const second = bridge.call('get_design', {});
    bridge.result('tab-1', (await again)!.id, { content: 'x', isError: false });
    await second;
    expect(bridge.list()[0].project).toBe('Supply two');
  });
});

describe('who is let in', () => {
  let server: Server, port = 0;
  const bridge = new Bridge();
  beforeEach(async () => {
    server = createServer((req, res) => void handleBridge(bridge, 'the-word', req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });
  const ask = (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; value: Record<string, unknown> }> => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...headers, ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, value: JSON.parse(text) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end(data);
  });
  const page = { 'x-circuit-studio': '1' }, mcp = { 'x-circuit-bridge': 'the-word' };

  it('lets the page ask for work and answer, and nobody who is not the page', async () => {
    const waiting = ask('POST', '/api/bridge/next', page, { tab: 'tab-web1', project: 'Lamp', active: 5 });
    await new Promise((r) => setTimeout(r, 40));
    const called = ask('POST', '/api/bridge/call', mcp, { tool: 'get_design', input: {} });
    const call = (await waiting).value as { id: string; tool: string };
    expect(call.tool).toBe('get_design');
    expect((await ask('POST', '/api/bridge/result', page, { tab: 'tab-web1', id: call.id, content: 'fine', isError: false })).value).toEqual({ taken: true });
    expect(await called).toEqual({ status: 200, value: { content: 'fine', isError: false } });
    // Another web page open in the same browser: no header, or the wrong origin.
    expect((await ask('POST', '/api/bridge/next', {}, { tab: 'tab-web2' })).status).toBe(403);
    expect((await ask('POST', '/api/bridge/next', { ...page, origin: 'https://example.com' }, { tab: 'tab-web2' })).status).toBe(403);
    expect((await ask('POST', '/api/bridge/result', {}, { tab: 'tab-web1', id: 'x', content: 'forged' })).status).toBe(403);
    expect((await ask('POST', '/api/bridge/next', page, { tab: '?' })).status).toBe(400);
  });

  it('lets only who knows the word call tools, and no web page even then', async () => {
    expect((await ask('GET', '/api/bridge/status', mcp)).value).toMatchObject({ app: 'circuit-studio' });
    expect((await ask('GET', '/api/bridge/status', {})).status).toBe(403);
    expect((await ask('GET', '/api/bridge/status', { 'x-circuit-bridge': 'a-guess' })).status).toBe(403);
    expect((await ask('POST', '/api/bridge/call', page, { tool: 'get_design' })).status).toBe(403);
    // A browser says where a request comes from; the MCP server is no browser.
    expect((await ask('POST', '/api/bridge/call', { ...mcp, origin: `http://127.0.0.1:${port}` }, { tool: 'get_design' })).status).toBe(403);
    expect(fromTheMcpServer({ host: 'evil.example', 'x-circuit-bridge': 'the-word' }, 'the-word')).toBe(false);
    expect(fromTheMcpServer({ host: '127.0.0.1:5173', 'x-circuit-bridge': 'the-word' }, 'the-word')).toBe(true);
    expect((await ask('POST', '/api/bridge/call', mcp, {})).status).toBe(400);
    expect((await ask('GET', '/api/bridge/elsewhere', mcp)).status).toBe(404);
  });

  it('answers a call with no page open in words, not by hanging', async () => {
    const fresh = createServer((req, res) => void handleBridge(new Bridge(), 'the-word', req, res));
    await new Promise<void>((r) => fresh.listen(0, '127.0.0.1', r));
    const at = (fresh.address() as AddressInfo).port;
    const r = await new Promise<{ status: number; value: Record<string, unknown> }>((resolve) => {
      const req = request({ host: '127.0.0.1', port: at, path: '/api/bridge/call', method: 'POST', headers: { ...mcp, 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, value: JSON.parse(text) as Record<string, unknown> }));
      });
      req.end(JSON.stringify({ tool: 'get_design' }));
    });
    expect(r).toEqual({ status: 409, value: { error: 'No tab of Circuit Studio is open in a browser.', tabs: [] } });
    fresh.close();
  });
});
