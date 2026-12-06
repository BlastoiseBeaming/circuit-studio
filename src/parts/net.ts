// Network access for the supplier modules.
//
// Browsers block the parts APIs with CORS, so in a browser every request goes
// through the dev server's allowlisted proxy (`/api/fetch?url=`, see
// server/proxy.ts). In Node (unit tests, scripts) the URL is fetched directly.
// Nothing identifying is sent: no cookies, no referrer, only a generic client
// name. Responses are untrusted input; callers validate their shape.

const CLIENT_NAME = 'circuit-studio';
const DEFAULT_TIMEOUT_MS = 20_000;
/** Largest response body accepted, to bound what an unexpected reply can cost. */
const MAX_BODY_CHARS = 16 * 1024 * 1024;

const inBrowser = (): boolean => typeof window !== 'undefined';

/** A request that reached the server but did not succeed. */
export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** Start of the response body, for error messages the API put there. */
  readonly body: string;

  constructor(status: number, statusText: string, url: string, body: string) {
    let host = url;
    try {
      host = new URL(url).hostname;
    } catch {
      // keep the raw string
    }
    super(`Request to ${host} failed: HTTP ${status}${statusText ? ` ${statusText}` : ''}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

function buildRequest(url: string, init?: RequestInit): { target: string; init: RequestInit } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`Only https URLs can be fetched: ${url}`);

  const wanted = new Headers(init?.headers);
  if (!wanted.has('accept')) wanted.set('accept', 'application/json');
  const headers = new Headers();
  if (inBrowser()) {
    // The proxy forwards "x-fwd-<name>" headers upstream as "<name>".
    wanted.forEach((value, name) => {
      if (name === 'content-type') headers.set(name, value);
      else headers.set(`x-fwd-${name}`, value);
    });
    headers.set('x-fwd-user-agent', CLIENT_NAME);
  } else {
    wanted.forEach((value, name) => headers.set(name, value));
    headers.set('user-agent', CLIENT_NAME);
  }

  const out: RequestInit = {
    ...init,
    headers,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'follow',
    signal: init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  };
  const target = inBrowser() ? `/api/fetch?url=${encodeURIComponent(url)}` : url;
  return { target, init: out };
}

/** Fetch a URL as text. Throws HttpError on a non-2xx status. */
export async function fetchText(url: string, init?: RequestInit): Promise<string> {
  const req = buildRequest(url, init);
  let res: Response;
  try {
    res = await fetch(req.target, req.init);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    let host = url;
    try {
      host = new URL(url).hostname;
    } catch {
      // keep the raw string
    }
    throw new Error(`Request to ${host} failed: ${why}`);
  }
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, res.statusText, url, text.slice(0, 2000));
  if (text.length > MAX_BODY_CHARS) throw new Error(`Response from ${new URL(url).hostname} is too large (${text.length} characters)`);
  return text;
}

/** Fetch a URL and parse it as JSON. Throws HttpError on a non-2xx status. */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const text = await fetchText(url, init);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Response from ${new URL(url).hostname} is not valid JSON`);
  }
}
