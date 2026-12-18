// The conversation as a file: everything that was said is in it, readable, and on the paper.
import { describe, expect, it } from 'vitest';
import { strFromU8, unzlibSync } from 'fflate';
import { type Page, printable, textWidth } from '../print/pdf';
import { chatPages, chatPdf, chatText, wrap } from './chatExport';
import type { ChatItem } from './conversations';

const date = new Date(2026, 11, 17, 14, 5);
const TALK: ChatItem[] = [
  { id: 1, role: 'user', text: 'Give me 3.3 V from 5 V.\nAbout 300 mA.' },
  {
    id: 2, role: 'assistant', changed: true,
    tools: [{ id: 'a', label: 'Placing the block ldo_ams1117', status: 'ok' }, { id: 'b', label: 'Adding no-such-part', status: 'error', detail: 'Unknown device "no-such-part"' }, { id: 'c', label: 'Laying out the board', status: 'running' }],
    text: '## What I built\n\n**Done.** The regulator is `U1`:\n\n- Input capacitor C1, 10 µF\n- Output capacitor C2, 22 µF\n  - keep it within 5 mm of U1\n\n1. Connect +5V\n2. Check the 1 kΩ resistor → LED current ≈ 1.3 mA ✅\n\n```\nVIN ──┬── U1 ── VOUT\n      C1\n```\n\n| Part | Value |\n|------|-------|\n| R1   | 1 kΩ  |',
  },
  { id: 3, role: 'notice', tone: 'info', text: 'Stopped.' },
  { id: 4, role: 'assistant', text: '', tools: [] },
  { id: 5, role: 'user', text: 'Undo that' },
  { id: 6, role: 'assistant', text: 'Reverted.', changed: true, undone: true },
  { id: 7, role: 'notice', tone: 'error', text: 'The API key was rejected. Check it in the assistant settings.' },
];

const texts = (p: Page) => p.items.flatMap((i) => (i.kind === 'text' ? [i] : []));
const words = (pages: Page[]): string => pages.flatMap(texts).map((t) => t.text).join(' ').replace(/\s+/g, ' ');

/** Follow the cross-reference table to every object, as a reader does. */
function read(data: Uint8Array) {
  const text = strFromU8(data, true);
  expect(text.startsWith('%PDF-1.4')).toBe(true);
  const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
  const rows = text.slice(start).match(/^\d{10} \d{5} [nf] $/gm)!;
  const objects = rows.slice(1).map((r, i) => {
    const at = Number(r.slice(0, 10));
    expect(text.slice(at).startsWith(`${i + 1} 0 obj\n`), `object ${i + 1}`).toBe(true);
    return text.slice(at, text.indexOf('\nendobj', at));
  });
  const pages = objects.filter((o) => o.includes('/Type /Page ')).map((o) => {
    const c = objects[Number(/\/Contents (\d+) 0 R/.exec(o)![1]) - 1];
    const from = c.indexOf('stream\n') + 7, length = Number(/\/Length (\d+)/.exec(c)![1]);
    const raw = Uint8Array.from(c.slice(from, from + length), (ch) => ch.charCodeAt(0));
    const fonts = Object.fromEntries([...o.matchAll(/\/(F\d) (\d+) 0 R/g)].map((m) => [m[1], objects[Number(m[2]) - 1]]));
    return { box: /\/MediaBox \[([^\]]+)\]/.exec(o)![1].split(' ').map(Number), content: strFromU8(unzlibSync(raw), true), fonts };
  });
  return { objects, pages };
}
/** The letters a reader would show for one of the plain fonts. */
const shownIn = (content: string, font: string): string => [...content.matchAll(new RegExp(`/${font} [\\d.]+ Tf <([0-9a-f]+)> Tj`, 'g'))].map((m) => m[1].match(/../g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join('')).join('');

describe('the conversation as text', () => {
  const text = chatText(TALK, { project: 'Dual USB-C supply', date });

  it('says what it is, and who said what, in order', () => {
    const lines = text.split('\r\n');
    expect(lines.slice(0, 3)).toEqual(['Conversation with the design assistant', 'Project: Dual USB-C supply', expect.stringMatching(/^Saved from Circuit Studio on .*2026/)]);
    const at = (s: string) => lines.indexOf(s);
    expect(at('---------- You ----------')).toBeGreaterThan(2);
    expect(at('Give me 3.3 V from 5 V.')).toBe(at('---------- You ----------') + 1);
    expect(at('About 300 mA.')).toBe(at('Give me 3.3 V from 5 V.') + 1);
    expect(at('---------- Assistant ----------')).toBeGreaterThan(at('About 300 mA.'));
    expect(at('(Stopped.)')).toBeGreaterThan(at('| R1   | 1 kΩ  |'));
    expect(at('Undo that')).toBeGreaterThan(at('(Stopped.)'));
    // A reply that never said or did anything leaves no empty heading.
    expect(lines.filter((l) => l.includes('Assistant ---'))).toHaveLength(2);
  });

  it('has one line for each thing the assistant did, with what went wrong', () => {
    expect(text).toContain('[done] Placing the block ldo_ams1117\r\n[failed] Adding no-such-part: Unknown device "no-such-part"\r\n[not finished] Laying out the board\r\n\r\n## What I built');
    expect(text).toContain('(The assistant changed the design here.)');
    expect(text).toContain('Reverted.\r\n\r\n(The assistant changed the design here; those changes were undone afterwards.)');
  });

  it('leaves the replies as written, signs and all, with line ends every editor understands', () => {
    expect(text).toContain('2. Check the 1 kΩ resistor → LED current ≈ 1.3 mA ✅');
    expect(text).toContain('VIN ──┬── U1 ── VOUT\r\n      C1');
    expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });
});

describe('the conversation on pages', () => {
  it('is upright, on the paper asked for, with everything inside the margins', () => {
    for (const [paper, w, h] of [['A4', 210, 297], ['Letter', 215.9, 279.4]] as const) {
      const pages = chatPages(TALK, { project: 'Dual USB-C supply', date, paper });
      expect(pages).toHaveLength(1);
      expect([pages[0].w, pages[0].h]).toEqual([w, h]);
      for (const t of texts(pages[0])) {
        const width = textWidth(t.text, t.size, t.font), x1 = t.anchor === 'end' ? t.x - width : t.x;
        expect(x1, t.text).toBeGreaterThanOrEqual(18 - 0.01);
        expect(x1 + width, t.text).toBeLessThanOrEqual(w - 18 + 0.01);
        expect(t.y).toBeGreaterThan(16);
        expect(t.y).toBeLessThan(h - 5);
      }
    }
  });

  it('holds everything that was said, the actions, and the notes', () => {
    const all = words(chatPages(TALK, { project: 'Dual USB-C supply', date }));
    for (const part of ['Conversation with the design assistant', 'Dual USB-C supply', '2026', 'You', 'Assistant', 'Give me 3.3 V from 5 V.', 'About 300 mA.', 'Placing the block ldo_ams1117', 'Adding no-such-part: Unknown device "no-such-part"', 'Laying out the board (not finished)',
      'What I built', 'Done.', 'The regulator is', 'U1', 'Input capacitor C1, 10 µF', 'keep it within 5 mm of U1', 'Connect +5V', 'Check the 1 kΩ resistor → LED current ≈ 1.3 mA ✓', '| Part | Value |', 'Stopped.', 'Undo that', 'Reverted.',
      'The assistant changed the design here.', 'those changes were undone afterwards.', 'The API key was rejected.', 'Page 1 of 1']) expect(all, part).toContain(part);
    // The marks that only say how to set the text are not printed.
    expect(all).not.toMatch(/\*\*|##|```|`U1`/);
  });

  it('sets bold, code and lists the way the chat shows them', () => {
    const t = texts(chatPages(TALK, { project: 'x', date })[0]);
    const font = (s: string) => t.find((i) => i.text.includes(s))?.font;
    expect(font('What I built')).toBe('bold');
    expect(font('Done.')).toBe('bold');
    expect(font('The regulator is')).toBe('sans');
    expect(t.find((i) => i.text === 'U1')?.font).toBe('mono');
    expect(font('VIN')).toBe('mono');
    // A drawing made of line characters stays in line: one character for one.
    expect(t.find((i) => i.text.startsWith('VIN'))?.text).toBe('VIN --+-- U1 -- VOUT');
    expect(t.find((i) => i.text.trim() === 'C1')?.text).toBe('      C1');
    // A table is left as typed, in letters of one width.
    expect(t.find((i) => i.text === '| R1   | 1 kΩ  |')?.font).toBe('mono');
    // List items hang from their bullet or number, deeper ones further in.
    const x = (s: string) => t.find((i) => i.text.includes(s))!.x;
    expect(x('Input capacitor')).toBeGreaterThan(x('What I built') + 3);
    expect(x('keep it within')).toBeGreaterThan(x('Input capacitor') + 3);
    expect(t.filter((i) => i.text === '•')).toHaveLength(3);
    expect(t.map((i) => i.text)).toEqual(expect.arrayContaining(['1.', '2.', '✓', '✗', '…']));
    // What the person wrote is told from the replies by a bar beside it.
    const bars = chatPages(TALK, { project: 'x', date })[0].items.filter((i) => i.kind === 'path' && i.stroke === '#1f4fbf');
    expect(bars).toHaveLength(2);
    // The code stands apart from the list before it and from the table after it.
    const y = (s: string) => t.find((i) => i.text.includes(s))!.y;
    expect(y('| Part')).toBeGreaterThan(y('      C1') + 3 * 1.42 + 1);
    expect(y('      C1') - y('VIN')).toBeCloseTo(3 * 1.42, 6);
  });

  it('breaks long lines between words, and a word that is too long anywhere', () => {
    const long = `${'word '.repeat(80)}https://example.com/${'a'.repeat(400)} end`;
    const lines = wrap([{ text: long, font: 'sans' }], 3.5, 100);
    expect(lines.length).toBeGreaterThan(8);
    for (const l of lines) expect(l.reduce((s, r) => s + textWidth(r.text, 3.5, r.font), 0)).toBeLessThanOrEqual(100 + 1e-9);
    // Nothing is lost or doubled, and no line begins or ends with a space.
    expect(lines.map((l) => l.map((r) => r.text).join('')).join(' ').replace(/ /g, '')).toBe(long.replace(/ /g, ''));
    for (const l of lines) expect(l.map((r) => r.text).join('')).toMatch(/^\S.*\S$|^\S$/);
    // Bold in the middle of a line keeps its font across the break.
    const mixed = wrap([{ text: 'aaa ', font: 'sans' }, { text: 'bbb ccc', font: 'bold' }, { text: ' ddd', font: 'sans' }], 3.5, textWidth('aaa bbb', 3.5, 'bold') + 0.5);
    expect(mixed).toEqual([[{ text: 'aaa ', font: 'sans' }, { text: 'bbb', font: 'bold' }], [{ text: 'ccc', font: 'bold' }, { text: ' ddd', font: 'sans' }]]);
  });

  it('goes over as many pages as it takes, without a line across the foot or two on top of each other', () => {
    const many: ChatItem[] = Array.from({ length: 60 }, (_, i) => (i % 2 ? { id: i, role: 'assistant', text: `# Answer ${i}\n\n${'The output capacitor has to be close to the pin. '.repeat(12)}\n\n- one\n- two` } : { id: i, role: 'user', text: `Question ${i}: ${'and what about the layout? '.repeat(6)}` }));
    const pages = chatPages(many, { project: 'A long one', date });
    expect(pages.length).toBeGreaterThan(5);
    pages.forEach((p, n) => {
      const t = texts(p), body = t.filter((i) => i.y < p.h - 18);
      expect(t.filter((i) => i.text === `Page ${n + 1} of ${pages.length}`)).toHaveLength(1);
      expect(t.length - body.length).toBe(2);
      // Lines that begin at the left edge of a message come one below the other.
      const rows = [...new Set(body.map((i) => i.y))].sort((a, b) => a - b);
      for (let k = 1; k < rows.length; k++) expect(rows[k] - rows[k - 1]).toBeGreaterThan(3.5);
      // A heading is never the last thing on a page.
      const last = body.reduce((a, b) => (b.y > a.y ? b : a));
      expect(last.text.startsWith('Answer')).toBe(false);
      for (const bar of p.items) if (bar.kind === 'path') for (const s of bar.d) if (s[0] !== 'Z') expect(s[2]).toBeLessThanOrEqual(p.h - 18 + 0.01);
    });
    const all = words(pages);
    for (let i = 0; i < 60; i++) expect(all).toContain(i % 2 ? `Answer ${i}` : `Question ${i}:`);
    expect(all.match(/close to the pin\./g)).toHaveLength(30 * 12);
  });

  it('never leaves a heading alone at the foot of a page', () => {
    let pages = 0;
    for (let k = 30; k < 90; k++) {
      const text = `${Array.from({ length: k }, (_, i) => `- line ${i}`).join('\n')}\n\n## The heading\n\nWhat it is about.`;
      const made = chatPages([{ id: 1, role: 'assistant', text }], { project: 'x', date });
      pages = Math.max(pages, made.length);
      for (const p of made) {
        const body = texts(p).filter((i) => i.y < p.h - 18);
        expect(body.reduce((a, b) => (b.y > a.y ? b : a)).text, `${k} lines before it`).not.toBe('The heading');
      }
    }
    // The heading did come near the foot of a page on the way.
    expect(pages).toBeGreaterThan(1);
  });

  it('writes signs the standard fonts lack the nearest way they have, and leaves little pictures out', () => {
    expect(printable('✅ Done 🚀 now ⚠️ check R₁ = 4.7 kΩ ± 1 %, 25 ℃')).toBe('✓ Done now (!) check R1 = 4.7 kΩ ± 1 %, 25 °C');
    expect(printable('a\u200bb \u2192 c\u202fd')).toBe('ab \u2192 c\u202fd');
    // Letters of an alphabet that is not there stay, to come out as question marks rather than vanish.
    expect(printable('схема')).toBe('схема');
    const talk: ChatItem[] = [{ id: 1, role: 'assistant', text: 'τ = R·C ≈ 10 ms, ω → ∞, a ≠ b ✅ 🚀 схема' }];
    const { pages } = read(chatPdf(talk, { project: 'Signs', date }));
    const { content, fonts } = pages[0];
    expect(content).not.toMatch(/NaN|undefined|Infinity/);
    // Greek letters and arrows from the Symbol font, the tick from the dingbats, both of which every reader has.
    expect(fonts.F4).toContain('/BaseFont /Symbol');
    expect(fonts.F5).toContain('/BaseFont /ZapfDingbats');
    expect(content).toContain('/F4 3.5 Tf <74> Tj');
    expect(content).toContain('/F5 3.5 Tf <33> Tj');
    expect(shownIn(content, 'F1')).toContain(' = R·C ');
    expect(shownIn(content, 'F1')).toContain('?????');
    expect(shownIn(content, 'F1').match(/\?/g)).toHaveLength(5);
  });

  it('makes a file a reader can open, with a page for each page', () => {
    const many: ChatItem[] = Array.from({ length: 40 }, (_, i) => ({ id: i, role: i % 2 ? 'assistant' : 'user', text: 'The output capacitor has to be close to the pin. '.repeat(15) }));
    const made = chatPages(many, { project: 'Ω board', date });
    const { pages, objects } = read(chatPdf(many, { project: 'Ω board', date }));
    expect(pages).toHaveLength(made.length);
    for (const p of pages) {
      expect(p.box[2]).toBeCloseTo((210 * 72) / 25.4, 1);
      expect(p.box[3]).toBeCloseTo((297 * 72) / 25.4, 1);
      expect(p.content.match(/\bBT\b/g)?.length).toBe(p.content.match(/\bET\b/g)?.length);
    }
    expect(objects[6]).toContain('(D:20261217140500)');
    expect(shownIn(pages[0].content, 'F2')).toContain('Conversation with the design assistant');
  });
});
