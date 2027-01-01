// A rig for trying the tools as an assistant outside the app would, on a design of your own: a dev server
// of its own, the app's page in a hidden Edge with the design opened from a file, and the real MCP server
// (server/mcp.mjs) talking to that page. Whoever tries the tools calls them one at a time with call.mjs.
// It is how the tools were tried by an assistant that knew nothing but the tools (see CLAUDE.md).
//
//   node checks/trial/rig.mjs <a saved .circuit.json>          leave it running; it says "ready"
//   node checks/trial/call.mjs get_board                       in another terminal: see call.mjs
//
// Ports 5191 (the app) and 5192 (the rig). Everything it keeps (every call with its answer in calls.jsonl,
// pictures, the backup copies of the design) goes to TRIAL_DIR, or node_modules/.cache/trial: never to the
// folder the app itself keeps its backup copies in. Stop it with http://127.0.0.1:5192/quit, which also
// stops the server it started. Other addresses: /state, /shot?name=, /project?name= (the design as it is
// now, as a file), /cap?n= (how many calls it answers before it says the allowance is used up).
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERE = path.resolve(process.env.TRIAL_DIR ?? path.join(ROOT, 'node_modules', '.cache', 'trial'));
const APP = 5191;
const CTRL = 5192;
const board = process.argv[2] && path.resolve(process.argv[2]);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const require = createRequire(path.join(ROOT, 'package.json'));
const { chromium } = require('@playwright/test');

fs.mkdirSync(path.join(HERE, 'shots'), { recursive: true });
const CALLS = path.join(HERE, 'calls.jsonl');

// ---------------------------------------------------------------- the app's server
const vite = spawn('npx', ['vite', '--port', String(APP), '--strictPort', '--bypass-lock'], {
  cwd: ROOT,
  shell: true,
  env: { ...process.env, VITE_CACHE: 'node_modules/.vite-trial', CIRCUIT_BACKUPS: path.join(HERE, 'backups') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
vite.stdout.on('data', (d) => fs.appendFileSync(path.join(HERE, 'server.log'), d));
vite.stderr.on('data', (d) => fs.appendFileSync(path.join(HERE, 'server.log'), d));

const up = async () => {
  for (let i = 0; i < 120; i++) {
    const ok = await new Promise((r) => {
      const q = http.get({ host: '127.0.0.1', port: APP, path: '/' }, (res) => { res.resume(); r(res.statusCode === 200); });
      q.on('error', () => r(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('the server did not come up');
};

// ---------------------------------------------------------------- the MCP server
let mcp;
let buffer = '';
let serial = 0;
const waiting = new Map();
function startMcp() {
  mcp = spawn(process.execPath, [path.join(ROOT, 'server', 'mcp.mjs')], { env: { ...process.env, CIRCUIT_STUDIO_PORT: String(APP) } });
  mcp.stdout.on('data', (d) => {
    buffer += d.toString('utf8');
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const m = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
}
const ask = (method, params) => new Promise((resolve) => {
  const id = ++serial;
  waiting.set(id, resolve);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
});

// ---------------------------------------------------------------- the page
let browser;
let page;
const pageErrors = [];
async function openPage() {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1700, height: 1050 } });
  page = await context.newPage();
  page.on('pageerror', (e) => { pageErrors.push(`uncaught: ${e.message}`); log('page error', e.message); });
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) { pageErrors.push(m.text()); log('console error', m.text().slice(0, 300)); } });
  // Nothing of this leaves the computer.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (r) => r.abort());
  await page.route('**/api/fetch?**', (r) => r.fulfill({ status: 503, json: { error: 'offline' } }));
  await page.goto(`http://127.0.0.1:${APP}/`);
  await page.locator('svg.canvas').first().waitFor({ state: 'visible', timeout: 60_000 });
  if (board) {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      (async () => {
        await page.getByRole('button', { name: 'File', exact: true }).click();
        await page.locator('.menu-item').filter({ hasText: 'Open file' }).click();
      })(),
    ]);
    await chooser.setFiles(board);
    await page.waitForFunction(() => window.__circuit.doc.get().board.components.length > 0, null, { timeout: 60_000 });
  }
  log('page open:', await page.locator('.project-name').textContent());
}

// ---------------------------------------------------------------- calls
let count = 0;
let cap = 400;
let running = null; // { n, name, promise }
let last = null; // { n, name, text, isError, ms }
function call(name, args) {
  const n = ++count;
  const t0 = Date.now();
  const promise = ask('tools/call', { name, arguments: args }).then((m) => {
    const r = m.result ?? { content: [{ text: `MCP error: ${JSON.stringify(m.error)}` }], isError: true };
    const text = r.content[0].text;
    last = { n, name, text, isError: !!r.isError, ms: Date.now() - t0 };
    fs.appendFileSync(CALLS, `${JSON.stringify({ n, at: new Date(t0).toISOString(), name, arguments: args, ms: last.ms, isError: last.isError, text })}\n`);
    log(`#${n} ${name} ${last.ms} ms${last.isError ? ' ERROR' : ''} ${text.length} chars`);
    running = null;
    return last;
  });
  running = { n, name, promise };
  return promise;
}

const body = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);

let info;
const server = http.createServer(async (req, res) => {
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/call' && req.method === 'POST') {
      const { name, arguments: args, wait } = JSON.parse(await body(req));
      if (running) return send({ rig: `The call before this one (${running.name}) is still running. Run the command with --wait to get its answer first.` });
      if (count >= cap) return send({ rig: `The trial's allowance of ${cap} calls is used up. Stop here and write your report.` });
      const r = await within(call(name, args ?? {}), wait ?? 100_000);
      return send(r ?? { rig: `${name} is still running after ${Math.round((wait ?? 100_000) / 1000)} s. That is the tool taking its time, not a fault: run the command with --wait (as often as it takes) to get its answer.` });
    }
    if (url.pathname === '/wait') {
      if (!running) return send(last ?? { rig: 'No call has been made yet.' });
      const r = await within(running.promise, Number(url.searchParams.get('ms')) || 100_000);
      return send(r ?? { rig: `${running.name} is still running. Run --wait again.` });
    }
    if (url.pathname === '/info') return send(info);
    if (url.pathname === '/state') return send({ count, cap, running: running?.name ?? null, pageErrors: pageErrors.slice(-10) });
    if (url.pathname === '/cap') { cap = Number(url.searchParams.get('n')) || cap; return send({ cap }); }
    if (url.pathname === '/shot') {
      const file = path.join(HERE, 'shots', `${url.searchParams.get('name') ?? `shot-${Date.now()}`}.png`);
      await page.screenshot({ path: file });
      return send({ file });
    }
    if (url.pathname === '/project') {
      const file = path.join(HERE, `${url.searchParams.get('name') ?? 'project'}.circuit.json`);
      fs.writeFileSync(file, JSON.stringify(await page.evaluate(() => window.__circuit.doc.get())));
      return send({ file });
    }
    if (url.pathname === '/eval' && req.method === 'POST') return send({ value: await page.evaluate(await body(req)) });
    if (url.pathname === '/quit') { send({ bye: true }); await quit(); return; }
    res.writeHead(404); res.end('{}');
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ rig: `The rig failed: ${e?.message ?? e}` }));
  }
});

async function quit() {
  log('closing');
  try { await browser?.close(); } catch {}
  try { mcp?.kill(); } catch {}
  try { execSync(`taskkill /pid ${vite.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  server.close();
  process.exit(0);
}
process.on('SIGINT', quit);
process.on('SIGTERM', quit);

try {
  await up();
  log('server up');
  await openPage();
  startMcp();
  const init = (await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trial', version: '1' } })).result;
  const { tools } = (await ask('tools/list')).result;
  info = { instructions: init.instructions, tools };
  server.listen(CTRL, '127.0.0.1', () => log(`ready: ${tools.length} tools, control on ${CTRL}`));
} catch (e) {
  log('failed to start:', e?.message ?? e);
  await quit();
}
