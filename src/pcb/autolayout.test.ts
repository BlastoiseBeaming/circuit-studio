import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project } from '../core/types';
import { sampleProject } from '../core/sample';
import { rectOutline } from '../core/geom';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { applyLayout, autolayout, betterLayout, isComplete, layoutOnce, type LayoutResult } from './autolayout';
import { layoutInBackground, placeInBackground, routeInBackground } from './background';

/** The demo board as it is after "Update from schematic": every part beside it, and some old copper left over. */
const parked = (w = 30, h = 24): Project =>
  produce(sampleProject(), (d) => {
    d.board.outline = rectOutline(0, 0, w, h, 1);
    for (const c of d.board.components) c.x += 100;
  });

const result = (unplaced: number, open: number, wire: number, seed = 1): LayoutResult => ({
  seed, faults: 0, place: { placed: [], unplaced: Array(unplaced).fill('R1'), wireLength: wire },
  route: { tracks: [], vias: [], routed: 0, timedOut: false, failed: Array(open).fill({ net: 'A', from: '', to: '' }) },
});

describe('placing and routing together', () => {
  it('finishes a small board from scratch, throwing away the old tracks', () => {
    const p = parked();
    const before = JSON.stringify(p);
    const old = new Set(p.board.tracks.map((t) => t.id));
    expect(old.size).toBeGreaterThan(0);
    const r = autolayout(p);
    expect(isComplete(r)).toBe(true);
    expect(JSON.stringify(p)).toBe(before);
    const after = produce(p, (d) => applyLayout(d, r));
    expect(runDrc(after).map((v) => v.message)).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
    expect(after.board.tracks.some((t) => old.has(t.id))).toBe(false);
  });

  it('moves only what it is told to', () => {
    const p = produce(parked(), (d) => {
      Object.assign(d.board.components.find((c) => c.ref === 'J1')!, { x: 4, y: 12 });
    });
    const after = produce(p, (d) => applyLayout(d, autolayout(p)));
    expect(after.board.components.find((c) => c.ref === 'J1')).toMatchObject({ x: 4, y: 12 });
  });

  it('ranks by parts placed, then connections made, then wiring', () => {
    expect(betterLayout(result(0, 3, 900), result(1, 0, 10))).toBe(true);
    expect(betterLayout(result(0, 1, 900), result(0, 2, 10))).toBe(true);
    expect(betterLayout(result(0, 1, 90), result(0, 1, 100))).toBe(true);
    expect(betterLayout(result(0, 1, 100), result(0, 1, 90))).toBe(false);
    expect(betterLayout(result(0, 0, 50, 2), result(0, 0, 50, 2))).toBe(false);
  });

  it('keeps the best of several when none is perfect', () => {
    // Far too small: whatever the arrangement, something is left over.
    const p = parked(13, 10);
    const each = [1, 2, 3].map((seed) => layoutOnce(p, {}, seed, 2000));
    const best = autolayout(p, { arrangements: 3 });
    expect(isComplete(best)).toBe(false);
    for (const r of each) expect(betterLayout(r, best)).toBe(false);
  });

  it('gives the same answers through the background runner, which works in place without workers', async () => {
    const p = parked();
    const a = await layoutInBackground(p, { seed: 3 });
    expect(a && isComplete(a)).toBe(true);
    expect((await placeInBackground(p, { seed: 3 })).placed).toEqual(a!.place.placed);
    const placed = produce(p, (d) => { applyLayout(d, a!); d.board.tracks = []; d.board.vias = []; });
    expect((await routeInBackground(placed)).failed).toEqual([]);
  });
});
