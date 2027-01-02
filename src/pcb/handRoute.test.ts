// A track or via put down by hand, and the copper of other nets it may not come too close to.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { type CopperItem, copperItems } from '../core/board';
import { newProject } from '../core/project';
import { trackPrim, viaPrim } from '../core/shapes';
import type { CopperLayer } from '../core/types';
import { inTheWay, type NewCopper, refusal } from './handRoute';

/** A track of net B along y = 5 on the front, one of net C along y = 8 on the back, a via of net D at (20, 5), and a pad. */
const board = produce(newProject('x'), (d) => {
  d.board.tracks.push({ id: 'b', net: 'B', layer: 'F.Cu', width: 0.25, x1: 0, y1: 5, x2: 10, y2: 5 }, { id: 'c', net: 'C', layer: 'B.Cu', width: 0.25, x1: 0, y1: 8, x2: 10, y2: 8 });
  d.board.vias.push({ id: 'd', net: 'D', x: 20, y: 5, dia: 0.6, drill: 0.3 });
  d.board.components.push({ id: 'r', ref: 'R1', value: '1k', footprintId: 'R_0603', x: 30, y: 5, rot: 0, side: 'top', padNets: { 1: 'E', 2: 'F' } });
});
const items = copperItems(board);
const track = (x1: number, y1: number, x2: number, y2: number, layer: CopperLayer = 'F.Cu', width = 0.25): NewCopper => ({ prim: trackPrim({ x1, y1, x2, y2, width }), layers: [layer] });
const via = (x: number, y: number): NewCopper => ({ prim: viaPrim({ x, y, dia: 0.6 }), layers: 'all' });

describe('copper put down by hand', () => {
  it('is stopped where it would cross a track of another net', () => {
    const hit = inTheWay(items, 'A', [track(5, 0, 5, 10)], 0.2)!;
    expect(hit.item.id).toBe('b');
    expect(hit.gap).toBeLessThan(0);
    expect(refusal('track', hit, 0.2)).toBe('Not placed: the track would touch a track on F.Cu of B. Hold Shift to put it there anyway.');
    // Where the two meet is said, so that whoever looks there sees it.
    expect([hit.x, hit.y]).toEqual([5, 5]);
    // A long track is named where it is nearest, which is not its middle: a via by its far end.
    const end = inTheWay(items, 'A', [via(9.5, 5.5)], 0.2)!;
    expect(end.item.id).toBe('b');
    expect([end.x, end.y]).toEqual([9.5, 5]);
    // Beyond its end, that end.
    const past = inTheWay(items, 'A', [via(10.5, 5)], 0.2)!;
    expect([past.x, past.y]).toEqual([10, 5]);
    // A track that crosses slantwise is named where the two cross, not where an end of one is nearest to the other.
    const across = inTheWay(items, 'A', [track(2, 3, 8, 7)], 0.2)!;
    expect(across.item.id).toBe('b');
    expect(across.x).toBeCloseTo(5, 9);
    expect(across.y).toBeCloseTo(5, 9);
    // One that stops short of it, slanting towards it: where its end comes nearest.
    const towards = inTheWay(items, 'A', [track(2, 3, 4, 4.7)], 0.2)!;
    expect([towards.x, towards.y]).toEqual([4, 5]);
    // One that runs past the end of it, beside it: that end of the track in the way.
    const beside = inTheWay(items, 'A', [track(10.3, 4, 10.3, 6)], 0.2)!;
    expect([beside.x, beside.y]).toEqual([10, 5]);
    // One that slants past the end of it without crossing its line: that end, which lies nearer to the middle of
    // the new piece than to either of its ends.
    const aslant = inTheWay(items, 'A', [track(9.3, 4, 11.3, 6)], 0.2)!;
    expect(aslant.item.id).toBe('b');
    expect([aslant.x, aslant.y]).toEqual([10, 5]);
    // A track that passes over a via slantwise: where its middle line comes nearest the via's middle, which is on the via.
    const slant = inTheWay(items, 'A', [track(19, 4.4, 21, 5.2)], 0.2)!;
    expect(slant.item.id).toBe('d');
    expect(slant.x).toBeCloseTo(19 + 2 * (2.48 / 4.64), 9);
    expect(slant.y).toBeCloseTo(4.4 + 0.8 * (2.48 / 4.64), 9);
    // A via beside a large pad: the pad's rim where it is nearest, not its middle, which is 2.4 mm off.
    const big: CopperItem = { ...items.find((i) => i.id === 'd')!, id: 'p', key: 'p', kind: 'pad', label: 'U1.9', net: 'B', x: 30, y: 5, prim: { pts: [28, 3, 32, 3, 32, 7, 28, 7], r: 0 }, bbox: { x1: 28, y1: 3, x2: 32, y2: 7 } };
    const rim = inTheWay([big], 'A', [via(32.4, 6)], 0.2)!;
    expect(rim.item.id).toBe('p');
    expect([rim.x, rim.y]).toEqual([32, 6]);
    // And a via on that pad: where it stands.
    const on = inTheWay([big], 'A', [via(31, 4)], 0.2)!;
    expect([on.x, on.y]).toEqual([31, 4]);
  });

  it('is stopped where it would pass nearer than the clearance, and says how near', () => {
    // Middle to middle 0.3, each track 0.25 wide: 0.05 between them.
    const hit = inTheWay(items, 'A', [track(0, 5.3, 10, 5.3)], 0.2)!;
    expect(hit.item.id).toBe('b');
    expect(hit.gap).toBeCloseTo(0.05, 6);
    expect(refusal('track', hit, 0.2)).toBe('Not placed: the track would be 0.05 mm from a track on F.Cu of B, and the rule is 0.2 mm. Hold Shift to put it there anyway.');
    // At exactly the clearance, and beyond, there is room; a wider track needs more.
    expect(inTheWay(items, 'A', [track(0, 5.45, 10, 5.45)], 0.2)).toBeNull();
    expect(inTheWay(items, 'A', [track(0, 5.5, 10, 5.5)], 0.2)).toBeNull();
    expect(inTheWay(items, 'A', [track(0, 5.5, 10, 5.5, 'F.Cu', 0.5)], 0.2)!.gap).toBeCloseTo(0.125, 6);
    // A larger clearance stops what a smaller one lets pass.
    expect(inTheWay(items, 'A', [track(0, 5.5, 10, 5.5)], 0.3)!.gap).toBeCloseTo(0.25, 6);
  });

  it('is let through on its own net and on another layer', () => {
    expect(inTheWay(items, 'B', [track(5, 0, 5, 10)], 0.2)).toBeNull();
    expect(inTheWay(items, 'A', [track(5, 0, 5, 6, 'B.Cu')], 0.2)).toBeNull();
    // On the back that same line crosses the track of C.
    expect(inTheWay(items, 'A', [track(5, 0, 5, 10, 'B.Cu')], 0.2)!.item.id).toBe('c');
  });

  it('is stopped at a via on every layer, and at a pad on the side the pad is on', () => {
    expect(inTheWay(items, 'A', [track(19, 5, 21, 5, 'F.Cu')], 0.2)!.item.id).toBe('d');
    expect(inTheWay(items, 'A', [track(19, 5, 21, 5, 'B.Cu')], 0.2)!.item.id).toBe('d');
    const pad = items.find((it) => it.label === 'R1.1')!;
    const onPad = inTheWay(items, 'A', [track(pad.x - 2, pad.y, pad.x, pad.y, 'F.Cu')], 0.2)!;
    expect(onPad.item.label).toBe('R1.1');
    expect(refusal('track', onPad, 0.2)).toBe('Not placed: the track would touch pad R1.1 of E. Hold Shift to put it there anyway.');
    expect(inTheWay(items, 'A', [track(pad.x - 2, pad.y, pad.x, pad.y, 'B.Cu')], 0.2)).toBeNull();
    // To the pad's own net the pad is where the track is meant to go.
    expect(inTheWay(items, 'E', [track(pad.x - 2, pad.y, pad.x, pad.y, 'F.Cu')], 0.2)).toBeNull();
  });

  it('counts for a via too, against the copper of every layer', () => {
    // On the track of B on the front, and near the track of C on the back.
    expect(inTheWay(items, 'A', [via(5, 5)], 0.2)!.item.id).toBe('b');
    const near = inTheWay(items, 'A', [via(5, 8.5)], 0.2)!;
    expect(near.item.id).toBe('c');
    expect(near.gap).toBeCloseTo(0.5 - 0.3 - 0.125, 6);
    expect(refusal('via', near, 0.2)).toBe('Not placed: the via would be 0.07 mm from a track on B.Cu of C, and the rule is 0.2 mm. Hold Shift to put it there anyway.');
    // 0.196 mm where 0.2 is asked for is not written as 0.20.
    expect(refusal('via', { ...near, gap: 0.196 }, 0.2)).toContain('would be 0.19 mm from');
    // Where the track is nearest to the via, which is not its middle at (5, 8)... here it happens to be.
    expect([near.x, near.y]).toEqual([5, 8]);
    expect(inTheWay(items, 'A', [via(5, 6.5)], 0.2)).toBeNull();
    expect(inTheWay(items, 'B', [via(5, 5)], 0.2)).toBeNull();
  });

  it('names what is nearest when several things are in the way', () => {
    // Two pieces: the first only near the track of B, the second across the via of D.
    const hit = inTheWay(items, 'A', [track(0, 5.4, 10, 5.4), track(10, 5.4, 20, 5)], 0.2)!;
    expect(hit.item.id).toBe('d');
    expect(hit.gap).toBeLessThan(0);
  });
});
