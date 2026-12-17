// The PDF is read back piece by piece, the way a reader does it, and compared with the design.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { strFromU8, unzlibSync } from 'fflate';
import type { Project } from '../core/types';
import { outlineBBox } from '../core/geom';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { SUPPLIES } from '../examples/supplies';
import { homePaper, PAPERS, type PrintOptions, projectPages } from './pages';
import { arc, clip, type Page, type Seg, textWidth, toPdf, toSvg } from './pdf';

const opts = (o: Partial<PrintOptions> = {}): PrintOptions => ({ paper: 'A4', schematic: true, board: true, parts: true, date: new Date(2026, 11, 17), ...o });
const texts = (p: Page): string[] => p.items.flatMap((i) => (i.kind === 'text' ? [i.text] : []));
/** Extent of everything drawn in one colour. */
const extent = (p: Page, test: (i: Extract<Page['items'][number], { kind: 'path' }>) => boolean) => {
  const xs: number[] = [], ys: number[] = [];
  for (const i of p.items) if (i.kind === 'path' && test(i)) for (const s of i.d) for (let k = 1; k < s.length; k += 2) { xs.push(s[k] as number); ys.push(s[k + 1] as number); }
  return { x1: Math.min(...xs), x2: Math.max(...xs), y1: Math.min(...ys), y2: Math.max(...ys) };
};

/** Follow the cross-reference table to every object, as a reader does. */
function read(data: Uint8Array) {
  const text = strFromU8(data, true);
  expect(text.startsWith('%PDF-1.4')).toBe(true);
  const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
  expect(text.slice(start, start + 5)).toBe('xref\n');
  const rows = text.slice(start).match(/^\d{10} \d{5} [nf] $/gm)!;
  const objects = rows.slice(1).map((r, i) => {
    const at = Number(r.slice(0, 10));
    expect(text.slice(at).startsWith(`${i + 1} 0 obj\n`), `object ${i + 1}`).toBe(true);
    return text.slice(at, text.indexOf('\nendobj', at));
  });
  expect(text).toContain(`/Size ${rows.length} `);
  const pages = objects.filter((o) => o.includes('/Type /Page ')).map((o) => {
    const c = objects[Number(/\/Contents (\d+) 0 R/.exec(o)![1]) - 1];
    const from = c.indexOf('stream\n') + 7, length = Number(/\/Length (\d+)/.exec(c)![1]);
    const raw = Uint8Array.from(c.slice(from, from + length), (ch) => ch.charCodeAt(0));
    return { box: /\/MediaBox \[([^\]]+)\]/.exec(o)![1].split(' ').map(Number), content: strFromU8(unzlibSync(raw), true) };
  });
  return { objects, pages };
}

describe('the PDF file', () => {
  it('has a correct index, one page each, and nothing but proper numbers in them', () => {
    const made = projectPages(sampleProject(), opts());
    const { pages, objects } = read(toPdf(made, { title: 'Ω → ü', date: new Date(2026, 11, 17, 9, 5, 0) }));
    expect(pages).toHaveLength(made.length);
    for (const p of pages) {
      expect(p.box[2]).toBeCloseTo((297 * 72) / 25.4, 1);
      expect(p.box[3]).toBeCloseTo((210 * 72) / 25.4, 1);
      expect(p.content).not.toMatch(/NaN|undefined|Infinity|e-\d/);
      expect(p.content.match(/\bBT\b/g)?.length).toBe(p.content.match(/\bET\b/g)?.length);
    }
    expect(objects[6]).toContain('<feff03a900202192002000fc>');
    expect(objects[6]).toContain('(D:20261217090500)');
  });

  it('writes letters of any alphabet it knows, and marks the others', () => {
    const page: Page = { w: 100, h: 100, title: '', items: [{ kind: 'text', x: 10, y: 50, text: '4µ 10Ω é✂', size: 5 }] };
    const { content } = read(toPdf([page], { title: 'x' })).pages[0];
    // 4, micro, space, 1, 0 | Omega from the Symbol font | space, e acute, question mark.
    expect(content).toContain('/F1 5 Tf <34b5203130> Tj');
    expect(content).toContain('/F4 5 Tf <57> Tj');
    expect(content).toContain('/F1 5 Tf <20e93f> Tj');
  });

  it('sets letters upright with their middle on the given point, whichever way the text runs', () => {
    const at = (rot: number) => {
      const { content } = read(toPdf([{ w: 100, h: 100, title: '', items: [{ kind: 'text', x: 10, y: 50, text: 'A', size: 5, rot }] }], { title: 'x' })).pages[0];
      return /BT\n(.+) Tm/.exec(content)![1].split(' ').map(Number);
    };
    // Along the page: baseline 0.36 of the size below the middle, letters not upside down on a page whose Y runs down.
    expect(at(0)).toEqual([1, 0, 0, -1, 10, 51.8]);
    // A quarter turn counter-clockwise: runs up the page, tops of the letters to the left.
    expect(at(90)).toEqual([0, -1, -1, 0, 11.8, 50]);
  });

  it('knows how wide text is', () => {
    expect(textWidth('Hello', 10)).toBeCloseTo((722 + 556 + 222 + 222 + 556) / 100, 6);
    expect(textWidth('ab', 10, 'mono')).toBe(12);
    const cut = clip('A very long name that will not fit', 4, 30);
    expect(cut.endsWith('…')).toBe(true);
    expect(textWidth(cut, 4)).toBeLessThanOrEqual(30);
    expect(clip('short', 4, 30)).toBe('short');
  });

  it('draws arcs that are round', () => {
    const on = (d: Seg[]): void => {
      let x = 0, y = 0;
      for (const s of d) {
        if (s[0] === 'M') [, x, y] = s;
        if (s[0] !== 'C') continue;
        const [, ax, ay, bx, by, ex, ey] = s;
        for (let t = 0; t <= 1; t += 0.1) {
          const u = 1 - t, px = u ** 3 * x + 3 * u * u * t * ax + 3 * u * t * t * bx + t ** 3 * ex, py = u ** 3 * y + 3 * u * u * t * ay + 3 * u * t * t * by + t ** 3 * ey;
          expect(Math.hypot(px - 5, py - 7)).toBeCloseTo(3, 2);
        }
        [x, y] = [ex, ey];
      }
    };
    on(arc(5, 7, 3, 0, 0));
    on(arc(5, 7, 3, 30, 250));
    // Counter-clockwise as seen on the page: from the right by way of the top.
    const q = arc(0, 0, 1, 0, 90);
    expect((q[1] as number[]).slice(5)).toEqual([expect.closeTo(0, 9), expect.closeTo(-1, 9)]);
  });
});

describe('what is on the pages', () => {
  it('shows every part, value and net name of the schematic', () => {
    const p = sampleProject(), page = projectPages(p, opts({ board: false, parts: false }))[0], t = texts(page);
    for (const c of p.sheets[0].components) if (!c.ref.startsWith('#')) expect(t).toEqual(expect.arrayContaining([c.ref, c.value]));
    for (const l of p.sheets[0].labels) expect(t).toContain(l.name);
    expect(t).toEqual(expect.arrayContaining([p.name, 'Page 1 of 1']));
    // Nothing runs over the frame.
    const all = extent(page, () => true);
    expect(all.x1).toBeGreaterThanOrEqual(9.9);
    expect(all.x2).toBeLessThanOrEqual(PAPERS.A4.w - 9.9);
    expect(all.y2).toBeLessThanOrEqual(PAPERS.A4.h - 9.9);
  });

  it('has a page for every sheet that holds something', () => {
    const p = produce(sampleProject(), (d) => {
      d.sheets.push({ ...structuredClone(sampleProject().sheets[0]), id: 's2', name: 'Second' }, { ...newProject().sheets[0], id: 's3', name: 'Empty' });
    });
    const pages = projectPages(p, opts({ board: false, parts: false }));
    expect(pages.map((q) => q.title)).toEqual([p.sheets[0].name, 'Second']);
    expect(texts(pages[1])).toContain('Page 2 of 2');
    expect(projectPages(newProject(), opts())).toEqual([]);
  });

  it('draws the board to the scale it says, and from below turned over', () => {
    const p: Project = produce(SUPPLIES['step-down'](), (d) => {
      d.board.components.forEach((c, i) => Object.assign(c, { x: 4 + (i % 5) * 5, y: 4 + Math.floor(i / 5) * 5, side: c.ref === 'R1' ? 'bottom' : 'top' }));
    });
    const b = outlineBBox(p.board.outline), w = b.x2 - b.x1;
    const [top, bottom] = projectPages(p, opts({ schematic: false, parts: false }));
    for (const [page, side] of [[top, 'above'], [bottom, 'below']] as const) {
      const k = Number(new RegExp(`seen from ${side}, (\\d+) : 1`).exec(page.title)![1]);
      const edge = extent(page, (i) => i.stroke === '#000000');
      expect(edge.x2 - edge.x1).toBeCloseTo(w * k, 1);
      expect(edge.y2 - edge.y1).toBeCloseTo((b.y2 - b.y1) * k, 1);
      for (const c of p.board.components) {
        const name = page.items.find((i) => i.kind === 'text' && i.text === c.ref);
        expect(!!name, `${c.ref} ${side}`).toBe((c.side === 'bottom') === (side === 'below'));
        if (name?.kind !== 'text') continue;
        const x = side === 'above' ? edge.x1 + (c.x - b.x1) * k : edge.x2 - (c.x - b.x1) * k;
        expect(name.x).toBeCloseTo(x, 1);
        expect(name.y).toBeCloseTo(edge.y1 + (c.y - b.y1) * k, 1);
      }
    }
  });

  it('lists the parts to buy over as many pages as it takes, without those left out', () => {
    const p = produce(sampleProject(), (d) => {
      d.board.components = Array.from({ length: 120 }, (_, i) => ({ ...d.board.components[0], id: `x${i}`, ref: `R${i + 1}`, value: i < 60 ? '10k' : `${i}k`, dnp: i === 119 }));
    });
    const pages = projectPages(p, opts({ schematic: false, board: false }));
    expect(pages.length).toBeGreaterThan(1);
    const t = pages.flatMap(texts);
    expect(t.filter((x) => x === 'References')).toHaveLength(pages.length);
    expect(t).not.toContain('R120');
    const refs = new Set(t.join(', ').match(/\bR\d+\b/g));
    for (let i = 1; i < 120; i++) expect(refs.has(`R${i}`)).toBe(true);
    for (const page of pages) for (const i of page.items) if (i.kind === 'text') expect(i.y).toBeLessThan(PAPERS.A4.h - 10);
  });

  it('uses no colour when asked not to', () => {
    const grey = (c?: string) => !c || /^#(..)\1\1$/.test(c);
    for (const page of projectPages(sampleProject(), opts({ black: true }))) for (const i of page.items) expect(i.kind === 'text' ? grey(i.color) : grey(i.stroke) && grey(i.fill)).toBe(true);
  });

  it('looks the same in the preview', () => {
    const [page] = projectPages(sampleProject(), opts());
    const svg = toSvg({ ...page, items: [...page.items, { kind: 'text', x: 1, y: 1, text: '<b> & "x"', size: 2 }] });
    expect(svg).toContain('&lt;b&gt; &amp; &quot;x&quot;');
    expect(svg).not.toMatch(/NaN|undefined/);
    expect(svg.match(/<text /g)).toHaveLength(texts(page).length + 1);
  });

  it('starts with the paper of the country', () => {
    expect(['en-US', 'es-MX', 'es-ES', 'de', 'en-GB'].map(homePaper)).toEqual(['Letter', 'Letter', 'A4', 'A4', 'A4']);
  });
});
