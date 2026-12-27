// Placing and routing can take many seconds, so in the browser they run in a
// worker and the page stays usable. Where there are no workers (the tests) they
// simply run in place.
import type { Project } from '../core/types';
import { autoplace, type AutoplaceOptions, type AutoplaceResult } from './autoplace';
import { ARRANGEMENTS, autolayout, betterLayout, isEnough, LAYOUT_BUDGET, type LayoutOptions, type LayoutResult } from './autolayout';
import { autoroute, type AutorouteOptions, type AutorouteResult } from './autoroute';
import type { LayoutJob, LayoutReply } from './layoutWorker';
import { arrangedSheet, type ArrangedSheet, type ArrangeOptions } from '../schematic/arrange';

function inWorker<T>(job: LayoutJob, signal: AbortSignal | undefined, onBetter: (r: AutorouteResult) => void, stopped: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(new URL('./layoutWorker.ts', import.meta.url), { type: 'module' });
    const finish = (settle: () => void): void => {
      worker.terminate();
      signal?.removeEventListener('abort', stop);
      settle();
    };
    const stop = (): void => finish(() => resolve(stopped()));
    worker.onmessage = (e: MessageEvent<LayoutReply>) => {
      const m = e.data;
      if ('better' in m) onBetter(m.better);
      else if ('done' in m) finish(() => resolve(m.done as T));
      else finish(() => reject(new Error(m.error)));
    };
    worker.onerror = (e) => finish(() => reject(new Error(e.message || 'the background worker could not be started')));
    if (signal?.aborted) stop();
    else {
      signal?.addEventListener('abort', stop);
      worker.postMessage(job);
    }
  });
}

/** Route in the background. Stopping it early returns the best result found so far. */
export async function routeInBackground(project: Project, opts: Omit<AutorouteOptions, 'trace' | 'onBetter'> = {}, signal?: AbortSignal): Promise<AutorouteResult> {
  if (typeof Worker === 'undefined') return autoroute(project, opts);
  let best: AutorouteResult = { tracks: [], vias: [], routed: 0, failed: [], timedOut: true, byClock: true };
  return inWorker<AutorouteResult>({ kind: 'route', project, opts }, signal, (r) => { best = r; }, () => ({ ...best, timedOut: true, byClock: true }));
}

/** Arrange and wire a schematic sheet. Null when there is nothing to arrange. */
export async function arrangeInBackground(project: Project, sheetId: string, opts: ArrangeOptions = {}): Promise<ArrangedSheet | null> {
  if (typeof Worker === 'undefined') return arrangedSheet(project, sheetId, opts);
  return inWorker<ArrangedSheet | null>({ kind: 'arrange', project, sheetId, opts }, undefined, () => undefined, () => null);
}

export async function placeInBackground(project: Project, opts: AutoplaceOptions = {}): Promise<AutoplaceResult> {
  if (typeof Worker === 'undefined') return autoplace(project, opts);
  return inWorker<AutoplaceResult>({ kind: 'place', project, opts }, undefined, () => undefined, () => ({ placed: [], unplaced: [], wireLength: 0 }));
}

/**
 * Lay the board out in the background: several arrangements at once, one worker
 * each, until one routes completely or the time is up. Stopping it early returns
 * the best so far, or null when none has finished yet.
 */
export async function layoutInBackground(project: Project, opts: LayoutOptions = {}, signal?: AbortSignal, onProgress?: (tried: number, best: LayoutResult) => void): Promise<LayoutResult | null> {
  if (typeof Worker === 'undefined') return autolayout(project, opts);
  const end = Date.now() + (opts.timeBudgetMs ?? LAYOUT_BUDGET);
  const total = opts.arrangements ?? ARRANGEMENTS;
  const first = opts.seed ?? 1;
  const lanes = Math.max(1, Math.min(6, total, (navigator.hardwareConcurrency || 2) - 1));
  const enough = new AbortController();
  const stop = (): void => enough.abort();
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  const timer = setTimeout(stop, Math.max(0, end - Date.now()) + 5000);
  let best: LayoutResult | null = null;
  let next = 0, tried = 0;
  const lane = async (): Promise<void> => {
    while (next < total && !enough.signal.aborted && Date.now() < end) {
      const seed = first + next++;
      const budget = Math.min(30_000, Math.max(1000, end - Date.now()));
      const r = await inWorker<LayoutResult | null>({ kind: 'layout', project, opts, seed, budget }, enough.signal, () => undefined, () => null);
      if (!r) return;
      tried++;
      if (!best || betterLayout(r, best)) best = r;
      onProgress?.(tried, best);
      if (isEnough(best, tried)) stop();
    }
  };
  try {
    await Promise.all(Array.from({ length: lanes }, lane));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
  }
  return best;
}
