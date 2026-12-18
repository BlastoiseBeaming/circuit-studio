// A conversation with the assistant as a file to keep or pass on: plain text
// exactly as it was written, or pages for printing. Both hold what was said and
// one line for each thing the assistant did; never what the tools returned, and
// nothing of the settings (the API key is not in a conversation to begin with).
import { type Paper, PAPERS } from '../print/pages';
import { clip, type Font, line, type Page, printable, textWidth, toPdf } from '../print/pdf';
import type { ChatItem, ChatTool } from './conversations';

export interface ExportInfo {
  /** Name of the project the conversation is about. */
  project: string;
  date: Date;
  /** For the pages. They are upright whatever the paper. */
  paper?: Paper;
}

const TITLE = 'Conversation with the design assistant';
const WHO = { user: 'You', assistant: 'Assistant' } as const;
const when = (d: Date): string => d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const changedNote = (i: ChatItem): string => (i.undone ? 'The assistant changed the design here; those changes were undone afterwards.' : 'The assistant changed the design here.');
/** A reply that never got as far as saying or doing anything. */
const empty = (i: ChatItem): boolean => i.role === 'assistant' && !i.text.trim() && !(i.tools ?? []).length;

// -------------------------------------------------------------------- text

const did = (t: ChatTool): string => (t.status === 'ok' ? `[done] ${t.label}` : t.status === 'error' ? `[failed] ${t.label}${t.detail ? `: ${t.detail}` : ''}` : `[not finished] ${t.label}`);

/** The conversation as plain text. The replies are left as written, which reads well as it is. */
export function chatText(items: ChatItem[], info: ExportInfo): string {
  const out = [TITLE, `Project: ${info.project}`, `Saved from Circuit Studio on ${when(info.date)}`, ''];
  for (const i of items) {
    if (empty(i)) continue;
    if (i.role === 'notice') {
      out.push(`(${i.text})`, '');
      continue;
    }
    out.push(`---------- ${WHO[i.role]} ----------`);
    const tools = i.tools ?? [];
    out.push(...tools.map(did));
    if (tools.length && i.text.trim()) out.push('');
    if (i.text.trim()) out.push(i.text.trimEnd());
    if (i.changed) out.push('', `(${changedNote(i)})`);
    out.push('');
  }
  // Line ends that every editor on Windows understands.
  return out.join('\n').replace(/\r?\n/g, '\r\n');
}

// ------------------------------------------------------------------- pages

const INK = '#111111', SOFT = '#666666', YOU = '#1f4fbf', BAD = '#a33a00', RULE = '#bbbbbb';
const SIDE = 18, TOP = 16, BOTTOM = 18;
/** Body text 3.5 mm high (10 pt), lines 1.42 of that apart. */
const BODY = 3.5, SMALL = 3, LEAD = 1.42;

interface Run {
  text: string;
  font: Font;
}

interface Block {
  runs: Run[];
  size: number;
  /** From the left edge of the message, mm. */
  indent: number;
  /** Written in front of the first line: a bullet or a number. */
  marker?: string;
  /** Room above, mm. */
  gap: number;
  color?: string;
  /** Kept as typed, spaces and all: a line of code or of a table. */
  pre?: boolean;
  rule?: boolean;
}

/** Bold and code inside a line, as the chat shows them. */
function inline(s: string): Run[] {
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean).map((p): Run =>
    p.length > 4 && p.startsWith('**') && p.endsWith('**') ? { text: p.slice(2, -2), font: 'bold' }
    : p.length > 2 && p.startsWith('`') && p.endsWith('`') ? { text: p.slice(1, -1), font: 'mono' }
    : { text: p, font: 'sans' });
}

/** A reply taken apart the way the chat shows it: headings, lists, bold and code, and besides those code blocks and tables. */
function blocksOf(text: string): Block[] {
  const out: Block[] = [];
  let fenced = false, before: 'none' | 'p' | 'li' | 'pre' = 'none';
  const add = (b: Omit<Block, 'gap'>, kind: 'p' | 'li' | 'pre', gap: number): void => {
    out.push({ ...b, gap: before === 'none' ? 0 : before === kind && kind !== 'p' ? (kind === 'li' ? 0.7 : 0) : gap });
    before = kind;
  };
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(l)) {
      fenced = !fenced;
      // A block of code stands apart from what comes before and after, also from a table.
      if (before !== 'none') before = 'p';
      continue;
    }
    if (fenced || /^\s*\|.*\|\s*$/.test(l)) {
      add({ runs: [{ text: l || ' ', font: 'mono' }], size: SMALL, indent: fenced ? 3 : 0, pre: true }, 'pre', 1.8);
      continue;
    }
    if (!l.trim()) continue;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
      add({ runs: [], size: BODY, indent: 0, rule: true }, 'p', 1.8);
      continue;
    }
    const bullet = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(l);
    if (bullet) {
      const deep = Math.min(3, Math.floor(bullet[1].length / 2)) * 4;
      add({ runs: inline(bullet[3]), size: BODY, indent: deep + (/\d/.test(bullet[2]) ? 6 : 4), marker: /\d/.test(bullet[2]) ? bullet[2] : '•' }, 'li', 1.8);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(l);
    if (heading) add({ runs: [{ text: heading[2].replace(/\*\*|`/g, ''), font: 'bold' }], size: heading[1].length === 1 ? 4.4 : heading[1].length === 2 ? 4 : 3.7, indent: 0 }, 'p', 3);
    else add({ runs: inline(l.trim()), size: BODY, indent: 0 }, 'p', 1.8);
  }
  return out;
}

/** Break a line of text into lines no wider than given. Words stay whole unless one alone is too wide. */
export function wrap(runs: Run[], size: number, width: number, pre = false): Run[][] {
  const lines: Run[][] = [[]];
  let x = 0, space: Font | null = null;
  const put = (text: string, font: Font): void => {
    const l = lines[lines.length - 1], last = l[l.length - 1];
    if (last?.font === font) last.text += text;
    else l.push({ text, font });
    x += textWidth(text, size, font);
  };
  const next = (): void => {
    lines.push([]);
    x = 0;
  };
  /** A piece that may be cut anywhere: letter by letter until the line is full. */
  const spell = (word: string, font: Font): void => {
    for (const ch of word) {
      if (x > 0 && x + textWidth(ch, size, font) > width) next();
      put(ch, font);
    }
  };
  for (const r of runs) {
    if (pre) {
      spell(r.text, r.font);
      continue;
    }
    for (const piece of r.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        if (x > 0) space = r.font;
        continue;
      }
      const w = textWidth(piece, size, r.font), gap = space && x > 0 ? textWidth(' ', size, space) : 0;
      if (x > 0 && x + gap + w > width) next();
      else if (gap) put(' ', space!);
      space = null;
      if (w > width) spell(piece, r.font);
      else put(piece, r.font);
    }
  }
  return lines;
}

/** The conversation set on upright pages. */
export function chatPages(items: ChatItem[], info: ExportInfo): Page[] {
  // The papers are listed lying down.
  const { w: h, h: w } = PAPERS[info.paper ?? 'A4'];
  const pages: Page[] = [];
  let page!: Page, y = 0;
  const bottom = h - BOTTOM;
  const begin = (): void => {
    page = { w, h, title: TITLE, items: [] };
    pages.push(page);
    y = TOP;
  };
  /** Make sure so much still fits, on a new page if it does not. */
  const room = (need: number): void => {
    if (y + need > bottom) begin();
  };
  const write = (x: number, runs: Run[], size: number, color: string): void => {
    for (const r of runs) {
      // The middle of the line is what the writer is given.
      page.items.push({ kind: 'text', x, y: y + (size * LEAD) / 2, text: r.text, size, font: r.font, color });
      x += textWidth(r.text, size, r.font);
    }
  };
  /** One block of a message. Returns where it lies, page by page, for the bar beside what the person wrote. */
  const set = (b: Block, left: number): { page: Page; y1: number; y2: number }[] => {
    const lies: { page: Page; y1: number; y2: number }[] = [];
    const lineH = b.size * LEAD, x = left + b.indent;
    y += b.gap;
    if (b.rule) {
      room(2);
      page.items.push({ kind: 'path', d: line(left, y + 1, w - SIDE, y + 1), stroke: RULE, width: 0.2 });
      y += 2;
      return lies;
    }
    const lines = wrap(b.runs.map((r) => ({ ...r, text: printable(r.text) })), b.size, w - SIDE - x, b.pre);
    lines.forEach((l, i) => {
      // A heading is not left alone at the foot of a page.
      room(i === 0 && b.runs[0]?.font === 'bold' && b.size > BODY ? lineH * 2.6 : lineH);
      if (i === 0 && b.marker) page.items.push({ kind: 'text', x: x - 1.4, y: y + lineH / 2, text: b.marker, size: b.size, color: b.color ?? INK, anchor: 'end' });
      write(x, l, b.size, b.color ?? INK);
      const last = lies[lies.length - 1];
      if (last?.page === page) last.y2 = y + lineH;
      else lies.push({ page, y1: y, y2: y + lineH });
      y += lineH;
    });
    return lies;
  };

  begin();
  page.items.push({ kind: 'text', x: SIDE, y: y + 3, text: TITLE, size: 5.2, font: 'bold', color: INK });
  y += 8;
  page.items.push({ kind: 'text', x: SIDE, y: y + 2, text: clip(printable(`${info.project}  ·  ${when(info.date)}`), 3.4, w - SIDE * 2), size: 3.4, color: SOFT });
  y += 6;
  page.items.push({ kind: 'path', d: line(SIDE, y, w - SIDE, y), stroke: RULE, width: 0.25 });
  y += 1;

  for (const i of items) {
    if (empty(i)) continue;
    if (i.role === 'notice') {
      y += 3;
      set({ runs: [{ text: i.text, font: 'sans' }], size: SMALL, indent: 0, gap: 0, color: i.tone === 'error' ? BAD : SOFT }, SIDE);
      continue;
    }
    y += 4.5;
    // The name stays with the first lines of what was said.
    room(5 + BODY * LEAD * 2);
    page.items.push({ kind: 'text', x: SIDE, y: y + 2, text: WHO[i.role], size: 3.3, font: 'bold', color: i.role === 'user' ? YOU : INK });
    y += 5;
    if (i.role === 'user') {
      // As typed: every line where it was, with a bar beside it to tell it from the replies.
      const lies: ReturnType<typeof set> = [];
      for (const l of i.text.replace(/\s+$/, '').split('\n')) {
        if (!l.trim()) {
          y += (BODY * LEAD) / 2;
          continue;
        }
        for (const s of set({ runs: [{ text: l, font: 'sans' }], size: BODY, indent: 0, gap: 0 }, SIDE + 3)) {
          const last = lies[lies.length - 1];
          if (last?.page === s.page) last.y2 = s.y2;
          else lies.push(s);
        }
      }
      // One bar for the whole message, begun anew on every page it runs over.
      for (const s of lies) s.page.items.push({ kind: 'path', d: line(SIDE + 0.5, s.y1 + 0.3, SIDE + 0.5, s.y2 - 0.3), stroke: YOU, width: 0.7 });
      continue;
    }
    const tools = i.tools ?? [];
    for (const t of tools) {
      const failed = t.status === 'error';
      set({ runs: [{ text: `${t.label}${failed && t.detail ? `: ${t.detail}` : t.status === 'running' ? ' (not finished)' : ''}`, font: 'sans' }], size: SMALL, indent: 4.5, marker: failed ? '✗' : t.status === 'ok' ? '✓' : '…', gap: 0, color: failed ? BAD : SOFT }, SIDE);
    }
    if (tools.length && i.text.trim()) y += 1.8;
    for (const b of blocksOf(i.text)) set(b, SIDE);
    if (i.changed) set({ runs: [{ text: changedNote(i), font: 'sans' }], size: SMALL, indent: 0, gap: 1.8, color: SOFT }, SIDE);
  }

  pages.forEach((p, n) => {
    const at = h - BOTTOM / 2;
    p.items.push({ kind: 'text', x: SIDE, y: at, text: clip(printable(`Circuit Studio  ·  ${info.project}`), SMALL, w - SIDE * 2 - 30), size: SMALL, color: SOFT });
    p.items.push({ kind: 'text', x: w - SIDE, y: at, text: `Page ${n + 1} of ${pages.length}`, size: SMALL, color: SOFT, anchor: 'end' });
  });
  return pages;
}

/** The conversation as a PDF file. */
export const chatPdf = (items: ChatItem[], info: ExportInfo): Uint8Array<ArrayBuffer> => toPdf(chatPages(items, info), { title: `${info.project}: ${TITLE.toLowerCase()}`, date: info.date });
