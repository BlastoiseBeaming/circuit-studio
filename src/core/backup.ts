// Sends backup copies of the stored projects to the local server, which keeps
// them as files (server/backup.ts). It runs behind the vault: a project is first
// stored in the browser, then copied. A copy that fails is tried again and never
// gets in the way of the work.
import { type ProjectInfo, type SaveState } from './vault';
import { Store } from './store';

export interface Copy {
  file: string;
  savedAt: number;
  size: number;
}
export interface CopyList {
  folder: string;
  projects: { id: string; name: string; copies: Copy[] }[];
}

export interface BackupState {
  status: 'waiting' | 'ok' | 'failed';
  /** Where the copies are. */
  folder?: string;
  /** Time of the latest copy made, ms since 1970. */
  at?: number;
  problem?: string;
}

/** What is needed of the vault. */
export interface Source {
  readonly currentId: string;
  readonly state: Store<SaveState>;
  list(): Promise<ProjectInfo[]>;
  read(id: string): Promise<string | undefined>;
}

export interface BackupServer {
  list(): Promise<CopyList>;
  read(id: string, file: string): Promise<string>;
  write(info: ProjectInfo, json: string): Promise<{ folder: string }>;
}

/** Saves come every few hundred milliseconds while someone works; copies need not. */
const EVERY = 30_000;
const RETRY = 60_000;

export class Backups {
  readonly state = new Store<BackupState>({ status: 'waiting' });
  /** Projects with a state that has no copy yet. */
  private due = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private last = -Infinity;

  constructor(private source: Source, private server: BackupServer, private now: () => number = () => Date.now()) {}

  /** Copy whatever was saved since its last copy (also by a page that was closed too soon), then follow along. */
  async start(): Promise<void> {
    const key = (): string => `${this.source.currentId} ${this.source.state.get().savedAt}`;
    let seen = key();
    this.source.state.subscribe(() => {
      if (this.source.state.get().status !== 'saved' || key() === seen) return;
      seen = key();
      this.touch(this.source.currentId);
    });
    await this.catchUp();
  }

  /** Something was saved: copy it soon. */
  touch(id: string): void {
    this.due.add(id);
    this.schedule(Math.max(0, this.last + EVERY - this.now()));
  }

  private async catchUp(): Promise<void> {
    try {
      const [there, here] = [await this.server.list(), await this.source.list()];
      const copied = new Map(there.projects.map((p) => [p.id, p.copies[0]?.savedAt ?? 0]));
      for (const p of here) if (p.savedAt > (copied.get(p.id) ?? 0)) this.due.add(p.id);
      if (this.due.size) await this.flush();
      else this.state.set({ status: 'ok', folder: there.folder, at: copied.get(this.source.currentId) });
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    this.state.set({ ...this.state.get(), status: 'failed', problem: err instanceof Error ? err.message : String(err) });
    this.schedule(RETRY);
  }

  private schedule(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  /** Copy everything that is due now. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await this.running;
    if (!this.due.size) {
      // After a failure there may be nothing new to copy, only the question whether the server is back.
      if (this.state.get().status === 'failed') await this.catchUp();
      return;
    }
    this.running = this.copy().finally(() => {
      this.running = null;
    });
    await this.running;
  }

  private async copy(): Promise<void> {
    this.last = this.now();
    try {
      const infos = new Map((await this.source.list()).map((i) => [i.id, i]));
      for (const id of [...this.due]) {
        const info = infos.get(id);
        const json = info && (await this.source.read(id));
        // Deleted meanwhile: the copies made so far stay.
        if (info && json !== undefined) {
          const { folder } = await this.server.write(info, json);
          this.state.set({ status: 'ok', folder, at: info.savedAt });
        }
        // Saved again while this was being copied: that state is still due.
        const now = (await this.source.list()).find((i) => i.id === id);
        if (!now || now.savedAt === info?.savedAt) this.due.delete(id);
      }
      if (this.due.size) this.schedule(EVERY);
    } catch (err) {
      this.fail(err);
    }
  }

  list(): Promise<CopyList> {
    return this.server.list();
  }
  read(id: string, file: string): Promise<string> {
    return this.server.read(id, file);
  }
}

const HEADERS = { 'x-circuit-studio': '1' };
async function ask(query: string, init?: RequestInit): Promise<string> {
  let r: Response;
  try {
    r = await fetch(`/api/backup${query}`, { ...init, headers: { ...HEADERS, 'content-type': 'application/json' } });
  } catch {
    throw new Error('Circuit Studio itself has stopped (its window was closed)');
  }
  const text = await r.text();
  if (r.ok && r.headers.get('content-type')?.includes('json')) return text;
  let why = '';
  try {
    why = (JSON.parse(text) as { error?: string }).error ?? '';
  } catch {
    // Not an answer of the backup service.
  }
  throw new Error(why || 'the program that serves this page does not keep copies');
}

export const localServer: BackupServer = {
  list: async () => JSON.parse(await ask('')) as CopyList,
  read: (id, file) => ask(`?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`),
  write: async (info, json) => JSON.parse(await ask('', { method: 'POST', body: JSON.stringify({ id: info.id, name: info.name, savedAt: info.savedAt, json }) })) as { folder: string },
};
