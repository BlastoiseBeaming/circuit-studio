// What follows from a board is worked out in the background (derive.ts, deriveJob.ts). Here: the work itself, as a
// worker would do it, and what the page is told and when. There are no workers in these tests, so the work runs in
// place, a moment later, which is the same to everything that waits for it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { produce } from 'immer';
import type { Project } from './types';
import { analyzeConnectivity } from './board';
import { copper, follow } from './derive';
import { type DeriveJob, type DeriveReply, Deriver } from './deriveJob';
import { runDrc } from './drc';
import { runErc } from './netlist';
import { sampleProject } from './sample';
import { doc, ui } from './store';
import { zoneFills } from './zones';

/** The demo with ground poured on both sides. */
const poured = (): Project =>
  produce(sampleProject(), (d) => {
    d.board.zones.push({ id: 'front', net: 'GND', layer: 'F.Cu', pts: [-5, -5, 45, -5, 45, 35, -5, 35] }, { id: 'back', net: 'GND', layer: 'B.Cu', pts: [-5, -5, 45, -5, 45, 35, -5, 35] });
  });
/** One more track on the front, on a net of its own. */
const withTrack = (p: Project): Project => produce(p, (d) => void d.board.tracks.push({ id: 'new', net: 'OTHER', layer: 'F.Cu', width: 0.25, x1: 3, y1: 27, x2: 9, y2: 27 }));
const pieces = (p: Project): Pick<DeriveJob, 'board' | 'footprints' | 'rest'> => {
  const { board, footprints, ...rest } = p;
  return { board, footprints, rest };
};
type Copper = Extract<DeriveReply, { want: 'copper' }>;
type Checks = Extract<DeriveReply, { want: 'checks' }>;

describe('the work a board gives', () => {
  it('is the fills of its pours and the connections still open', () => {
    const p = poured();
    const r = new Deriver().answer({ seq: 1, want: 'copper', ...pieces(p) }) as Copper;
    expect(r.seq).toBe(1);
    expect(r.fills.map(([id]) => id).sort()).toEqual(['back', 'front']);
    for (const [id, fill] of r.fills) expect(fill, id).toEqual(zoneFills(p).get(id));
    expect(r.ratsnest).toEqual(analyzeConnectivity(p).ratsnest);
    expect(r.ratsnest.length).toBeGreaterThan(0);
  });

  it('sends a fill again only when it is another, unless asked for all of them', () => {
    const p = poured(), worker = new Deriver();
    worker.answer({ seq: 1, want: 'copper', ...pieces(p) });
    // Asked again about the same board: nothing has changed.
    expect((worker.answer({ seq: 2, want: 'copper' }) as Copper).fills).toEqual([['front', null], ['back', null]]);
    // A copy of the same board, as it comes when it is sent again: still nothing.
    expect((worker.answer({ seq: 3, want: 'copper', board: structuredClone(p.board) }) as Copper).fills.every(([, fill]) => fill === null)).toBe(true);
    // A track on the front: the pour there gives way, the one on the back is as it was.
    const q = withTrack(p);
    const r = worker.answer({ seq: 4, want: 'copper', board: q.board }) as Copper;
    expect(r.fills.find(([id]) => id === 'back')![1]).toBeNull();
    expect(r.fills.find(([id]) => id === 'front')![1]).toEqual(zoneFills(q).get('front'));
    expect(zoneFills(q).get('front')).not.toEqual(zoneFills(p).get('front'));
    // Whoever asks has lost what was sent: everything again.
    const all = worker.answer({ seq: 5, want: 'copper', all: true }) as Copper;
    for (const [id, fill] of all.fills) expect(fill, id).toEqual(zoneFills(q).get(id));
    // A pour that is gone is no longer answered for.
    const less = produce(q, (d) => void d.board.zones.pop());
    expect((worker.answer({ seq: 6, want: 'copper', board: less.board }) as Copper).fills).toEqual([['front', null]]);
  });

  it('is the checks, of the board too when it is on screen', () => {
    const p = withTrack(poured()), worker = new Deriver();
    const both = worker.answer({ seq: 1, want: 'checks', drc: true, ...pieces(p) }) as Checks;
    expect(both.erc).toEqual(runErc(p));
    expect(both.drc).toEqual(runDrc(p));
    expect(both.drc!.length).toBeGreaterThan(0);
    const one = worker.answer({ seq: 2, want: 'checks' }) as Checks;
    expect(one.erc).toEqual(runErc(p));
    expect(one.drc).toBeNull();
    // The schematic changed and the board did not: only what changed is sent, and the checks see it.
    const renamed = produce(p, (d) => void (d.sheets[0].components[0].ref = 'ZZ99'));
    expect(renamed.board).toBe(p.board);
    const { rest } = pieces(renamed);
    expect((worker.answer({ seq: 3, want: 'checks', drc: true, rest }) as Checks).drc).toEqual(runDrc(renamed));
    expect(runDrc(renamed)).not.toEqual(runDrc(p));
  });

  it('says so when it is asked before it has the project, or when the work fails', () => {
    expect(new Deriver().answer({ seq: 7, want: 'copper' })).toEqual({ seq: 7, error: 'asked for work before the whole project was sent' });
    const broken = { ...pieces(poured()), board: { ...poured().board, components: null } } as unknown as Pick<DeriveJob, 'board' | 'footprints' | 'rest'>;
    const r = new Deriver().answer({ seq: 8, want: 'copper', ...broken });
    expect('error' in r && r.seq === 8).toBe(true);
  });
});

describe('what the page is told about its board', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const open = (p: Project): void => {
    doc.load(p);
    ui.patch({ erc: [], drc: [] });
  };

  it('nothing at first, then the fills and open connections, and the checks once nothing has changed for a moment', () => {
    const p = poured();
    open(p);
    follow(p, 'pcb');
    expect(copper.get()).toEqual({ board: null, fills: new Map(), ratsnest: [] });
    vi.advanceTimersByTime(1);
    expect(copper.get().board).toBe(p.board);
    expect(copper.get().ratsnest).toEqual(analyzeConnectivity(p).ratsnest);
    // The fills are known for this board wherever they are asked for: nothing is worked out twice.
    expect(zoneFills(p)).toBe(copper.get().fills);
    expect([...copper.get().fills.keys()].sort()).toEqual(['back', 'front']);
    expect(copper.get().fills.get('back')!.length).toBe(1);
    // The checks wait.
    expect(ui.get().drc).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(ui.get().drc).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(ui.get().drc).toEqual(runDrc(p));
    expect(ui.get().erc).toEqual(runErc(p));
    expect(ui.get().drc.length).toBeGreaterThan(0);
  });

  it('keeps showing the copper of a moment ago while the board changes, and ends with that of the newest board', () => {
    const p = poured();
    open(p);
    follow(p, 'pcb');
    vi.advanceTimersByTime(1);
    const back = copper.get().fills.get('back'), front = copper.get().fills.get('front');
    // Two changes one after the other, before the first is answered.
    const q = withTrack(p);
    const r = produce(q, (d) => void d.board.tracks.push({ id: 'more', net: 'OTHER', layer: 'F.Cu', width: 0.25, x1: 3, y1: 28.5, x2: 9, y2: 28.5 }));
    const shown: unknown[] = [];
    const stop = copper.subscribe(() => shown.push(copper.get().board));
    follow(q, 'pcb');
    follow(r, 'pcb');
    expect(copper.get().board).toBe(p.board);
    vi.advanceTimersByTime(5);
    stop();
    // The one that was being worked on comes first, the newest right after it; one job at a time.
    expect(shown).toEqual([q.board, r.board]);
    expect(shown[0]).toBe(q.board);
    expect(copper.get().board).toBe(r.board);
    expect(copper.get().fills.get('front')).toEqual(zoneFills(r).get('front'));
    expect(copper.get().fills.get('front')).not.toBe(front);
    // A fill that did not change is the very one that was shown: nothing has to be drawn again for it.
    expect(copper.get().fills.get('back')).toBe(back);
    // The checks are of the newest state, and came only after the pause since the last change.
    expect(ui.get().drc).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(ui.get().drc).toEqual(runDrc(r));
  });

  it('forgets what it knew when another project is opened', () => {
    const p = poured();
    open(p);
    follow(p, 'pcb');
    vi.advanceTimersByTime(1);
    expect(copper.get().board).toBe(p.board);
    // Another project with pours of the same names.
    const other = produce(poured(), (d) => void (d.board.zones[0].pts = [0, 0, 20, 0, 20, 15, 0, 15]));
    open(other);
    follow(other, 'pcb');
    expect(copper.get()).toEqual({ board: null, fills: new Map(), ratsnest: [] });
    vi.advanceTimersByTime(1);
    expect(copper.get().board).toBe(other.board);
    // Every fill of it, also the one that is the same as in the project before (which the worker has sent already
    // and would leave out): held against fills worked out for a copy, not against what the page was handed.
    const right = zoneFills(structuredClone(other));
    expect(right.get('back')!.length).toBe(1);
    expect(copper.get().fills.get('front')).toEqual(right.get('front'));
    expect(copper.get().fills.get('back')).toEqual(right.get('back'));
  });

  it('drops an answer that comes for a project that has been left', () => {
    const p = poured();
    open(p);
    follow(p, 'pcb');
    // Left before the answer came.
    const other = sampleProject();
    open(other);
    const shown: unknown[] = [];
    const stop = copper.subscribe(() => shown.push(copper.get().board));
    follow(other, 'pcb');
    vi.advanceTimersByTime(5);
    stop();
    // The board that was left is never shown: its answer came, and was dropped.
    expect(shown).toHaveLength(1);
    expect(shown[0]).toBe(other.board);
    expect(copper.get().board).toBe(other.board);
    expect(copper.get().fills.size).toBe(0);
    vi.advanceTimersByTime(400);
    expect(ui.get().drc).toEqual(runDrc(other));
  });

  it('works out no copper and no board check while only the schematic is on screen', () => {
    const p = poured();
    open(p);
    const stale = [{ code: 'kept', severity: 'warning' as const, message: 'what the board check said last' }];
    ui.patch({ drc: stale });
    follow(p, 'schematic');
    vi.advanceTimersByTime(500);
    expect(copper.get().board).toBeNull();
    expect(ui.get().erc).toEqual(runErc(p));
    expect(ui.get().drc).toBe(stale);
    // On the 3D view the board is checked, but nobody looks at fills that may be a moment old.
    follow(p, '3d');
    vi.advanceTimersByTime(500);
    expect(ui.get().drc).toEqual(runDrc(p));
    expect(copper.get().board).toBeNull();
  });
});
