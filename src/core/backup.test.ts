// When copies are made: after every save, not too often, and later on if it did not work the first time.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Backups, type BackupServer, type CopyList, type Source } from './backup';
import { Store } from './store';
import type { ProjectInfo, SaveState } from './vault';

class World {
  currentId = 'a';
  state = new Store<SaveState>({ status: 'blank' });
  stored = new Map<string, { info: ProjectInfo; json: string }>();
  copies: { id: string; json: string; at: number }[] = [];
  down = false;
  during: (() => void) | null = null;
  source: Source = { get currentId(): string { return world.currentId; }, state: this.state, list: async () => [...this.stored.values()].map((s) => s.info), read: async (id) => this.stored.get(id)?.json };
  server: BackupServer = {
    list: async () => {
      if (this.down) throw new Error('stopped');
      const projects: CopyList['projects'] = [];
      for (const c of [...this.copies].reverse()) if (!projects.some((p) => p.id === c.id)) projects.push({ id: c.id, name: c.id, copies: [{ file: 'f', savedAt: JSON.parse(c.json), size: 1 }] });
      return { folder: 'C:/copies', projects };
    },
    read: async () => '',
    write: async (info, json) => {
      if (this.down) throw new Error('stopped');
      this.during?.();
      this.copies.push({ id: info.id, json, at: Date.now() });
      return { folder: 'C:/copies' };
    },
  };
  /** The vault stores a project; its content is the time it was saved. */
  save(id = this.currentId) {
    const savedAt = Date.now();
    this.stored.set(id, { info: { id, name: id, savedAt, parts: 1 }, json: String(savedAt) });
    if (id === this.currentId) this.state.set({ status: 'saved', savedAt });
  }
}
let world: World;
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); world = new World(); });
afterEach(() => void vi.useRealTimers());
const begin = async () => {
  const b = new Backups(world.source, world.server);
  await b.start();
  return b;
};
const latest = (id: string) => [...world.copies].reverse().find((c) => c.id === id)?.json;

it('copies every project that has no copy of its latest state when the app starts', async () => {
  world.save('old');
  await run(1000);
  world.save('a');
  const b = await begin();
  expect(world.copies.map((c) => c.id).sort()).toEqual(['a', 'old']);
  expect(b.state.get()).toMatchObject({ status: 'ok', folder: 'C:/copies' });
  // Nothing new: the next start has nothing to do.
  await begin();
  expect(world.copies).toHaveLength(2);
});

it('copies after a save at once, then at most every half minute, and always ends with the latest state', async () => {
  await begin();
  for (let i = 0; i < 100; i++) {
    world.save();
    await run(1000);
  }
  expect(world.copies.length).toBeGreaterThanOrEqual(3);
  expect(world.copies.length).toBeLessThanOrEqual(5);
  await run(60_000);
  expect(latest('a')).toBe(world.stored.get('a')!.json);
});

it('does not forget the project that was open before', async () => {
  await begin();
  world.save('a');
  await run(100);
  world.save('a');
  world.currentId = 'b';
  world.save('b');
  await run(60_000);
  expect(latest('a')).toBe(world.stored.get('a')!.json);
  expect(latest('b')).toBe(world.stored.get('b')!.json);
});

it('copies again what was saved while it was being copied', async () => {
  await begin();
  world.during = () => {
    world.during = null;
    vi.setSystemTime(Date.now() + 5);
    world.save('a');
  };
  world.save('a');
  await run(60_000);
  expect(latest('a')).toBe(world.stored.get('a')!.json);
});

it('says that no copy can be made, and makes it once that works again', async () => {
  world.down = true;
  const b = await begin();
  expect(b.state.get()).toMatchObject({ status: 'failed', problem: 'stopped' });
  world.save();
  await run(1000);
  expect(b.state.get().status).toBe('failed');
  world.down = false;
  await run(130_000);
  expect(b.state.get().status).toBe('ok');
  expect(latest('a')).toBe(world.stored.get('a')!.json);
});

it('recovers by itself even when there is nothing new to copy', async () => {
  world.down = true;
  const b = await begin();
  world.down = false;
  await run(61_000);
  expect(b.state.get()).toMatchObject({ status: 'ok', folder: 'C:/copies' });
});

it('goes on when a project is deleted before its copy was made', async () => {
  await begin();
  world.save('a');
  await run(100);
  world.save('a');
  world.stored.delete('a');
  world.currentId = 'b';
  world.save('b');
  await run(60_000);
  expect(latest('b')).toBeDefined();
});
