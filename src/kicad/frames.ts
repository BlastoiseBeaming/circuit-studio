// Boxes drawn on a KiCad sheet. People draw a rectangle round a section of the
// circuit and write next to it what the section is; KiCad itself gives that no
// meaning. Here it becomes a frame (schematic/frames.ts): one that belongs to the
// parts inside it where there are any, a plain box where there are none.
//
// What KiCad offers for it: a rectangle, a text box (a rectangle with its own
// text), and, in older files, four lines drawn one by one. A text at the top of
// a box is taken as its title, one right below its bottom left corner as what
// the section does: that is also how this program writes its frames for KiCad.
import type { Sheet, SymbolDef } from '../core/types';
import { uid } from '../core/ids';
import { partsInBox } from '../schematic/frames';
import type { Notes } from './footprint';
import { kid, kids, num, points, str, type SxList } from './sexpr';
import { tidy } from './shapes';

export interface DrawnBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** The text of a text box. */
  text?: string;
  size?: number;
}

const box = (ax: number, ay: number, bx: number, by: number): DrawnBox => ({ x1: tidy(Math.min(ax, bx)), y1: tidy(Math.min(ay, by)), x2: tidy(Math.max(ax, bx)), y2: tidy(Math.max(ay, by)) });
const same = (a: number, b: number): boolean => Math.abs(a - b) < 0.011;

/** The boxes among lines drawn one by one: closed rounds of upright and level lines that are a rectangle. */
function boxesOfLines(lines: [number, number, number, number][]): { boxes: DrawnBox[]; rest: number } {
  const key = (x: number, y: number): string => `${Math.round(x * 50)},${Math.round(y * 50)}`;
  const at = new Map<string, number[]>();
  lines.forEach((l, i) => {
    for (const k of [key(l[0], l[1]), key(l[2], l[3])]) at.set(k, [...(at.get(k) ?? []), i]);
  });
  const used = new Set<number>();
  const boxes: DrawnBox[] = [];
  lines.forEach((first, i) => {
    if (used.has(i)) return;
    // Follow the line round: at every end exactly one other line goes on.
    const round = [i];
    let x = first[2], y = first[3];
    for (;;) {
      const next = (at.get(key(x, y)) ?? []).filter((n) => !round.includes(n) && !used.has(n));
      if (same(x, first[0]) && same(y, first[1]) && round.length > 1) break;
      if (next.length !== 1) return;
      const l = lines[next[0]];
      round.push(next[0]);
      [x, y] = same(l[0], x) && same(l[1], y) ? [l[2], l[3]] : [l[0], l[1]];
    }
    const xs = round.flatMap((n) => [lines[n][0], lines[n][2]]), ys = round.flatMap((n) => [lines[n][1], lines[n][3]]);
    const b = box(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
    const onEdge = round.every((n) => {
      const [ax, ay, bx, by] = lines[n];
      return (same(ax, bx) && (same(ax, b.x1) || same(ax, b.x2))) || (same(ay, by) && (same(ay, b.y1) || same(ay, b.y2)));
    });
    if (!onEdge || round.length < 4 || b.x2 - b.x1 < 1 || b.y2 - b.y1 < 1) return;
    round.forEach((n) => used.add(n));
    boxes.push(b);
  });
  return { boxes, rest: lines.length - used.size };
}

/** The boxes drawn on one sheet of a KiCad schematic. Other drawings are counted and said to be left out. */
export function drawnBoxes(root: SxList, notes: Notes): DrawnBox[] {
  const out: DrawnBox[] = [];
  for (const r of kids(root, 'rectangle')) {
    const a = kid(r, 'start'), b = kid(r, 'end');
    if (a && b) out.push(box(num(a, 1), num(a, 2), num(b, 1), num(b, 2)));
  }
  for (const t of kids(root, 'text_box')) {
    const a = kid(t, 'at'), s = kid(t, 'size');
    if (!a || !s) continue;
    out.push({ ...box(num(a, 1), num(a, 2), num(a, 1) + num(s, 1), num(a, 2) + num(s, 2)), text: str(t, 1) ?? '', size: num(kid(kid(kid(t, 'effects'), 'font'), 'size'), 1, 1.27) || 1.27 });
  }
  const lines: [number, number, number, number][] = [];
  for (const l of kids(root, 'polyline')) {
    const p = points(l);
    for (let i = 0; i + 3 < p.length; i += 2) if (!same(p[i], p[i + 2]) || !same(p[i + 1], p[i + 3])) lines.push([p[i], p[i + 1], p[i + 2], p[i + 3]]);
  }
  const fromLines = boxesOfLines(lines);
  out.push(...fromLines.boxes);
  const others = fromLines.rest + ['circle', 'arc', 'bezier', 'image'].reduce((n, what) => n + kids(root, what).length, 0);
  if (others) notes.add('drawings on a sheet that are not boxes or text (lines, circles, arcs, curves, pictures), left out');
  return out;
}

/**
 * Turn the boxes drawn on a sheet into frames. A part belongs to the smallest box it lies in. A
 * text at the top of a box, or just above it, is its title. Call when the symbols are known.
 */
export function framesFromBoxes(symbols: Record<string, SymbolDef>, sheet: Sheet, boxes: DrawnBox[]): void {
  const area = (b: DrawnBox): number => (b.x2 - b.x1) * (b.y2 - b.y1);
  const taken = new Set<string>(), spoken = new Set<string>();
  for (const b of [...boxes].sort((p, q) => area(p) - area(q))) {
    const ids = partsInBox({ symbols }, sheet, b).filter((id) => !taken.has(id));
    for (const id of ids) taken.add(id);
    let lines: string[] = [];
    if (b.text !== undefined) {
      lines = b.text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!ids.length) {
        // A box of text round no parts: its lines stay notes where they stood, with the box round them.
        const size = b.size ?? 1.27;
        lines.forEach((text, i) => {
          const id = uid('x');
          spoken.add(id);
          sheet.texts.push({ id, x: tidy(b.x1 + 1), y: tidy(b.y1 + 0.6 + size * 1.6 * (i + 1)), text, size });
        });
        lines = [];
      }
    } else {
      // The largest text in the top of the box, or just above it; the one furthest up of those.
      const depth = Math.max(8, (b.y2 - b.y1) * 0.4);
      const near = sheet.texts.filter((t) => !spoken.has(t.id) && t.x >= b.x1 - 0.5 && t.x <= b.x2 && t.y >= b.y1 - 5 && t.y <= b.y1 + depth);
      const big = Math.max(0, ...near.map((t) => t.size));
      const title = near.filter((t) => t.size > big - 1e-6).sort((p, q) => p.y - q.y || p.x - q.x)[0];
      if (title) {
        lines = title.text.split('\n').map((l) => l.trim()).filter(Boolean);
        spoken.add(title.id);
        sheet.texts = sheet.texts.filter((t) => t.id !== title.id);
      }
    }
    // What it does: a text that starts at the box's left edge right below it.
    const under = sheet.texts.filter((t) => !spoken.has(t.id) && Math.abs(t.x - b.x1) <= 1 && t.y > b.y2 && t.y <= b.y2 + 3.5).sort((p, q) => p.y - q.y)[0];
    if (under) {
      lines = [lines[0] ?? '', ...lines.slice(1), ...under.text.split('\n').map((l) => l.trim()).filter(Boolean)];
      spoken.add(under.id);
      sheet.texts = sheet.texts.filter((t) => t.id !== under.id);
    }
    const note = lines.slice(1).join(' ');
    sheet.frames.push({
      id: uid('f'), title: lines[0] ?? '', ...(note ? { note } : {}), ...(ids.length ? { parts: ids } : {}),
      x: b.x1, y: b.y1, w: tidy(b.x2 - b.x1), h: tidy(b.y2 - b.y1),
    });
  }
}
