// What is said to the assistant must still be there after the program was closed,
// belong to the project it was said in, and never get in the way of talking.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { DocStore } from '../core/store';
import { type Backend, type ProjectInfo, type TextStorage, Vault, type VaultEnv } from '../core/vault';
import { type ChatRecords, Chats, LOOSE, mend, type Message, slim, whole } from './conversations';

/** Where conversations are kept: one for the whole browser, shared by every start of the program. */
class Shelf implements ChatRecords {
  map = new Map<string, string>();
  fail: Error | null = null;
  writes = 0;
  /** How long a change takes to land, ms. Reading is quick, as in a real database. */
  lag = 0;
  private landed(): Promise<void> {
    return this.lag ? new Promise((r) => setTimeout(r, this.lag)) : Promise.resolve();
  }
  async read(key: string) {
    await Promise.resolve();
    if (this.fail) throw this.fail;
    return this.map.get(key);
  }
  async write(key: string, text: string) {
    await this.landed();
    if (this.fail) throw this.fail;
    this.writes++;
    this.map.set(key, text);
  }
  async remove(key: string) {
    await this.landed();
    if (this.fail) throw this.fail;
    this.map.delete(key);
  }
  items(key: string): string[] {
    return (JSON.parse(this.map.get(key) ?? '{"items":[]}') as { items: { text: string }[] }).items.map((i) => i.text);
  }
}

class Memory implements TextStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

/** The projects of one browser, and the program started in it as often as wanted. */
class Browser {
  info = new Map<string, ProjectInfo>();
  data = new Map<string, string>();
  locks = new Set<string>();
  shelf = new Shelf();
  time = 1000;
  backend: Backend = {
    list: async () => [...this.info.values()].sort((a, b) => b.savedAt - a.savedAt),
    read: async (id) => this.data.get(id),
    write: async (i, json) => {
      this.info.set(i.id, i);
      this.data.set(i.id, json);
    },
    remove: async (id) => {
      this.info.delete(id);
      this.data.delete(id);
    },
  };
  /** Start the program. The locks of the one before are let go, as when its window was closed. */
  async start(tab = new Memory()) {
    this.locks.clear();
    const doc = new DocStore(newProject());
    const env: VaultEnv = {
      backend: this.backend, shared: new Memory(), tab, now: () => ++this.time, wait: async () => {},
      claim: async (id) => {
        if (this.locks.has(id)) return null;
        this.locks.add(id);
        return () => void this.locks.delete(id);
      },
      claimed: async () => new Set(this.locks),
    };
    const vault = new Vault(doc, env);
    await vault.start();
    const chats = new Chats(() => ++this.time);
    chats.use(this.shelf);
    chats.follow(vault, doc);
    await chats.idle();
    return { doc, vault, chats, tab };
  }
}

/** One question and its answer, as a turn leaves them behind. */
function say(c: Chats, question: string, answer: string): void {
  const t = c.current;
  c.push(t, { role: 'user', text: question });
  c.push(t, { role: 'assistant', text: answer });
  c.tell(t, { role: 'user', content: question }, { role: 'assistant', content: [{ type: 'text', text: answer }] });
  c.keep(t);
}
const shown = (c: Chats): string[] => c.state.get().items.map((i) => i.text);
const draw = (doc: DocStore, name = 'A'): void => doc.update((d) => void d.sheets[0].labels.push({ id: `l-${name}`, x: 0, y: 0, name, rot: 0 }));
const settle = () => vi.advanceTimersByTimeAsync(600);
const named = (name: string) => ({ ...sampleProject(), name });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('a conversation is kept', () => {
  it('is there again after the program was closed, and goes on from where it stopped', async () => {
    const shelf = new Shelf();
    const first = new Chats();
    first.use(shelf);
    await first.show('p1');
    say(first, 'Add an LED', 'Done: D1 and R1.');
    await first.flush();

    const again = new Chats();
    again.use(shelf);
    const opening = again.show('p1');
    expect(again.state.get().loading).toBe(true);
    await opening;
    expect(again.state.get()).toMatchObject({ loading: false, busy: false, unkept: '' });
    expect(shown(again)).toEqual(['Add an LED', 'Done: D1 and R1.']);
    const t = again.current;
    // The model gets the whole conversation again, and is told that time has passed.
    expect(t.history).toEqual(first.current.history);
    expect(t.resumed).toBe('later');
    // New messages are numbered on from the old ones.
    expect(again.push(t, { role: 'user', text: 'And a button' })).toBe(3);
    // What Undo would do is not known any more, so nothing is offered for the old replies.
    expect(t.steps.size).toBe(0);
  });

  it('is written within a second while a turn adds to it, and at once when the turn ends', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    await c.show('p1');
    const t = c.current;
    c.push(t, { role: 'user', text: 'one' });
    for (let i = 0; i < 20; i++) c.patch(t, 1, (m) => ({ ...m, text: `${m.text}.` }));
    await vi.advanceTimersByTimeAsync(900);
    expect(shelf.writes).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(shelf.writes).toBe(1);
    expect(shelf.items('p1')).toEqual([`one${'.'.repeat(20)}`]);
    c.push(t, { role: 'assistant', text: 'two' });
    c.keep(t);
    await c.flush();
    expect(shelf.items('p1')).toHaveLength(2);
    // Nothing is left waiting that would write once more.
    await vi.advanceTimersByTimeAsync(5000);
    expect(shelf.writes).toBe(2);
  });

  it('is written by what a turn does, without the turn having to ask', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    await c.show('p1');
    const t = c.current, kept = () => JSON.parse(shelf.map.get('p1') ?? 'null') as { busy: boolean; items: unknown[]; history: unknown[] } | null;
    c.push(t, { role: 'user', text: 'Add an LED' });
    c.work(t, true, 'Thinking…');
    await vi.advanceTimersByTimeAsync(1100);
    expect(kept()).toMatchObject({ busy: true, history: [] });
    // What goes to the model next time is written within a second as well, though nothing on screen changed.
    c.tell(t, { role: 'user', content: 'Add an LED' }, { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] });
    expect(kept()!.history).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1100);
    expect(kept()!.history).toHaveLength(2);
    // The end of the turn is written at once: closing the window right after it must not look like a cut-off reply.
    await vi.advanceTimersByTimeAsync(5000);
    c.work(t, false, '');
    await vi.advanceTimersByTimeAsync(0);
    expect(kept()).toMatchObject({ busy: false });
    const writes = shelf.writes;
    // Only saying what it is doing does not write.
    c.work(t, false, '');
    await vi.advanceTimersByTimeAsync(5000);
    expect(shelf.writes).toBe(writes);
  });

  it('goes on when storage fails, says why, and is kept again once storage works', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    await c.show('p1');
    shelf.fail = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    say(c, 'Hello', 'Hi.');
    await c.flush();
    expect(c.state.get().unkept).toBe('the browser storage is full');
    expect(shown(c)).toEqual(['Hello', 'Hi.']);
    shelf.fail = null;
    say(c, 'Still there?', 'Yes.');
    await c.flush();
    expect(c.state.get().unkept).toBe('');
    expect(shelf.items('p1')).toEqual(['Hello', 'Hi.', 'Still there?', 'Yes.']);
  });

  it('starts empty, and usable, when the stored conversation cannot be read', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    shelf.fail = new Error('the database is damaged');
    await c.show('p1');
    expect(c.state.get()).toMatchObject({ loading: false, items: [], unkept: 'the database is damaged' });
    shelf.fail = null;
    for (const junk of ['not json', '{"format":"something-else","items":[],"history":[]}', 'null', '[]']) {
      shelf.map.set('p2', junk);
      const d = new Chats();
      d.use(shelf);
      await d.show('p2');
      expect(d.state.get()).toMatchObject({ loading: false, items: [], unkept: '' });
    }
  });

  it('is not written over while it is still being fetched', async () => {
    const shelf = new Shelf(), first = new Chats();
    first.use(shelf);
    await first.show('p1');
    say(first, 'Hello', 'Hi.');
    await first.flush();

    const again = new Chats();
    again.use(shelf);
    const opening = again.show('p1');
    // The page is hidden at that very moment, which asks for everything to be written.
    again.keep(again.current);
    await again.flush();
    await opening;
    await again.idle();
    expect(shelf.items('p1')).toEqual(['Hello', 'Hi.']);
    expect(shown(again)).toEqual(['Hello', 'Hi.']);
  });

  it('is gone for good after New chat, and a turn that was still ending cannot bring it back', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    await c.show('p1');
    say(c, 'Hello', 'Hi.');
    const old = c.current, stop = vi.fn();
    old.stop = stop;
    c.work(old, true, 'Thinking…');
    await c.flush();
    expect(shelf.map.has('p1')).toBe(true);

    c.clear();
    expect(stop).toHaveBeenCalledWith('asked');
    expect(c.state.get()).toMatchObject({ items: [], busy: false });
    // The stopped turn still reports that it stopped.
    c.push(old, { role: 'notice', text: 'Stopped.' });
    c.work(old, false, '');
    c.keep(old);
    await vi.advanceTimersByTimeAsync(2000);
    await c.flush();
    expect(shelf.map.has('p1')).toBe(false);
    expect(shown(c)).toEqual([]);
    // And the new conversation is kept like any other.
    say(c, 'Again', 'Yes.');
    await c.flush();
    expect(shelf.items('p1')).toEqual(['Again', 'Yes.']);
  });
});

describe('a turn cut off by closing the program', () => {
  const asked = (ids: string[]): Message => ({ role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'get_design', input: {} })) });
  const got = (ids: string[]): Message => ({ role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) });

  it('keeps only the part of the history the model accepts', () => {
    const q: Message = { role: 'user', content: 'Add an LED' }, a: Message = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] };
    expect(whole([q, a])).toEqual([q, a]);
    expect(whole([q, asked(['1']), got(['1']), a])).toHaveLength(4);
    // An action without its result, or with only one of two.
    expect(whole([q, a, q, asked(['1'])])).toEqual([q, a, q]);
    expect(whole([q, asked(['1', '2']), got(['1'])])).toEqual([q]);
    expect(whole([q, asked(['1']), a])).toEqual([q]);
    // Something that is not a message at all.
    expect(whole([q, a, null as unknown as Message, q])).toEqual([q, a]);
  });

  it('comes back without a tool still running, with a note for the person and one for the model', async () => {
    const shelf = new Shelf(), c = new Chats();
    c.use(shelf);
    await c.show('p1');
    say(c, 'Hello', 'Hi.');
    // The second turn: an action is under way when the window closes. The page writes what there is as it goes.
    const t = c.current;
    c.push(t, { role: 'user', text: 'Add a regulator' });
    t.history.push({ role: 'user', content: 'Add a regulator' });
    c.push(t, { role: 'assistant', text: 'I will add it.', tools: [{ id: 'a', label: 'Placing the block', status: 'ok' }, { id: 'b', label: 'Laying out the board', status: 'running' }] });
    c.push(t, { role: 'assistant', text: '' });
    c.work(t, true, 'Laying out the board…');
    await c.flush();

    const again = new Chats();
    again.use(shelf);
    await again.show('p1');
    const s = again.state.get();
    expect(s.busy).toBe(false);
    expect(s.items.map((i) => i.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'notice']);
    expect(s.items[3].tools).toEqual([{ id: 'a', label: 'Placing the block', status: 'ok' }, { id: 'b', label: 'Laying out the board', status: 'error', detail: 'Not finished: the program was closed.' }]);
    expect(s.items[4].text).toMatch(/closed while the assistant was working/);
    expect(again.current.resumed).toBe('cut');
    expect(again.current.history).toEqual(whole(again.current.history));
    // It is put right in storage too, so a third start does not explain it a second time.
    await again.flush();
    const third = new Chats();
    third.use(shelf);
    await third.show('p1');
    expect(third.state.get().items.filter((i) => i.role === 'notice')).toHaveLength(1);
    expect(third.current.resumed).toBe('later');
  });

  it('mends a history that ends in an action without its result', () => {
    const q: Message = { role: 'user', content: 'Add an LED' };
    const kept = { format: 'circuit-studio-chat', version: 1, savedAt: 1, busy: false, items: [{ id: 1, role: 'user', text: 'Add an LED' }, { id: 2, role: 'assistant', text: '', tools: [] }, { id: 7, role: 'bogus', text: 'x' }], history: [q, asked(['1'])] };
    const m = mend(JSON.stringify(kept))!;
    expect(m.history).toEqual([q]);
    expect(m.cut).toBe(true);
    expect(m.items.map((i) => [i.id, i.role])).toEqual([[1, 'user'], [2, 'notice']]);
  });

  it('knows a reply was cut off also when it was only being written', () => {
    const q: Message = { role: 'user', content: 'Explain pull-ups' };
    const record = (busy: boolean) => JSON.stringify({ format: 'circuit-studio-chat', version: 1, savedAt: 1, busy, items: [{ id: 1, role: 'user', text: 'Explain pull-ups' }, { id: 2, role: 'assistant', text: 'A pull-up is', tools: [] }], history: [q] });
    const m = mend(record(true))!;
    expect(m.cut).toBe(true);
    expect(m.items.map((i) => i.role)).toEqual(['user', 'assistant', 'notice']);
    expect(m.history).toEqual([q]);
    // The same words from a reply that had ended are left as they are.
    expect(mend(record(false))).toMatchObject({ cut: false, items: [{ id: 1 }, { id: 2 }] });
  });
});

describe('every project has its own conversation', () => {
  it('keeps what is said in an empty project, and gives it to the project once that is kept', async () => {
    const b = new Browser();
    const { chats } = await b.start();
    say(chats, 'What is a pull-up?', 'A resistor to the supply.');
    await chats.idle();
    expect([...b.shelf.map.keys()]).toEqual([LOOSE]);

    // Closed and opened again with nothing drawn: there is no project to come back to, but the conversation is there.
    const next = await b.start();
    expect(shown(next.chats)).toEqual(['What is a pull-up?', 'A resistor to the supply.']);

    // The first thing drawn makes the project one that is kept, and the conversation its own.
    draw(next.doc);
    await settle();
    await next.chats.idle();
    expect(next.vault.stored).toBe(true);
    expect([...b.shelf.map.keys()]).toEqual([next.vault.currentId]);
    expect(shown(next.chats)).toEqual(['What is a pull-up?', 'A resistor to the supply.']);

    // A new project starts with nothing said, also after the program was closed.
    await next.vault.open(newProject());
    await next.chats.idle();
    expect(shown(next.chats)).toEqual([]);
    expect(next.chats.state.get().loading).toBe(false);
    expect(shown((await b.start()).chats)).toEqual(['What is a pull-up?', 'A resistor to the supply.']);
  });

  it('shows the conversation of the project that is opened, and the first one again on coming back', async () => {
    const b = new Browser();
    const { vault, chats, tab } = await b.start();
    await vault.open(named('Supply'));
    await chats.idle();
    const supply = vault.currentId;
    say(chats, 'Make it 3.3 V', 'It is.');
    await vault.open(named('Blinker'));
    await chats.idle();
    expect(shown(chats)).toEqual([]);
    say(chats, 'Blink faster', 'Now 2 Hz.');
    await chats.idle();
    expect(b.shelf.items(supply)).toEqual(['Make it 3.3 V', 'It is.']);
    expect(b.shelf.items(vault.currentId)).toEqual(['Blink faster', 'Now 2 Hz.']);

    expect((await vault.openStored(supply)).ok).toBe(true);
    expect(shown(chats)).toEqual(['Make it 3.3 V', 'It is.']);
    // The same after the page was loaded again: the project that comes back brings its conversation.
    const next = await b.start(tab);
    expect(next.doc.get().name).toBe('Supply');
    expect(shown(next.chats)).toEqual(['Make it 3.3 V', 'It is.']);
  });

  it('does not give a file that is opened the conversation held for no project', async () => {
    const b = new Browser();
    const { vault, chats } = await b.start();
    say(chats, 'What is a pull-up?', 'A resistor to the supply.');
    await vault.open(named('From a file'));
    await settle();
    await chats.idle();
    expect(shown(chats)).toEqual([]);
    expect([...b.shelf.map.keys()]).toEqual([LOOSE]);
    // It is still there for the next empty project.
    await vault.open(newProject());
    await chats.idle();
    expect(shown(chats)).toEqual(['What is a pull-up?', 'A resistor to the supply.']);
  });

  it('leaves the conversation held for no project where it is when a kept project is opened', async () => {
    const b = new Browser();
    const first = await b.start();
    await first.vault.open(named('Supply'));
    const supply = first.vault.currentId;
    await first.vault.open(named('Blinker'));
    await first.chats.idle();
    // The program is started again: it shows the project worked on last, and has not seen the other one yet.
    const { doc, vault, chats } = await b.start();
    expect(doc.get().name).toBe('Blinker');
    await vault.open(newProject());
    await chats.idle();
    say(chats, 'What is a pull-up?', 'A resistor to the supply.');
    await chats.idle();
    expect((await vault.openStored(supply)).ok).toBe(true);
    await chats.idle();
    expect(doc.get().name).toBe('Supply');
    expect(shown(chats)).toEqual([]);
    expect([...b.shelf.map.keys()]).toEqual([LOOSE]);
  });

  it('does not show a conversation again while it is on its way to its project', async () => {
    const b = new Browser();
    const { doc, vault, chats } = await b.start();
    say(chats, 'What is a pull-up?', 'A resistor to the supply.');
    await chats.idle();
    // From here on the database is slow to take changes.
    b.shelf.lag = 50;
    draw(doc);
    await vi.advanceTimersByTimeAsync(410);
    expect(vault.stored).toBe(true);
    // A new project is started before the move has landed: the old place still holds the conversation.
    expect(b.shelf.map.has(LOOSE)).toBe(true);
    const opening = vault.open(newProject());
    await vi.advanceTimersByTimeAsync(1000);
    await opening;
    await chats.idle();
    expect(shown(chats)).toEqual([]);
    expect([...b.shelf.map.keys()]).toHaveLength(1);
    expect(b.shelf.map.has(LOOSE)).toBe(false);
  });

  it('stops a turn when its project leaves the screen, and keeps what it still says with that project', async () => {
    const b = new Browser();
    const { vault, chats } = await b.start();
    await vault.open(named('Supply'));
    await chats.idle();
    const supply = vault.currentId, t = chats.current, stop = vi.fn(), left = vi.fn();
    chats.onLeft = left;
    chats.push(t, { role: 'user', text: 'Add a regulator' });
    const reply = chats.push(t, { role: 'assistant', text: 'Working' });
    t.stop = stop;
    chats.work(t, true, 'Thinking…');

    await vault.open(named('Blinker'));
    await chats.idle();
    expect(stop).toHaveBeenCalledWith('left');
    expect(left).toHaveBeenCalledTimes(1);
    expect(chats.state.get()).toMatchObject({ items: [], busy: false, activity: '' });
    // The old turn winds up: nothing of it shows in the conversation that is on screen now.
    chats.patch(t, reply, (i) => ({ ...i, text: `${i.text} on it` }));
    chats.push(t, { role: 'notice', text: 'Stopped, because another project was opened.' });
    chats.work(t, false, '');
    chats.keep(t);
    await chats.idle();
    expect(shown(chats)).toEqual([]);
    expect(b.shelf.map.has(vault.currentId)).toBe(false);
    expect(b.shelf.items(supply)).toEqual(['Add a regulator', 'Working on it', 'Stopped, because another project was opened.']);
    expect(mend(b.shelf.map.get(supply))!.cut).toBe(false);
    // Back in the first project it is all there.
    await vault.openStored(supply);
    expect(shown(chats)).toHaveLength(3);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('deletes the conversation with its project', async () => {
    const b = new Browser();
    const { vault, chats } = await b.start();
    await vault.open(named('Supply'));
    await chats.idle();
    const supply = vault.currentId;
    say(chats, 'Make it 3.3 V', 'It is.');
    await vault.open(named('Blinker'));
    say(chats, 'Blink faster', 'Now 2 Hz.');
    await chats.idle();
    await vault.remove(supply);
    await chats.idle();
    expect([...b.shelf.map.keys()]).toEqual([vault.currentId]);
  });
});

describe('a long conversation', () => {
  const turn = (n: number, size: number): Message[] => [
    { role: 'user', content: `question ${n}` },
    { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: `t${n}`, name: 'get_design', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: 'x'.repeat(size) }] },
    { role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] },
  ];

  it('is left alone while it is short', () => {
    const h = [...turn(1, 1000), ...turn(2, 1000)];
    expect(slim(h)).toBe(h);
  });

  it('lets go of what old actions returned, oldest first, and of nothing that was said', () => {
    const h = [...turn(1, 40_000), ...turn(2, 40_000), ...turn(3, 40_000), ...turn(4, 40_000), { role: 'user', content: 'question 5' } as Message];
    const out = slim(h, 100_000);
    expect(JSON.stringify(out).length).toBeLessThan(100_000);
    const result = (i: number): string => ((out[i].content as { content: string }[])[0]).content;
    expect(result(2)).toMatch(/no longer kept/);
    expect(result(6)).toMatch(/no longer kept/);
    // Down to half of the limit, and no further.
    expect(result(14)).toHaveLength(40_000);
    expect(out.map((m) => m.role)).toEqual(h.map((m) => m.role));
    expect(out.filter((m) => typeof m.content === 'string').map((m) => m.content)).toEqual(['question 1', 'question 2', 'question 3', 'question 4', 'question 5']);
    expect(whole(out)).toEqual(out);
    // The original is not touched: it is what the conversation on screen was made from.
    expect(((h[2].content as { content: string }[])[0]).content).toHaveLength(40_000);
  });

  it('never touches the turn that is still running', () => {
    const h = [...turn(1, 1000), ...turn(2, 200_000).slice(0, 3)];
    const out = slim(h, 100_000);
    expect(((out[6].content as { content: string }[])[0]).content).toHaveLength(200_000);
  });
});
