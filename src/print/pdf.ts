// A small PDF writer: vector lines, filled shapes and text in the fonts every
// reader has built in, so nothing has to be embedded. Pages are described in
// millimetres with Y down, like everything else here, and can also be turned
// into SVG for a preview that shows exactly what will be on paper.
import { strToU8, zlibSync } from 'fflate';

/** Move, line, Bezier curve, close. */
export type Seg = ['M', number, number] | ['L', number, number] | ['C', number, number, number, number, number, number] | ['Z'];
export type Font = 'sans' | 'bold' | 'mono';

export type Item =
  | { kind: 'path'; d: Seg[]; stroke?: string; width?: number; fill?: string; dash?: [number, number] }
  | { kind: 'text'; x: number; y: number; text: string; size: number; font?: Font; color?: string; anchor?: 'start' | 'middle' | 'end'; rot?: number; overline?: boolean };

export interface Page {
  /** Paper size, mm. */
  w: number;
  h: number;
  title: string;
  items: Item[];
}

// ------------------------------------------------------------------ shapes

export const line = (x1: number, y1: number, x2: number, y2: number): Seg[] => [['M', x1, y1], ['L', x2, y2]];
export function poly(pts: number[], close = false): Seg[] {
  const out: Seg[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) out.push([i ? 'L' : 'M', pts[i], pts[i + 1]]);
  if (close && out.length) out.push(['Z']);
  return out;
}
export const rect = (x: number, y: number, w: number, h: number): Seg[] => poly([x, y, x + w, y, x + w, y + h, x, y + h], true);
/** Arc from angle a0 to a1, degrees counter-clockwise as seen on the page. A full circle when they are the same. */
export function arc(cx: number, cy: number, r: number, a0: number, a1: number): Seg[] {
  let sweep = (((a1 - a0) % 360) + 360) % 360;
  const full = sweep < 1e-9;
  if (full) sweep = 360;
  const n = Math.ceil(sweep / 90), step = (sweep / n) * (Math.PI / 180), k = (4 / 3) * Math.tan(step / 4);
  let a = (a0 * Math.PI) / 180;
  const out: Seg[] = [['M', cx + r * Math.cos(a), cy - r * Math.sin(a)]];
  for (let i = 0; i < n; i++) {
    const b = a + step;
    out.push(['C', cx + r * (Math.cos(a) - k * Math.sin(a)), cy - r * (Math.sin(a) + k * Math.cos(a)), cx + r * (Math.cos(b) + k * Math.sin(b)), cy - r * (Math.sin(b) - k * Math.cos(b)), cx + r * Math.cos(b), cy - r * Math.sin(b)]);
    a = b;
  }
  if (full) out.push(['Z']);
  return out;
}
export const circle = (cx: number, cy: number, r: number): Seg[] => arc(cx, cy, r, 0, 0);

// -------------------------------------------------------------------- text

/** Widths of the printable ASCII characters in Helvetica and Helvetica-Bold, in thousandths of the size. */
const SANS = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
/** Characters outside Latin-1 that the standard text encoding has anyway. */
const CODES: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‰': 0x89, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99, 'μ': 0xb5, '−': 0x2d, '\t': 0x20 };
/** Widths of the Latin-1 characters that differ much from a digit. */
const WIDE: Record<number, number> = { 0x80: 556, 0x85: 1000, 0x91: 222, 0x92: 222, 0x93: 333, 0x94: 333, 0x95: 350, 0x97: 1000, 0x99: 1000, 0xa0: 278, 0xb0: 400, 0xb2: 333, 0xb3: 333, 0xb5: 556, 0xb7: 278, 0xb9: 333, 0xcc: 278, 0xcd: 278, 0xce: 278, 0xcf: 278, 0xec: 278, 0xed: 278, 0xee: 278, 0xef: 278 };
/** The ohm sign, Greek letters and arrows live in the Symbol font: character, its code there and its width. */
const GREEK: Record<number, [code: number, width: number]> = { 0x3a9: [0x57, 768], 0x2126: [0x57, 768], 0x394: [0x44, 612], 0x3b1: [0x61, 631], 0x3b2: [0x62, 549], 0x3c0: [0x70, 549], 0x3b8: [0x71, 521], 0x3bb: [0x6c, 549], 0x3c6: [0x66, 521], 0x2264: [0xa3, 549], 0x2265: [0xb3, 549], 0x2248: [0xbb, 549], 0x221a: [0xd6, 549], 0x2190: [0xac, 987], 0x2192: [0xae, 987], 0x2194: [0xab, 1042] };

interface Run {
  font: Font | 'symbol';
  codes: number[];
  /** In thousandths of the size. */
  width: number;
}

/** Split a text into pieces of one font each, with the character codes a reader understands. */
function runs(text: string, font: Font): Run[] {
  const out: Run[] = [];
  const add = (f: Run['font'], code: number, width: number): void => {
    const last = out[out.length - 1];
    if (last?.font === f) {
      last.codes.push(code);
      last.width += width;
    } else out.push({ font: f, codes: [code], width });
  };
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (GREEK[cp]) {
      add('symbol', ...GREEK[cp]);
      continue;
    }
    const code = CODES[ch] ?? (cp >= 0x20 && cp < 0x7f || cp >= 0xa0 && cp <= 0xff ? cp : 0x3f);
    const table = font === 'bold' ? BOLD : SANS;
    add(font, code, font === 'mono' ? 600 : table[code - 0x20] ?? WIDE[code] ?? (code >= 0xc0 && code <= 0xde ? 722 : 556));
  }
  return out;
}

/** Width of a text, mm. */
export const textWidth = (text: string, size: number, font: Font = 'sans'): number => (runs(text, font).reduce((s, r) => s + r.width, 0) / 1000) * size;

/** Cut a text so that it fits, with three dots where it was cut. */
export function clip(text: string, size: number, width: number, font: Font = 'sans'): string {
  if (textWidth(text, size, font) <= width) return text;
  let s = text;
  while (s.length > 1 && textWidth(`${s}…`, size, font) > width) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

// --------------------------------------------------------------------- PDF

const K = 72 / 25.4;
const n = (v: number): string => {
  const s = (Math.abs(v) < 5e-5 ? 0 : v).toFixed(4);
  return s.replace(/\.?0+$/, '');
};
const rgb = (hex: string): string => [1, 3, 5].map((i) => n(parseInt(hex.slice(i, i + 2), 16) / 255)).join(' ');
const FONT_NAMES: Record<Run['font'], string> = { sans: 'F1', bold: 'F2', mono: 'F3', symbol: 'F4' };

/** Where a text starts, and the direction it runs in, for its anchor and rotation. */
function textStart(t: Extract<Item, { kind: 'text' }>, width: number): { x: number; y: number; ux: number; uy: number } {
  const a = ((t.rot ?? 0) * Math.PI) / 180, ux = Math.cos(a), uy = -Math.sin(a);
  const back = t.anchor === 'middle' ? width / 2 : t.anchor === 'end' ? width : 0;
  // Given is the middle of the line of text, as on screen; capitals are about 0.72 of the size high.
  const down = 0.36 * t.size;
  return { x: t.x - ux * back - uy * down, y: t.y - uy * back + ux * down, ux, uy };
}

function content(page: Page): string {
  const out: string[] = [`${n(K)} 0 0 ${n(-K)} 0 ${n(page.h * K)} cm`, '1 J 1 j'];
  let stroke = '', fill = '', width = -1, dash = '';
  const setFill = (c: string): void => {
    if (c !== fill) out.push(`${rgb(c)} rg`);
    fill = c;
  };
  for (const it of page.items) {
    if (it.kind === 'path') {
      if (!it.d.length || (!it.stroke && !it.fill)) continue;
      if (it.fill) setFill(it.fill);
      if (it.stroke) {
        if (it.stroke !== stroke) out.push(`${rgb(it.stroke)} RG`);
        stroke = it.stroke;
        const w = it.width ?? 0.2, d = it.dash ? `[${it.dash.map(n).join(' ')}] 0 d` : '[] 0 d';
        if (w !== width) out.push(`${n(w)} w`);
        if (d !== dash && (dash || it.dash)) out.push(d);
        width = w;
        dash = d;
      }
      const path = it.d.map((s) => (s[0] === 'Z' ? 'h' : `${s.slice(1).map((v) => n(v as number)).join(' ')} ${s[0] === 'M' ? 'm' : s[0] === 'L' ? 'l' : 'c'}`)).join(' ');
      out.push(`${path} ${it.fill && it.stroke ? 'B*' : it.fill ? 'f*' : 'S'}`);
      continue;
    }
    if (!it.text) continue;
    const parts = runs(it.text, it.font ?? 'sans'), total = (parts.reduce((s, r) => s + r.width, 0) / 1000) * it.size;
    const { x, y, ux, uy } = textStart(it, total);
    setFill(it.color ?? '#000000');
    // The page is turned over to have Y down, so the letters are turned back.
    out.push('BT', `${n(ux)} ${n(uy)} ${n(uy)} ${n(-ux)} ${n(x)} ${n(y)} Tm`);
    for (const r of parts) out.push(`/${FONT_NAMES[r.font]} ${n(it.size)} Tf <${r.codes.map((c) => c.toString(16).padStart(2, '0')).join('')}> Tj`);
    out.push('ET');
    if (it.overline) {
      const up = 0.85 * it.size;
      if ((it.color ?? '#000000') !== stroke) out.push(`${rgb(it.color ?? '#000000')} RG`);
      stroke = it.color ?? '#000000';
      width = it.size * 0.07;
      out.push(`${n(width)} w ${n(x + uy * up)} ${n(y - ux * up)} m ${n(x + uy * up + ux * total)} ${n(y - ux * up + uy * total)} l S`);
    }
  }
  return out.join('\n');
}

/** A text as PDF stores it, in UTF-16 so that any name survives. */
const pdfText = (s: string): string => `<feff${[...s].flatMap((ch) => [...Array(ch.length).keys()].map((i) => ch.charCodeAt(i))).map((c) => c.toString(16).padStart(4, '0')).join('')}>`;

export function toPdf(pages: Page[], info: { title: string; date?: Date }): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [];
  const put = (data: string | Uint8Array): void => {
    const b = typeof data === 'string' ? strToU8(data, true) : data;
    chunks.push(b);
    size += b.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array): void => {
    offsets[id] = size;
    put(`${id} 0 obj\n${body}\n`);
    if (stream) {
      put('stream\n');
      put(stream);
      put('\nendstream\n');
    }
    put('endobj\n');
  };
  // The comment with high bytes tells transfer programs that the file is binary.
  put('%PDF-1.4\n%âãÏÓ\n');
  const first = 8;
  const pageId = (i: number): number => first + i * 2;
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] >>`);
  (['Helvetica', 'Helvetica-Bold', 'Courier'] as const).forEach((f, i) => object(3 + i, `<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
  object(6, '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>');
  const d = info.date ?? new Date(), two = (v: number): string => String(v).padStart(2, '0');
  object(7, `<< /Title ${pdfText(info.title)} /Creator (Circuit Studio) /Producer (Circuit Studio) /CreationDate (D:${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}) >>`);
  pages.forEach((p, i) => {
    const data = zlibSync(strToU8(content(p), true), { level: 6 });
    object(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(p.w * K)} ${n(p.h * K)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`);
    object(pageId(i) + 1, `<< /Length ${data.length} /Filter /FlateDecode >>`, data);
  });
  const start = size, count = first + pages.length * 2;
  put(`xref\n0 ${count}\n0000000000 65535 f \n${Array.from({ length: count - 1 }, (_, i) => `${String(offsets[i + 1]).padStart(10, '0')} 00000 n \n`).join('')}`);
  put(`trailer\n<< /Size ${count} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${start}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ----------------------------------------------------------------- preview

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The same page as SVG, for the preview. */
export function toSvg(page: Page): string {
  const body = page.items.map((it) => {
    if (it.kind === 'path') {
      const d = it.d.map((s) => (s[0] === 'Z' ? 'Z' : `${s[0]}${s.slice(1).map((v) => n(v as number)).join(' ')}`)).join('');
      return `<path d="${d}" fill="${it.fill ?? 'none'}" fill-rule="evenodd"${it.stroke ? ` stroke="${it.stroke}" stroke-width="${n(it.width ?? 0.2)}" stroke-linecap="round" stroke-linejoin="round"${it.dash ? ` stroke-dasharray="${it.dash.map(n).join(' ')}"` : ''}` : ''}/>`;
    }
    const width = textWidth(it.text, it.size, it.font), { x, y } = textStart(it, width);
    const family = it.font === 'mono' ? 'Courier New, Courier, monospace' : 'Helvetica, Arial, sans-serif';
    return `<text x="${n(x)}" y="${n(y)}" font-size="${n(it.size)}" font-family="${family}"${it.font === 'bold' ? ' font-weight="bold"' : ''} fill="${it.color ?? '#000000'}"${it.overline ? ' text-decoration="overline"' : ''}${width > 0 ? ` textLength="${n(width)}" lengthAdjust="spacingAndGlyphs"` : ''}${it.rot ? ` transform="rotate(${n(-it.rot)} ${n(x)} ${n(y)})"` : ''} xml:space="preserve">${esc(it.text)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(page.w)} ${n(page.h)}"><rect width="${n(page.w)}" height="${n(page.h)}" fill="#ffffff"/>${body.join('')}</svg>`;
}
