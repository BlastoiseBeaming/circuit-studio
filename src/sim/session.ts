// The simulation that is on screen: what was planned, whether it is running, what
// came out. It runs again by itself whenever the circuit or its settings change.
import { Store } from '../core/store';
import type { Project, SimSettings } from '../core/types';
import { type Finding, findingsOf } from './findings';
import { planSimulation, type SimPlan } from './plan';
import { runPlan, runResponse, type SimResult } from './run';
import type { SimJob, SimReply } from './simWorker';

export interface SimSession {
  plan: SimPlan | null;
  /** The result on screen, and the plan it belongs to. */
  result: SimResult | null;
  resultPlan: SimPlan | null;
  findings: Finding[];
  running: boolean;
  /** How far it is, 0 to 1. */
  progress: number;
  error: string | null;
  /** Why there is nothing to simulate, when that is so. */
  cannot: string | null;
  /** The person stopped it: do not start again until something changes. */
  stopped: boolean;
  /** Moment the pointer is at in the curves, s or Hz; null for none. */
  hover: number | null;
  /** Moment that was clicked, to keep its values on the schematic. */
  pinned: number | null;
  /** Part of the time or frequency axis in view; null for all of it. */
  range: [number, number] | null;
}

export const sim = new Store<SimSession>({ plan: null, result: null, resultPlan: null, findings: [], running: false, progress: 0, error: null, cannot: null, stopped: false, hover: null, pinned: null, range: null });

/** Frequency range and input of a response, with what is used when nothing was chosen. */
export function sweepOf(plan: SimPlan, set: SimSettings | undefined): { input: string; from: number; to: number } | null {
  const input = set?.input && plan.nets.includes(set.input) ? set.input : plan.signals.find((s) => s.wave)?.net ?? plan.supplies.find((s) => !s.off)?.net;
  return input ? { input, from: set?.from ?? 10, to: set?.to ?? 1e6 } : null;
}

/** Run a job to the end, in a worker where there are workers. */
export function simulate(job: SimJob, signal?: AbortSignal, onProgress?: (p: number) => void): Promise<SimResult | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(job.frequency ? runResponse(job.plan, job.frequency.input, job.frequency.from, job.frequency.to) : runPlan(job.plan));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./simWorker.ts', import.meta.url), { type: 'module' });
    const finish = (settle: () => void): void => {
      worker.terminate();
      signal?.removeEventListener('abort', stop);
      settle();
    };
    const stop = (): void => finish(() => resolve(null));
    worker.onmessage = (e: MessageEvent<SimReply>) => {
      const m = e.data;
      if ('progress' in m) onProgress?.(m.progress);
      else if ('done' in m) finish(() => resolve(m.done));
      else finish(() => reject(new Error(m.error)));
    };
    worker.onerror = (e) => finish(() => reject(new Error(e.message || 'the simulation could not be started')));
    if (signal?.aborted) stop();
    else {
      signal?.addEventListener('abort', stop);
      worker.postMessage(job);
    }
  });
}

let current: AbortController | null = null;
let lastKey = '';

/** What decides the outcome of a simulation: when this is the same, there is nothing to run again. */
const keyOf = (plan: SimPlan, set: SimSettings | undefined): string => JSON.stringify([plan, set?.mode === 'frequency' ? sweepOf(plan, set) : null]);

export function stopSimulation(): void {
  current?.abort();
  current = null;
  if (sim.get().running) sim.patch({ running: false, stopped: true });
}

/** Bring the session up to date with the project. Starts a run when something that matters has changed, or when `force` says so. */
export function refreshSimulation(project: Project, force = false): void {
  let plan: SimPlan;
  try {
    plan = planSimulation(project);
  } catch (err) {
    sim.patch({ plan: null, error: err instanceof Error ? err.message : String(err), running: false });
    return;
  }
  const key = keyOf(plan, project.sim);
  if (key === lastKey && !force) {
    if (sim.get().plan === null) sim.patch({ plan });
    return;
  }
  lastKey = key;
  current?.abort();
  const frequency = project.sim?.mode === 'frequency' ? sweepOf(plan, project.sim) ?? undefined : undefined;
  // Not a failure: there is simply nothing to run.
  const cannot = plan.problem ?? (frequency && plan.switching.length ? `${plan.switching.join(', ')} switch${plan.switching.length > 1 ? '' : 'es'} on and off by ${plan.switching.length > 1 ? 'themselves' : 'itself'}, so this circuit has no frequency response. Look at it over time.` : null);
  if (cannot) {
    sim.patch({ plan, result: null, resultPlan: null, findings: [], running: false, error: null, cannot, stopped: false, range: null, pinned: null });
    return;
  }
  const mine = (current = new AbortController());
  sim.patch({ plan, running: true, progress: 0, error: null, cannot: null, stopped: false });
  simulate({ plan, frequency }, mine.signal, (progress) => mine === current && sim.patch({ progress }))
    .then((result) => {
      if (mine !== current || !result) return;
      const before = sim.get().result;
      // Another kind of result, or another length of time: what was in view no longer means anything.
      const same = before && before.mode === result.mode && (result.mode === 'frequency' || sim.get().resultPlan?.duration === plan.duration);
      sim.patch({ result, resultPlan: plan, findings: result.mode === 'time' ? findingsOf(plan, result) : [], running: false, ...(same ? {} : { range: null, pinned: null, hover: null }) });
    })
    .catch((err: unknown) => {
      if (mine !== current) return;
      sim.patch({ running: false, result: null, resultPlan: null, findings: [], error: err instanceof Error ? err.message : String(err) });
    });
}

/** The page is closed: stop working, and start afresh when it is opened again. */
export function leaveSimulation(): void {
  current?.abort();
  current = null;
  if (sim.get().running) {
    lastKey = '';
    sim.patch({ running: false });
  }
}

/** Forget everything: another project is open. */
export function resetSimulation(): void {
  current?.abort();
  current = null;
  lastKey = '';
  sim.set({ plan: null, result: null, resultPlan: null, findings: [], running: false, progress: 0, error: null, cannot: null, stopped: false, hover: null, pinned: null, range: null });
}

/** Change the settings of the simulation: one undo step. Empty groups are removed again, so that a project nobody simulated stays as it was. */
export function editSim(doc: { update(recipe: (d: Project) => void): void }, recipe: (s: SimSettings) => void): void {
  doc.update((d) => {
    const s = (d.sim ??= {});
    recipe(s);
    for (const k of ['supplies', 'loads', 'signals', 'buttons'] as const) if (s[k] && !Object.keys(s[k]).length) delete s[k];
    if (s.probes && !s.probes.length) delete s.probes;
    if (!Object.keys(s).length) delete d.sim;
  });
}
