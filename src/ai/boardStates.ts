// Board states an assistant keeps to come back to (save_board, restore_board): the board as it
// was, under a name. They are kept in the browser beside the project, under the project's id, so
// that they are still there after the page was reloaded or the program closed, and they are never
// part of the project: not in undo, not in the stored record, not in a saved file or a backup copy.
// The rules are here and tested without a browser; browserStates.ts is the browser side.
import type { Board } from '../core/types';
import type { ChatRecords } from './conversations';

export interface SavedBoard {
  name: string;
  /** When it was saved, ms. */
  at: number;
  board: Board;
}

/** States kept for one project, at most: beyond that the oldest goes. */
export const MOST_STATES = 12;
const FORMAT = 'circuit-studio-board-states';

interface Kept {
  format: typeof FORMAT;
  version: 1;
  states: SavedBoard[];
}

export class BoardStates {
  private records: ChatRecords | null = null;
  /** What storage holds for a project, once it was read or written. */
  private known = new Map<string, SavedBoard[]>();
  /** States that are in no storage: of a project without a record, or that could not be written. They live as long as the project stays on screen. */
  private loose: { generation: number; list: SavedBoard[] } = { generation: -1, list: [] };
  /** Where the project on screen keeps its states: its id, or null while it has no record. */
  home: () => string | null = () => null;

  /** Keep states there from now on. */
  use(records: ChatRecords | null): void {
    this.records = records;
    this.known.clear();
  }

  private async stored(key: string): Promise<SavedBoard[]> {
    const have = this.known.get(key);
    if (have) return have;
    const text = await this.records!.read(key);
    let list: SavedBoard[] = [];
    if (text) {
      try {
        const kept = JSON.parse(text) as Kept;
        if (kept.format === FORMAT) list = kept.states.filter((s) => typeof s?.name === 'string' && typeof s.at === 'number' && !!s.board);
      } catch {
        // Not what was written here: as good as nothing.
      }
    }
    this.known.set(key, list);
    return list;
  }

  /**
   * The states of the project on screen, the oldest first; `generation` is the store's count of projects
   * opened, which tells this project's loose states from an earlier one's. With `problem` storage could
   * not be read, and what is listed is only what this page has kept itself.
   */
  async list(generation: number): Promise<{ states: SavedBoard[]; problem?: string }> {
    const loose = this.loose.generation === generation ? this.loose.list : [];
    const key = this.records ? this.home() : null;
    if (!key) return { states: loose };
    try {
      const kept = await this.stored(key);
      // One that was saved again since is the newer of the two.
      const names = new Set(loose.map((s) => s.name));
      return { states: [...kept.filter((s) => !names.has(s.name)), ...loose].sort((a, b) => a.at - b.at) };
    } catch (err) {
      return { states: loose, problem: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Keep the board under a name, in place of an older state of that name. Says what is kept now, and whether it is in storage. */
  async save(generation: number, name: string, board: Board, now: number): Promise<{ states: SavedBoard[]; stored: boolean; problem?: string }> {
    const before = await this.list(generation);
    const states = [...before.states.filter((s) => s.name !== name), { name, at: now, board }].slice(-MOST_STATES);
    const key = this.records ? this.home() : null;
    if (key && !before.problem) {
      try {
        const kept: Kept = { format: FORMAT, version: 1, states };
        await this.records!.write(key, JSON.stringify(kept));
        this.known.set(key, states);
        // Whatever was held loose for this project is in storage with it now.
        this.loose = { generation, list: [] };
        return { states, stored: true };
      } catch (err) {
        this.loose = { generation, list: states };
        return { states, stored: false, problem: err instanceof Error ? err.message : String(err) };
      }
    }
    this.loose = { generation, list: states };
    return { states, stored: false, ...(before.problem ? { problem: before.problem } : {}) };
  }

  /** A project was deleted: its states go with it. */
  forget(id: string): void {
    this.known.delete(id);
    void this.records?.remove(id).catch(() => {});
  }
}

export const boardStates = new BoardStates();

/** A time for an answer, as the clock on the wall shows it: 2026-12-31 09:05. */
export function when(at: number): string {
  const d = new Date(at), two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
