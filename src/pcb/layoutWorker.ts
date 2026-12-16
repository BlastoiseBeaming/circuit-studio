// Runs the placer, the router and the schematic arranger off the main thread. See background.ts.
import type { Project } from '../core/types';
import { autoplace, type AutoplaceOptions } from './autoplace';
import { type LayoutOptions, layoutOnce } from './autolayout';
import { autoroute, type AutorouteOptions, type AutorouteResult } from './autoroute';
import { arrangedSheet, type ArrangeOptions } from '../schematic/arrange';

export type LayoutJob =
  | { kind: 'arrange'; project: Project; sheetId: string; opts: ArrangeOptions }
  | { kind: 'place'; project: Project; opts: AutoplaceOptions }
  | { kind: 'layout'; project: Project; opts: LayoutOptions; seed: number; budget: number }
  | { kind: 'route'; project: Project; opts: Omit<AutorouteOptions, 'trace' | 'onBetter'> };

export type LayoutReply = { better: AutorouteResult } | { done: unknown } | { error: string };

const reply = (m: LayoutReply): void => (globalThis as unknown as { postMessage(m: LayoutReply): void }).postMessage(m);

globalThis.onmessage = (e: MessageEvent<LayoutJob>) => {
  const job = e.data;
  try {
    const done = job.kind === 'arrange' ? arrangedSheet(job.project, job.sheetId, job.opts) : job.kind === 'place' ? autoplace(job.project, job.opts) : job.kind === 'layout' ? layoutOnce(job.project, job.opts, job.seed, job.budget) : autoroute(job.project, { ...job.opts, onBetter: (better) => reply({ better }) });
    reply({ done });
  } catch (err) {
    reply({ error: err instanceof Error ? err.message : String(err) });
  }
};
