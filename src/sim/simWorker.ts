// Runs a simulation off the main thread. See session.ts.
import type { SimPlan } from './plan';
import { runPlan, runResponse, type SimResult } from './run';

export type SimJob = { plan: SimPlan; frequency?: { input: string; from: number; to: number } };
export type SimReply = { progress: number } | { done: SimResult } | { error: string };

const post = (m: SimReply, transfer: Transferable[] = []): void => (globalThis as unknown as { postMessage(m: SimReply, t: Transferable[]): void }).postMessage(m, transfer);

/** The arrays of a result, to hand them over instead of copying them. */
export function buffersOf(r: SimResult): ArrayBuffer[] {
  const arrays = r.mode === 'time' ? [r.time, ...Object.values(r.volts), ...Object.values(r.amps)] : [r.hertz, ...Object.values(r.db), ...Object.values(r.phase)];
  return arrays.map((a) => a.buffer as ArrayBuffer);
}

globalThis.onmessage = (e: MessageEvent<SimJob>) => {
  const { plan, frequency } = e.data;
  try {
    const done = frequency ? runResponse(plan, frequency.input, frequency.from, frequency.to) : runPlan(plan, { onProgress: (progress) => post({ progress }) });
    post({ done }, buffersOf(done));
  } catch (err) {
    post({ error: err instanceof Error ? err.message : String(err) });
  }
};
