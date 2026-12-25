// Frames: a box round a section of a sheet, with a title and what the section
// does. They are drawings only and connect nothing.
//
// A frame that belongs to parts has no place of its own: it is drawn round its
// parts wherever they are, so that moving them, or having the sheet arranged,
// never leaves it standing round empty space. A frame without parts is a plain
// rectangle where it was put. A part is in one frame at most.
import { isDraft } from 'immer';
import type { Project, SchComponent, SchFrame, Sheet } from '../core/types';
import { type BBox, emptyBBox, growBBox, pointOnSeg, pointSegDist, ptKey } from '../core/geom';
import { componentPins } from '../core/netlist';
import { uid } from '../core/ids';
import { findSymbol } from '../library';
import { componentBBox, fieldBoxes, labelBBox, sheetBBox } from './schgeom';

/** Room between what a frame holds and its line, mm. */
export const FRAME_PAD = 2.54;
export const TITLE_SIZE = 2.2;
export const NOTE_SIZE = 1.5;
/** Lines of description shown under a frame; the rest is in its properties. */
export const NOTE_LINES = 3;
/** A note this near the parts of a frame is drawn inside it, mm. */
export const NEAR = 6.35;
/** Letters are about this much of their height wide. */
const LETTER = 0.56;

type Symbols = Pick<Project, 'symbols'>;

/** The parts of a frame that are on the sheet. */
export function frameParts(sheet: Sheet, f: SchFrame): SchComponent[] {
  if (!f.parts?.length) return [];
  const ids = new Set(f.parts);
  return sheet.components.filter((c) => ids.has(c.id));
}

/** The frame a part is in. */
export const frameOfPart = (sheet: Sheet, id: string): SchFrame | undefined => sheet.frames.find((f) => f.parts?.includes(id));

const gap = (a: BBox, b: BBox): number => Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));
const textBox = (t: Sheet['texts'][number]): BBox => ({ x1: t.x, y1: t.y - t.size, x2: t.x + t.text.length * t.size * 0.6, y2: t.y + t.size * 0.4 });

/**
 * What wires join on a sheet: a number for every point where a wire ends or a pin, a name tag
 * or a supply symbol stands, the same number for all points that wires lead between.
 */
function networks(project: Symbols, sheet: Sheet): (x: number, y: number) => number {
  const ids = new Map<string, number>();
  const up: number[] = [];
  const at: { x: number; y: number }[] = [];
  const id = (x: number, y: number): number => {
    const k = ptKey(x, y);
    let i = ids.get(k);
    if (i === undefined) {
      i = up.push(up.length) - 1;
      ids.set(k, i);
      at.push({ x, y });
    }
    return i;
  };
  const find = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  for (const c of sheet.components) for (const q of componentPins(project, c)) id(q.x, q.y);
  for (const l of sheet.labels) id(l.x, l.y);
  for (const j of sheet.junctions) id(j.x, j.y);
  for (const w of sheet.wires) up[find(id(w.x1, w.y1))] = find(id(w.x2, w.y2));
  // A point in the middle of a wire is joined to it too. Wires are level or upright almost always,
  // so only the points on the same line have to be looked at.
  const level = new Map<number, number[]>(), upright = new Map<number, number[]>();
  const line = (v: number): number => Math.round(v * 1000);
  const put = (m: Map<number, number[]>, k: number, i: number): void => {
    const l = m.get(k);
    if (l) l.push(i);
    else m.set(k, [i]);
  };
  at.forEach((q, i) => {
    put(level, line(q.y), i);
    put(upright, line(q.x), i);
  });
  const all = at.map((_, i) => i);
  for (const w of sheet.wires) {
    const on = line(w.y1) === line(w.y2) ? level.get(line(w.y1)) ?? [] : line(w.x1) === line(w.x2) ? upright.get(line(w.x1)) ?? [] : all;
    for (const i of on) if (pointOnSeg(at[i].x, at[i].y, w.x1, w.y1, w.x2, w.y2, 1e-3)) up[find(i)] = find(id(w.x1, w.y1));
  }
  return (x, y) => find(id(x, y));
}

/** What a frame that belongs to parts takes up, and everything on the sheet that is its own. */
export interface FrameContent {
  box: BBox;
  /** Ids of its parts and of what goes with them: wires, supply symbols, name tags, joints, marks of unused pins, notes. */
  ids: string[];
}

const kept = new WeakMap<Sheet, { symbols: Project['symbols']; contents: Map<string, FrameContent> }>();

/**
 * The frames that belong to parts: each is drawn round its parts and round everything that wires
 * join to those parts and to no part outside the frame (the wires themselves, supply symbols,
 * name tags). A note close to the parts of a frame is its own too.
 */
export function frameContents(project: Symbols, sheet: Sheet): Map<string, FrameContent> {
  const hit = kept.get(sheet);
  if (hit && hit.symbols === project.symbols) return hit.contents;
  const cores: { core: BBox; box: BBox; ids: string[] }[] = [];
  const frameOf = new Map<string, number>();
  const frames: string[] = [];
  for (const f of sheet.frames) {
    const parts = frameParts(sheet, f);
    if (!parts.length) continue;
    const b = emptyBBox();
    for (const c of parts) {
      if (!frameOf.has(c.id)) frameOf.set(c.id, cores.length);
      const sym = findSymbol(project, c.symbolId);
      for (const o of [componentBBox(project, c), ...(sym ? fieldBoxes(c, sym) : [])]) {
        growBBox(b, o.x1, o.y1);
        growBBox(b, o.x2, o.y2);
      }
    }
    frames.push(f.id);
    cores.push({ core: { ...b }, box: b, ids: parts.map((c) => c.id) });
  }
  if (cores.length) {
    const take = (i: number, id: string, o?: BBox): void => {
      cores[i].ids.push(id);
      if (!o) return;
      growBBox(cores[i].box, o.x1, o.y1);
      growBBox(cores[i].box, o.x2, o.y2);
    };
    // Whose every network of wires is: the one frame all its parts are in, or nobody's (-1).
    const net = networks(project, sheet);
    const owner = new Map<number, number>();
    for (const c of sheet.components) {
      if (findSymbol(project, c.symbolId)?.power) continue;
      const mine = frameOf.get(c.id) ?? -1;
      for (const q of componentPins(project, c)) {
        const n = net(q.x, q.y), was = owner.get(n);
        owner.set(n, was === undefined || was === mine ? mine : -1);
      }
    }
    const give = (x: number, y: number, id: string, o?: BBox): void => {
      const i = owner.get(net(x, y)) ?? -1;
      if (i >= 0) take(i, id, o);
    };
    for (const c of sheet.components) {
      if (!findSymbol(project, c.symbolId)?.power) continue;
      const q = componentPins(project, c)[0];
      if (q) give(q.x, q.y, c.id, componentBBox(project, c));
    }
    for (const l of sheet.labels) give(l.x, l.y, l.id, labelBBox(l));
    for (const w of sheet.wires) give(w.x1, w.y1, w.id, { x1: Math.min(w.x1, w.x2), y1: Math.min(w.y1, w.y2), x2: Math.max(w.x1, w.x2), y2: Math.max(w.y1, w.y2) });
    for (const j of sheet.junctions) give(j.x, j.y, j.id);
    for (const n of sheet.noConnects) give(n.x, n.y, n.id);
    // Notes are joined to nothing: one that stands close to the parts of a frame goes to the nearest.
    for (const t of sheet.texts) {
      const o = textBox(t);
      let best = -1, d = NEAR;
      cores.forEach((c, i) => {
        const g = gap(o, c.core);
        if (g < d || (g <= d && best < 0)) {
          best = i;
          d = g;
        }
      });
      if (best >= 0) take(best, t.id, o);
    }
  }
  const contents = new Map(cores.map((c, i) => [frames[i], { ids: c.ids, box: { x1: c.box.x1 - FRAME_PAD, y1: c.box.y1 - FRAME_PAD, x2: c.box.x2 + FRAME_PAD, y2: c.box.y2 + FRAME_PAD } }]));
  // A sheet that is being edited changes under the same name: only finished ones are remembered.
  if (!isDraft(sheet)) kept.set(sheet, { symbols: project.symbols, contents });
  return contents;
}

/** The line of a frame: round its parts and what stands at them, or where it was put. */
export function frameBox(project: Symbols, sheet: Sheet, f: SchFrame): BBox {
  return frameContents(project, sheet).get(f.id)?.box ?? { x1: f.x, y1: f.y, x2: f.x + f.w, y2: f.y + f.h };
}

/** Break a text into lines of at most `chars` letters, at spaces; the last line ends in dots when there is more. */
export function wrap(text: string, chars: number, lines: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > chars) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) out.push(line);
  }
  if (out.length <= lines) return out;
  const cut = out.slice(0, lines);
  cut[lines - 1] = `${cut[lines - 1].slice(0, Math.max(1, chars - 1))}…`;
  return cut;
}

/** How wide a text of that size comes out, about. */
export const textWidth = (text: string, size: number): number => text.length * size * LETTER;

/** Room a frame needs outside the parts it is round: for its line, its title and its description. */
export function frameMargins(f: Pick<SchFrame, 'title' | 'note'>, lines = NOTE_LINES): { side: number; top: number; bottom: number } {
  return {
    side: FRAME_PAD,
    top: FRAME_PAD + (f.title ? TITLE_SIZE + 1 : 0),
    bottom: FRAME_PAD + (f.note ? lines * NOTE_SIZE * 1.25 + 0.8 : 0),
  };
}

export interface FrameLook {
  /** The line that is drawn. */
  box: BBox;
  /** Where the title starts: it stands above the top left corner. */
  title: { x: number; y: number };
  /** The description in lines, below the bottom left corner. */
  note: { x: number; y: number; lines: string[] };
  /** Everything the frame takes up: the line, the title and the description. */
  outer: BBox;
}

/** How many letters of the description fit on a line below a frame of this width. */
export const noteChars = (width: number): number => Math.max(16, Math.floor(width / (NOTE_SIZE * LETTER)));

export function frameLook(project: Symbols, sheet: Sheet, f: SchFrame): FrameLook {
  const box = frameBox(project, sheet, f);
  const width = box.x2 - box.x1;
  const lines = f.note ? wrap(f.note, noteChars(width), NOTE_LINES) : [];
  const wide = Math.max(textWidth(f.title, TITLE_SIZE), ...lines.map((l) => textWidth(l, NOTE_SIZE)));
  return {
    box,
    title: { x: box.x1 + 0.4, y: box.y1 - 0.9 },
    note: { x: box.x1 + 0.4, y: box.y2 + NOTE_SIZE + 0.5, lines },
    outer: {
      x1: box.x1,
      y1: box.y1 - (f.title ? TITLE_SIZE + 1 : 0),
      x2: Math.max(box.x2, box.x1 + wide + 0.8),
      y2: box.y2 + (lines.length ? lines.length * NOTE_SIZE * 1.25 + 0.8 : 0),
    },
  };
}

/** The frame under a point: on its line or on its title. The inside of a frame belongs to what is in it. */
export function frameAt(project: Symbols, sheet: Sheet, x: number, y: number, tol: number): SchFrame | null {
  for (let i = sheet.frames.length - 1; i >= 0; i--) {
    const f = sheet.frames[i];
    const { box, title } = frameLook(project, sheet, f);
    const w = textWidth(f.title, TITLE_SIZE);
    if (f.title && x >= title.x - tol && x <= title.x + w + tol && y >= title.y - TITLE_SIZE - tol && y <= title.y + 0.5 + tol) return f;
    const edges = [[box.x1, box.y1, box.x2, box.y1], [box.x2, box.y1, box.x2, box.y2], [box.x2, box.y2, box.x1, box.y2], [box.x1, box.y2, box.x1, box.y1]];
    if (edges.some(([ax, ay, bx, by]) => pointSegDist(x, y, ax, ay, bx, by) <= tol)) return f;
  }
  return null;
}

/** Ids of the parts (not supply symbols) whose body lies wholly inside a box. */
export function partsInBox(project: Symbols, sheet: Sheet, box: BBox): string[] {
  return sheet.components
    .filter((c) => !findSymbol(project, c.symbolId)?.power)
    .filter((c) => {
      const b = componentBBox(project, c, false);
      return b.x1 >= box.x1 && b.x2 <= box.x2 && b.y1 >= box.y1 && b.y2 <= box.y2;
    })
    .map((c) => c.id);
}

/** A title nobody has on this sheet yet: the one asked for, or that with a number behind it. */
export function freeTitle(sheet: Sheet, title: string): string {
  const taken = new Set(sheet.frames.map((f) => f.title.toLowerCase()));
  const t = title.trim();
  if (!t || !taken.has(t.toLowerCase())) return t;
  for (let n = 2; ; n++) if (!taken.has(`${t} ${n}`.toLowerCase())) return `${t} ${n}`;
}

/**
 * Take parts out of the frames they are in. A frame that was round parts and has none left
 * is taken off the sheet. Call on a draft.
 */
export function takeOut(sheet: Sheet, ids: Iterable<string>): void {
  const out = new Set(ids);
  if (!out.size || !sheet.frames.length) return;
  sheet.frames = sheet.frames.filter((f) => {
    if (!f.parts?.some((id) => out.has(id))) return true;
    f.parts = f.parts.filter((id) => !out.has(id));
    return f.parts.length > 0;
  });
}

/** Put parts into a frame; they leave the frame they were in. Supply symbols are not taken. Call on a draft. */
export function putInFrame(project: Symbols, sheet: Sheet, frameId: string, ids: string[]): void {
  const real = sheet.components.filter((c) => ids.includes(c.id) && !findSymbol(project, c.symbolId)?.power).map((c) => c.id);
  const f = sheet.frames.find((x) => x.id === frameId);
  if (!f || !real.length) return;
  const mine = new Set(f.parts ?? []);
  takeOut(sheet, real.filter((id) => !mine.has(id)));
  const now = sheet.frames.find((x) => x.id === frameId);
  if (now) now.parts = [...new Set([...(now.parts ?? []), ...real])];
}

/** Put a new frame round parts on the sheet; they leave the frame they were in. Call on a draft. */
export function addFrameRound(project: Symbols, sheet: Sheet, ids: string[], title: string, note?: string): SchFrame | null {
  const real = sheet.components.filter((c) => ids.includes(c.id) && !findSymbol(project, c.symbolId)?.power).map((c) => c.id);
  if (!real.length) return null;
  takeOut(sheet, real);
  const f: SchFrame = { id: uid('f'), title: title.trim(), parts: real, x: 0, y: 0, w: 0, h: 0 };
  if (note?.trim()) f.note = note.trim();
  sheet.frames.push(f);
  const b = frameBox(project, sheet, f);
  Object.assign(sheet.frames[sheet.frames.length - 1], { x: b.x1, y: b.y1, w: b.x2 - b.x1, h: b.y2 - b.y1 });
  return sheet.frames[sheet.frames.length - 1];
}

/** Put a new frame that belongs to no parts on the sheet: a rectangle where it is drawn. Call on a draft. */
export function addFrameAt(sheet: Sheet, box: BBox, title: string, note?: string): SchFrame {
  const f: SchFrame = { id: uid('f'), title: title.trim(), x: Math.min(box.x1, box.x2), y: Math.min(box.y1, box.y2), w: Math.abs(box.x2 - box.x1), h: Math.abs(box.y2 - box.y1) };
  if (note?.trim()) f.note = note.trim();
  sheet.frames.push(f);
  return sheet.frames[sheet.frames.length - 1];
}

/**
 * After parts were removed from a sheet: frames forget the ones that are gone, and a frame that
 * was round parts and has none left goes with them. Call on a draft.
 */
export function pruneFrames(sheet: Sheet): void {
  if (!sheet.frames?.length) return;
  const there = new Set(sheet.components.map((c) => c.id));
  sheet.frames = sheet.frames.filter((f) => {
    if (!f.parts?.length) return true;
    const left = f.parts.filter((id) => there.has(id));
    if (!left.length) return false;
    if (left.length !== f.parts.length) f.parts = left;
    return true;
  });
}

/** Everything on a sheet, frames with their titles included: what has to fit in the window or on the page. */
export function sheetExtent(project: Symbols, sheet: Sheet): BBox {
  const b = { ...sheetBBox(project, sheet) };
  let first = sheet.components.length + sheet.wires.length + sheet.labels.length + sheet.texts.length === 0;
  for (const f of sheet.frames) {
    const o = frameLook(project, sheet, f).outer;
    if (first) Object.assign(b, o);
    else {
      growBBox(b, o.x1, o.y1);
      growBBox(b, o.x2, o.y2);
    }
    first = false;
  }
  return b;
}

/** The references of the parts of a frame, in the order they stand on the sheet. */
export const frameRefs = (sheet: Sheet, f: SchFrame): string[] => [...new Set(frameParts(sheet, f).map((c) => c.ref))];
