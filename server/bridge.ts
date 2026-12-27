// Lets a program outside the browser use the assistant's tools on the project
// that is open in Circuit Studio. The program is the MCP server (mcp.mjs);
// this is the meeting point inside the app's own server:
//
//   MCP server  --call-->  here  <--asks for work--  the page in the browser
//               <-result--       --what came of it->
//
// The page does the work, with the same tools the assistant inside the app
// uses, so the person sees every change as it is made and can undo it.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';
import { fromTheApp } from './backup.ts';

export interface Call {
  id: string;
  tool: string;
  input: unknown;
}
export interface Outcome {
  content: string;
  isError: boolean;
}
export interface TabInfo {
  tab: string;
  /** Name of the project it shows. */
  project: string;
  /** When the person last looked at or touched it, ms since 1970. */
  active: number;
  /** It is in the middle of a call. */
  busy: boolean;
}

interface Tab extends TabInfo {
  /** When it last asked for work. */
  seen: number;
  /** Its question, while it waits for an answer. */
  waiting: ((c: Call | null) => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
  queue: Call[];
}

/** Why a call could not be made, in words for whoever asked. */
export class NoPage extends Error {}

export interface BridgeTimes {
  /** How long a page's question is held open before it is told there is nothing, ms. */
  hold: number;
  /** A page that has not asked for this long has been closed, ms. */
  gone: number;
  /** The longest a call may take, ms. */
  patience: number;
}

export class Bridge {
  private tabs = new Map<string, Tab>();
  private pending = new Map<string, { tab: string; done: (o: Outcome) => void; timer: ReturnType<typeof setTimeout> }>();
  private serial = 0;

  constructor(private now: () => number = () => Date.now(), private times: BridgeTimes = { hold: 25_000, gone: 40_000, patience: 900_000 }) {}

  private alive(t: Tab): boolean {
    return t.busy || !!t.waiting || this.now() - t.seen < this.times.gone;
  }

  /** The pages that are open, the one last looked at first. */
  list(): TabInfo[] {
    for (const [id, t] of this.tabs) if (!this.alive(t)) this.tabs.delete(id);
    return [...this.tabs.values()].sort((a, b) => b.active - a.active || b.seen - a.seen).map(({ tab, project, active, busy }) => ({ tab, project, active, busy }));
  }

  /** A page asks for its next piece of work: resolves with it, or with null when there was none for a while. */
  next(tab: string, project: string, active: number): Promise<Call | null> {
    let t = this.tabs.get(tab);
    if (!t) {
      t = { tab, project, active, busy: false, seen: this.now(), waiting: null, timer: null, queue: [] };
      this.tabs.set(tab, t);
    }
    Object.assign(t, { project, active, seen: this.now() });
    // A page asks one question at a time: an older one still open is answered with nothing.
    this.release(t, null);
    const queued = t.queue.shift();
    if (queued) {
      t.busy = true;
      return Promise.resolve(queued);
    }
    const page = t;
    return new Promise((resolve) => {
      page.waiting = resolve;
      page.timer = setTimeout(() => this.release(page, null), this.times.hold);
    });
  }

  private release(t: Tab, call: Call | null): void {
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    const ask = t.waiting;
    t.waiting = null;
    t.seen = this.now();
    if (call) t.busy = true;
    ask?.(call);
  }

  /** The page's connection broke while it waited: it is not there to be given work. */
  hungUp(tab: string): void {
    const t = this.tabs.get(tab);
    if (!t?.waiting) return;
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    t.waiting = null;
  }

  /**
   * A page says what came of a call, and what project it shows now (a tool may have started a new one: whoever
   * called has to find that name here at once, not when the page next asks for work). False when nobody was
   * waiting for that any more.
   */
  result(tab: string, id: string, outcome: Outcome, project?: string): boolean {
    const t = this.tabs.get(tab);
    if (t) {
      t.busy = false;
      t.seen = this.now();
      if (project) t.project = project;
    }
    const p = this.pending.get(id);
    if (!p || p.tab !== tab) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.done(outcome);
    return true;
  }

  /**
   * Have a tool run in a page: the one named, or the one the person looked at last. Rejects with
   * NoPage when there is no such page.
   */
  call(tool: string, input: unknown, tab?: string): Promise<Outcome> {
    const open = this.list();
    const pick = tab ? open.find((t) => t.tab === tab) : open[0];
    if (!pick) throw new NoPage(tab && open.length ? 'The tab that was being worked in has been closed.' : 'No tab of Circuit Studio is open in a browser.');
    const t = this.tabs.get(pick.tab)!;
    const call: Call = { id: `c${++this.serial}-${randomBytes(4).toString('hex')}`, tool, input };
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.pending.delete(call.id);
        t.queue = t.queue.filter((c) => c !== call);
        t.busy = false;
        done({ content: `${tool} did not finish in ${Math.round(this.times.patience / 60_000)} minutes and was given up. The page may still be working on it.`, isError: true });
      }, this.times.patience);
      this.pending.set(call.id, { tab: t.tab, done, timer });
      if (t.waiting) this.release(t, call);
      else t.queue.push(call);
    });
  }
}

// ---------------------------------------------------------------- over HTTP

const MAX_BODY = 4 * 1024 * 1024;

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('too much was sent');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
}

/**
 * A program on this computer that knows the word written down when the server started (see
 * `announce`). A web page cannot know it, and a browser would also say where the request came from.
 */
export function fromTheMcpServer(headers: IncomingMessage['headers'], token: string): boolean {
  const host = headers.host ?? '';
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  if (headers.origin !== undefined) return false;
  return typeof headers['x-circuit-bridge'] === 'string' && headers['x-circuit-bridge'] === token;
}

export async function handleBridge(bridge: Bridge, token: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, value: unknown): void => {
    if (res.writableEnded) return;
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(value));
  };
  try {
    const path = new URL(req.url ?? '', 'http://localhost').pathname.replace(/^\/api\/bridge/, '');
    const text = (v: unknown): string => (typeof v === 'string' ? v : '');
    // What the page asks.
    if (path === '/next' || path === '/result') {
      if (!fromTheApp(req.headers)) return send(403, { error: 'not from Circuit Studio' });
      if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
      const b = (await body(req)) as Record<string, unknown> | null;
      const tab = text(b?.tab);
      if (!/^[\w-]{4,40}$/.test(tab)) return send(400, { error: 'which tab?' });
      if (path === '/result') return send(200, { taken: bridge.result(tab, text(b?.id), { content: text(b?.content), isError: !!b?.isError }, text(b?.project).slice(0, 200) || undefined) });
      res.on('close', () => {
        if (!res.writableEnded) bridge.hungUp(tab);
      });
      return send(200, await bridge.next(tab, text(b?.project).slice(0, 200), Number(b?.active) || 0));
    }
    // What the MCP server asks.
    if (!fromTheMcpServer(req.headers, token)) return send(403, { error: 'not from the Circuit Studio MCP server' });
    if (path === '/status' && req.method === 'GET') return send(200, { app: 'circuit-studio', tabs: bridge.list() });
    if (path === '/call' && req.method === 'POST') {
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!text(b?.tool)) return send(400, { error: 'which tool?' });
      try {
        return send(200, await bridge.call(text(b?.tool), b?.input ?? {}, text(b?.tab) || undefined));
      } catch (err) {
        if (err instanceof NoPage) return send(409, { error: err.message, tabs: bridge.list() });
        throw err;
      }
    }
    send(404, { error: 'no such thing here' });
  } catch (err) {
    send(500, { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Where the word for a server on this port is written down, for the MCP server to read. */
export const tokenFile = (root: string, port: number): string => join(root, 'node_modules', '.cache', 'circuit-studio', `bridge-${port}.json`);

/** Write down the word of a server that has started. Returns what takes the note away again. */
export function announce(root: string, port: number, token: string): () => void {
  const file = tokenFile(root, port);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ port, token, pid: process.pid }));
  return () => rmSync(file, { force: true });
}

export function bridgePlugin(): Plugin {
  const bridge = new Bridge();
  const token = randomBytes(24).toString('hex');
  let root = process.cwd();
  return {
    name: 'circuit-studio-bridge',
    configResolved(config) {
      root = config.root;
    },
    configureServer(server) {
      server.middlewares.use('/api/bridge', (req, res) => void handleBridge(bridge, token, req, res));
      let forget = (): void => {};
      server.httpServer?.once('listening', () => {
        const at = server.httpServer?.address();
        if (at && typeof at === 'object') forget = announce(root, at.port, token);
      });
      server.httpServer?.once('close', () => forget());
    },
  };
}
