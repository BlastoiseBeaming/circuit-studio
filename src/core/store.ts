// Tiny state containers. `doc` holds the project with undo/redo; `ui` holds
// view state that is not part of the saved file.
import { useSyncExternalStore } from 'react';
import { produce } from 'immer';
import type { BoardLayer, CopperLayer, PartInfo, Project, Rot, Violation } from './types';
import { newProject, normalizeProject } from './project';

type Listener = () => void;

export class Store<T> {
  private listeners = new Set<Listener>();
  constructor(protected state: T) {}
  get = (): T => this.state;
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  protected emit(): void {
    for (const l of [...this.listeners]) l();
  }
  set(next: T | ((s: T) => T)): void {
    const v = typeof next === 'function' ? (next as (s: T) => T)(this.state) : next;
    if (v === this.state) return;
    this.state = v;
    this.emit();
  }
  /** Shallow-merge a partial update. */
  patch(p: Partial<T>): void {
    this.set({ ...this.state, ...p });
  }
}

export function useStore<T, S>(store: Store<T>, selector: (s: T) => S): S {
  return useSyncExternalStore(store.subscribe, () => selector(store.get()));
}

// ------------------------------------------------------------- document

const HISTORY_LIMIT = 200;
const STORAGE_KEY = 'circuit-studio.project';

export class DocStore extends Store<Project> {
  private undoStack: Project[] = [];
  private redoStack: Project[] = [];
  /** Project as it was before the current drag / transient edit began. */
  private pending: Project | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped whenever history depth changes, so toolbars can re-render. */
  historyVersion = 0;

  /**
   * Apply an edit. A normal edit is one undo step. A `transient` edit (used
   * while dragging) is folded into a single step when commit() is called.
   */
  update(recipe: (draft: Project) => void, opts: { transient?: boolean } = {}): void {
    const before = this.state;
    const after = produce(before, recipe);
    if (after === before) return;
    if (opts.transient) {
      if (!this.pending) this.pending = before;
    } else {
      this.pushUndo(this.pending ?? before);
      this.pending = null;
    }
    this.state = after;
    this.scheduleSave();
    this.emit();
  }

  /** Finish a run of transient edits as one undo step. */
  commit(): void {
    if (!this.pending) return;
    if (this.pending !== this.state) this.pushUndo(this.pending);
    this.pending = null;
    this.emit();
  }

  /** Abandon a run of transient edits. */
  cancel(): void {
    if (!this.pending) return;
    this.state = this.pending;
    this.pending = null;
    this.emit();
  }

  private pushUndo(p: Project): void {
    this.undoStack.push(p);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.historyVersion++;
  }

  canUndo = (): boolean => this.undoStack.length > 0;
  canRedo = (): boolean => this.redoStack.length > 0;

  undo(): void {
    this.cancel();
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.state);
    this.state = prev;
    this.historyVersion++;
    this.scheduleSave();
    this.emit();
  }

  redo(): void {
    this.cancel();
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.state);
    this.state = next;
    this.historyVersion++;
    this.scheduleSave();
    this.emit();
  }

  /** Replace the whole project (open / new). Clears history. */
  load(p: Project): void {
    this.undoStack = [];
    this.redoStack = [];
    this.pending = null;
    this.historyVersion++;
    this.state = p;
    this.scheduleSave();
    this.emit();
  }

  private scheduleSave(): void {
    if (typeof localStorage === 'undefined') return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch {
        // Storage full or unavailable: the explicit Save still works.
      }
    }, 400);
  }
}

function loadSaved(): Project {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return normalizeProject(JSON.parse(raw));
    }
  } catch {
    // Corrupt autosave: start fresh rather than fail to open.
  }
  return newProject();
}

export const doc = new DocStore(loadSaved());

// ------------------------------------------------------------------- ui

export type View = 'schematic' | 'pcb' | '3d' | 'fab';
export type SidePanel = 'properties' | 'parts' | 'assistant' | 'checks';
export type SchTool = 'select' | 'wire' | 'label' | 'noconnect' | 'junction' | 'text' | 'place';
export type PcbTool = 'select' | 'route' | 'via' | 'zone' | 'outline' | 'measure';

/** The part currently attached to the cursor, waiting to be dropped on the sheet. */
export interface Placing {
  symbolId: string;
  footprintId?: string;
  value?: string;
  rot: Rot;
  mirror: boolean;
  part?: PartInfo;
}

export interface UiState {
  view: View;
  sheetId: string;
  /** Selected object ids in the active editor. */
  selection: string[];
  panel: SidePanel;
  schTool: SchTool;
  placing: Placing | null;
  pcbTool: PcbTool;
  activeLayer: CopperLayer;
  hiddenLayers: BoardLayer[];
  pcbGrid: number;
  showRatsnest: boolean;
  /** Net highlighted across the editors. */
  highlightNet: string | null;
  erc: Violation[];
  drc: Violation[];
  status: string;
  /** Request for an editor to centre on a point. */
  focus: { x: number; y: number; view: View; nonce: number } | null;
  /** Bump to ask the visible editor to fit its content to the window. */
  fit: number;
}

export const ui = new Store<UiState>({
  view: 'schematic',
  sheetId: doc.get().sheets[0].id,
  selection: [],
  panel: 'properties',
  schTool: 'select',
  placing: null,
  pcbTool: 'select',
  activeLayer: 'F.Cu',
  hiddenLayers: ['F.Fab', 'B.Fab', 'F.Paste', 'B.Paste', 'F.Mask', 'B.Mask'],
  pcbGrid: 0.25,
  showRatsnest: true,
  highlightNet: null,
  erc: [],
  drc: [],
  status: '',
  focus: null,
  fit: 0,
});

export const useDoc = <S,>(selector: (p: Project) => S): S => useStore(doc, selector);
export const useUi = <S,>(selector: (s: UiState) => S): S => useStore(ui, selector);

export function setStatus(status: string): void {
  ui.patch({ status });
}
