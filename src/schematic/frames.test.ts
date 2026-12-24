// Frames: a box round a section of a sheet that says what the section is. A frame
// that belongs to parts is wherever its parts are; arranging a sheet draws every
// framed section together and apart from the rest; the assistant frames what it
// places.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { produce } from 'immer';
import { doc } from '../core/store';
import { newProject, normalizeProject, serializeProject, sheetIsEmpty } from '../core/project';
import { addComponent, connectPinToNet, findByRef } from '../core/build';
import { buildNetlist, componentPins } from '../core/netlist';
import { pointOnSeg } from '../core/geom';
import type { Project, SchFrame, Sheet } from '../core/types';
import { findSymbol } from '../library';
import { arrangeLoose } from '../ai/draw';
import { describeCall, executeTool, newToolContext, type ToolContext } from '../ai/tools';
import { BLOCKS } from '../ai/blocks';
import { projectPages } from '../print/pages';
import { arrangeSheet } from './arrange';
import { componentBBox, labelBBox } from './schgeom';
import {
  addFrameAt, addFrameRound, FRAME_PAD, frameAt, frameBox, frameContents, frameLook, frameMargins, frameOfPart, frameRefs, freeTitle, NEAR, NOTE_LINES,
  partsInBox, pruneFrames, putInFrame, sheetExtent, takeOut, TITLE_SIZE, wrap,
} from './frames';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    return new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 });
  });
});
afterAll(() => vi.unstubAllGlobals());

type Box = { x1: number; y1: number; x2: number; y2: number };
const holds = (o: Box, i: Box, by = 0): boolean => i.x1 >= o.x1 + by - 1e-6 && i.y1 >= o.y1 + by - 1e-6 && i.x2 <= o.x2 - by + 1e-6 && i.y2 <= o.y2 - by + 1e-6;
const meet = (a: Box, b: Box): boolean => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 0.01 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 0.01;
const frameOf = (s: Sheet, title: string): SchFrame => {
  const f = s.frames.find((x) => x.title === title);
  if (!f) throw new Error(`no frame "${title}" among ${s.frames.map((x) => x.title).join(', ')}`);
  return f;
};

/** Three resistors in a row 20 mm apart, a capacitor far away; the first two in a frame. */
function bench(): { p: Project; ids: Record<string, string> } {
  const ids: Record<string, string> = {};
  const p = produce(newProject('bench'), (d) => {
    const sid = d.sheets[0].id;
    ids.r1 = addComponent(d, sid, { symbolId: 'R', x: 50.8, y: 50.8, value: '1k' }).id;
    ids.r2 = addComponent(d, sid, { symbolId: 'R', x: 71.12, y: 50.8, value: '2k' }).id;
    ids.r3 = addComponent(d, sid, { symbolId: 'R', x: 91.44, y: 50.8, value: '3k' }).id;
    ids.c1 = addComponent(d, sid, { symbolId: 'C', x: 203.2, y: 152.4, value: '100n' }).id;
    ids.frame = addFrameRound(d, d.sheets[0], [ids.r1, ids.r2], 'Divider', 'Halves the voltage.')!.id;
  });
  return { p, ids };
}
const bodyOf = (p: Project, id: string): Box => componentBBox(p, p.sheets[0].components.find((c) => c.id === id)!);

describe('a frame round parts', () => {
  it('is drawn round its parts with room to spare, and round nothing else', () => {
    const { p, ids } = bench();
    const f = frameOf(p.sheets[0], 'Divider');
    const box = frameBox(p, p.sheets[0], f);
    expect(holds(box, bodyOf(p, ids.r1), FRAME_PAD)).toBe(true);
    expect(holds(box, bodyOf(p, ids.r2), FRAME_PAD)).toBe(true);
    expect(meet(box, bodyOf(p, ids.r3))).toBe(false);
    expect(meet(box, bodyOf(p, ids.c1))).toBe(false);
    // Tight: no more than the room on each side beyond what it holds, texts of the parts included.
    expect(box.x2 - box.x1).toBeLessThan(20.32 + 12 + 2 * FRAME_PAD);
    expect(f.parts).toEqual([ids.r1, ids.r2]);
    expect(frameRefs(p.sheets[0], f)).toEqual(['R1', 'R2']);
  });

  it('is where its parts are: it follows when they move, without being told', () => {
    const { p, ids } = bench();
    const before = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'Divider'));
    const moved = produce(p, (d) => {
      for (const c of d.sheets[0].components) if (c.id === ids.r1 || c.id === ids.r2) Object.assign(c, { x: c.x + 101.6, y: c.y + 25.4 });
    });
    const after = frameBox(moved, moved.sheets[0], frameOf(moved.sheets[0], 'Divider'));
    expect(after.x1).toBeCloseTo(before.x1 + 101.6, 6);
    expect(after.y2).toBeCloseTo(before.y2 + 25.4, 6);
    // One part alone moves: the frame stretches to keep both.
    const stretched = produce(p, (d) => {
      d.sheets[0].components.find((c) => c.id === ids.r2)!.y += 50.8;
    });
    const wide = frameBox(stretched, stretched.sheets[0], frameOf(stretched.sheets[0], 'Divider'));
    expect(wide.y1).toBeCloseTo(before.y1, 6);
    expect(wide.y2).toBeCloseTo(before.y2 + 50.8, 6);
  });

  it('takes in what wires join to its parts (supply symbols, name tags, the wires) and a note close by, and nothing of other parts', () => {
    const { p, ids } = bench();
    const q = produce(p, (d) => {
      const sid = d.sheets[0].id;
      connectPinToNet(d, sid, ids.r1, '1', '+5V');
      connectPinToNet(d, sid, ids.r2, '2', 'A_LONG_SIGNAL_NAME');
      connectPinToNet(d, sid, ids.c1, '1', 'GND');
      d.sheets[0].texts.push({ id: 'near', x: 55, y: 59, text: 'see note', size: 1.5 }, { id: 'far', x: 150, y: 150, text: 'elsewhere', size: 1.5 });
    });
    const s = q.sheets[0], box = frameBox(q, s, frameOf(s, 'Divider'));
    const supply = s.components.find((c) => findSymbol(q, c.symbolId)?.power && c.value === '+5V')!;
    const ground = s.components.find((c) => findSymbol(q, c.symbolId)?.power && c.value === 'GND')!;
    expect(holds(box, componentBBox(q, supply), FRAME_PAD)).toBe(true);
    expect(holds(box, labelBBox(s.labels.find((l) => l.name === 'A_LONG_SIGNAL_NAME')!), FRAME_PAD)).toBe(true);
    expect(s.wires.length).toBeGreaterThan(0);
    for (const w of s.wires) {
      const near = Math.hypot(w.x1 - 60, w.y1 - 50) < 40;
      expect(holds(box, { x1: Math.min(w.x1, w.x2), y1: Math.min(w.y1, w.y2), x2: Math.max(w.x1, w.x2), y2: Math.max(w.y1, w.y2) }), `wire at ${w.x1},${w.y1}`).toBe(near);
    }
    expect(box.y2).toBeGreaterThan(59 + 0.6 + FRAME_PAD - 0.01);
    expect(meet(box, componentBBox(q, ground))).toBe(false);
    expect(box.x2).toBeLessThan(140);
    // The frame is bigger than without them: they are what made it grow.
    const bare = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'Divider'));
    expect((box.x2 - box.x1) * (box.y2 - box.y1)).toBeGreaterThan((bare.x2 - bare.x1) * (bare.y2 - bare.y1) + 20);
  });

  it('goes by what is joined, not by what is near: a supply symbol at the end of a long wire is inside, a name tag on nothing is not', () => {
    const { p, ids } = bench();
    const pinOf = (q: Project, id: string, n: string) => componentPins(q, q.sheets[0].components.find((c) => c.id === id)!).find((k) => k.pin.number === n)!;
    const q = produce(p, (d) => {
      const s = d.sheets[0], a = pinOf(d, ids.r1, '1');
      // From R1's pin 40 mm up, round a corner, to a supply symbol; the corner is a T on a third wire.
      s.wires.push({ id: 'up', x1: a.x, y1: a.y, x2: a.x, y2: a.y - 40.64 }, { id: 'across', x1: a.x - 10.16, y1: a.y - 40.64, x2: a.x + 10.16, y2: a.y - 40.64 });
      addComponent(d, s.id, { symbolId: 'PWR:+5V', x: a.x + 10.16, y: a.y - 40.64, value: '+5V' });
      // A name tag that touches nothing, right beside R2.
      s.labels.push({ id: 'loose', x: 71.12 + 5, y: 50.8, name: 'NOBODY', rot: 0 });
    });
    const s = q.sheets[0], box = frameBox(q, s, frameOf(s, 'Divider')), bare = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'Divider'));
    const supply = s.components.find((c) => findSymbol(q, c.symbolId)?.power)!;
    expect(holds(box, componentBBox(q, supply), FRAME_PAD)).toBe(true);
    expect(box.y1).toBeLessThan(bare.y1 - 30);
    expect(box.x2).toBeCloseTo(bare.x2, 6);
    // The wire itself is inside too, where it reaches further than anything that hangs on it: its free left end.
    const end = pinOf(q, ids.r1, '1').x - 10.16;
    expect(end).toBeLessThan(bare.x1 - 3);
    expect(box.x1).toBeCloseTo(end - FRAME_PAD, 6);
    // And all of it is the frame's own: what is dragged along with it.
    const own = frameContents(q, s).get(frameOf(s, 'Divider').id)!.ids;
    expect(own).toEqual(expect.arrayContaining([ids.r1, ids.r2, 'up', 'across', supply.id]));
    expect(own).not.toContain('loose');
    expect(own).not.toContain(ids.r3);
  });

  it('leaves alone a wire that leads on to a part outside the frame, and what hangs on it', () => {
    const { p, ids } = bench();
    const pinOf = (q: Project, id: string, n: string) => componentPins(q, q.sheets[0].components.find((c) => c.id === id)!).find((k) => k.pin.number === n)!;
    const bare = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'Divider'));
    const q = produce(p, (d) => {
      const s = d.sheets[0], a = pinOf(d, ids.r2, '2'), b = pinOf(d, ids.r3, '1');
      // R2 (in the frame) to R3 (not in it), with a name tag in the middle of the wire.
      s.wires.push({ id: 'out', x1: a.x, y1: a.y, x2: a.x, y2: a.y + 20.32 }, { id: 'over', x1: a.x, y1: a.y + 20.32, x2: b.x, y2: a.y + 20.32 }, { id: 'in', x1: b.x, y1: a.y + 20.32, x2: b.x, y2: b.y });
      s.labels.push({ id: 'mid', x: (a.x + b.x) / 2, y: a.y + 20.32, name: 'BETWEEN', rot: 0 });
    });
    expect(frameBox(q, q.sheets[0], frameOf(q.sheets[0], 'Divider'))).toEqual(bare);
    // The same when the part outside comes first on the sheet: R1 out of the frame, wired to R2 in it.
    const first = produce(p, (d) => {
      const s = d.sheets[0], a = pinOf(d, ids.r1, '2'), b = pinOf(d, ids.r2, '2');
      takeOut(s, [ids.r1]);
      s.wires.push({ id: 'low', x1: a.x, y1: a.y, x2: a.x, y2: a.y + 20.32 }, { id: 'lower', x1: a.x, y1: a.y + 20.32, x2: b.x, y2: a.y + 20.32 }, { id: 'up', x1: b.x, y1: a.y + 20.32, x2: b.x, y2: b.y });
    });
    const alone = produce(p, (d) => takeOut(d.sheets[0], [ids.r1]));
    expect(frameBox(first, first.sheets[0], first.sheets[0].frames[0])).toEqual(frameBox(alone, alone.sheets[0], alone.sheets[0].frames[0]));
    // With R3 in the frame as well, all of it is the frame's.
    const all = produce(q, (d) => { putInFrame(d, d.sheets[0], d.sheets[0].frames[0].id, [ids.r3]); });
    const box = frameBox(all, all.sheets[0], frameOf(all.sheets[0], 'Divider'));
    expect(box.y2).toBeGreaterThan(bare.y2 + 10);
    expect(holds(box, labelBBox(all.sheets[0].labels[0]), FRAME_PAD)).toBe(true);
  });

  it('gives a note within reach of two frames to the nearer one, not to the first', () => {
    // Two resistors 11.43 mm apart, each in its own frame; a small note between them, 1 mm from the second.
    const ids: string[] = [];
    const p = produce(newProject('two'), (d) => {
      const sid = d.sheets[0].id;
      for (const x of [50.8, 62.23]) ids.push(addComponent(d, sid, { symbolId: 'R', x, y: 50.8, value: '1k' }).id);
      addFrameRound(d, d.sheets[0], [ids[0]], 'First');
      addFrameRound(d, d.sheets[0], [ids[1]], 'Second');
    });
    const a0 = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'First')), b0 = frameBox(p, p.sheets[0], frameOf(p.sheets[0], 'Second'));
    const between = b0.x1 + FRAME_PAD - (a0.x2 - FRAME_PAD);
    expect(between).toBeGreaterThan(2.2);
    expect(between).toBeLessThan(NEAR + 1.6);
    const q = produce(p, (d) => { d.sheets[0].texts.push({ id: 'n', x: b0.x1 + FRAME_PAD - 1 - 0.6, y: 50.8, text: 'x', size: 1 }); });
    expect(frameBox(q, q.sheets[0], frameOf(q.sheets[0], 'First'))).toEqual(a0);
    expect(frameBox(q, q.sheets[0], frameOf(q.sheets[0], 'Second')).x1).toBeLessThan(b0.x1 - 1);
  });

  it('is right in the middle of an edit as well: nothing is remembered about a sheet that is still changing', () => {
    const { p, ids } = bench();
    produce(p, (d) => {
      const s = d.sheets[0], f = s.frames[0];
      const before = frameBox(d, s, f);
      s.components.find((c) => c.id === ids.r2)!.x += 50.8;
      const after = frameBox(d, s, f);
      expect(after.x2).toBeCloseTo(before.x2 + 50.8, 6);
      addFrameRound(d, s, [ids.r3], 'Load');
      expect(frameBox(d, s, s.frames[1]).x1).toBeGreaterThan(80);
    });
  });

  it('gives a note that stands between two frames to the nearer one, and one out of reach to neither', () => {
    const { p, ids } = bench();
    const q = produce(p, (d) => { addFrameRound(d, d.sheets[0], [ids.r3], 'Load'); });
    const a0 = frameBox(q, q.sheets[0], frameOf(q.sheets[0], 'Divider')), b0 = frameBox(q, q.sheets[0], frameOf(q.sheets[0], 'Load'));
    // Under R3, 3 mm below the Load frame's parts and further from R2.
    const note = produce(q, (d) => { d.sheets[0].texts.push({ id: 'n', x: 90, y: b0.y2 - FRAME_PAD + 3 + 1.5, text: 'hot', size: 1.5 }); });
    const a = frameBox(note, note.sheets[0], frameOf(note.sheets[0], 'Divider')), b = frameBox(note, note.sheets[0], frameOf(note.sheets[0], 'Load'));
    expect(a).toEqual(a0);
    expect(b.y2).toBeGreaterThan(b0.y2 + 2);
    const off = produce(q, (d) => { d.sheets[0].texts.push({ id: 'n', x: 90, y: b0.y2 - FRAME_PAD + NEAR + 1.5 + 0.5, text: 'hot', size: 1.5 }); });
    expect(frameBox(off, off.sheets[0], frameOf(off.sheets[0], 'Load'))).toEqual(b0);
    expect(frameBox(off, off.sheets[0], frameOf(off.sheets[0], 'Divider'))).toEqual(a0);
  });

  it('leaves room for its title above and for what it does below, cut to a few lines', () => {
    const { p } = bench();
    const long = produce(p, (d) => {
      d.sheets[0].frames[0].note = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    });
    const s = long.sheets[0], look = frameLook(long, s, s.frames[0]);
    expect(look.note.lines.length).toBe(NOTE_LINES);
    expect(look.note.lines[NOTE_LINES - 1].endsWith('…')).toBe(true);
    expect(look.title.y).toBeLessThan(look.box.y1);
    expect(look.note.y).toBeGreaterThan(look.box.y2);
    expect(look.outer.y1).toBeCloseTo(look.box.y1 - TITLE_SIZE - 1, 6);
    expect(look.outer.y2).toBeGreaterThan(look.box.y2 + NOTE_LINES * 1.5);
    // The arranger keeps exactly that much room.
    const room = frameMargins(s.frames[0]);
    expect(look.box.y1 - look.outer.y1).toBeLessThanOrEqual(room.top - FRAME_PAD + 1e-6);
    expect(look.outer.y2 - look.box.y2).toBeLessThanOrEqual(room.bottom - FRAME_PAD + 1e-6);
    // Without a title or a description it takes none of that room.
    const plain = produce(p, (d) => {
      d.sheets[0].frames[0].title = '';
      delete d.sheets[0].frames[0].note;
    });
    const bare = frameLook(plain, plain.sheets[0], plain.sheets[0].frames[0]);
    expect(bare.outer.y1).toBe(bare.box.y1);
    expect(bare.outer.y2).toBe(bare.box.y2);
    // What has to fit in the window is the sheet with its frames.
    const all = sheetExtent(long, s);
    expect(holds(all, look.outer)).toBe(true);
  });

  it('breaks a description at spaces into lines of the width asked for', () => {
    expect(wrap('one two three four five', 9, 5)).toEqual(['one two', 'three', 'four five']);
    expect(wrap('one two three four five', 9, 2)).toEqual(['one two', 'three…']);
    expect(wrap('first line\nsecond', 40, 3)).toEqual(['first line', 'second']);
    expect(wrap('', 10, 3)).toEqual([]);
    for (const line of wrap('a rather long sentence that has to be broken more than once to fit', 14, 9)) expect(line.length).toBeLessThanOrEqual(14);
  });

  it('is picked by its line or its title, never by its inside', () => {
    const { p } = bench();
    const s = p.sheets[0], f = s.frames[0], { box, title } = frameLook(p, s, f);
    expect(frameAt(p, s, box.x1, (box.y1 + box.y2) / 2, 0.5)?.id).toBe(f.id);
    expect(frameAt(p, s, (box.x1 + box.x2) / 2, box.y2 + 0.3, 0.5)?.id).toBe(f.id);
    expect(frameAt(p, s, title.x + 2, title.y - 0.8, 0.5)?.id).toBe(f.id);
    expect(frameAt(p, s, (box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2, 0.5)).toBeNull();
    expect(frameAt(p, s, box.x2 + 3, box.y2 + 3, 0.5)).toBeNull();
    // Without a title there is nothing above the box to pick it by.
    const plain = produce(p, (d) => { d.sheets[0].frames[0].title = ''; });
    expect(frameAt(plain, plain.sheets[0], title.x + 2, title.y - 0.8, 0.5)).toBeNull();
    expect(frameAt(plain, plain.sheets[0], title.x, title.y - 0.8, 0.5)).toBeNull();
    expect(frameAt(p, s, title.x, title.y - 0.8, 0.5)?.id).toBe(f.id);
  });

  it('counts as its parts what lies wholly in a box, and never a supply symbol', () => {
    const { p, ids } = bench();
    const q = produce(p, (d) => { connectPinToNet(d, d.sheets[0].id, ids.r1, '1', '+5V'); });
    const s = q.sheets[0];
    expect(partsInBox(q, s, { x1: 40, y1: 30, x2: 80, y2: 70 }).sort()).toEqual([ids.r1, ids.r2].sort());
    // Half of R2 is outside: not in.
    expect(partsInBox(q, s, { x1: 40, y1: 30, x2: 71.12, y2: 70 })).toEqual([ids.r1]);
    expect(partsInBox(q, s, { x1: 0, y1: 0, x2: 10, y2: 10 })).toEqual([]);
    // A frame is never made of supply symbols.
    const power = s.components.find((c) => findSymbol(q, c.symbolId)?.power)!;
    const made = produce(q, (d) => {
      expect(addFrameRound(d, d.sheets[0], [power.id], 'Supply')).toBeNull();
      expect(addFrameRound(d, d.sheets[0], [power.id, ids.r3], 'Load')!.parts).toEqual([ids.r3]);
    });
    expect(made.sheets[0].frames.map((f) => f.title)).toEqual(['Divider', 'Load']);
  });
});

describe('which frame a part is in', () => {
  it('a part is in one frame at a time, and a frame that loses all its parts is gone', () => {
    const { p, ids } = bench();
    const q = produce(p, (d) => {
      const s = d.sheets[0];
      const load = addFrameRound(d, s, [ids.r3], 'Load')!;
      putInFrame(d, s, load.id, [ids.r2]);
    });
    let s = q.sheets[0];
    expect(frameOf(s, 'Divider').parts).toEqual([ids.r1]);
    expect(frameOf(s, 'Load').parts).toEqual([ids.r3, ids.r2]);
    expect(frameOfPart(s, ids.r2)?.title).toBe('Load');
    expect(frameOfPart(s, ids.c1)).toBeUndefined();
    // The last part of the first frame moves over: that frame is gone.
    const r = produce(q, (d) => { putInFrame(d, d.sheets[0], frameOf(d.sheets[0], 'Load').id, [ids.r1]); });
    s = r.sheets[0];
    expect(s.frames.map((f) => f.title)).toEqual(['Load']);
    expect([...s.frames[0].parts!].sort()).toEqual([ids.r1, ids.r2, ids.r3].sort());
    // Putting a part into the frame it is in changes nothing.
    const same = produce(r, (d) => { putInFrame(d, d.sheets[0], d.sheets[0].frames[0].id, [ids.r1]); });
    expect(same.sheets[0].frames).toEqual(r.sheets[0].frames);
    // A new frame round parts takes them out of the old one.
    const again = produce(r, (d) => { addFrameRound(d, d.sheets[0], [ids.r1, ids.r2, ids.r3], 'All three'); });
    expect(again.sheets[0].frames.map((f) => f.title)).toEqual(['All three']);
  });

  it('taking a part out leaves the rest; taking the last out removes the frame', () => {
    const { p, ids } = bench();
    const one = produce(p, (d) => takeOut(d.sheets[0], [ids.r1]));
    expect(one.sheets[0].frames[0].parts).toEqual([ids.r2]);
    const none = produce(one, (d) => takeOut(d.sheets[0], [ids.r2]));
    expect(none.sheets[0].frames).toEqual([]);
    // Parts that are in no frame: nothing happens.
    expect(produce(p, (d) => takeOut(d.sheets[0], [ids.c1])).sheets[0].frames).toEqual(p.sheets[0].frames);
  });

  it('forgets parts that were deleted, goes when all are deleted, and stays when it never had any', () => {
    const { p, ids } = bench();
    const withBox = produce(p, (d) => { addFrameAt(d.sheets[0], { x1: 10, y1: 10, x2: 40, y2: 30 }, 'Notes'); });
    const one = produce(withBox, (d) => {
      d.sheets[0].components = d.sheets[0].components.filter((c) => c.id !== ids.r1);
      pruneFrames(d.sheets[0]);
    });
    expect(one.sheets[0].frames.map((f) => [f.title, f.parts])).toEqual([['Divider', [ids.r2]], ['Notes', undefined]]);
    const none = produce(one, (d) => {
      d.sheets[0].components = d.sheets[0].components.filter((c) => c.id !== ids.r2);
      pruneFrames(d.sheets[0]);
    });
    expect(none.sheets[0].frames.map((f) => f.title)).toEqual(['Notes']);
  });

  it('gives a second frame of the same name a number', () => {
    const { p } = bench();
    const s = p.sheets[0];
    expect(freeTitle(s, 'USB input')).toBe('USB input');
    expect(freeTitle(s, 'divider')).toBe('divider 2');
    const two = produce(p, (d) => { addFrameAt(d.sheets[0], { x1: 0, y1: 0, x2: 9, y2: 9 }, 'Divider 2'); });
    expect(freeTitle(two.sheets[0], ' Divider ')).toBe('Divider 3');
    expect(freeTitle(s, '')).toBe('');
  });
});

describe('a frame without parts', () => {
  it('is a box where it was put, whichever corner it was dragged from, and stays there', () => {
    const { p, ids } = bench();
    const q = produce(p, (d) => { addFrameAt(d.sheets[0], { x1: 40, y1: 130, x2: 10, y2: 100 }, 'Notes', 'Things to remember.'); });
    const f = frameOf(q.sheets[0], 'Notes');
    expect(f).toMatchObject({ x: 10, y: 100, w: 30, h: 30, note: 'Things to remember.' });
    expect(f.parts).toBeUndefined();
    expect(frameBox(q, q.sheets[0], f)).toEqual({ x1: 10, y1: 100, x2: 40, y2: 130 });
    const moved = produce(q, (d) => { for (const c of d.sheets[0].components) if (c.id === ids.c1) Object.assign(c, { x: 25, y: 115 }); });
    expect(frameBox(moved, moved.sheets[0], frameOf(moved.sheets[0], 'Notes'))).toEqual({ x1: 10, y1: 100, x2: 40, y2: 130 });
  });

  it('makes a sheet count as used, and comes back from a saved file; a file from before frames opens with none', () => {
    const empty = newProject('e');
    expect(sheetIsEmpty(empty.sheets[0])).toBe(true);
    const framed = produce(empty, (d) => { addFrameAt(d.sheets[0], { x1: 0, y1: 0, x2: 20, y2: 20 }, 'Later'); });
    expect(sheetIsEmpty(framed.sheets[0])).toBe(false);
    const back = normalizeProject(JSON.parse(serializeProject(bench().p)));
    expect(back.sheets[0].frames).toEqual(bench().p.sheets[0].frames.map((f) => ({ ...f, id: expect.any(String), parts: expect.any(Array) })));
    const old = JSON.parse(serializeProject(bench().p)) as { sheets: Record<string, unknown>[] };
    delete old.sheets[0].frames;
    expect(normalizeProject(old).sheets[0].frames).toEqual([]);
  });
});

// ------------------------------------------------------------------ arranging

let ctx: ToolContext;
async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}
async function fails(name: string, input: unknown): Promise<string> {
  const out = await executeTool(name, input, ctx);
  expect(out.isError, `${name} should have been refused`).toBe(true);
  return out.content;
}
function fresh(): void {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
}
type BlockCall = [string, Record<string, string>];
async function blocks(...calls: BlockCall[]): Promise<Project> {
  fresh();
  for (const [block, params] of calls) await call('place_block', { block, params });
  doc.commit();
  return doc.get();
}

const LDO: BlockCall = ['ldo_ams1117', { vout: '3.3', in_net: 'VBUS', out_net: '+3V3' }];
const LED: BlockCall = ['led_indicator', { from_net: '+3V3' }];
const SHEETS: Record<string, () => Promise<Project>> = {
  'a regulator and an LED': () => blocks(LDO, LED),
  'a switching supply with an LED': () => blocks(['buck_tps54202', { vin_max: '5.5', vout: '3.3', iout: '1.5', in_net: '+5V', out_net: '+3V3' }], LED),
  'a supply with two inputs': () => blocks(['usb_c_power', { vbus_net: 'VBUS1', data: 'no' }], ['usb_c_power', { vbus_net: 'VBUS2', data: 'no' }], ['power_mux_tps2121', { in1_net: 'VBUS1', in2_net: 'VBUS2' }]),
  'the RP2040 board': () => blocks(['usb_c_power', {}], LDO, ['rp2040_minimal', {}], LED),
  'a sensor on a microcontroller, with parts that are in no frame': async () => {
    await blocks(LDO, ['sensor_bme280', {}]);
    const r = await call<{ ref: string }>('add_component', { device: 'R', value: '10k' });
    await call('connect', { net: 'SDA', pins: [`${r.ref}.1`] });
    await call('connect', { net: 'ALERT', pins: [`${r.ref}.2`] });
    const j = await call<{ ref: string }>('add_component', { device: 'Conn_01x02' });
    await call('connect', { net: 'ALERT', pins: [`${j.ref}.1`] });
    await call('connect', { net: 'GND', pins: [`${j.ref}.2`] });
    doc.commit();
    return doc.get();
  },
};

/** What a reader would see wrong about the frames of a sheet. */
function frameFaults(p: Project, s: Sheet): string[] {
  const out: string[] = [];
  const looks = s.frames.map((f) => ({ f, look: frameLook(p, s, f), mine: new Set(f.parts) }));
  looks.forEach((a, i) => looks.slice(i + 1).forEach((b) => { if (meet(a.look.outer, b.look.outer)) out.push(`"${a.f.title}" on "${b.f.title}"`); }));
  const inBox = (b: Box, x: number, y: number): boolean => x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2;
  for (const { f, look, mine } of looks) {
    for (const c of s.components) {
      const power = !!findSymbol(p, c.symbolId)?.power, b = componentBBox(p, c);
      if (mine.has(c.id)) {
        if (!holds(look.box, b, FRAME_PAD)) out.push(`${c.ref} sticks out of "${f.title}"`);
      } else if (!power && meet(look.outer, b)) out.push(`${c.ref} is in "${f.title}" and does not belong to it`);
      else if (power && meet(look.box, b) && !holds(look.box, b)) out.push(`a ${c.value} symbol lies across the line of "${f.title}"`);
    }
    for (const w of s.wires) if (inBox(look.box, w.x1, w.y1) !== inBox(look.box, w.x2, w.y2)) out.push(`a wire crosses the line of "${f.title}"`);
    for (const l of s.labels) if (meet(look.box, labelBBox(l)) && !holds(look.box, labelBBox(l))) out.push(`the name ${l.name} lies across the line of "${f.title}"`);
  }
  return out;
}
const nets = (p: Project) => buildNetlist(p).netlist.nets.map((n) => `${n.name}: ${n.pins.map((q) => `${q.ref}.${q.pin}`).join(' ')}`);
/** True when wires lead from a pin of one part to a pin of the other. */
function wired(p: Project, s: Sheet, a: string, b: string): boolean {
  // Flood along the wires from every point of a; see whether a point of b is reached.
  const at = (ref: string): { x: number; y: number }[] => {
    const c = findByRef(p, ref)!.comp, box = componentBBox(p, c);
    return s.wires.flatMap((w) => [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }]).filter((q) => q.x >= box.x1 - 0.01 && q.x <= box.x2 + 0.01 && q.y >= box.y1 - 0.01 && q.y <= box.y2 + 0.01);
  };
  const seen = new Set<string>(), open = at(a);
  const key = (q: { x: number; y: number }) => `${q.x.toFixed(3)},${q.y.toFixed(3)}`;
  const goal = new Set(at(b).map(key));
  while (open.length) {
    const q = open.pop()!;
    if (seen.has(key(q))) continue;
    seen.add(key(q));
    if (goal.has(key(q))) return true;
    for (const w of s.wires) if (pointOnSeg(q.x, q.y, w.x1, w.y1, w.x2, w.y2, 1e-3)) open.push({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 });
  }
  return false;
}

describe('arranging a sheet with frames', () => {
  describe.each(Object.keys(SHEETS))('%s', (name) => {
    let before: Project, after: Project;
    beforeAll(async () => {
      before = await SHEETS[name]();
      after = arrangeSheet(before, before.sheets[0].id)!.project;
    });

    it('draws every frame apart: none on another, none round a part that is not its own, no wire across a line', () => {
      expect(after.sheets[0].frames.length).toBeGreaterThan(1);
      expect(frameFaults(after, after.sheets[0])).toEqual([]);
    });

    it('stays the same circuit, with the same frames round the same parts', () => {
      expect(nets(after)).toEqual(nets(before));
      const told = (p: Project) => p.sheets[0].frames.map((f) => [f.id, f.title, f.note, [...(f.parts ?? [])].sort()]);
      expect(told(after)).toEqual(told(before));
    });

    it('comes out the same when it is arranged again', () => {
      const again = arrangeSheet(after, after.sheets[0].id)!.project;
      expect(frameFaults(again, again.sheets[0])).toEqual([]);
      const places = (p: Project) => p.sheets[0].components.filter((c) => !findSymbol(p, c.symbolId)?.power).map((c) => [c.ref, c.x, c.y, c.rot]);
      expect(places(again)).toEqual(places(after));
    });
  });

  /** Two resistors joined by a signal, each in a frame of its own or in none. */
  function pair(framed: boolean): Project {
    return produce(newProject('pair'), (d) => {
      const sid = d.sheets[0].id;
      const a = addComponent(d, sid, { symbolId: 'R', x: 50.8, y: 50.8, value: '1k' });
      const b = addComponent(d, sid, { symbolId: 'R', x: 101.6, y: 50.8, value: '2k' });
      connectPinToNet(d, sid, a.id, '1', '+5V');
      connectPinToNet(d, sid, a.id, '2', 'MID');
      connectPinToNet(d, sid, b.id, '1', 'MID');
      connectPinToNet(d, sid, b.id, '2', 'GND');
      if (framed) {
        addFrameRound(d, d.sheets[0], [a.id], 'Upper');
        addFrameRound(d, d.sheets[0], [b.id], 'Lower');
      }
    });
  }

  it('joins two frames by name where it would join the same parts by a wire', () => {
    const bare = pair(false);
    const plain = arrangeSheet(bare, bare.sheets[0].id)!;
    expect(wired(plain.project, plain.project.sheets[0], 'R1', 'R2')).toBe(true);
    const p = pair(true);
    const r = arrangeSheet(p, p.sheets[0].id)!;
    const s = r.project.sheets[0];
    expect(wired(r.project, s, 'R1', 'R2')).toBe(false);
    expect(nets(r.project)).toEqual(nets(p));
    expect(s.labels.filter((l) => l.name === 'MID').length).toBe(2);
    expect(frameFaults(r.project, s)).toEqual([]);
  });

  it('draws a sheet without frames as it always did, and one frame round everything like none', () => {
    const p = pair(false);
    const one = produce(p, (d) => { addFrameRound(d, d.sheets[0], d.sheets[0].components.map((c) => c.id), 'All'); });
    const a = arrangeSheet(p, p.sheets[0].id)!.project.sheets[0], b = arrangeSheet(one, one.sheets[0].id)!.project.sheets[0];
    const shape = (s: Sheet) => {
      const r1 = s.components.find((c) => c.ref === 'R1')!;
      return s.components.filter((c) => c.ref).map((c) => [c.ref, c.value, c.x - r1.x, c.y - r1.y, c.rot]);
    };
    expect(shape(b)).toEqual(shape(a));
    expect(b.wires.length).toBe(a.wires.length);
  });

  it('gives a capacitor that is in no frame to the frame of the chip it serves', async () => {
    await blocks(LDO);
    // Only the chip is framed; its two capacitors are not.
    await call('remove_frame', { title: '3.3 V regulator' });
    await call('add_frame', { title: 'Regulator', refs: ['U1'] });
    doc.commit();
    const p = doc.get();
    expect(frameRefs(p.sheets[0], frameOf(p.sheets[0], 'Regulator'))).toEqual(['U1']);
    const r = arrangeSheet(p, p.sheets[0].id)!;
    const s = r.project.sheets[0];
    expect(frameRefs(s, frameOf(s, 'Regulator')).sort()).toEqual(['C1', 'C2', 'U1']);
    expect(frameFaults(r.project, s)).toEqual([]);
    expect(wired(r.project, s, 'U1', 'C1') && wired(r.project, s, 'U1', 'C2')).toBe(true);
  });

  it('keeps a capacitor in its own frame when the chip it would go to is in another', async () => {
    const p = await SHEETS['a supply with two inputs']();
    const r = arrangeSheet(p, p.sheets[0].id)!;
    const s = r.project.sheets[0];
    const inputs = s.frames.filter((f) => f.title.startsWith('USB-C'));
    // The connectors' frames hold what they held: nothing of the switchover moved in.
    for (const f of inputs) expect(frameRefs(s, f).length).toBe(3);
    expect(frameRefs(s, frameOf(s, 'Supply switchover')).length).toBe(20);
  });

  it('takes the rest of a frame along when one new part of it is arranged', async () => {
    const first = await blocks(LDO, LED);
    doc.load(arrangeSheet(first, first.sheets[0].id)!.project);
    ctx = newToolContext();
    ctx.sheetId = doc.get().sheets[0].id;
    const c = await call<{ ref: string }>('add_component', { device: 'C', value: '100n' });
    await call('connect', { net: '+3V3', pins: [`${c.ref}.1`] });
    await call('connect', { net: 'GND', pins: [`${c.ref}.2`] });
    await call('add_frame', { title: '3.3 V regulator', refs: [c.ref] });
    doc.commit();
    const p = doc.get();
    const led = (q: Project) => q.sheets[0].components.filter((x) => /^(D|R)\d/.test(x.ref)).map((x) => [x.ref, x.x, x.y]);
    const r = arrangeSheet(p, p.sheets[0].id, { refs: [c.ref] })!;
    expect(r.refs.sort()).toEqual(['C1', 'C2', c.ref, 'U1'].sort());
    const s = r.project.sheets[0];
    expect(frameFaults(r.project, s)).toEqual([]);
    // The other frame was not touched.
    expect(led(r.project)).toEqual(led(p));
    // The new capacitor is wired into its section, not left with name tags below the sheet.
    expect(wired(r.project, s, 'U1', c.ref)).toBe(true);
    const box = frameBox(r.project, s, frameOf(s, '3.3 V regulator'));
    expect(box.y2 - box.y1).toBeLessThan(60);
  });

  it('puts new parts below the frames that stay, clear of their titles and descriptions', async () => {
    const first = await blocks(LDO);
    doc.load(arrangeSheet(first, first.sheets[0].id)!.project);
    ctx = newToolContext();
    ctx.sheetId = doc.get().sheets[0].id;
    await call('place_block', { block: 'led_indicator', params: { from_net: '+3V3' } });
    // A plain box of notes stands below the regulator, where new parts would go.
    const under = frameLook(doc.get(), doc.get().sheets[0], doc.get().sheets[0].frames[0]).outer;
    doc.update((d) => { addFrameAt(d.sheets[0], { x1: under.x1, y1: under.y2 + 5, x2: under.x1 + 30, y2: under.y2 + 45 }, 'Notes'); });
    doc.commit();
    const p = doc.get();
    const r = arrangeSheet(p, p.sheets[0].id, { refs: ['R1', 'D1'] })!;
    const s = r.project.sheets[0];
    expect(frameFaults(r.project, s)).toEqual([]);
    const old = frameLook(r.project, s, frameOf(s, '3.3 V regulator')).outer, made = frameLook(r.project, s, s.frames.find((f) => f.title.includes('LED'))!).outer;
    expect(made.y1).toBeGreaterThan(old.y2);
    expect(made.y1).toBeGreaterThan(under.y2 + 45);
    expect(frameOf(s, 'Notes')).toMatchObject({ x: under.x1, y: under.y2 + 5, w: 30, h: 40 });
    // The regulator did not move.
    const at = (q: Project) => q.sheets[0].components.filter((x) => ['U1', 'C1', 'C2'].includes(x.ref)).map((x) => [x.ref, x.x, x.y]);
    expect(at(r.project)).toEqual(at(p));
  });
});

// ---------------------------------------------------------------- the assistant

describe('the assistant and frames', () => {
  beforeEach(fresh);

  it('frames every block it places, with what the block is and does', async () => {
    const r = await call<{ frame: string; components: string[] }>('place_block', { block: 'ldo_ams1117', params: { vout: '3.3', in_net: '+5V', out_net: '+3V3' } });
    expect(r.frame).toBe('3.3 V regulator');
    const s = doc.get().sheets[0];
    expect(s.frames.length).toBe(1);
    expect(s.frames[0].note).toContain('+3V3');
    expect(s.frames[0].note).toContain('+5V');
    expect(frameRefs(s, s.frames[0]).sort()).toEqual([...r.components].sort());
    // The same block again: its frame is told apart by a number.
    const again = await call<{ frame: string }>('place_block', { block: 'ldo_ams1117', params: { vout: '3.3', in_net: '+5V', out_net: 'VAUX' } });
    expect(again.frame).toBe('3.3 V regulator 2');
    expect(doc.get().sheets[0].frames.map((f) => f.parts!.length)).toEqual([3, 3]);
  });

  it('has a frame text for every block, short enough to stand over it', async () => {
    for (const b of BLOCKS) {
      fresh();
      const params = Object.fromEntries(b.params.map((q) => [q.name, q.default]));
      const r = await call<{ frame: string; components: string[] }>('place_block', { block: b.id, params });
      const f = doc.get().sheets[0].frames[0];
      expect(f, b.id).toBeDefined();
      expect(r.frame, b.id).toBe(f.title);
      expect(f.title.length, `${b.id}: "${f.title}"`).toBeGreaterThan(5);
      expect(f.title.length, `${b.id}: "${f.title}"`).toBeLessThanOrEqual(34);
      expect(f.note, b.id).toBeTruthy();
      expect(f.note!.length, `${b.id}: "${f.note}"`).toBeLessThanOrEqual(190);
      expect(f.note!, b.id).toMatch(/\.$/);
      expect(f.note!, b.id).not.toMatch(/undefined|NaN|\$\{/);
      expect(frameRefs(doc.get().sheets[0], f).sort(), b.id).toEqual([...new Set(r.components)].sort());
    }
  });

  it('leaves no frame behind when a block cannot be built', async () => {
    await fails('place_block', { block: 'buck_tps54202', params: { vin_max: '40' } });
    expect(doc.get().sheets[0].frames).toEqual([]);
    expect(doc.get().sheets[0].components).toEqual([]);
  });

  it('frames parts it placed one by one, adds to a frame by its title, and moves a part from one frame to another', async () => {
    const a = await call<{ ref: string }>('add_component', { device: 'R', value: '10k' });
    const b = await call<{ ref: string }>('add_component', { device: 'R', value: '20k' });
    const c = await call<{ ref: string }>('add_component', { device: 'C', value: '100n' });
    const made = await call<{ frame: string; parts: string[] }>('add_frame', { title: 'Divider', description: 'Halves the battery voltage for the converter.', refs: [a.ref, b.ref] });
    expect(made).toMatchObject({ frame: 'Divider', parts: [a.ref, b.ref] });
    let s = doc.get().sheets[0];
    expect(s.frames).toHaveLength(1);
    expect(s.frames[0].note).toBe('Halves the battery voltage for the converter.');
    // The same title, whatever its capitals: the part joins that frame, and its description stays unless a new one comes.
    const more = await call<{ parts: string[]; added_to_the_existing_frame: boolean }>('add_frame', { title: 'divider', refs: [c.ref] });
    expect(more.added_to_the_existing_frame).toBe(true);
    expect(more.parts).toEqual([a.ref, b.ref, c.ref]);
    s = doc.get().sheets[0];
    expect(s.frames).toHaveLength(1);
    expect(s.frames[0].title).toBe('Divider');
    expect(s.frames[0].note).toBe('Halves the battery voltage for the converter.');
    await call('add_frame', { title: 'Divider', description: 'Now with a filter.', refs: [c.ref] });
    expect(doc.get().sheets[0].frames[0].note).toBe('Now with a filter.');
    // A new frame takes the capacitor out of the old one.
    await call('add_frame', { title: 'Filter', refs: [c.ref] });
    s = doc.get().sheets[0];
    expect(s.frames.map((f) => [f.title, frameRefs(s, f)])).toEqual([['Divider', [a.ref, b.ref]], ['Filter', [c.ref]]]);
    // What the model reads back.
    const design = await call<{ frames: { title: string; description?: string; parts: string[] }[] }>('get_design');
    expect(design.frames).toEqual([{ title: 'Divider', description: 'Now with a filter.', parts: [a.ref, b.ref] }, { title: 'Filter', parts: [c.ref] }]);
  });

  it('does not list frames in a design that has none', async () => {
    await call('add_component', { device: 'R', value: '10k' });
    expect(await call('get_design')).not.toHaveProperty('frames');
  });

  it('refuses a frame without a title, without parts, round parts that are not there, or across sheets', async () => {
    const a = await call<{ ref: string }>('add_component', { device: 'R', value: '10k' });
    expect(await fails('add_frame', { title: ' ', refs: [a.ref] })).toMatch(/title/);
    expect(await fails('add_frame', { title: 'X', refs: [] })).toMatch(/refs/);
    expect(await fails('add_frame', { title: 'X', refs: [a.ref, 'R99'] })).toMatch(/R99/);
    await call('use_sheet', { name: 'Second' });
    const b = await call<{ ref: string }>('add_component', { device: 'R', value: '1k' });
    expect(await fails('add_frame', { title: 'X', refs: [a.ref, b.ref] })).toMatch(/different sheets/);
    expect(doc.get().sheets.flatMap((s) => s.frames)).toEqual([]);
    // A frame goes on the sheet its parts are on, not on the one that is shown.
    await call('add_frame', { title: 'First', refs: [a.ref] });
    expect(doc.get().sheets.map((s) => s.frames.length)).toEqual([1, 0]);
  });

  it('takes a frame off by its title and leaves its parts', async () => {
    const r = await call<{ components: string[] }>('place_block', { block: 'led_indicator', params: {} });
    const title = doc.get().sheets[0].frames[0].title;
    expect(await fails('remove_frame', { title: 'No such thing' })).toMatch(/no frame/i);
    const gone = await call<{ removed: string; parts_stay: string[] }>('remove_frame', { title: title.toUpperCase() });
    expect(gone.removed).toBe(title);
    expect(gone.parts_stay.sort()).toEqual([...r.components].sort());
    const s = doc.get().sheets[0];
    expect(s.frames).toEqual([]);
    expect(s.components.filter((c) => !findSymbol(doc.get(), c.symbolId)?.power).map((c) => c.ref).sort()).toEqual([...r.components].sort());
  });

  it('removing a part takes it out of its frame, and the last part takes the frame with it', async () => {
    const r = await call<{ components: string[] }>('place_block', { block: 'led_indicator', params: {} });
    await call('remove_component', { ref: r.components[0] });
    let s = doc.get().sheets[0];
    expect(s.frames).toHaveLength(1);
    expect(frameRefs(s, s.frames[0])).toEqual([r.components[1]]);
    expect(s.frames[0].parts).toHaveLength(1);
    await call('remove_component', { ref: r.components[1] });
    s = doc.get().sheets[0];
    expect(s.frames).toEqual([]);
  });

  it('says so when a frame round older parts holds parts of another section, and settles it by itself for parts of this turn', async () => {
    // Two parts of this turn framed apart: arranging at the end of the turn draws them apart, nothing to say.
    const a = await call<{ ref: string }>('add_component', { device: 'R', value: '10k' });
    const b = await call<{ ref: string }>('add_component', { device: 'R', value: '20k' });
    const c = await call<{ ref: string }>('add_component', { device: 'R', value: '30k' });
    for (const [ref, net] of [[a.ref, 'A'], [b.ref, 'B'], [c.ref, 'C']]) await call('connect', { net, pins: [`${ref}.1`] });
    // Arranged already in this turn, in a row; the frame round the first and the last would hold the middle one.
    await call('arrange_schematic');
    const row = [...doc.get().sheets[0].components].filter((x) => !findSymbol(doc.get(), x.symbolId)?.power).sort((p, q) => p.x - q.x || p.y - q.y).map((x) => x.ref);
    const now = await call('add_frame', { title: 'Outer two', refs: [row[0], row[2]] });
    expect(now).not.toHaveProperty('hint');
    expect(frameFaults(doc.get(), doc.get().sheets[0])).not.toEqual([]);
    await arrangeLoose(ctx);
    doc.commit();
    expect(frameFaults(doc.get(), doc.get().sheets[0])).toEqual([]);
    // A later turn: the parts stay where they are, so a frame round the first and the last holds the middle one.
    ctx = newToolContext();
    ctx.sheetId = doc.get().sheets[0].id;
    await call('remove_frame', { title: 'Outer two' });
    const s = doc.get().sheets[0];
    const order = [...s.components].filter((x) => !findSymbol(doc.get(), x.symbolId)?.power).sort((p, q) => p.x - q.x || p.y - q.y).map((x) => x.ref);
    const later = await call<{ parts_of_other_sections_inside_its_box?: string[]; hint?: string }>('add_frame', { title: 'Ends', refs: [order[0], order[2]] });
    expect(later.parts_of_other_sections_inside_its_box).toEqual([order[1]]);
    expect(later.hint).toMatch(/arrange_schematic/);
  });

  it('tells the person what it is doing in words', () => {
    expect(describeCall('add_frame', { title: 'USB input', refs: ['J1', 'R1'] })).toBe('Framing J1, R1 as "USB input"');
    expect(describeCall('remove_frame', { title: 'USB input' })).toBe('Removing the frame "USB input"');
  });
});

describe('frames on the printed page', () => {
  it('are drawn with their title and what they do, and the page has room for them', async () => {
    const p = await blocks(LDO);
    const pages = projectPages(p, { paper: 'A4', schematic: true, board: false, parts: false, date: new Date(2026, 0, 1) });
    const texts = pages[0].items.filter((i) => i.kind === 'text').map((i) => (i as { text: string }).text);
    expect(texts).toContain('3.3 V regulator');
    expect(texts.some((t) => t.startsWith('Makes +3V3'))).toBe(true);
    const dashed = pages[0].items.filter((i) => i.kind === 'path' && (i as { dash?: unknown }).dash);
    expect(dashed).toHaveLength(1);
    // Nothing of the frame lies outside the page's drawing area.
    const title = pages[0].items.find((i) => i.kind === 'text' && (i as { text: string }).text === '3.3 V regulator') as { x: number; y: number };
    expect(title.x).toBeGreaterThan(10);
    expect(title.y).toBeGreaterThan(10);
    // A sheet that fills the page: the frame, its title and its description are inside the page's border too.
    const tall = produce(newProject('tall'), (d) => {
      const sid = d.sheets[0].id;
      const a = addComponent(d, sid, { symbolId: 'R', x: 50.8, y: 50.8, value: '1k' }), b = addComponent(d, sid, { symbolId: 'R', x: 50.8, y: 508, value: '1k' });
      addFrameRound(d, d.sheets[0], [a.id, b.id], 'Long way down', 'From the top of the page to the bottom.');
    });
    const page = projectPages(tall, { paper: 'A4', schematic: true, board: false, parts: false })[0];
    const frame = page.items.find((i) => i.kind === 'path' && (i as { dash?: unknown }).dash) as unknown as { d: (string | number)[][] };
    const ys = frame.d.flatMap((seg) => seg.filter((v, i): v is number => typeof v === 'number' && i % 2 === 0));
    const head = page.items.find((i) => i.kind === 'text' && (i as { text: string }).text === 'Long way down') as { y: number; size: number };
    const foot = page.items.find((i) => i.kind === 'text' && (i as { text: string }).text.startsWith('From the top')) as { y: number };
    expect(head.y - head.size).toBeGreaterThan(10);
    expect(Math.min(...ys)).toBeGreaterThan(head.y);
    expect(foot.y).toBeGreaterThan(Math.max(...ys));
    expect(foot.y).toBeLessThan(page.h - 10 - 12);
    // The drawing is made smaller to make that room: the two parts are closer on the page than without the frame.
    const apart = (items: typeof page.items): number => {
      const ys = items.filter((i) => i.kind === 'text' && /^R\d$/.test((i as { text: string }).text)).map((i) => (i as { y: number }).y);
      return Math.max(...ys) - Math.min(...ys);
    };
    const unframed = projectPages(produce(tall, (d) => { d.sheets[0].frames = []; }), { paper: 'A4', schematic: true, board: false, parts: false })[0];
    expect(apart(unframed.items)).toBeGreaterThan(100);
    expect(apart(page.items)).toBeLessThan(apart(unframed.items) - 1);
    // Without frames nothing dashed is on the page.
    const bare = produce(p, (d) => { d.sheets[0].frames = []; });
    expect(projectPages(bare, { paper: 'A4', schematic: true, board: false, parts: false }).flatMap((g) => g.items).filter((i) => i.kind === 'path' && (i as { dash?: unknown }).dash)).toEqual([]);
  });
});
