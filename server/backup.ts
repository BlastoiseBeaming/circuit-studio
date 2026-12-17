// Backup copies of every project as ordinary files on this computer. The browser
// is the place where projects are worked on; clearing its data deletes them, and
// these files are what is left then. Each project has a folder of its own with
// copies from different times, so an older state can be brought back too.
//
// The page cannot write files by itself, so the local server does it. It only
// ever touches files it named itself, inside the one backup folder.
import { mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface CopyInfo {
  file: string;
  /** When the project was saved in the state this copy holds, ms since 1970. */
  savedAt: number;
  size: number;
}
export interface BackupList {
  /** Full path of the backup folder, to show to the person. */
  folder: string;
  projects: { id: string; name: string; copies: CopyInfo[] }[];
}

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MAX_BODY = 100 * 1024 * 1024;
const ID = /^[\w-]{1,64}$/;
const FOLDER = /^(.*) \[([\w-]{1,64})\]$/;
const FILE = /^(\d{4})-(\d\d)-(\d\d) (\d\d)\.(\d\d)\.circuit\.json$/;

const two = (n: number): string => String(n).padStart(2, '0');
const fileFor = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.circuit.json`;
};
const timeOf = (file: string): number | null => {
  const m = FILE.exec(file);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : null;
};

/** A project name as a Windows folder name. */
const folderName = (name: string): string => {
  // eslint-disable-next-line no-control-regex
  const s = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[. ]+$/, '');
  return s || 'Untitled';
};

/** Copies thin out with age: one per ten minutes at first, then per hour, per day, and per month for good. */
function bucket(t: number, now: number): string {
  const age = now - t;
  const d = new Date(t);
  const day = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (age < 3 * HOUR) return `m${Math.floor(t / (10 * MINUTE))}`;
  if (age < 2 * DAY) return `h${day}-${d.getHours()}`;
  if (age < 31 * DAY) return `d${day}`;
  return `y${d.getFullYear()}-${d.getMonth()}`;
}

/** The copies that are no longer needed: all but the latest of each bucket. */
export function superfluous(files: string[], now: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of files.filter((f) => timeOf(f) !== null).sort().reverse()) {
    const b = bucket(timeOf(f)!, now);
    if (seen.has(b)) out.push(f);
    seen.add(b);
  }
  return out;
}

const absent = (err: unknown): boolean => !!err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';
const namesIn = (dir: string): Promise<string[]> => readdir(dir).catch((err) => {
  if (absent(err)) return [];
  throw err;
});

/** Synchronising programs (OneDrive) hold a file for a moment now and then: try again before giving up. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await work();
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw err;
      await new Promise((r) => setTimeout(r, 60 * (i + 1)));
    }
  }
}

async function projectFolder(root: string, id: string): Promise<string | null> {
  return (await namesIn(root)).find((n) => FOLDER.exec(n)?.[2] === id) ?? null;
}

const copiesIn = async (dir: string): Promise<string[]> => (await namesIn(dir)).filter((f) => timeOf(f) !== null).sort();

/** Keep a copy. Returns false when the latest copy already holds exactly this. */
export async function saveCopy(root: string, p: { id: string; name: string; savedAt: number; json: string }, now = Date.now()): Promise<boolean> {
  if (!ID.test(p.id)) throw new Error('not a project id');
  let folder = await projectFolder(root, p.id);
  const wanted = `${folderName(p.name)} [${p.id}]`;
  if (folder && folder !== wanted) {
    // The project was renamed. If the folder is in use somewhere, the old name serves as well.
    const from = folder;
    folder = await patiently(() => rename(join(root, from), join(root, wanted))).then(() => wanted, () => from);
  }
  const dir = join(root, folder ?? wanted);
  await mkdir(dir, { recursive: true });
  const before = await copiesIn(dir);
  const latest = before[before.length - 1];
  if (latest && (await readFile(join(dir, latest), 'utf8')) === p.json) return false;
  // Written under another name first: a copy is complete or it is not there.
  const file = fileFor(p.savedAt), tmp = join(dir, `${file}.tmp`);
  await writeFile(tmp, p.json, 'utf8');
  await patiently(() => rename(tmp, join(dir, file)));
  await utimes(join(dir, file), new Date(), new Date(p.savedAt)).catch(() => {});
  for (const f of superfluous(await copiesIn(dir), now)) if (f !== file) await unlink(join(dir, f)).catch(() => {});
  return true;
}

export async function listCopies(root: string): Promise<BackupList> {
  const projects: BackupList['projects'] = [];
  for (const n of await namesIn(root)) {
    const m = FOLDER.exec(n);
    if (!m) continue;
    const copies: CopyInfo[] = [];
    for (const file of (await copiesIn(join(root, n))).reverse()) {
      const s = await stat(join(root, n, file)).catch(() => null);
      if (!s) continue;
      // The name says the minute; the file's own time says it exactly, unless the file was moved about.
      const named = timeOf(file)!;
      copies.push({ file, size: s.size, savedAt: s.mtimeMs >= named && s.mtimeMs < named + MINUTE ? Math.round(s.mtimeMs) : named });
    }
    if (copies.length) projects.push({ id: m[2], name: m[1], copies });
  }
  projects.sort((a, b) => b.copies[0].savedAt - a.copies[0].savedAt);
  return { folder: root, projects };
}

export async function readCopy(root: string, id: string, file: string): Promise<string | null> {
  if (!ID.test(id) || timeOf(file) === null || basename(file) !== file) return null;
  const folder = await projectFolder(root, id);
  if (!folder) return null;
  return readFile(join(root, folder, file), 'utf8').catch((err) => {
    if (absent(err)) return null;
    throw err;
  });
}

/** Delete half-written copies left by a computer that was switched off in the middle of one. */
export async function sweep(root: string): Promise<void> {
  for (const n of await namesIn(root)) {
    if (!FOLDER.test(n)) continue;
    for (const f of await namesIn(join(root, n))) {
      if (f.endsWith('.tmp') && timeOf(f.slice(0, -4)) !== null) await rm(join(root, n, f), { force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- over HTTP

/**
 * Other web pages open in the same browser can reach this computer's servers too. Only the app's
 * own page may read or write copies: right address, right origin, and a header that a foreign page
 * cannot send without being asked for permission first.
 */
export function fromTheApp(headers: IncomingMessage['headers']): boolean {
  const host = headers.host ?? '';
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  if (headers.origin !== undefined && headers.origin !== `http://${host}`) return false;
  return headers['x-circuit-studio'] === '1';
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('the project is too large for a backup copy');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleBackup(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, value: unknown): void => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(typeof value === 'string' ? value : JSON.stringify(value));
  };
  try {
    if (!fromTheApp(req.headers)) return send(403, { error: 'not from Circuit Studio' });
    const q = new URL(req.url ?? '', 'http://localhost').searchParams;
    if (req.method === 'GET') {
      const id = q.get('id'), file = q.get('file');
      if (id === null && file === null) return send(200, await listCopies(root));
      const json = await readCopy(root, id ?? '', file ?? '');
      return json === null ? send(404, { error: 'that copy is not there any more' }) : send(200, json);
    }
    if (req.method === 'POST') {
      const p = JSON.parse(await body(req)) as { id?: unknown; name?: unknown; savedAt?: unknown; json?: unknown };
      if (typeof p.id !== 'string' || !ID.test(p.id) || typeof p.name !== 'string' || typeof p.savedAt !== 'number' || !Number.isFinite(p.savedAt) || typeof p.json !== 'string') return send(400, { error: 'not a backup request' });
      if (!['circuit-studio', 'circuit-studio-parts'].includes(String((JSON.parse(p.json) as { format?: unknown })?.format))) return send(400, { error: 'not a project' });
      const written = await saveCopy(root, { id: p.id, name: p.name, savedAt: p.savedAt, json: p.json });
      return send(200, { folder: root, written });
    }
    send(405, { error: 'method not allowed' });
  } catch (err) {
    send(500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export function backupPlugin(): Plugin {
  // Beside the program and not inside it: the copies must outlive the program's own folder.
  let root = '';
  // One at a time, so that two copies of one project never meet.
  let queue = Promise.resolve();
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    queue = queue.then(() => handleBackup(root, req, res));
  };
  return {
    name: 'circuit-studio-backup',
    configResolved(config) {
      root = resolve(process.env.CIRCUIT_BACKUPS ?? join(config.root, '..', 'Circuit Studio backups'));
    },
    configureServer(server) {
      void sweep(root).catch(() => {});
      server.middlewares.use('/api/backup', handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/backup', handle);
    },
  };
}
