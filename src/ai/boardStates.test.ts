// Board states kept to come back to: the rules of keeping them beside the project, without a
// browser, and the two tools with a storage that behaves as the browser's does.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import type { Board } from '../core/types';
import { BoardStates, boardStates, MOST_STATES, when } from './boardStates';
import type { ChatRecords } from './conversations';
import { executeTool, newToolContext, type ToolContext } from './tools';

/** Storage in a map, which can be told to refuse reading or writing. */
function records(): ChatRecords & { kept: Map<string, string>; failRead: string; failWrite: string; writes: number; reads: number } {
  const r = {
    kept: new Map<string, string>(), failRead: '', failWrite: '', writes: 0, reads: 0,
    async read(key: string) {
      if (r.failRead) throw new Error(r.failRead);
      r.reads++;
      return r.kept.get(key);
    },
    async write(key: string, text: string) {
      if (r.failWrite) throw new Error(r.failWrite);
      r.writes++;
      r.kept.set(key, text);
    },
    async remove(key: string) {
      r.kept.delete(key);
    },
  };
  return r;
}
/** A board that can be told from another by the number of its tracks. */
const board = (tracks: number): Board => ({ ...newProject('b').board, tracks: Array.from({ length: tracks }, (_, i) => ({ id: `t${i}`, net: 'N', layer: 'F.Cu' as const, width: 0.25, x1: i, y1: 0, x2: i, y2: 1 })) });
const names = (r: { states: { name: string }[] }): string[] => r.states.map((s) => s.name);

describe('board states kept beside a project', () => {
  it('live as long as the project is on screen where there is nowhere to keep them', async () => {
    const s = new BoardStates();
    expect(await s.save(1, 'a', board(1), 100)).toMatchObject({ stored: false });
    expect(await s.save(1, 'b', board(2), 200)).toEqual({ states: [{ name: 'a', at: 100, board: board(1) }, { name: 'b', at: 200, board: board(2) }], stored: false });
    expect(names(await s.list(1))).toEqual(['a', 'b']);
    // Another project was opened: they were that one's.
    expect(await s.list(2)).toEqual({ states: [] });
    // Storage without a project to keep them under is no better.
    const r = records();
    s.use(r);
    expect(await s.save(2, 'c', board(3), 300)).toMatchObject({ stored: false });
    expect(r.kept.size).toBe(0);
    // Nor is a project with no storage to keep them in: no complaint, they just live as long as the page.
    const bare = new BoardStates();
    bare.home = () => 'p1';
    expect(await bare.save(1, 'a', board(1), 100)).toEqual({ states: [{ name: 'a', at: 100, board: board(1) }], stored: false });
    expect(await bare.list(1)).toEqual({ states: [{ name: 'a', at: 100, board: board(1) }] });
  });

  it('are read from storage once, and anew when storage is another', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    await s.list(1);
    await s.list(1);
    expect(r.reads).toBe(1);
    await s.save(1, 'a', board(1), 100);
    await s.list(1);
    await s.list(1);
    await s.save(1, 'b', board(2), 200);
    expect(r.reads).toBe(1);
    // Other storage holds other states.
    const other = records();
    s.use(other);
    expect(await s.list(1)).toEqual({ states: [] });
    s.use(r);
    expect(names(await s.list(1))).toEqual(['a', 'b']);
  });

  it('are still there after the page was loaded anew, under the project they were saved for', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    expect(await s.save(1, 'a', board(1), 100)).toMatchObject({ stored: true });
    expect(await s.save(1, 'b', board(2), 200)).toMatchObject({ stored: true });
    expect([...r.kept.keys()]).toEqual(['p1']);
    // A new page: nothing in memory, another count of projects opened.
    const later = new BoardStates();
    later.use(r);
    later.home = () => 'p1';
    const found = await later.list(7);
    expect(found).toEqual({ states: [{ name: 'a', at: 100, board: board(1) }, { name: 'b', at: 200, board: board(2) }] });
    // Another project has its own, and none yet.
    later.home = () => 'p2';
    expect(await later.list(8)).toEqual({ states: [] });
    await later.save(8, 'x', board(5), 300);
    expect([...r.kept.keys()]).toEqual(['p1', 'p2']);
    later.home = () => 'p1';
    expect(names(await later.list(9))).toEqual(['a', 'b']);
  });

  it('keep the later of two under one name, and the last twelve', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    await s.save(1, 'a', board(1), 100);
    await s.save(1, 'b', board(2), 200);
    const again = await s.save(1, 'a', board(3), 300);
    expect(again.states.map((k) => [k.name, k.at, k.board.tracks.length])).toEqual([['b', 200, 2], ['a', 300, 3]]);
    for (let i = 0; i < MOST_STATES; i++) await s.save(1, `n${i}`, board(0), 400 + i);
    const all = names(await s.list(1));
    expect(MOST_STATES).toBe(12);
    expect(all).toHaveLength(MOST_STATES);
    expect(all).toEqual(Array.from({ length: MOST_STATES }, (_, i) => `n${i}`));
    // What storage holds is what is listed.
    const fresh = new BoardStates();
    fresh.use(r);
    fresh.home = () => 'p1';
    expect(names(await fresh.list(1))).toEqual(all);
  });

  it('take along what was saved before the project had a record', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    let id: string | null = null;
    s.home = () => id;
    await s.save(1, 'early', board(1), 40);
    await s.save(1, 'both', board(2), 150);
    expect(r.kept.size).toBe(0);
    // It gets its record; storage has a state of that name already, from before.
    r.kept.set('p1', JSON.stringify({ format: 'circuit-studio-board-states', version: 1, states: [{ name: 'old', at: 50, board: board(7) }, { name: 'both', at: 60, board: board(8) }] }));
    id = 'p1';
    // In the order they were saved in, whichever of the two lots each came from.
    expect((await s.list(1)).states.map((k) => [k.name, k.board.tracks.length])).toEqual([['early', 1], ['old', 7], ['both', 2]]);
    const kept = await s.save(1, 'now', board(3), 200);
    expect(kept.stored).toBe(true);
    const fresh = new BoardStates();
    fresh.use(r);
    fresh.home = () => 'p1';
    expect((await fresh.list(5)).states.map((k) => [k.name, k.board.tracks.length])).toEqual([['early', 1], ['old', 7], ['both', 2], ['now', 3]]);
    // They are storage's now and nobody's else: once twelve newer ones have pushed them out, they are gone.
    for (let i = 0; i < MOST_STATES; i++) await s.save(1, `n${i}`, board(0), 300 + i);
    expect(names(await s.list(1))).toEqual(Array.from({ length: MOST_STATES }, (_, i) => `n${i}`));
  });

  it('say so when storage refuses, and keep the state for as long as the page lives', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    await s.save(1, 'a', board(1), 100);
    r.failWrite = 'the disk is full';
    expect(await s.save(1, 'b', board(2), 200)).toMatchObject({ stored: false, problem: 'the disk is full' });
    expect(names(await s.list(1))).toEqual(['a', 'b']);
    // Storage still has what it had.
    const fresh = new BoardStates();
    fresh.use(r);
    fresh.home = () => 'p1';
    expect(names(await fresh.list(1))).toEqual(['a']);
    // When it takes writes again, the one it missed goes in with the next.
    r.failWrite = '';
    expect(await s.save(1, 'c', board(3), 300)).toMatchObject({ stored: true });
    const after = new BoardStates();
    after.use(r);
    after.home = () => 'p1';
    expect(names(await after.list(1))).toEqual(['a', 'b', 'c']);
  });

  it('never write over what could not be read', async () => {
    const r = records();
    r.kept.set('p1', JSON.stringify({ format: 'circuit-studio-board-states', version: 1, states: [{ name: 'old', at: 50, board: board(7) }] }));
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    r.failRead = 'the database is blocked';
    expect(await s.list(1)).toEqual({ states: [], problem: 'the database is blocked' });
    expect(await s.save(1, 'a', board(1), 100)).toMatchObject({ stored: false, problem: 'the database is blocked' });
    expect(r.writes).toBe(0);
    // Once it can be read again, both are there.
    r.failRead = '';
    expect(names(await s.list(1))).toEqual(['old', 'a']);
  });

  it('take what is no list of states for none', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    for (const [key, text] of [['p1', 'not json'], ['p2', JSON.stringify({ format: 'something-else', states: [{ name: 'x', at: 1, board: board(1) }] })], ['p3', JSON.stringify({ format: 'circuit-studio-board-states', states: 'no' })], ['p4', JSON.stringify({ format: 'circuit-studio-board-states', states: [{ name: 'ok', at: 1, board: board(1) }, { name: 5, at: 1, board: board(1) }, { name: 'no board', at: 1 }, null] })]]) {
      r.kept.set(key, text);
    }
    const of = async (id: string): Promise<string[]> => {
      s.home = () => id;
      return names(await s.list(1));
    };
    expect(await of('p1')).toEqual([]);
    expect(await of('p2')).toEqual([]);
    expect(await of('p3')).toEqual([]);
    expect(await of('p4')).toEqual(['ok']);
  });

  it('go with their project when it is deleted', async () => {
    const r = records();
    const s = new BoardStates();
    s.use(r);
    s.home = () => 'p1';
    await s.save(1, 'a', board(1), 100);
    s.forget('p1');
    await Promise.resolve();
    expect(r.kept.has('p1')).toBe(false);
    expect(await s.list(2)).toEqual({ states: [] });
    // Forgetting where there is no storage, or nothing kept, is nothing.
    new BoardStates().forget('p9');
  });

  it('give a time as the clock on the wall shows it', () => {
    expect(when(new Date(2026, 11, 31, 9, 5).getTime())).toBe('2026-12-31 09:05');
    expect(when(new Date(2027, 0, 2, 23, 40).getTime())).toBe('2027-01-02 23:40');
  });
});

describe('the tools that keep a board state and bring it back', () => {
  let ctx: ToolContext;
  let store: ReturnType<typeof records>;
  const call = async <T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> => {
    const out = await executeTool(name, input, ctx);
    if (out.isError) throw new Error(`${name} failed: ${out.content}`);
    return JSON.parse(out.content) as T;
  };
  const refused = async (name: string, input: unknown = {}): Promise<string> => {
    const out = await executeTool(name, input, ctx);
    expect(out.isError, out.content).toBe(true);
    return out.content;
  };
  const track = (id: string): void => doc.update((d) => { d.board.tracks.push({ id, net: 'N', layer: 'F.Cu', width: 0.25, x1: 1, y1: 1, x2: 5, y2: 1 }); });
  /** The page loaded anew: the same project out of the browser's database, and nothing in memory. */
  const reload = (): void => {
    const p = JSON.parse(JSON.stringify(doc.get()));
    boardStates.use(store);
    doc.load(p);
    ctx = newToolContext();
  };

  beforeEach(() => {
    store = records();
    boardStates.use(store);
    boardStates.home = () => 'p1';
    doc.load(newProject('test'));
    ctx = newToolContext();
  });
  afterEach(() => {
    boardStates.use(null);
    boardStates.home = () => null;
  });

  it('keep it beside the project, so that it is there after the page was loaded anew', async () => {
    track('a');
    const saved = await call<{ saved: string; tracks: number; states_kept: string[]; note: string }>('save_board', { name: 'one track' });
    expect(saved).toMatchObject({ saved: 'one track', tracks: 1, states_kept: ['one track'] });
    expect(saved.note).toBe('Kept in this browser beside the project: it is still there after the page is reloaded.');
    track('b');
    await call('save_board');
    reload();
    // Listed with the board, with when each was saved and what is in it.
    const seen = (await call<{ saved_board_states: { name: string; saved_at: string; tracks: number; vias: number }[] }>('get_board')).saved_board_states;
    expect(seen.map((k) => [k.name, k.tracks, k.vias])).toEqual([['one track', 1, 0], ['state 1', 2, 0]]);
    expect(seen[0].saved_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    doc.update((d) => { d.board.tracks = []; });
    const back = await call<{ restored: string; saved_at: string; board_was: { tracks: number }; board_now: { tracks: number } }>('restore_board', { name: 'one track' });
    expect(back).toMatchObject({ restored: 'one track', saved_at: seen[0].saved_at, board_was: { tracks: 0 }, board_now: { tracks: 1 } });
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['a']);
    // Without a name: the one saved last.
    expect((await call<{ restored: string }>('restore_board')).restored).toBe('state 1');
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['a', 'b']);
    // Numbered on from the highest number there is, not from one again.
    expect((await call<{ saved: string }>('save_board')).saved).toBe('state 2');
  });

  it('list nothing with the board where nothing is kept', async () => {
    expect('saved_board_states' in (await call<Record<string, unknown>>('get_board'))).toBe(false);
    expect(await refused('restore_board')).toBe('No board state is kept for this project. save_board keeps one; undo takes back your last changes.');
  });

  it('say that a state lives only as long as the page where it could not be kept', async () => {
    boardStates.home = () => null;
    expect((await call<{ note: string }>('save_board', { name: 'a' })).note).toBe('Kept until the page is reloaded only: this project has nothing in it that the browser keeps yet.');
    boardStates.home = () => 'p1';
    store.failWrite = 'the disk is full';
    expect((await call<{ note: string }>('save_board', { name: 'b' })).note).toBe("Kept until the page is reloaded only: the browser's storage could not be used (the disk is full).");
    // Both are there to go back to while the page lives.
    expect((await call<{ restored: string }>('restore_board', { name: 'a' })).restored).toBe('a');
    reload();
    store.failWrite = '';
    expect(await refused('restore_board')).toMatch(/No board state is kept for this project\./);
    // And where storage cannot even be read, that is what is said.
    store.failRead = 'the database is blocked';
    boardStates.use(store);
    expect(await refused('restore_board')).toBe('No board state is kept for this project that could be read: the browser\'s storage reported "the database is blocked". save_board keeps one; undo takes back your last changes.');
  });

  it('keep each project its own', async () => {
    track('a');
    await call('save_board', { name: 'mine' });
    boardStates.home = () => 'p2';
    doc.load(newProject('other'));
    ctx = newToolContext();
    expect(await refused('restore_board')).toMatch(/No board state is kept for this project/);
    expect((await call<{ states_kept: string[] }>('save_board', { name: 'theirs' })).states_kept).toEqual(['theirs']);
    boardStates.home = () => 'p1';
    doc.load(newProject('test'));
    ctx = newToolContext();
    expect((await call<{ restored: string; board_now: { tracks: number } }>('restore_board')).board_now.tracks).toBe(1);
  });
});
