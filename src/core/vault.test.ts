// Nothing the person made may be lost or mixed up, whatever the browser does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newProject, serializeProject } from './project';
import { sampleProject } from './sample';
import { DocStore } from './store';
import { type Backend, isBlank, type ProjectInfo, type TextStorage, Vault, type VaultEnv } from './vault';

class Memory implements TextStorage {
  map = new Map<string, string>();
  full = false;
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) {
    if (this.full) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    this.map.set(k, v);
  }
  removeItem(k: string) { this.map.delete(k); }
}

/** One browser: its database and locks are shared by every tab opened in it. */
class Browser {
  info = new Map<string, ProjectInfo>();
  data = new Map<string, string>();
  locks = new Set<string>();
  shared = new Memory();
  time = 1000;
  fail: Error | null = null;
  /** Runs while a read is under way, to act in the middle of things. */
  duringRead: (() => void) | null = null;
  backend: Backend = {
    list: async () => {
      if (this.fail) throw this.fail;
      return [...this.info.values()].sort((a, b) => b.savedAt - a.savedAt);
    },
    read: async (id) => {
      await Promise.resolve();
      this.duringRead?.();
      return this.data.get(id);
    },
    write: async (i, json) => {
      await Promise.resolve();
      if (this.fail) throw this.fail;
      this.info.set(i.id, i);
      this.data.set(i.id, json);
    },
    remove: async (id) => {
      this.info.delete(id);
      this.data.delete(id);
    },
  };
  /** Open a tab; pass the storage of an earlier one to reload it or duplicate it. */
  async tab(tab = new Memory()) {
    const doc = new DocStore(newProject());
    const env: VaultEnv = {
      backend: this.backend, shared: this.shared, tab, now: () => ++this.time, wait: async () => { this.time += 100; },
      claim: async (id) => {
        if (this.locks.has(id)) return null;
        this.locks.add(id);
        return () => void this.locks.delete(id);
      },
      claimed: async () => new Set(this.locks),
    };
    const vault = new Vault(doc, env);
    const note = await vault.start();
    return { doc, vault, note, tab };
  }
  names() { return [...this.info.values()].map((i) => i.name).sort(); }
  stored(name: string) {
    const i = [...this.info.values()].find((x) => x.name === name);
    return i && JSON.parse(this.data.get(i.id)!);
  }
}

const full = () => Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
const named = (name: string) => ({ ...sampleProject(), name });
const settle = () => vi.advanceTimersByTimeAsync(500);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('vault', () => {
  it('starts blank and stores nothing until there is something to store', async () => {
    const b = new Browser();
    const t = await b.tab();
    expect(t.note).toBeNull();
    await settle();
    expect(b.names()).toEqual([]);
    expect(t.vault.state.get()).toEqual({ status: 'blank' });
    t.doc.update((d) => { d.name = 'Lamp'; });
    expect(t.vault.state.get().status).toBe('saving');
    await settle();
    expect(b.names()).toEqual(['Lamp']);
    expect(t.vault.state.get().status).toBe('saved');
  });

  it('keeps the open project when another one is opened', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('First'));
    // Changed and then left at once, before the delayed save has run.
    t.doc.update((d) => { d.board.thickness = 0.8; });
    await t.vault.open(named('Second'));
    expect(t.doc.get().name).toBe('Second');
    expect(b.names()).toEqual(['First', 'Second']);
    expect(b.stored('First').board.thickness).toBe(0.8);
    expect(b.stored('Second').board.thickness).toBe(1.6);
  });

  it.each([['and a save starts at that moment', true], ['and nothing has saved that yet', false]])('never writes one project into the record of another when it is edited during the switch, %s', async (_, saveNow) => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('A'));
    const a = t.vault.currentId;
    await t.vault.open(named('B'));
    b.duringRead = () => {
      b.duringRead = null;
      t.doc.update((d) => { d.board.thickness = 2; });
      if (saveNow) void t.vault.flush();
    };
    expect((await t.vault.openStored(a)).ok).toBe(true);
    await settle();
    expect(t.doc.get().name).toBe('A');
    expect(b.names()).toEqual(['A', 'B']);
    expect(b.stored('A').board.thickness).toBe(1.6);
    expect(b.stored('B').board.thickness).toBe(2);
  });

  it('comes back to the same project after a reload and to the latest one in a new tab', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('Old'));
    const old = t.vault.currentId;
    await t.vault.open(named('New'));
    await t.vault.openStored(old);
    b.locks.clear();
    expect((await b.tab(t.tab)).doc.get().name).toBe('Old');
    b.locks.clear();
    expect((await b.tab()).doc.get().name).toBe('New');
  });

  it('gives a project to one tab only', async () => {
    const b = new Browser();
    const one = await b.tab();
    await one.vault.open(named('Shared'));
    const id = one.vault.currentId;
    const two = await b.tab();
    expect(two.note).toMatch(/"Shared" is open in another tab/);
    expect(isBlank(two.doc.get())).toBe(true);
    expect(await two.vault.openStored(id)).toEqual({ ok: false, reason: 'in-use' });
    expect((await two.vault.list()).map((r) => [r.name, r.here, r.elsewhere])).toEqual([['Shared', false, true]]);
    await expect(two.vault.remove(id)).rejects.toThrow(/another tab/);
    // Work in the second tab goes to a record of its own.
    two.doc.update((d) => { d.name = 'Other'; });
    await settle();
    expect(b.names()).toEqual(['Other', 'Shared']);
    // A duplicated tab brings the memory of the first with it, but not its project.
    const copy = new Memory();
    copy.map = new Map(one.tab.map);
    expect((await b.tab(copy)).note).toMatch(/another tab/);
    // Once the first tab moves on, the project is free.
    await one.vault.open(newProject());
    expect((await two.vault.openStored(id)).ok).toBe(true);
  });

  it('says so when saving fails, keeps trying, and recovers', async () => {
    const b = new Browser();
    const t = await b.tab();
    b.fail = full();
    t.doc.update((d) => { d.name = 'Big'; });
    await settle();
    expect(t.vault.state.get()).toEqual({ status: 'failed', problem: 'the browser storage is full' });
    expect(t.vault.unsaved).toBe(true);
    // Further edits do not hide the failure.
    t.doc.update((d) => { d.name = 'Bigger'; });
    await settle();
    expect(t.vault.state.get().status).toBe('failed');
    // Nothing more is changed: it has to try again by itself.
    b.fail = null;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(t.vault.state.get().status).toBe('saved');
    expect(b.names()).toEqual(['Bigger']);
  });

  it('works on without a database and says that nothing is kept', async () => {
    const b = new Browser();
    b.fail = Object.assign(new Error('x'), { name: 'SecurityError' });
    const t = await b.tab();
    expect(t.note).toMatch(/does not allow storage.*Save your work to a file/);
    t.doc.update((d) => { d.name = 'Loose'; });
    expect(t.doc.get().name).toBe('Loose');
    expect(t.vault.state.get().status).toBe('failed');
  });

  it('saves the last seconds before a page closes', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('Quick'));
    expect(t.vault.rescue()).toBe(true);
    expect(b.shared.length).toBe(0);
    t.doc.update((d) => { d.board.thickness = 1; });
    expect(t.vault.rescue()).toBe(true);
    // The page is gone: no timer of it runs any more.
    vi.clearAllTimers();
    b.locks.clear();
    const again = await b.tab(t.tab);
    expect(again.doc.get().board.thickness).toBe(1);
    expect(b.shared.length).toBe(0);
    expect(b.names()).toEqual(['Quick']);
  });

  it('does not let an old last-second copy overwrite a newer save', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('Twice'));
    t.doc.update((d) => { d.board.thickness = 1; });
    t.vault.rescue();
    const copy = [...b.shared.map.entries()][0];
    t.doc.update((d) => { d.board.thickness = 2; });
    await settle();
    expect(b.shared.length).toBe(0);
    b.shared.map.set(...copy);
    b.locks.clear();
    expect((await b.tab(t.tab)).doc.get().board.thickness).toBe(2);
  });

  it('admits when not even the last-second copy fits', async () => {
    const b = new Browser();
    const t = await b.tab();
    t.doc.update((d) => { d.name = 'X'; });
    b.shared.full = true;
    expect(t.vault.rescue()).toBe(false);
  });

  it('takes over the project of the version before it', async () => {
    const b = new Browser();
    b.shared.setItem('circuit-studio.project', serializeProject(named('From before')));
    const t = await b.tab();
    expect(t.doc.get().name).toBe('From before');
    expect(b.names()).toEqual(['From before']);
    expect(b.shared.length).toBe(0);
  });

  it('leaves an unreadable project alone instead of replacing it', async () => {
    const b = new Browser();
    b.info.set('p1', { id: 'p1', name: 'Torn', savedAt: 5, parts: 3 });
    b.data.set('p1', '{"format":"circuit-st');
    const t = await b.tab();
    expect(t.note).toMatch(/"Torn" could not be read/);
    t.doc.update((d) => { d.name = 'Fresh'; });
    await settle();
    expect(b.data.get('p1')).toBe('{"format":"circuit-st');
    expect(b.names()).toEqual(['Fresh', 'Torn']);
    expect(await t.vault.openStored('p1')).toEqual({ ok: false, reason: 'damaged' });
    expect(t.doc.get().name).toBe('Fresh');
    // And it can still be opened by nobody else's fault: the claim on it was given back.
    expect(b.locks.has('p1')).toBe(false);
  });

  it('opens the same file twice without piling up copies', async () => {
    const b = new Browser();
    const t = await b.tab();
    const file = named('File');
    await t.vault.open(file);
    const id = t.vault.currentId;
    await t.vault.open(named('Between'));
    await t.vault.open(file);
    expect(t.vault.currentId).toBe(id);
    expect(b.names()).toEqual(['Between', 'File']);
    // Once edited it is another project: opening the file again must not undo that work.
    t.doc.update((d) => { d.board.thickness = 1; });
    await t.vault.open(file);
    expect(b.names()).toEqual(['Between', 'File', 'File']);
  });

  it('shows "saved" again when undo leads back to what is stored', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('U'));
    t.doc.update((d) => { d.board.thickness = 1; });
    t.doc.undo();
    expect(t.vault.state.get().status).toBe('saved');
    expect(t.vault.unsaved).toBe(false);
  });

  it('deletes only what is not open', async () => {
    const b = new Browser();
    const t = await b.tab();
    await t.vault.open(named('Gone'));
    const gone = t.vault.currentId;
    await t.vault.open(named('Stays'));
    await expect(t.vault.remove(t.vault.currentId)).rejects.toThrow(/open/);
    await t.vault.remove(gone);
    expect(b.names()).toEqual(['Stays']);
    expect(b.locks.size).toBe(1);
  });
});
