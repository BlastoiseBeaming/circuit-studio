// The page's side of the bridge to assistants outside the app (server/bridge.ts):
// it keeps asking the app's own server whether there is work, does it, and
// says what came of it. Asking costs next to nothing; the tools are only
// loaded when the first request comes.
import { doc } from '../core/store';

const HEADERS = { 'content-type': 'application/json', 'x-circuit-studio': '1' };
const TAB = `tab-${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** When the person last looked at or touched this tab: requests go to the tab that was used last. */
let active = Date.now();

/** Ends the question that is open, so that it is asked again with what has changed since. */
let askAgain: (() => void) | null = null;
/** What the server was last told about this tab. */
let told = { project: '', active: 0 };

async function post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`/api/bridge/${path}`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body), signal });
}

async function listen(): Promise<void> {
  let failures = 0;
  for (;;) {
    let call: { id: string; tool: string; input: unknown } | null;
    const stop = new AbortController();
    askAgain = () => stop.abort();
    try {
      told = { project: doc.get().name, active };
      const r = await post('next', { tab: TAB, ...told }, stop.signal);
      // A server that has no bridge (the built app served some other way): nothing to listen for.
      if (r.status === 404 || r.status === 403 || r.status === 405) return;
      if (!r.ok) throw new Error(`answer ${r.status}`);
      call = (await r.json()) as typeof call;
      failures = 0;
    } catch {
      // Asked to ask again: at once, with the new name or the news that the person is here.
      if (stop.signal.aborted) continue;
      // The server is restarting or gone: try again, less and less often.
      failures++;
      await wait(Math.min(30_000, 500 * 2 ** failures));
      continue;
    }
    askAgain = null;
    if (!call) continue;
    let out: { content: string; isError: boolean };
    try {
      out = await (await import('./outside')).runOutside(call);
    } catch (err) {
      out = { content: `${call.tool} failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
    try {
      // With the name the project has now: a tool may have started a new one.
      told = { ...told, project: doc.get().name };
      await post('result', { tab: TAB, id: call.id, project: told.project, ...out });
    } catch {
      // Nobody to tell: whoever asked gives up by itself.
    }
  }
}

/** Start listening for requests from outside. Call once the project is on screen. */
export function startBridge(): void {
  const used = (): void => {
    active = Date.now();
  };
  for (const e of ['pointerdown', 'keydown', 'focus']) window.addEventListener(e, used, { capture: true, passive: true });
  // The server sends work to the tab the person used last, and names projects as they are called now:
  // it is told at once when the person comes to this tab or the project gets another name.
  const here = (): void => {
    used();
    askAgain?.();
  };
  window.addEventListener('focus', here);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') here();
  });
  doc.subscribe(() => {
    if (doc.get().name !== told.project) askAgain?.();
  });
  void listen();
}
