// Creating, validating and (de)serialising projects.
import type { Board, DesignRules, Project, Sheet } from './types';
import { rectOutline } from './geom';
import { uid } from './ids';

export const DEFAULT_RULES: DesignRules = {
  clearance: 0.2,
  trackWidth: 0.25,
  minTrackWidth: 0.127,
  viaDia: 0.6,
  viaDrill: 0.3,
  minDrill: 0.2,
  minAnnular: 0.13,
  minHoleGap: 0.25,
  edgeClearance: 0.3,
  netWidths: {},
};

export function newSheet(name = 'Sheet 1'): Sheet {
  return { id: uid('sh'), name, components: [], wires: [], labels: [], junctions: [], noConnects: [], texts: [], frames: [] };
}

export const sheetIsEmpty = (s: Sheet): boolean => ![s.components, s.wires, s.labels, s.junctions, s.noConnects, s.texts, s.frames].some((l) => l.length);

/** Add a sheet at the end. Names are made unique so that sheets can be told apart. */
export function addSheet(draft: Project, name: string): Sheet {
  let unique = name;
  for (let n = 2; draft.sheets.some((s) => s.name === unique); n++) unique = `${name} (${n})`;
  draft.sheets.push(newSheet(unique));
  return draft.sheets[draft.sheets.length - 1];
}

/** Remove a sheet and all that is on it. The last sheet stays. */
export function removeSheet(draft: Project, id: string): void {
  if (draft.sheets.length > 1) draft.sheets = draft.sheets.filter((s) => s.id !== id);
}

export function newBoard(): Board {
  return {
    outline: rectOutline(0, 0, 50, 40, 2),
    cutouts: [],
    thickness: 1.6,
    copperLayers: 2,
    components: [],
    tracks: [],
    vias: [],
    zones: [],
    graphics: [],
    rules: { ...DEFAULT_RULES },
  };
}

export function newProject(name = 'Untitled'): Project {
  return { format: 'circuit-studio', version: 1, name, symbols: {}, footprints: {}, sheets: [newSheet()], board: newBoard() };
}

/** Accept a parsed JSON value and return a usable project, filling gaps. */
export function normalizeProject(raw: unknown): Project {
  if (!raw || typeof raw !== 'object') throw new Error('Not a project file');
  const p = raw as Partial<Project>;
  if (p.format !== 'circuit-studio') throw new Error('Not a Circuit Studio project file');
  const base = newProject(p.name ?? 'Untitled');
  const sheets = (Array.isArray(p.sheets) && p.sheets.length ? p.sheets : base.sheets).map((s) => ({
    ...newSheet(s.name),
    ...s,
  }));
  const board = { ...base.board, ...(p.board ?? {}) };
  board.rules = { ...DEFAULT_RULES, ...(p.board?.rules ?? {}) };
  return {
    format: 'circuit-studio',
    version: 1,
    name: p.name ?? 'Untitled',
    symbols: p.symbols ?? {},
    footprints: p.footprints ?? {},
    sheets,
    board,
    ...(p.sim ? { sim: p.sim } : {}),
  };
}

export const serializeProject = (p: Project): string => JSON.stringify(p, null, 1);
