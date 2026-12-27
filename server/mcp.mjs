#!/usr/bin/env node
// Circuit Studio as an MCP server: lets an assistant outside the app (Claude
// Code, the Claude desktop app) use the same design tools as the assistant
// inside it, on the project that is open in the app's browser tab.
//
//   assistant  <--stdio, JSON-RPC-->  this file  <--HTTP on this computer-->  the app's server  <-->  the open tab
//
// It needs nothing but Node: no packages, no build. The list of tools is in
// mcp-tools.json beside it (written from the app's own tool list by
// `WRITE_MCP_TOOLS=1 npx vitest run server/mcp.test.ts`).
//
//   CIRCUIT_STUDIO_PORT   the port the app runs on, 5173 unless said otherwise
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { tools, instructions } = JSON.parse(readFileSync(join(here, 'mcp-tools.json'), 'utf8'));
const port = Number(process.env.CIRCUIT_STUDIO_PORT) || 5173;
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const NOT_RUNNING = `Circuit Studio is not running on this computer (nothing answers on port ${port}). Ask the person to start it with its desktop icon, or start.cmd in its folder, and to leave its browser tab open. Then try again.`;

/**
 * The tab the tools work in, and the project it showed then: the tab they were first used in, or
 * that app_status named, or that use_project chose. They stay there whichever tab the person
 * looks at afterwards: an assistant in the middle of a job must not find itself in another
 * project because a second tab was opened (which is what happened, when the tools went to the
 * tab used last on every call).
 */
let chosen = null;
let project = null;

/** The word the app's server wrote down when it started; only programs on this computer can read it. */
function token() {
  try {
    return JSON.parse(readFileSync(join(here, '..', 'node_modules', '.cache', 'circuit-studio', `bridge-${port}.json`), 'utf8')).token;
  } catch {
    return null;
  }
}

/** Ask the app's server. A call may take minutes, so nothing here gives up by itself. */
function ask(method, path, body) {
  return new Promise((resolve) => {
    const word = token();
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, path: `/api/bridge${path}`, method, headers: { 'x-circuit-bridge': word ?? '', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let value = null;
        try {
          value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          // Something else is using the port.
        }
        resolve({ status: res.statusCode ?? 0, value });
      });
    });
    req.on('error', () => resolve({ status: 0, value: null }));
    req.end(data);
  });
}

const said = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const when = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} minutes ago` : `${Math.round(s / 3600)} hours ago`;
};

/** What the app's server says when asked something it does not do, or when it is something else. */
function trouble(r) {
  if (r.status === 0) return NOT_RUNNING;
  if (r.status === 403) return `Something answers on port ${port}, but it does not take requests from here. If Circuit Studio was started from another folder, or is an older version, restart it from this folder.`;
  if (r.status === 404) return `What runs on port ${port} is not a Circuit Studio that can be worked in from outside. Restart it from this folder (its desktop icon, or start.cmd).`;
  return r.value?.error ?? `Circuit Studio answered with an error (${r.status}).`;
}

async function status() {
  const r = await ask('GET', '/status');
  if (r.status !== 200 || r.value?.app !== 'circuit-studio') return said(trouble(r), true);
  const tabs = r.value.tabs ?? [];
  if (!tabs.length) return said(NO_TAB, true);
  if (chosen && !tabs.some((t) => t.tab === chosen)) chosen = reopened(tabs)?.tab ?? null;
  // What is said here stays true: the tools are in this tab from now on.
  const working = tabs.find((t) => t.tab === chosen) ?? tabs[0];
  chosen = working.tab;
  project = working.project;
  return said(JSON.stringify({
    running: true,
    open_projects: tabs.map((t) => ({ name: t.project, last_used: when(t.active), ...(t.busy ? { busy: true } : {}), ...(t.tab === working.tab ? { tools_work_here: true } : {}) })),
    note: tabs.length > 1 ? 'More than one tab is open. The tools work in the one marked and stay there, whichever tab the person uses; use_project chooses another.' : 'The tools work on this project. get_design shows what is in it.',
  }));
}

/** The tab the tools were in is gone. If exactly one open tab shows the project it showed, that is it again (the page was loaded anew). */
function reopened(tabs) {
  const same = tabs.filter((t) => project !== null && t.project === project);
  return same.length === 1 ? same[0] : null;
}

async function useProject(input) {
  const name = typeof input?.name === 'string' ? input.name : '';
  const r = await ask('GET', '/status');
  if (r.status !== 200 || r.value?.app !== 'circuit-studio') return said(trouble(r), true);
  const tabs = r.value.tabs ?? [];
  const hit = tabs.find((t) => t.project === name) ?? tabs.find((t) => t.project.toLowerCase() === name.toLowerCase());
  if (!hit) return said(`No open tab shows a project called "${name}". Open: ${tabs.map((t) => `"${t.project}"`).join(', ') || 'none'}.`, true);
  chosen = hit.tab;
  project = hit.project;
  return said(JSON.stringify({ working_on: hit.project }));
}

const NO_TAB = `Circuit Studio is running, but no tab of it is open in a browser. Ask the person to open http://127.0.0.1:${port}/ and try again.`;

/**
 * The tab a tool is to run in now, or what to say instead when it must not run: asked before
 * every call, so that nothing is done in a project the assistant was not working on.
 */
async function where() {
  const r = await ask('GET', '/status');
  if (r.status !== 200 || r.value?.app !== 'circuit-studio') return { stop: said(trouble(r), true) };
  const tabs = r.value.tabs ?? [];
  if (!tabs.length) return { stop: said(NO_TAB, true) };
  // The first tool goes to the tab the person used last, and that is where the tools then are.
  if (!chosen) return { tab: tabs[0] };
  // The same project in one other tab is the page loaded anew: the tools go on there.
  const tab = tabs.find((t) => t.tab === chosen) ?? reopened(tabs);
  const open = (but) => tabs.filter((t) => t !== but).map((t) => `"${t.project}"`).join(', ');
  if (!tab) {
    const was = project;
    chosen = null;
    project = null;
    return { stop: said(`Nothing was done: the tab these tools were working in${was ? ` ("${was}")` : ''} has been closed. Open now: ${open()}. Call use_project to go on in one of them.`, true) };
  }
  if (project !== null && tab.project !== project) {
    // The person opened another project in that tab, or gave this one another name: which, cannot be told from here.
    const others = open(tab);
    return { stop: said(`Nothing was done: the tab these tools were working in now shows "${tab.project}"; it showed "${project}" before. Call use_project with "${tab.project}" to go on in it${others ? `, or with another open project (${others})` : ''}.`, true) };
  }
  return { tab };
}

async function callTool(name, input) {
  if (!tools.some((t) => t.name === name)) return said(`Unknown tool "${name}".`, true);
  if (name === 'app_status') return status();
  if (name === 'use_project') return useProject(input);
  const at = await where();
  if (at.stop) return at.stop;
  chosen = at.tab.tab;
  project = at.tab.project;
  const r = await ask('POST', '/call', { tool: name, input: input ?? {}, tab: chosen });
  if (r.status === 409) return said('Nothing was done: the tab these tools were working in was closed just now. Try again.', true);
  if (r.status !== 200 || typeof r.value?.content !== 'string') return said(trouble(r), true);
  if (name === 'new_project' && !r.value.isError) {
    // The tab shows the new project now, by the tools' own doing.
    try {
      const made = JSON.parse(r.value.content).project;
      if (typeof made === 'string') project = made;
    } catch {
      project = null;
    }
  }
  return said(r.value.content, !!r.value.isError);
}

async function answer(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'circuit-studio', title: 'Circuit Studio', version: '0.1.0' },
        instructions,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) };
    case 'tools/call':
      return callTool(msg.params?.name, msg.params?.arguments);
    default:
      throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
  }
}

const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let busy = Promise.resolve();
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  // A message without an id is a notice: nothing is to be answered.
  if (msg === null || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
  if (typeof msg.method !== 'string') return;
  // One after the other: the tools build on each other's results.
  const work = msg.method === 'tools/call' ? busy : Promise.resolve();
  const done = work.then(() => answer(msg)).then(
    (result) => out({ jsonrpc: '2.0', id: msg.id, result }),
    (err) => out({ jsonrpc: '2.0', id: msg.id, error: { code: err?.code ?? -32603, message: err instanceof Error ? err.message : String(err) } }),
  );
  if (msg.method === 'tools/call') busy = done;
});
lines.on('close', () => void busy.then(() => process.exit(0)));
