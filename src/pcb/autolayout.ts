// Placing and routing together. Which connections can be routed depends on the
// arrangement in ways the placer cannot foresee, so the parts are arranged in
// several ways, each is routed, and the best one is kept: the fewest
// connections left open, then the fewest faults round a switching regulator, then
// the shortest wiring.
import type { Project } from '../core/types';
import { applyPlacement, autoplace, type AutoplaceOptions, type AutoplaceResult } from './autoplace';
import { autoroute, type AutorouteResult } from './autoroute';
import { switcherProblems } from '../core/switcherCheck';

export interface LayoutOptions extends Pick<AutoplaceOptions, 'refs' | 'spacing'> {
  /** Seed of the first arrangement; the others follow from it. */
  seed?: number;
  /** How many arrangements to try at most. Default 16. */
  arrangements?: number;
  /** Time for the whole job, ms. Default two minutes. */
  timeBudgetMs?: number;
}

export interface LayoutResult {
  place: AutoplaceResult;
  route: AutorouteResult;
  /** Things the rule check would say about the switching regulators on the board. */
  faults: number;
  seed: number;
}

export const ARRANGEMENTS = 16;
export const LAYOUT_BUDGET = 120_000;
/** Longest time spent on routing one arrangement before moving on. */
const ROUTE_BUDGET = 30_000;
/** A layout with every connection made but some such fault is taken once this many have been tried. */
export const ENOUGH = 6;

/** Clear the board for a fresh layout: every track and via goes, since the parts they led to move. */
const stripped = (p: Project): Project => ({ ...p, board: { ...p.board, tracks: [], vias: [] } });

/** One arrangement: place, then route. */
export function layoutOnce(project: Project, opts: LayoutOptions, seed: number, budget = ROUTE_BUDGET): LayoutResult {
  const bare = stripped(project);
  const place = autoplace(bare, { refs: opts.refs, spacing: opts.spacing, seed });
  const placed = { ...bare, board: { ...bare.board, components: bare.board.components.map((c) => ({ ...c })) } };
  applyPlacement(placed, place.placed);
  // Several arrangements are tried against one deadline, so here the clock holds the router to its time as well.
  const route = autoroute(placed, { timeBudgetMs: budget, until: Date.now() + budget });
  const done = { ...placed, board: { ...placed.board, tracks: route.tracks, vias: route.vias } };
  return { place, route, faults: switcherProblems(done).length, seed };
}

/** True when `a` is the better result. */
export function betterLayout(a: LayoutResult, b: LayoutResult): boolean {
  return (
    a.place.unplaced.length - b.place.unplaced.length || a.route.failed.length - b.route.failed.length || a.faults - b.faults ||
    a.place.wireLength - b.place.wireLength || a.seed - b.seed
  ) < 0;
}

export const isComplete = (r: LayoutResult): boolean => !r.place.unplaced.length && !r.route.failed.length;
/** Whether to stop looking for something better than `best` after so many arrangements. */
export const isEnough = (best: LayoutResult, tried: number): boolean => isComplete(best) && (!best.faults || tried >= ENOUGH);

/** Try arrangements one after another until one routes completely. See background.ts for the parallel version. */
export function autolayout(project: Project, opts: LayoutOptions = {}): LayoutResult {
  const end = Date.now() + (opts.timeBudgetMs ?? LAYOUT_BUDGET);
  const first = opts.seed ?? 1;
  let best = layoutOnce(project, opts, first);
  for (let i = 1; i < (opts.arrangements ?? ARRANGEMENTS) && !isEnough(best, i) && Date.now() < end; i++) {
    const next = layoutOnce(project, opts, first + i, Math.min(ROUTE_BUDGET, end - Date.now()));
    if (betterLayout(next, best)) best = next;
  }
  return best;
}

/** Write a layout into the project. Call inside `doc.update`. */
export function applyLayout(draft: Project, r: LayoutResult): void {
  applyPlacement(draft, r.place.placed);
  draft.board.tracks = r.route.tracks;
  draft.board.vias = r.route.vias;
}
