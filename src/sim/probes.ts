// The curves on screen: which, in what colour, and what they are called.
import type { Project } from '../core/types';
import { defaultProbes } from './findings';
import type { SimPlan } from './plan';
import type { SimResult } from './run';

/** Six hues that stay apart for colour-blind readers on the dark canvas (checked with the palette validator). */
export const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'];
export const MOST = COLORS.length;

const slots = new Map<string, number>();
/** Colour of each curve. A curve keeps its colour when others come and go. */
export function colorsOf(ids: string[]): Map<string, string> {
  for (const k of [...slots.keys()]) if (!ids.includes(k)) slots.delete(k);
  for (const id of ids) {
    if (slots.has(id)) continue;
    const used = new Set(slots.values());
    slots.set(id, [...COLORS.keys()].find((i) => !used.has(i)) ?? slots.size % MOST);
  }
  return new Map(ids.map((id) => [id, COLORS[slots.get(id)!]]));
}

export const isCurrent = (id: string): boolean => id.startsWith('I:');
export const probeLabel = (id: string): string => (isCurrent(id) ? `${id.slice(2)} current` : id);

/** The values of a probe in a result, or null when the result has none. */
export function seriesOf(r: SimResult, id: string): ArrayLike<number> | null {
  if (r.mode === 'frequency') return isCurrent(id) ? null : r.db[id] ?? null;
  return (isCurrent(id) ? r.amps[id.slice(2)] : r.volts[id]) ?? null;
}

/** Probes to show: the person's, or else those the circuit suggests. Only those the result has. */
export function probesOf(project: Project, plan: SimPlan | null, r: SimResult | null): string[] {
  const own = project.sim?.probes;
  let wanted = own ?? (plan ? defaultProbes(plan) : []);
  // By frequency, the signal that goes in and the supplies say nothing: what matters is what comes out.
  if (!own && plan && r?.mode === 'frequency') {
    const outs = wanted.filter((id) => id !== r.input && !plan.supplies.some((s) => s.net === id));
    wanted = outs.length ? outs : plan.nets.filter((n) => n !== r.input && !plan.supplies.some((s) => s.net === n) && !/^Net-/.test(n)).slice(0, 2);
  }
  return (r ? wanted.filter((id) => seriesOf(r, id)) : wanted).slice(0, MOST);
}

/** The key of a part's current in a result: "R1", or "U1 (output pin 1)" for the first of several. */
export function currentKey(r: SimResult | null, ref: string): string | null {
  if (!r || r.mode !== 'time') return null;
  return ref in r.amps ? ref : Object.keys(r.amps).find((k) => k.startsWith(`${ref} `)) ?? null;
}
