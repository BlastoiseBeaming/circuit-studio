// Keeps projects safe in the browser. Every project that was ever worked on has
// a record of its own, so opening or starting another one never costs the one
// that was open. A project is held by one tab at a time, and a save that fails
// is reported instead of being swallowed.
//
// Everything the browser provides (database, locks, storage) comes in through
// `VaultEnv`, so the rules below can be tested without a browser.
import type { Project } from './types';
import { newProject, normalizeProject } from './project';
import { uid } from './ids';
import { type DocStore, Store } from './store';

export interface ProjectInfo {
  id: string;
  name: string;
  /** Time of the last save, ms since 1970. */
  savedAt: number;
  /** Parts on the schematic, to tell projects apart in a list. */
  parts: number;
}

/** Where the records live. Every call may reject: storage can be full, blocked or damaged. */
export interface Backend {
  list(): Promise<ProjectInfo[]>;
  read(id: string): Promise<string | undefined>;
  write(info: ProjectInfo, json: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface TextStorage {
  readonly length: number;
  key(i: number): string | null;
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface VaultEnv {
  backend: Backend;
  /** Claim a project for this tab. Resolves to a release function, or null when another tab has it. */
  claim(id: string): Promise<(() => void) | null>;
  /** Ids claimed by any tab, this one included. */
  claimed(): Promise<Set<string>>;
  /** Storage of this tab only: remembers which project it had across a reload. */
  tab: TextStorage | null;
  /** Storage shared by all tabs that can be written to while the page is closing. */
  shared: TextStorage | null;
  now(): number;
  wait(ms: number): Promise<void>;
}

export interface SaveState {
  status: 'blank' | 'saving' | 'saved' | 'failed';
  savedAt?: number;
  /** Why the last save failed, in words. */
  problem?: string;
}

export type OpenResult = { ok: true; project: Project } | { ok: false; reason: 'in-use' | 'missing' | 'damaged' };

const TAB_KEY = 'circuit-studio.open';
const RESCUE = 'circuit-studio.rescue.';
/** Where the one and only project was kept before there was a vault. */
const LEGACY_KEY = 'circuit-studio.project';
const SAVE_DELAY = 400;
const RETRY_DELAY = 10_000;

const partCount = (p: Project): number => p.sheets.reduce((n, s) => n + s.components.filter((c) => !c.ref.startsWith('#')).length, 0);

/** True when there is nothing in the project anyone would miss. */
export function isBlank(p: Project): boolean {
  const b = p.board;
  return p.sheets.every((s) => ![s.components, s.wires, s.labels, s.junctions, s.noConnects, s.texts, s.frames ?? []].some((l) => l.length)) && ![b.components, b.tracks, b.vias, b.zones, b.graphics, b.cutouts].some((l) => l.length);
}

const explain = (err: unknown): string => {
  const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
  if (name === 'QuotaExceededError') return 'the browser storage is full';
  if (name === 'SecurityError' || name === 'InvalidStateError' || name === 'NotAllowedError') return 'this browser window does not allow storage';
  return err instanceof Error && err.message ? err.message : 'the browser refused to store it';
};
/** Why the browser did not store something, in words. */
export const storageProblem = explain;

export class Vault {
  readonly state = new Store<SaveState>({ status: 'blank' });
  /** Record of the project on screen. A new project gets its record with the first change. */
  private id = uid('p');
  private release: () => void = () => {};
  /** The project as it was last stored or loaded: anything else on screen is unsaved. */
  private clean: Project;
  /** Time of the last save, or null while the project has no record. */
  private savedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  /** Told when a project was deleted, with its id: what is kept beside it (the assistant's conversation) goes too. */
  onRemoved: ((id: string) => void) | null = null;

  constructor(private doc: DocStore, private env: VaultEnv) {
    this.clean = doc.get();
  }

  get currentId(): string {
    return this.id;
  }

  /** The project on screen has a record. A new, empty one gets it with its first change. */
  get stored(): boolean {
    return this.savedAt !== null;
  }

  /** The project on screen has changes that are not in the database. */
  get unsaved(): boolean {
    return this.doc.get() !== this.clean;
  }

  /**
   * Bring back what this tab had open, or the latest project in a new tab.
   * Returns a sentence for the user when that was not possible.
   */
  async start(): Promise<string | null> {
    let note: string | null = null;
    this.doc.subscribe(() => this.changed());
    try {
      await this.takeInStrays();
      const mine = this.env.tab?.getItem(TAB_KEY) ?? null;
      const list = await this.env.backend.list();
      const want = mine ?? list[0]?.id;
      const info = list.find((i) => i.id === want);
      if (info) {
        let r = await this.openStored(info.id);
        // After a reload the old page may still be letting go of the project.
        for (let i = 0; i < 15 && mine && !r.ok && r.reason === 'in-use'; i++) {
          await this.env.wait(100);
          r = await this.openStored(info.id);
        }
        if (r.ok) return null;
        note = r.reason === 'in-use'
          ? `"${info.name}" is open in another tab, so this tab starts with a new project.`
          : `"${info.name}" could not be read, so a new project was started. It is still listed under File > Projects.`;
      }
    } catch (err) {
      this.state.set({ status: 'failed', problem: explain(err) });
      return `Projects cannot be kept in this browser: ${explain(err)}. Save your work to a file.`;
    }
    await this.adopt(uid('p'), newProject(), null);
    return note;
  }

  /** Projects from before the vault, and last-second copies left by a page that was closed. */
  private async takeInStrays(): Promise<void> {
    const { shared, backend } = this.env;
    if (!shared) return;
    const legacy = shared.getItem(LEGACY_KEY);
    if (legacy !== null) {
      let p: Project | null = null;
      try {
        p = normalizeProject(JSON.parse(legacy));
      } catch {
        // Unreadable: leave it where it is rather than throw it away.
      }
      if (p) {
        if (!isBlank(p)) await backend.write({ id: uid('p'), name: p.name, savedAt: this.env.now(), parts: partCount(p) }, JSON.stringify(p));
        shared.removeItem(LEGACY_KEY);
      }
    }
    const keys: string[] = [];
    for (let i = 0; i < shared.length; i++) {
      const k = shared.key(i);
      if (k?.startsWith(RESCUE)) keys.push(k);
    }
    if (!keys.length) return;
    const known = new Map((await backend.list()).map((i) => [i.id, i]));
    for (const k of keys) {
      let copy: { info: ProjectInfo; json: string } | null = null;
      try {
        copy = JSON.parse(shared.getItem(k)!);
      } catch {
        // Cut short while the page closed: the record in the database is the better one.
      }
      if (copy?.info?.id && copy.json && copy.info.savedAt > (known.get(copy.info.id)?.savedAt ?? 0)) await backend.write(copy.info, copy.json);
      shared.removeItem(k);
    }
  }

  /** Every stored project, latest first. */
  async list(): Promise<(ProjectInfo & { here: boolean; elsewhere: boolean })[]> {
    const [list, claimed] = [await this.env.backend.list(), await this.env.claimed()];
    return list.map((i) => ({ ...i, here: i.id === this.id, elsewhere: i.id !== this.id && claimed.has(i.id) }));
  }

  /** The stored text of a project, for saving it to a file even when it cannot be opened. */
  read(id: string): Promise<string | undefined> {
    return this.env.backend.read(id);
  }

  async remove(id: string): Promise<void> {
    if (id === this.id) throw new Error('This project is open.');
    const release = await this.env.claim(id);
    if (!release) throw new Error('This project is open in another tab.');
    try {
      await this.env.backend.remove(id);
      this.env.shared?.removeItem(RESCUE + id);
      this.onRemoved?.(id);
    } finally {
      release();
    }
  }

  /** Show a project that is not in the database yet (a file, a new one, the demo). */
  async open(p: Project): Promise<void> {
    await this.flush();
    // The same file opened again goes on in its own record instead of adding a copy.
    const json = JSON.stringify(p);
    try {
      for (const i of await this.env.backend.list()) {
        if (i.name === p.name && i.parts === partCount(p) && !isBlank(p) && (await this.env.backend.read(i.id)) === json) {
          if (i.id === this.id || (await this.openStored(i.id)).ok) return;
        }
      }
    } catch {
      // No database: the project can be worked on all the same.
    }
    await this.adopt(uid('p'), p, null);
    // A file or the demo is kept from the start; an empty project only once something is in it.
    if (!isBlank(p)) {
      this.clean = newProject();
      await this.flush();
    }
  }

  async openStored(id: string): Promise<OpenResult> {
    if (id === this.id && this.savedAt !== null) return { ok: true, project: this.doc.get() };
    await this.flush();
    const release = await this.env.claim(id);
    if (!release) return { ok: false, reason: 'in-use' };
    let project: Project;
    let savedAt: number;
    try {
      const json = await this.env.backend.read(id);
      if (json === undefined) {
        release();
        return { ok: false, reason: 'missing' };
      }
      project = normalizeProject(JSON.parse(json));
      savedAt = (await this.env.backend.list()).find((i) => i.id === id)?.savedAt ?? this.env.now();
    } catch {
      release();
      return { ok: false, reason: 'damaged' };
    }
    await this.adopt(id, project, savedAt, release);
    return { ok: true, project };
  }

  /** Put another project on screen. `savedAt` is null when it has no record yet. */
  private async adopt(id: string, p: Project, savedAt: number | null, claimed?: () => void): Promise<void> {
    const release = claimed ?? (await this.env.claim(id)) ?? (() => {});
    // Edits made while the other project was being fetched still belong to this one.
    await this.flush();
    // From here on nothing may wait: a save in the middle of the switch would put one project
    // into the other one's record.
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.release();
    this.release = release;
    this.id = id;
    this.savedAt = savedAt;
    this.clean = p;
    try {
      this.env.tab?.setItem(TAB_KEY, id);
    } catch {
      // Only means that a reload shows the latest project instead of this one.
    }
    this.doc.load(p);
    this.settle();
  }

  /** Nothing is waiting to be stored. */
  private settle(): void {
    this.state.set(this.savedAt === null ? { status: 'blank' } : { status: 'saved', savedAt: this.savedAt });
  }

  private changed(): void {
    // Undo can lead back to exactly what is stored.
    if (!this.unsaved) {
      if (this.state.get().status !== 'saved') this.settle();
      return;
    }
    if (this.state.get().status !== 'failed') this.state.set({ status: 'saving' });
    this.schedule(SAVE_DELAY);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  /** Store what is on screen now. Resolves when it is stored, or when that has failed. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await this.running;
    if (!this.unsaved) return;
    this.running = this.save().finally(() => {
      this.running = null;
    });
    await this.running;
  }

  private async save(): Promise<void> {
    const p = this.doc.get();
    const id = this.id;
    const info = this.infoOf(p);
    try {
      await this.env.backend.write(info, JSON.stringify(p));
    } catch (err) {
      this.state.set({ status: 'failed', problem: explain(err) });
      this.schedule(RETRY_DELAY);
      return;
    }
    if (id !== this.id) return;
    this.clean = p;
    this.savedAt = info.savedAt;
    this.env.shared?.removeItem(RESCUE + id);
    if (this.unsaved) {
      this.state.set({ status: 'saving' });
      this.schedule(SAVE_DELAY);
    } else this.settle();
  }

  private infoOf(p: Project): ProjectInfo {
    return { id: this.id, name: p.name, savedAt: this.env.now(), parts: partCount(p) };
  }

  /**
   * The page is going away. A database write may be cut off now, so unsaved
   * work also goes where it can be written at once; start() picks it up.
   * Returns false when even that failed.
   */
  rescue(): boolean {
    if (!this.unsaved) return true;
    const p = this.doc.get();
    try {
      if (!this.env.shared) return false;
      this.env.shared.setItem(RESCUE + this.id, JSON.stringify({ info: this.infoOf(p), json: JSON.stringify(p) }));
      return true;
    } catch {
      return false;
    }
  }
}
