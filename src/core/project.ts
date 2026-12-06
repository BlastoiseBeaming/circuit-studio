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
  edgeClearance: 0.3,
  netWidths: {},
};

export function newSheet(name = 'Sheet 1'): Sheet {
  return { id: uid('sh'), name, components: [], wires: [], labels: [], junctions: [], noConnects: [], texts: [] };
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
  };
}

export const serializeProject = (p: Project): string => JSON.stringify(p, null, 1);
