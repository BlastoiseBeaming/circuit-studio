// Local-only fetch proxy. Browsers block cross-origin requests to most parts
// APIs, so the dev server forwards them. Only hosts on the allowlist are
// reachable, so this can never be used as an open proxy.
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';

const ALLOWED_HOSTS = new Set([
  'easyeda.com',
  'modules.easyeda.com',
  'jlcsearch.tscircuit.com',
  'api.mouser.com',
  'api.digikey.com',
  'gitlab.com',
]);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function handleProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: string) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: body }));
  };
  try {
    const self = new URL(req.url ?? '', 'http://localhost');
    const target = self.searchParams.get('url');
    if (!target) return send(400, 'missing url parameter');
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return send(400, 'invalid url');
    }
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
      return send(403, `host not allowed: ${url.hostname}`);
    }
    const headers: Record<string, string> = { accept: 'application/json, */*' };
    // Headers the page wants forwarded are sent as "x-fwd-<name>".
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.startsWith('x-fwd-') && typeof v === 'string') headers[k.slice(6)] = v;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    // Redirects are followed by hand so that every hop is checked against the allowlist.
    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (method !== 'GET' && method !== 'HEAD') {
      const body = await readBody(req);
      init.body = new Uint8Array(body);
      if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    }
    let upstream = await fetch(url, init);
    for (let hop = 0; hop < 5 && upstream.status >= 300 && upstream.status < 400; hop++) {
      const location = upstream.headers.get('location');
      if (!location) break;
      const next = new URL(location, url);
      if (next.protocol !== 'https:' || !ALLOWED_HOSTS.has(next.hostname)) {
        return send(403, `redirect to a host that is not allowed: ${next.hostname}`);
      }
      url = next;
      // A redirected request is re-issued as a plain GET, as browsers do for 301/302/303.
      upstream = await fetch(url, { method: 'GET', headers: { accept: headers.accept }, redirect: 'manual' });
    }
    res.statusCode = upstream.status;
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('content-type', ct);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    send(502, err instanceof Error ? err.message : String(err));
  }
}

export function proxyPlugin(): Plugin {
  return {
    name: 'circuit-studio-proxy',
    configureServer(server) {
      server.middlewares.use('/api/fetch', (req, res) => {
        void handleProxy(req, res);
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/fetch', (req, res) => {
        void handleProxy(req, res);
      });
    },
  };
}
