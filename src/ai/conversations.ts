// The assistant's conversations: one for each project, kept in the browser so
// that closing the program does not end them. Which one is on screen, what goes
// to storage and what a cut-off turn leaves behind is decided here; talking to
// the model is chat.ts. Storage comes in from outside, so that these rules can
// be tested without a browser.
import type Anthropic from '@anthropic-ai/sdk';
import type { Project } from '../core/types';
import { type DocStore, Store } from '../core/store';
import { isBlank, storageProblem, type Vault } from '../core/vault';

export interface ChatTool {
  id: string;
  label: string;
  status: 'running' | 'ok' | 'error';
  detail?: string;
}

export interface ChatItem {
  id: number;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  tools?: ChatTool[];
  /** True when this assistant turn changed the design (one undo step). */
  changed?: boolean;
  undone?: boolean;
  tone?: 'error' | 'info';
}

export interface ChatState {
  items: ChatItem[];
  busy: boolean;
  /** Short note on what the assistant is doing right now. */
  activity: string;
  /** The conversation of the project on screen is still being fetched. */
  loading: boolean;
  /** Why conversations are not being kept, in words. Empty while they are. */
  unkept: string;
}

/** What goes to the model and comes back: the words, the actions it asked for and their results. */
export type Message = Anthropic.Beta.BetaMessageParam;

/** One conversation: the one on screen, or one still finishing a turn after its project left the screen. */
export interface Talk {
  /** Where it is kept: the id of its project, or LOOSE. Empty before any project is known. */
  key: string;
  items: ChatItem[];
  history: Message[];
  nextId: number;
  /** When something was last said in it, ms since 1970; 0 while nothing was. Tells the later of two copies. */
  at: number;
  busy: boolean;
  activity: string;
  loading: boolean;
  /** It came out of storage and the model has not yet been told that time has passed: 'cut' when a turn was cut off. */
  resumed: false | 'later' | 'cut';
  /** Ends the turn that is running: because the person asked, or because their project left the screen. */
  stop: ((why: 'asked' | 'left') => void) | null;
  /** For each reply that changed the design: the state Undo led back to right after it. Never kept. */
  steps: Map<number, Project>;
  /** Replaced by a new conversation or deleted with its project: nothing of it is shown or kept any more. */
  gone: boolean;
}

/** Where conversations are kept, each under a name. Every call may reject: storage can be full, blocked or damaged. */
export interface ChatRecords {
  read(key: string): Promise<string | undefined>;
  write(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The conversation held while the project on screen is empty and has no record: it belongs to no project yet. */
export const LOOSE = 'no-project';
const FORMAT = 'circuit-studio-chat';
/** While a turn runs, what it adds is written this often, so that closing the program costs a second at most. */
const KEEP_DELAY = 1000;

interface Kept {
  format: typeof FORMAT;
  version: 1;
  /** When something was last said in it. */
  savedAt: number;
  /** Written in the middle of a turn. */
  busy: boolean;
  items: ChatItem[];
  history: Message[];
}

const CUT_NOTE = 'The program was closed while the assistant was working, so its last reply is not complete. What it had done until then is in the design; ask it to go on if something is missing.';

/** The longest beginning of a history that the model accepts: every action it asked for is followed by its result. */
export function whole(history: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || !(typeof m.content === 'string' || Array.isArray(m.content))) break;
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const asked = m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
      const next = history[i + 1];
      const got = new Set(next?.role === 'user' && Array.isArray(next.content) ? next.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])) : []);
      if (!asked.every((id) => got.has(id))) break;
    }
    out.push(m);
  }
  return out;
}

/**
 * A conversation read back from storage, put right where the program was closed in the middle of
 * a turn. Null when the text is something else.
 */
export function mend(text: string | undefined): { items: ChatItem[]; history: Message[]; cut: boolean; at: number } | null {
  if (!text) return null;
  let k: Partial<Kept> | null;
  try {
    k = JSON.parse(text) as Partial<Kept> | null;
  } catch {
    return null;
  }
  if (!k || k.format !== FORMAT || !Array.isArray(k.items) || !Array.isArray(k.history)) return null;
  let cut = !!k.busy;
  const items: ChatItem[] = [];
  for (const raw of k.items) {
    if (!raw || typeof raw.id !== 'number' || typeof raw.text !== 'string' || !['user', 'assistant', 'notice'].includes(raw.role)) continue;
    const tools = Array.isArray(raw.tools) ? raw.tools.filter((t) => t && typeof t.id === 'string' && typeof t.label === 'string').map((t): ChatTool => {
      if (t.status !== 'running') return t;
      cut = true;
      return { ...t, status: 'error', detail: 'Not finished: the program was closed.' };
    }) : undefined;
    if (raw.role === 'assistant' && !raw.text && !tools?.length) continue;
    items.push({ ...raw, ...(tools ? { tools } : {}) });
  }
  const history = whole(k.history);
  if (history.length < k.history.length) cut = true;
  if (cut) items.push({ id: Math.max(0, ...items.map((i) => i.id)) + 1, role: 'notice', tone: 'info', text: CUT_NOTE });
  return { items, history, cut, at: Number(k.savedAt) || 0 };
}

/**
 * The text of a project file with a conversation put into it, under `chat`. The project in it is
 * unchanged, and reading the file as a project leaves the conversation out.
 */
export function withChat(json: string, kept: string | undefined, space?: number): string {
  if (!kept || !mend(kept)) return json;
  return JSON.stringify({ ...(JSON.parse(json) as object), chat: JSON.parse(kept) as unknown }, null, space);
}

/** The conversation a project file brought along, as it is kept. Undefined when it has none that can be read. */
export function chatIn(file: unknown): string | undefined {
  const chat = file && typeof file === 'object' ? (file as { chat?: unknown }).chat : undefined;
  if (!chat || typeof chat !== 'object') return undefined;
  const text = JSON.stringify(chat);
  return mend(text) ? text : undefined;
}

/** Above this many characters the results of earlier turns are let go, down to half of it. */
const BUDGET = 300_000;
const LET_GO = '(This result is no longer kept, to keep the conversation short. Read the design again if you need it.)';

/**
 * A long conversation made shorter for the model: what its actions returned in earlier turns is
 * let go, oldest first. Everything that was said stays, and so does every action with a result,
 * which keeps the history valid. Returns the same history when nothing had to go.
 */
export function slim(history: Message[], budget = BUDGET): Message[] {
  const size = (m: Message): number => JSON.stringify(m).length;
  let total = history.reduce((s, m) => s + size(m), 0);
  if (total <= budget) return history;
  // What the person typed last begins the turn that still needs its results.
  let last = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user' && typeof history[i].content === 'string') {
      last = i;
      break;
    }
  }
  const out = [...history];
  for (let i = 0; i < last && total > budget / 2; i++) {
    const m = out[i];
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    let shorter = false;
    const content = m.content.map((b) => {
      if (b.type !== 'tool_result' || typeof b.content !== 'string' || b.content.length <= LET_GO.length) return b;
      shorter = true;
      return { ...b, content: LET_GO };
    });
    if (!shorter) continue;
    total -= size(m);
    out[i] = { ...m, content };
    total += size(out[i]);
  }
  return out;
}

/** The part of the vault that decides whose conversation is on screen. */
type Home = Pick<Vault, 'currentId' | 'stored' | 'state' | 'onRemoved'>;

export class Chats {
  /** What the panel shows: always the conversation of the project on screen. */
  readonly state = new Store<ChatState>({ items: [], busy: false, activity: '', loading: false, unkept: '' });
  /** Every conversation seen since the page was opened, by where it is kept. */
  private talks = new Map<string, Talk>();
  private talk: Talk;
  private records: ChatRecords | null = null;
  /** What still has to be written (or, as null, removed), by key: the latest only. */
  private waiting = new Map<string, string | null>();
  private tail: Promise<void> = Promise.resolve();
  private timers = new Map<Talk, ReturnType<typeof setTimeout>>();
  /** The latest conversation being put on screen. */
  private opening: Promise<void> = Promise.resolve();
  private problem = '';
  /** Told when a turn was stopped because another project's conversation took its place on screen. */
  onLeft: (() => void) | null = null;

  constructor(private now: () => number = () => Date.now()) {
    this.talk = this.fresh('');
  }

  private fresh(key: string): Talk {
    return { key, items: [], history: [], nextId: 1, at: 0, busy: false, activity: '', loading: false, resumed: false, stop: null, steps: new Map(), gone: false };
  }

  /** The conversation on screen. A turn keeps hold of the one it began in. */
  get current(): Talk {
    return this.talk;
  }

  /** Keep conversations there from now on. */
  use(records: ChatRecords): void {
    this.records = records;
  }

  // ------------------------------------------------------------- on screen

  private paint(t: Talk): void {
    if (t !== this.talk) return;
    this.state.set({ items: t.items, busy: t.busy, activity: t.activity, loading: t.loading, unkept: this.problem });
  }

  push(t: Talk, item: Omit<ChatItem, 'id'>): number {
    const id = t.nextId++;
    t.items = [...t.items, { ...item, id }];
    t.at = this.now();
    this.paint(t);
    this.keep(t, true);
    return id;
  }

  patch(t: Talk, id: number, fn: (i: ChatItem) => ChatItem): void {
    t.items = t.items.map((i) => (i.id === id ? fn(i) : i));
    t.at = this.now();
    this.paint(t);
    this.keep(t, true);
  }

  /** Leave out the items that fail the test. */
  drop(t: Talk, test: (i: ChatItem) => boolean): void {
    t.items = t.items.filter((i) => !test(i));
    this.paint(t);
  }

  /** Add to what the model is sent with the next request. */
  tell(t: Talk, ...messages: Message[]): void {
    t.history.push(...messages);
    t.at = this.now();
    this.keep(t, true);
  }

  /** Whether a turn is running, and what it is doing. */
  work(t: Talk, busy: boolean, activity: string): void {
    const was = t.busy;
    t.busy = busy;
    t.activity = activity;
    this.paint(t);
    // What is kept says whether a reply was still under way, so the end of one is written at once.
    if (was !== busy) this.keep(t, busy);
  }

  /**
   * Put the conversation kept under this name on screen. A turn still running for the one that
   * was there is stopped: it could no longer change the project it was asked about.
   */
  show(key: string): Promise<void> {
    this.opening = this.open(key);
    return this.opening;
  }

  private async open(key: string): Promise<void> {
    const old = this.talk;
    const left = old.busy;
    if (left) old.stop?.('left');
    if (old.key === key) return;
    this.settle(old);
    const known = this.talks.get(key);
    const t = known ?? this.fresh(key);
    if (!known) t.loading = true;
    this.talks.set(key, t);
    this.talk = t;
    this.paint(t);
    if (left) this.onLeft?.();
    if (known) return;
    // Whatever is on its way to storage has to be there first, or an old state would be read.
    await this.flush();
    let kept: ReturnType<typeof mend> = null;
    try {
      kept = mend(await this.records?.read(key));
    } catch (err) {
      this.failed(err);
    }
    if (t.gone) return;
    if (kept) {
      t.items = kept.items;
      t.history = kept.history;
      t.nextId = Math.max(0, ...kept.items.map((i) => i.id)) + 1;
      t.at = kept.at;
      t.resumed = kept.cut ? 'cut' : 'later';
    }
    t.loading = false;
    // Its project got a record while it was being fetched: it lives under that name from now on.
    if (t.key !== key) {
      this.put(key, null);
      this.keep(t);
    } else if (kept?.cut) this.keep(t);
    this.paint(t);
  }

  /** The project on screen got its record: the conversation held meanwhile is its own from now on. */
  private adopt(id: string): void {
    const t = this.talk;
    if (t.key !== LOOSE || this.talks.has(id)) return;
    this.talks.delete(LOOSE);
    t.key = id;
    this.talks.set(id, t);
    // While it is still being fetched, show() moves it once it is there.
    if (t.loading) return;
    this.put(LOOSE, null);
    this.keep(t);
  }

  /** Start a new conversation in place of the one on screen, which goes from storage too. */
  clear(): void {
    const old = this.talk;
    old.stop?.('asked');
    this.retire(old);
    const t = this.fresh(old.key);
    if (old.key) this.talks.set(old.key, t);
    this.talk = t;
    this.put(old.key, null);
    this.paint(t);
  }

  /** A project was deleted: its conversation goes with it. */
  forget(key: string): void {
    const t = this.talks.get(key);
    if (t && t !== this.talk) {
      this.retire(t);
      this.talks.delete(key);
    }
    this.put(key, null);
  }

  private retire(t: Talk): void {
    t.gone = true;
    const timer = this.timers.get(t);
    if (timer) clearTimeout(timer);
    this.timers.delete(t);
  }

  /**
   * Show the conversation of whatever project the vault has on screen, from now on. An empty
   * project without a record has none of its own: what is said there is held until the project
   * is kept, and becomes that project's conversation then.
   */
  follow(vault: Home, doc: DocStore): void {
    const key = (): string => (vault.stored || !isBlank(doc.get()) ? vault.currentId : LOOSE);
    let generation = doc.generation;
    void this.show(key());
    doc.subscribe(() => {
      if (doc.generation === generation) return;
      generation = doc.generation;
      void this.show(key());
    });
    vault.state.subscribe(() => {
      if (doc.generation === generation && vault.stored) this.adopt(vault.currentId);
    });
    vault.onRemoved = (id) => this.forget(id);
  }

  // ------------------------------------------------------------ in storage

  /** Write a conversation to storage: at once, or within a second while a turn keeps adding to it. */
  keep(t: Talk, soon = false): void {
    if (t.gone || !t.key) return;
    const timer = this.timers.get(t);
    if (soon) {
      if (!timer) this.timers.set(t, setTimeout(() => this.keep(t), KEEP_DELAY));
      return;
    }
    if (timer) clearTimeout(timer);
    this.timers.delete(t);
    // Nothing of its own yet: what is in storage is all there is.
    if (t.loading) return;
    this.put(t.key, this.kept(t) ?? null);
  }

  /**
   * A conversation as it is kept, also for putting it into a project file: the one on screen
   * unless another is given. Undefined when nothing was said in it.
   */
  kept(t: Talk = this.talk): string | undefined {
    if (t.loading || t.gone || !(t.items.length || t.history.length)) return undefined;
    const kept: Kept = { format: FORMAT, version: 1, savedAt: t.at, busy: t.busy, items: t.items, history: t.history };
    return JSON.stringify(kept);
  }

  /** The conversation of a project, on screen or not. Undefined when it has none, or it cannot be read. */
  async keptOf(key: string): Promise<string | undefined> {
    await this.idle();
    const t = this.talks.get(key);
    if (t && !t.loading) return this.kept(t);
    try {
      const text = await this.records?.read(key);
      return mend(text) ? text : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A conversation that came in a project file becomes the one of the project on screen. Where
   * something was said here too, the later of the two stays: 'older' says that it was the one here,
   * 'same' that both are one. 'none' when the text holds no conversation.
   */
  async receive(text: string): Promise<'taken' | 'same' | 'older' | 'none'> {
    const got = mend(text);
    if (!got || !(got.items.length || got.history.length)) return 'none';
    await this.idle();
    const t = this.talk;
    if (t.gone) return 'none';
    // A reply under way here is the latest there is.
    if (t.busy) return 'older';
    if (t.items.length || t.history.length) {
      if (got.at === t.at) return 'same';
      if (got.at < t.at) return 'older';
    }
    t.items = got.items;
    t.history = got.history;
    t.nextId = Math.max(0, ...got.items.map((i) => i.id)) + 1;
    t.at = got.at;
    // The model is told that time has passed, and what Undo would do here is not known.
    t.resumed = got.cut ? 'cut' : 'later';
    t.steps.clear();
    this.paint(t);
    this.keep(t);
    return 'taken';
  }

  /** Write now what was waiting for its second to pass. */
  private settle(t: Talk): void {
    if (this.timers.has(t)) this.keep(t);
  }

  private put(key: string, text: string | null): void {
    if (!key) return;
    this.waiting.set(key, text);
    this.tail = this.tail.then(() => this.drain());
  }

  private async drain(): Promise<void> {
    while (this.waiting.size) {
      const [key, text] = this.waiting.entries().next().value!;
      this.waiting.delete(key);
      if (!this.records) continue;
      try {
        if (text === null) await this.records.remove(key);
        else await this.records.write(key, text);
        if (this.problem) {
          this.problem = '';
          this.paint(this.talk);
        }
      } catch (err) {
        this.failed(err);
      }
    }
  }

  /** Storage that fails must not get in the way of talking: it is said, and the next change tries again. */
  private failed(err: unknown): void {
    this.problem = storageProblem(err);
    this.paint(this.talk);
  }

  /** Resolves when everything said so far is in storage, or has failed to get there. */
  async flush(): Promise<void> {
    for (const t of [...this.timers.keys()]) this.keep(t);
    let seen: Promise<void>;
    do {
      seen = this.tail;
      await seen;
    } while (seen !== this.tail);
  }

  /** Resolves when the conversation on screen is the one that belongs there, and all is in storage. */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.opening;
      await seen;
    } while (seen !== this.opening);
    await this.flush();
  }
}

/** The conversations of the app itself. */
export const chats = new Chats();
