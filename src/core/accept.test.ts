// Warnings that were looked into and set aside: which ones, for how long, and never an error.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project, Track, Violation } from './types';
import { acceptWarnings, bringBack, markAccepted, warningKey, warningName } from './accept';
import { copperItems, syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { runDrc } from './drc';
import { rectOutline } from './geom';
import { newProject } from './project';

/**
 * Two supplies of 3 A, each between two connectors on a track of 0.2 mm ("a" for A, "b" for B): a warning
 * each. With `short`, a track of a third net lies across the first: an error.
 */
function board(short = false, ids: [string, string] = ['a', 'b']): Project {
  const placed = produce(newProject(), (d) => {
    const sid = d.sheets[0].id;
    [['J1', 'A', 10, 20], ['J2', 'A', 90, 20], ['J3', 'B', 10, 40], ['J4', 'B', 90, 40]].forEach(([ref, net], i) => {
      const c = addComponent(d, sid, { symbolId: 'Conn_01x02', ref: ref as string, value: net as string, footprintId: 'PinHeader_1x02_P2.54', x: 50 + i * 40, y: 50 });
      connectPinToNet(d, sid, c.id, '1', net as string);
      connectPinToNet(d, sid, c.id, '2', 'GND');
    });
    d.board.rules.netCurrents = { A: 3, B: 3 };
    d.board.outline = rectOutline(0, 0, 100, 60, 0);
    syncBoard(d);
    for (const [ref, , x, y] of [['J1', 'A', 10, 20], ['J2', 'A', 90, 20], ['J3', 'B', 10, 40], ['J4', 'B', 90, 40]] as const) Object.assign(d.board.components.find((c) => c.ref === ref)!, { x, y, rot: 0 });
  });
  const at = (label: string) => copperItems(placed).find((i) => i.label === label)!;
  const line = (id: string, net: string, from: string, to: string): Track => ({ id, net, layer: 'F.Cu', width: 0.2, x1: at(from).x, y1: at(from).y, x2: at(to).x, y2: at(to).y });
  return produce(placed, (d) => {
    d.board.tracks = [line(ids[0], 'A', 'J1.1', 'J2.1'), line(ids[1], 'B', 'J3.1', 'J4.1')];
    if (short) d.board.tracks.push({ id: 'x', net: 'C', layer: 'F.Cu', width: 0.2, x1: 50, y1: 15, x2: 50, y2: 25 });
  });
}
const warnings = (p: Project): Violation[] => runDrc(p).filter((v) => v.severity === 'warning');
const about = (p: Project, id: string): Violation => runDrc(p).find((v) => v.code === 'track-current' && v.ids?.includes(id))!;
const accept = (p: Project, which: Violation[], note: string): Project => produce(p, (d) => acceptWarnings(d.board, runDrc(p), which, note));

describe('accepted warnings', () => {
  it('are known again by what they are about, check after check', () => {
    const p = board();
    expect(warnings(p).map((v) => v.ids)).toEqual([['a'], ['b']]);
    expect(warningKey(about(p, 'a'))).toBe('track-current|a');
    expect(warningKey(about(board(), 'a'))).toBe(warningKey(about(p, 'a')));
    expect(warningKey(about(p, 'a'))).not.toBe(warningKey(about(p, 'b')));
    // The order in which a warning names its things is no matter; where it names none, the place is what it is about.
    expect(warningKey({ severity: 'warning', code: 'k', message: '', ids: ['2', '1', '2'] })).toBe(warningKey({ severity: 'warning', code: 'k', message: 'other words', ids: ['1', '2'] }));
    expect(warningKey({ severity: 'warning', code: 'k', message: '', x: 1.04, y: 2, layer: 'F.Cu' })).toBe('k|@1.0,2.0|F.Cu');
    expect(warningKey({ severity: 'warning', code: 'k', message: '', x: 1.04, y: 2, layer: 'F.Cu' })).not.toBe(warningKey({ severity: 'warning', code: 'k', message: '', x: 1.04, y: 2, layer: 'B.Cu' }));
    // A short name for tools to call it by: the same every time, and another for another warning.
    expect(warningName(about(p, 'a'))).toMatch(/^w[0-9a-z]{7}$/);
    expect(warningName(about(p, 'a'))).toBe(warningName(about(board(), 'a')));
    expect(warningName(about(p, 'a'))).not.toBe(warningName(about(p, 'b')));
  });

  it('are marked by the check with the reason, and the others are not', () => {
    const p = accept(board(), [about(board(), 'a')], 'feeds a test point only');
    expect(about(p, 'a').accepted).toEqual({ note: 'feeds a test point only' });
    expect(about(p, 'b').accepted).toBeUndefined();
    expect(p.board.accepted).toEqual([{ key: 'track-current|a', note: 'feeds a test point only' }]);
    // The warning itself is still there, word for word.
    expect(about(p, 'a').message).toBe(about(board(), 'a').message);
    expect(warnings(p)).toHaveLength(2);
  });

  it('count again when asked, and leave nothing behind', () => {
    const p = accept(board(), warnings(board()), 'both fine');
    expect(warnings(p).every((v) => v.accepted?.note === 'both fine')).toBe(true);
    const one = produce(p, (d) => bringBack(d.board, [about(p, 'a')]));
    expect(about(one, 'a').accepted).toBeUndefined();
    expect(about(one, 'b').accepted).toEqual({ note: 'both fine' });
    const none = produce(one, (d) => bringBack(d.board, [about(one, 'b')]));
    expect(none.board.accepted).toBeUndefined();
    expect(warnings(none).some((v) => v.accepted)).toBe(false);
  });

  it('are never errors', () => {
    const p = board(true);
    const short = runDrc(p).find((v) => v.code === 'short')!;
    expect(short.severity).toBe('error');
    // Asked to accept an error, nothing is taken.
    expect(accept(p, [short], 'I do not mind').board.accepted).toBeUndefined();
    // And an entry that names one, however it got there, marks nothing.
    const forged = produce(p, (d) => { d.board.accepted = [{ key: warningKey(short), note: 'forged' }]; });
    expect(runDrc(forged).find((v) => v.code === 'short')!.accepted).toBeUndefined();
    expect(markAccepted([short], [{ key: warningKey(short), note: 'forged' }])[0].accepted).toBeUndefined();
  });

  it('speak up again when the copper they are about is laid anew', () => {
    const p = accept(board(), [about(board(), 'a')], 'fine');
    // The same track under another id is another track.
    const relaid = produce(p, (d) => { d.board.tracks[0].id = 'a2'; });
    expect(about(relaid, 'a2').accepted).toBeUndefined();
    // What was accepted and answers to nothing any more goes when the next warning is accepted.
    const next = accept(relaid, [about(relaid, 'b')], 'also fine');
    expect(next.board.accepted).toEqual([{ key: 'track-current|b', note: 'also fine' }]);
  });

  it('are accepted once, with the reason given last', () => {
    const once = accept(board(), [about(board(), 'a')], 'first');
    const twice = accept(once, [about(once, 'a'), about(once, 'a')], 'second');
    expect(twice.board.accepted).toEqual([{ key: 'track-current|a', note: 'second' }]);
    // Others accepted before stay as they were.
    const more = accept(twice, [about(twice, 'b')], 'third');
    expect(more.board.accepted).toEqual([{ key: 'track-current|a', note: 'second' }, { key: 'track-current|b', note: 'third' }]);
  });

  it('change nothing for a board that has none', () => {
    const list = runDrc(board());
    expect(markAccepted(list, undefined)).toBe(list);
    expect(markAccepted(list, [])).toBe(list);
  });
});
