// Routing again and laying out again never leave a board worse than it was. The router and the
// layout are played by stand-ins here, so that what they "find" is exactly what the test says.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Track } from '../core/types';
import type { AutorouteOptions, AutorouteResult } from '../pcb/autoroute';
import type { LayoutResult } from '../pcb/autolayout';

const found = vi.hoisted(() => ({
  route: null as null | ((p: unknown, opts: unknown) => unknown),
  layout: null as null | ((p: unknown, opts: unknown) => unknown),
}));
vi.mock('../pcb/background', async (original) => ({
  ...(await original<typeof import('../pcb/background')>()),
  routeInBackground: async (p: unknown, opts: unknown) => found.route!(p, opts),
  layoutInBackground: async (p: unknown, opts: unknown) => found.layout!(p, opts),
}));

import { doc } from '../core/store';
import { newProject } from '../core/project';
import { analyzeConnectivity, copperItems } from '../core/board';
import { rectOutline } from '../core/geom';
import { executeTool, newToolContext, type ToolContext } from './tools';

let ctx: ToolContext;
async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}

const pad = (label: string) => copperItems(doc.get()).find((it) => it.kind === 'pad' && it.label === label)!;
const open = (): number => analyzeConnectivity(doc.get()).ratsnest.length;
const join = (id: string, net: string, from: string, to: string): Track => ({ id, net, layer: 'F.Cu', width: 0.25, x1: pad(from).x, y1: pad(from).y, x2: pad(to).x, y2: pad(to).y });
const routed = (tracks: Track[], more: Partial<AutorouteResult> = {}): AutorouteResult => ({ tracks, vias: [], routed: tracks.length, failed: [], timedOut: false, ...more });
const laidOut = (tracks: Track[], openLeft: number, unplaced: string[] = []): LayoutResult => ({
  seed: 1, faults: 0, place: { placed: [], unplaced, wireLength: 0 },
  route: routed(tracks, { failed: Array.from({ length: openLeft }, () => ({ net: 'A', from: 'R1.2', to: 'R3.1' })) }),
});

/** Three resistors in a row: A joins R1.2, R2.1 and R3.1, B joins R2.2 and R3.2. One track of A is laid, so two connections are open. */
beforeEach(() => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  doc.update((d) => {
    d.board.outline = rectOutline(0, 0, 40, 30, 0);
    const part = (ref: string, x: number, padNets: Record<string, string>) => d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: 'R_0603', x, y: 10, rot: 0, side: 'top', padNets });
    part('R1', 10, { 1: 'IN', 2: 'A' });
    part('R2', 14, { 1: 'A', 2: 'B' });
    part('R3', 18, { 1: 'A', 2: 'B' });
  });
  doc.update((d) => {
    d.board.tracks.push(join('old', 'A', 'R1.2', 'R2.1'));
  });
  found.route = found.layout = null;
});

describe('routing again', () => {
  it('leaves the board exactly as it was when the new routing is no better', async () => {
    expect(open()).toBe(2);
    const before = doc.get();
    // Worse: nothing found at all, which without the old track leaves three open.
    found.route = () => routed([]);
    const worse = await call<{ kept: string; open_connections: number; the_new_routing_left_open: number; hint: string }>('autoroute', { again: true });
    expect(worse).toMatchObject({ kept: 'the board as it was', open_connections: 2, the_new_routing_left_open: 3 });
    expect(worse.hint).toMatch(/seed/);
    expect(doc.get()).toBe(before);
    // As good, by another way: still not a reason to change anything.
    found.route = () => routed([join('n1', 'A', 'R2.1', 'R3.1')]);
    const same = await call<{ kept: string; the_new_routing_left_open: number }>('autoroute', { again: true });
    expect(same).toMatchObject({ kept: 'the board as it was', the_new_routing_left_open: 2 });
    expect(doc.get()).toBe(before);
  });

  it('takes the new routing when it leaves fewer open, and the old tracks go', async () => {
    found.route = () => routed([join('n1', 'A', 'R1.2', 'R2.1'), join('n2', 'A', 'R2.1', 'R3.1')]);
    const r = await call<Record<string, unknown>>('autoroute', { again: true });
    expect(r).toMatchObject({ kept: 'the new routing', open_connections_before: 2, open_connections: 1, tracks_added: 2, vias_added: 0 });
    // What the router calls routed is ways laid, which can be more than there were connections open: it is not passed on as a count of those.
    expect('routed_connections' in r).toBe(false);
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['n1', 'n2']);
    expect(open()).toBe(1);
  });

  it('starts from the board without the tracks in question: all of them, or those of the nets named', async () => {
    const seen: { tracks: string[]; opts: AutorouteOptions }[] = [];
    found.route = (p, opts) => {
      seen.push({ tracks: (p as Project).board.tracks.map((t) => t.id), opts: opts as AutorouteOptions });
      return routed([]);
    };
    await call('autoroute', { again: true });
    await call('autoroute', { again: true, nets: ['B'] });
    await call('autoroute', { again: true, nets: ['A'], seed: 7 });
    await call('autoroute', { nets: ['A'] });
    expect(seen.map((s) => s.tracks)).toEqual([[], ['old'], [], ['old']]);
    expect(seen.map((s) => s.opts.nets)).toEqual([undefined, ['B'], ['A'], ['A']]);
    expect(seen.map((s) => s.opts.seed)).toEqual([undefined, undefined, 7, undefined]);
    // Work for the job: fifty seconds' worth, and 0.26 s more for every connection to make (three, or two).
    expect(seen.map((s) => s.opts.timeBudgetMs)).toEqual([50_780, 50_520, 50_780, 50_520]);
  });

  it('without again only adds, as before', async () => {
    found.route = () => routed([join('n2', 'A', 'R2.1', 'R3.1')], { failed: [{ net: 'B', from: 'R2.2', to: 'R3.2' }] });
    const r = await call<{ kept?: string; open_connections: number; still_unrouted: string[]; hint: string }>('autoroute');
    expect(r.kept).toBeUndefined();
    expect(r).toMatchObject({ open_connections: 1, still_unrouted: ['B: R2.2 to R3.2'] });
    expect(r.hint).toMatch(/look_at_board/);
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['old', 'n2']);
  });

  it('says so when the clock stopped the router, since such a run need not repeat', async () => {
    found.route = () => routed([join('n2', 'A', 'R2.1', 'R3.1')], { timedOut: true, byClock: true });
    expect((await call<{ stopped_by_the_clock?: string }>('autoroute')).stopped_by_the_clock).toMatch(/another run may come out differently/);
    found.route = () => routed([], { timedOut: true, byClock: true });
    expect((await call<{ stopped_by_the_clock?: string; kept: string }>('autoroute', { again: true })).stopped_by_the_clock).toBeTruthy();
    found.route = () => routed([]);
    expect((await call<{ stopped_by_the_clock?: string }>('autoroute')).stopped_by_the_clock).toBeUndefined();
  });
});

describe('laying out again', () => {
  it('leaves the board as it was when the best arrangement found is worse', async () => {
    const before = doc.get();
    found.layout = () => laidOut([], 3);
    const r = await call<{ kept: string; because: string; next: string }>('auto_layout');
    expect(r.kept).toBe('the board as it was');
    expect(r.because).toBe('The best arrangement found leaves 3 connections open; the board as it stands has 2 open.');
    expect(r.next).toMatch(/even_if_worse/);
    expect(doc.get()).toBe(before);
    // A part that no longer fits is worse than any number of connections.
    found.layout = () => laidOut([join('n1', 'A', 'R1.2', 'R2.1'), join('n2', 'A', 'R2.1', 'R3.1')], 1, ['R3']);
    const off = await call<{ kept: string; because: string }>('auto_layout');
    expect(off.because).toBe('The best arrangement found leaves 1 connection open and 1 part off the board; the board as it stands has 2 open.');
    expect(doc.get()).toBe(before);
  });

  it('takes a layout that is as good or better, and a worse one when told to', async () => {
    found.layout = () => laidOut([join('n1', 'A', 'R2.1', 'R3.1')], 2);
    const same = await call<{ kept?: string; tracks_added: number }>('auto_layout');
    expect(same.kept).toBeUndefined();
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['n1']);
    found.layout = () => laidOut([], 3);
    const forced = await call<{ kept?: string }>('auto_layout', { even_if_worse: true });
    expect(forced.kept).toBeUndefined();
    expect(doc.get().board.tracks).toEqual([]);
  });
});

describe('what the router says about a current', () => {
  const why = 'no room for copper good for the 5 A of A';

  it('is passed on: a connection it would not make too thin, and a ground pad short of vias of its own', async () => {
    found.route = () => routed([join('n1', 'B', 'R2.2', 'R3.2')], { failed: [{ net: 'A', from: 'R2.1', to: 'R3.1', why }, { net: 'IN', from: 'R1.1', to: 'R9.1' }], ungrounded: ['U1.5', 'J1.4'], groundLack: [{ label: 'U1.5', have: 2, count: 4 }, { label: 'J1.4', have: 0, count: 1 }] });
    const r = await call<{ still_unrouted: string[]; left_open_for_current?: string; short_of_ground_vias?: string }>('autoroute');
    expect(r.still_unrouted).toEqual([`A: R2.1 to R3.1 (left open: ${why})`, 'IN: R1.1 to R9.1']);
    expect(r.left_open_for_current).toMatch(/copper that carries it, or not at all/);
    expect(r.left_open_for_current).toMatch(/add_copper_area/);
    // How many each has, of how many: a pad with two of its four vias is not one without any.
    expect(r.short_of_ground_vias).toMatch(/^U1\.5 \(2 of 4\), J1\.4 \(none of 1\): these ground pads of parts that carry a current have fewer vias of their own into the ground pour than what comes back through them takes \(in brackets: how many each has, of how many\): there was no room beside them for more\./);
    // One pad is spoken of as one.
    found.route = () => routed([], { ungrounded: ['U1.5'], groundLack: [{ label: 'U1.5', have: 1, count: 3 }] });
    expect((await call<{ short_of_ground_vias: string }>('autoroute')).short_of_ground_vias).toMatch(/^U1\.5 \(1 of 3\): this ground pad of a part that carries a current has fewer vias of its own into the ground pour than what comes back through it takes \(in brackets: how many it has, of how many\): there was no room beside it for more\./);
  });

  it('says how many of the vias are ground vias for such parts, and what those are', async () => {
    found.route = () => routed([], { vias: [{ id: 'g1', net: 'B', x: 14.8, y: 12, dia: 0.6, drill: 0.3 }], groundVias: 1 });
    const r = await call<{ vias_added: number; ground_vias_added?: number; ground_vias_are?: string }>('autoroute');
    expect(r.vias_added).toBe(1);
    expect(r.ground_vias_added).toBe(1);
    expect(r.ground_vias_are).toMatch(/into the ground pour/);
  });

  it('is not made up where the router said nothing of the kind', async () => {
    found.route = () => routed([], { failed: [{ net: 'A', from: 'R2.1', to: 'R3.1' }] });
    const r = await call<Record<string, unknown>>('autoroute');
    expect(r.still_unrouted).toEqual(['A: R2.1 to R3.1']);
    expect('left_open_for_current' in r).toBe(false);
    expect('short_of_ground_vias' in r).toBe(false);
    expect('ground_vias_added' in r).toBe(false);
  });

  it('comes with a layout as well', async () => {
    found.layout = () => ({ ...laidOut([join('n1', 'A', 'R2.1', 'R3.1')], 0), route: routed([join('n1', 'A', 'R2.1', 'R3.1')], { failed: [{ net: 'A', from: 'R1.2', to: 'R3.1', why }], ungrounded: ['U1.5'] }) });
    const r = await call<{ still_unrouted: string[]; left_open_for_current?: string; short_of_ground_vias?: string }>('auto_layout');
    expect(r.still_unrouted).toEqual([`A: R1.2 to R3.1 (left open: ${why})`]);
    expect(r.left_open_for_current).toBeDefined();
    expect(r.short_of_ground_vias).toMatch(/^U1\.5: /);
  });
});
