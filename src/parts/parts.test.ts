// Supplier parts: search mapping and EasyEDA -> library conversion.
//
// Everything here runs offline against real API responses saved in
// ./fixtures (fetched 2026-12-05 from the EasyEDA component endpoint), except
// the two "live" blocks at the end, which only run when LIVE_TESTS is set.
//
// Where the expected package dimensions come from is stated next to each
// number. JEDEC / EIA figures and the KiCad land patterns are quoted from
// memory of those documents, not re-read during this work.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCH_GRID } from '../core/build';
import { rotatePt } from '../core/geom';
import type { FootprintDef, Pad, SymbolDef } from '../core/types';
import { getBuiltinFootprint, getBuiltinSymbol } from '../library';
import { coilFootprint, POWER_INDUCTORS } from '../library/footprints';
import {
  convertEasyedaFootprint, convertEasyedaPart, convertEasyedaSymbol, easyeda3dInfo, EASYEDA_UNIT, fetchLcscPart,
  normalizeLcscId, padBox, SYMBOL_GRID,
} from './easyeda';
import { jlcProvider, packageMatches, parseLcscNumber, parsePriceBreaks, toPartResult } from './jlcsearch';
import { fetchJson, HttpError } from './net';
import type { CadPart } from './types';

// ----------------------------------------------------------------- helpers

type Json = Record<string, any>;

const cache = new Map<string, Json>();
function fixture(id: string): Json {
  let j = cache.get(id);
  if (!j) {
    j = JSON.parse(readFileSync(new URL(`./fixtures/${id}.json`, import.meta.url), 'utf8')) as Json;
    cache.set(id, j);
  }
  return j;
}
const cad = (id: string): CadPart => convertEasyedaPart(fixture(id));

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;
const pad = (fp: FootprintDef, n: string): Pad => {
  const p = fp.pads.find((x) => x.number === n);
  if (!p) throw new Error(`${fp.id} has no pad ${n}`);
  return p;
};
const copperPads = (fp: FootprintDef): Pad[] => fp.pads.filter((p) => p.type !== 'npth');

function extent(pads: Pad[]): { x1: number; y1: number; x2: number; y2: number; w: number; h: number; cx: number; cy: number } {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of pads) {
    const b = padBox(p);
    x1 = Math.min(x1, b.x1); y1 = Math.min(y1, b.y1); x2 = Math.max(x2, b.x2); y2 = Math.max(y2, b.y2);
  }
  return { x1, y1, x2, y2, w: x2 - x1, h: y2 - y1, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
}

/** Corner points of a rectangular pad from its centre, size and rotation. */
function corners(p: Pad): number[][] {
  const out: number[][] = [];
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const q = rotatePt((sx * p.w) / 2, (sy * p.h) / 2, p.rot ?? 0);
    out.push([p.x + q.x, p.y + q.y]);
  }
  return out;
}
const sortPts = (pts: number[][]): number[][] => [...pts].sort((a, b) => Math.round(a[0] * 100) - Math.round(b[0] * 100) || a[1] - b[1]);

/** Extent of everything a symbol draws. */
function symbolBox(s: SymbolDef): { x1: number; y1: number; x2: number; y2: number } {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const add = (x: number, y: number): void => {
    x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
  };
  for (const sh of s.shapes) {
    if (sh.kind === 'rect') {
      add(sh.x, sh.y);
      add(sh.x + sh.w, sh.y + sh.h);
    } else if (sh.kind === 'line') {
      for (let i = 0; i < sh.pts.length; i += 2) add(sh.pts[i], sh.pts[i + 1]);
    } else if (sh.kind === 'circle') {
      add(sh.cx - sh.r, sh.cy - sh.r);
      add(sh.cx + sh.r, sh.cy + sh.r);
    } else if (sh.kind === 'arc') {
      // Counter-clockwise on screen from a0 to a1.
      const sweep = ((sh.a1 - sh.a0) % 360 + 360) % 360 || 360;
      for (let i = 0; i <= 32; i++) {
        const q = rotatePt(sh.r, 0, sh.a0 + (sweep * i) / 32);
        add(sh.cx + q.x, sh.cy + q.y);
      }
    }
  }
  return { x1, y1, x2, y2 };
}

const report: string[] = [];
const say = (line: string): void => void report.push(line);

// --------------------------------------------- what each fixture must be

interface Expected {
  id: string;
  what: string;
  mpn: string;
  prefix: string;
  footprintId: string;
  /** Pads with copper / drilled holes without copper. */
  pads: number;
  npth: number;
  pins: number;
  smd: boolean;
}

const PARTS: Expected[] = [
  { id: 'C25804', what: '0603 resistor', mpn: '0603WAF1002T5E', prefix: 'R', footprintId: 'easyeda:R0603', pads: 2, npth: 0, pins: 2, smd: true },
  { id: 'C7593', what: 'SOIC-8 IC (NE555)', mpn: 'NE555DR', prefix: 'U', footprintId: 'easyeda:SOIC-8_L4.9-W3.9-P1.27-LS6.0-BL', pads: 8, npth: 0, pins: 8, smd: true },
  { id: 'C20526', what: 'SOT-23 transistor (MMBT3904)', mpn: 'MMBT3904(RANGE:100-300)', prefix: 'Q', footprintId: 'easyeda:SOT-23-3_L2.9-W1.3-P1.90-LS2.4-BR', pads: 3, npth: 0, pins: 3, smd: true },
  { id: 'C6186', what: 'SOT-223 regulator (AMS1117-3.3)', mpn: 'AMS1117-3.3', prefix: 'U', footprintId: 'easyeda:SOT-223-3_L6.5-W3.4-P2.30-LS7.0-BR', pads: 4, npth: 0, pins: 4, smd: true },
  { id: 'C2040', what: 'RP2040, QFN-56', mpn: 'RP2040', prefix: 'U', footprintId: 'easyeda:LQFN-56_L7.0-W7.0-P0.4-EP', pads: 57, npth: 0, pins: 57, smd: true },
  { id: 'C124378', what: 'pin header 1x4, through hole', mpn: 'B-2100S04P-A110', prefix: 'H', footprintId: 'easyeda:HDR-TH_4P-P2.54-V-M', pads: 4, npth: 0, pins: 4, smd: false },
  { id: 'C47344175', what: 'electrolytic capacitor, through hole', mpn: 'ERG25V100M6X11', prefix: 'C', footprintId: 'easyeda:CAP-TH_BD6.3-P2.50-D0.5-FD', pads: 2, npth: 0, pins: 2, smd: false },
  { id: 'C165948', what: 'USB-C receptacle with mounting slots', mpn: 'TYPE-C-31-M-12', prefix: 'USBC', footprintId: 'easyeda:USB-C_SMD-TYPE-C-31-M-12_1', pads: 16, npth: 2, pins: 16, smd: true },
  { id: 'C2286', what: '0603 LED', mpn: 'KT-0603R', prefix: 'LED', footprintId: 'easyeda:LED-SMD_L1.6-W0.8-R-RD', pads: 2, npth: 0, pins: 2, smd: true },
  { id: 'C1046', what: '0805 inductor', mpn: 'SDFL2012S100KTF', prefix: 'L', footprintId: 'easyeda:L0805', pads: 2, npth: 0, pins: 2, smd: true },
  { id: 'C71035', what: 'SOIC-14 quad op-amp (LM324)', mpn: 'LM324DT', prefix: 'U', footprintId: 'easyeda:SOIC-14_L8.7-W3.9-P1.27-LS6.0-BL', pads: 14, npth: 0, pins: 14, smd: true },
  { id: 'C485916', what: 'VQFN-HR-12 power multiplexer (TPS2121)', mpn: 'TPS2121RUXR', prefix: 'U', footprintId: 'easyeda:VQFN-HR-12_L2.5-W2.0-P0.50-BL', pads: 12, npth: 0, pins: 12, smd: true },
];

describe('fixtures', () => {
  it('uses the same grid as the schematic editor', () => {
    expect(SYMBOL_GRID).toBe(SCH_GRID);
    expect(EASYEDA_UNIT).toBe(0.254);
  });

  it.each(PARTS)('$id is the part it is meant to be ($what)', (e) => {
    const r = fixture(e.id).result;
    expect(fixture(e.id).success).toBe(true);
    expect(r.lcsc.number).toBe(e.id);
    expect(r.dataStr.head.c_para['Supplier Part']).toBe(e.id);
    expect(r.dataStr.head.c_para['Manufacturer Part']).toBe(e.mpn);
    expect(`easyeda:${r.packageDetail.title}`).toBe(e.footprintId);
  });
});

// ------------------------------------------------- checks every part gets

describe.each(PARTS)('$id $what', (e) => {
  const c = cad(e.id);
  const { symbol: sym, footprint: fp, part } = c;

  it('has the expected identity', () => {
    expect(sym.id).toBe(`lcsc:${e.id}`);
    expect(sym.source).toBe('easyeda');
    expect(sym.refPrefix).toBe(e.prefix);
    expect(sym.defaultValue).toBe(e.mpn);
    expect(sym.defaultFootprint).toBe(e.footprintId);
    expect(fp.id).toBe(e.footprintId);
    expect(fp.source).toBe('easyeda');
    expect(fp.smd).toBe(e.smd);
    expect(part).toMatchObject({ supplier: 'LCSC', sku: e.id, mpn: e.mpn });
    expect(part.package).toBe(e.footprintId.replace('easyeda:', ''));
    expect(part.url).toMatch(/^https:\/\/(www\.)?lcsc\.com\//);
    expect(part.datasheet).toBe(`https://www.lcsc.com/datasheet/${e.id}.pdf`);
    expect(part.manufacturer).toBeTruthy();
  });

  it('has the expected number of pins and pads', () => {
    expect(sym.pins).toHaveLength(e.pins);
    expect(copperPads(fp)).toHaveLength(e.pads);
    expect(fp.pads.filter((p) => p.type === 'npth')).toHaveLength(e.npth);
    expect(new Set(sym.pins.map((p) => p.number)).size).toBe(e.pins);
    expect(new Set(copperPads(fp).map((p) => p.number)).size).toBe(e.pads);
  });

  it('maps every symbol pin to a pad and every pad to a pin', () => {
    const pads = new Set(copperPads(fp).map((p) => p.number));
    const pins = new Set(sym.pins.map((p) => p.number));
    for (const n of pins) expect(pads.has(n), `pin ${n} has no pad`).toBe(true);
    for (const n of pads) expect(pins.has(n), `pad ${n} has no pin`).toBe(true);
    expect((c.warnings ?? []).filter((w) => /without a (footprint pad|symbol pin)/.test(w))).toEqual([]);
  });

  it('keeps the pin numbers and names of the source', () => {
    // Read the raw strings independently of the converter's parser.
    const raw = (fixture(e.id).result.dataStr.shape as string[]).filter((s) => s.startsWith('P~'));
    expect(raw).toHaveLength(sym.pins.length);
    for (const s of raw) {
      const seg = s.split('^^');
      const number = seg[4].split('~')[4];
      const name = seg[3].split('~')[4];
      const pin = sym.pins.find((p) => p.number === number);
      expect(pin, `pin ${number}`).toBeDefined();
      expect(pin?.name).toBe(name);
      // The simulation pin number equals the displayed one in every fixture.
      expect(seg[0].split('~')[3]).toBe(number);
    }
  });

  it('puts every pin on the 1.27 mm grid', () => {
    for (const p of sym.pins) {
      expect(Math.abs(p.x / SCH_GRID - Math.round(p.x / SCH_GRID)), `pin ${p.number} x=${p.x}`).toBeLessThan(1e-6);
      expect(Math.abs(p.y / SCH_GRID - Math.round(p.y / SCH_GRID)), `pin ${p.number} y=${p.y}`).toBeLessThan(1e-6);
    }
    expect((c.warnings ?? []).filter((w) => /off the 1\.27 mm grid/.test(w))).toEqual([]);
  });

  it('keeps the pins where the source has them, relative to each other', () => {
    const raw = (fixture(e.id).result.dataStr.shape as string[]).filter((s) => s.startsWith('P~'));
    const src = raw.map((s) => {
      const f = s.split('^^')[0].split('~');
      return { number: s.split('^^')[4].split('~')[4], x: Number(f[4]) * EASYEDA_UNIT, y: Number(f[5]) * EASYEDA_UNIT };
    });
    const a = src[0];
    const pa = sym.pins.find((p) => p.number === a.number)!;
    for (const b of src) {
      const pb = sym.pins.find((p) => p.number === b.number)!;
      expect(pb.x - pa.x).toBeCloseTo(b.x - a.x, 4);
      expect(pb.y - pa.y).toBeCloseTo(b.y - a.y, 4);
    }
  });

  it('points every pin from its connection point toward the body', () => {
    const box = symbolBox(sym);
    const cx = (box.x1 + box.x2) / 2, cy = (box.y1 + box.y2) / 2;
    for (const p of sym.pins) {
      expect([0, 90, 180, 270]).toContain(p.dir);
      expect(p.length).toBeGreaterThan(0);
      const d = rotatePt(p.length, 0, p.dir);
      const ix = p.x + d.x, iy = p.y + d.y;
      // The inner end touches the drawing; the connection point is further out.
      const tol = 0.3;
      expect(ix >= box.x1 - tol && ix <= box.x2 + tol && iy >= box.y1 - tol && iy <= box.y2 + tol, `pin ${p.number} inner end (${ix}, ${iy}) is outside the body`).toBe(true);
      expect(Math.hypot(p.x - cx, p.y - cy), `pin ${p.number} points away from the body`).toBeGreaterThan(Math.hypot(ix - cx, iy - cy));
      const outside = p.x <= box.x1 + 1e-6 || p.x >= box.x2 - 1e-6 || p.y <= box.y1 + 1e-6 || p.y >= box.y2 - 1e-6;
      expect(outside, `pin ${p.number} connection point is inside the body`).toBe(true);
    }
  });

  it('is roughly centred on the footprint origin', () => {
    const ex = extent(copperPads(fp));
    expect(Math.abs(ex.cx), `pad centre x ${ex.cx}`).toBeLessThanOrEqual(Math.max(0.1, ex.w * 0.03));
    expect(Math.abs(ex.cy), `pad centre y ${ex.cy}`).toBeLessThanOrEqual(Math.max(0.1, ex.h * 0.03));
  });

  it('reproduces the pad outlines given in the source', () => {
    const pd = fixture(e.id).result.packageDetail.dataStr;
    const hx = Number(pd.head.x), hy = Number(pd.head.y);
    let checked = 0;
    for (const s of pd.shape as string[]) {
      if (!s.startsWith('PAD~')) continue;
      const f = s.split('~');
      const p = pad(fp, f[8]);
      const pts = f[10].trim().split(/\s+/).map(Number);
      // Centre.
      expect(p.x).toBeCloseTo((Number(f[2]) - hx) * EASYEDA_UNIT, 3);
      expect(p.y).toBeCloseTo((Number(f[3]) - hy) * EASYEDA_UNIT, 3);
      if (f[1] === 'RECT' && pts.length === 8) {
        // The source lists the four corners; ours must be the same four points.
        const want = sortPts([0, 2, 4, 6].map((i) => [(pts[i] - hx) * EASYEDA_UNIT, (pts[i + 1] - hy) * EASYEDA_UNIT]));
        const got = sortPts(corners(p));
        for (let i = 0; i < 4; i++) {
          expect(got[i][0], `pad ${p.number} corner ${i} x`).toBeCloseTo(want[i][0], 2);
          expect(got[i][1], `pad ${p.number} corner ${i} y`).toBeCloseTo(want[i][1], 2);
        }
        checked++;
      } else if (f[1] === 'OVAL' && pts.length === 4) {
        // The source lists the two ends of the long axis.
        const b = padBox(p);
        const r = Math.min(p.w, p.h) / 2;
        const xs = [(pts[0] - hx) * EASYEDA_UNIT, (pts[2] - hx) * EASYEDA_UNIT];
        const ys = [(pts[1] - hy) * EASYEDA_UNIT, (pts[3] - hy) * EASYEDA_UNIT];
        expect(b.x1).toBeCloseTo(Math.min(...xs) - r, 2);
        expect(b.x2).toBeCloseTo(Math.max(...xs) + r, 2);
        expect(b.y1).toBeCloseTo(Math.min(...ys) - r, 2);
        expect(b.y2).toBeCloseTo(Math.max(...ys) + r, 2);
        checked++;
      } else if (f[1] === 'ELLIPSE') {
        expect(p.shape).toBe('circle');
        expect(p.w).toBeCloseTo(Number(f[4]) * EASYEDA_UNIT, 3);
        checked++;
      } else if (f[1] === 'POLYGON') {
        const xs = pts.filter((_, i) => i % 2 === 0).map((v) => (v - hx) * EASYEDA_UNIT);
        const ys = pts.filter((_, i) => i % 2 === 1).map((v) => (v - hy) * EASYEDA_UNIT);
        const b = padBox(p);
        expect(b.x1).toBeCloseTo(Math.min(...xs), 3);
        expect(b.x2).toBeCloseTo(Math.max(...xs), 3);
        expect(b.y1).toBeCloseTo(Math.min(...ys), 3);
        expect(b.y2).toBeCloseTo(Math.max(...ys), 3);
        checked++;
      }
    }
    expect(checked).toBe(e.pads);
  });

  it('has silkscreen, a fab outline, a courtyard around everything and a reference text', () => {
    const silk = fp.graphics.filter((g) => g.layer === 'silk');
    const fab = fp.graphics.filter((g) => g.layer === 'fab');
    const crt = fp.graphics.filter((g) => g.layer === 'courtyard');
    expect(silk.some((g) => g.kind !== 'text')).toBe(true);
    expect(fab.some((g) => g.kind === 'poly' || g.kind === 'line')).toBe(true);
    expect(silk.filter((g) => g.kind === 'text' && g.text === '%R')).toHaveLength(1);
    expect(crt).toHaveLength(4);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const g of crt) {
      if (g.kind !== 'line') throw new Error('courtyard must be made of lines');
      x1 = Math.min(x1, g.x1, g.x2); x2 = Math.max(x2, g.x1, g.x2); y1 = Math.min(y1, g.y1, g.y2); y2 = Math.max(y2, g.y1, g.y2);
    }
    const ex = extent(fp.pads);
    expect(x1).toBeLessThanOrEqual(ex.x1 - 0.24);
    expect(y1).toBeLessThanOrEqual(ex.y1 - 0.24);
    expect(x2).toBeGreaterThanOrEqual(ex.x2 + 0.24);
    expect(y2).toBeGreaterThanOrEqual(ex.y2 + 0.24);
    // The reference sits above everything else.
    const ref = silk.find((g) => g.kind === 'text');
    if (ref?.kind === 'text') expect(ref.y).toBeLessThan(y1 + 0.25);
    // Nothing is NaN or absurdly far away.
    for (const g of fp.graphics) {
      const coords = g.kind === 'line' ? [g.x1, g.y1, g.x2, g.y2] : g.kind === 'poly' ? g.pts : g.kind === 'text' ? [g.x, g.y] : [g.cx, g.cy, g.r];
      for (const v of coords) expect(Math.abs(v), JSON.stringify(g).slice(0, 120)).toBeLessThan(40);
      if (g.kind !== 'text') {
        expect(g.width).toBeGreaterThanOrEqual(0);
        expect(g.width).toBeLessThan(1.5);
      }
    }
    expect(JSON.stringify(c)).not.toMatch(/null|NaN|Infinity/);
  });

  it('has a body box and a mesh reference', () => {
    expect(fp.model?.solids).toHaveLength(1);
    const s = fp.model!.solids[0];
    if (s.kind !== 'box') throw new Error('expected a box');
    expect(s.w).toBeGreaterThan(0.3);
    expect(s.l).toBeGreaterThan(0.3);
    expect(s.h).toBeGreaterThan(0.2);
    expect(s.h).toBeLessThan(15);
    expect(fp.model?.meshRef?.provider).toBe('easyeda');
    expect(fp.model?.meshRef?.uuid).toMatch(/^[0-9a-f]{32}$/);
    // The mesh id is the outline node's uuid, not head.uuid_3d (which answers 404).
    expect(easyeda3dInfo(fixture(e.id))?.uuid).toBe(fp.model?.meshRef?.uuid);
  });
});

// ------------------------------------------ package dimensions, part by part

describe('package dimensions', () => {
  it('0603 resistor (C25804)', () => {
    // EIA 0603 chip: 1.6 x 0.8 mm body. KiCad R_0603_1608Metric: pads 0.8 x 0.95
    // on 1.65 mm centres (overall 2.45 mm). Uniroyal's datasheet land: about 0.8 mm
    // gap, 2.1 - 2.4 mm overall.
    const fp = cad('C25804').footprint;
    const p1 = pad(fp, '1'), p2 = pad(fp, '2');
    expect(p1.x).toBeLessThan(0);
    expect(p2.x).toBeGreaterThan(0);
    expect(p1.y).toBeCloseTo(0, 3);
    expect(p2.x - p1.x).toBeGreaterThan(1.4);
    expect(p2.x - p1.x).toBeLessThan(1.8);
    const ex = extent(fp.pads);
    expect(ex.w).toBeGreaterThan(2.1); // must reach past the 1.6 mm body
    expect(ex.w).toBeLessThan(2.8);
    expect(ex.h).toBeGreaterThan(0.75);
    expect(ex.h).toBeLessThan(1.05);
    expect(p2.x - p1.x - p1.w).toBeGreaterThan(0.5); // gap between the pads
    expect(p1.type).toBe('smd');
    expect(p1.shape).toBe('rect');
    // The body box is the 1.6 x 0.8 chip.
    const s = fp.model!.solids[0];
    if (s.kind === 'box') {
      expect(s.w).toBeCloseTo(1.6, 2);
      expect(s.l).toBeCloseTo(0.8, 2);
    }
  });

  it('SOIC-8 (C7593)', () => {
    // JEDEC MS-012 AA: 1.27 mm pitch, 4.9 x 3.9 mm body, 6.0 mm over the leads.
    // KiCad SOIC-8_3.9x4.9mm_P1.27mm: pads 1.95 x 0.6, rows 4.95 mm apart.
    const fp = cad('C7593').footprint;
    // EasyEDA draws it with the rows horizontal and pin 1 bottom-left ("-BL").
    for (let n = 1; n < 4; n++) {
      expect(pad(fp, String(n + 1)).x - pad(fp, String(n)).x).toBeCloseTo(1.27, 3);
      expect(pad(fp, String(n + 4)).x - pad(fp, String(n + 5)).x).toBeCloseTo(1.27, 3);
    }
    expect(pad(fp, '1').x).toBeLessThan(0);
    expect(pad(fp, '1').y).toBeGreaterThan(0);
    // Counter-clockwise as seen from the top: 4 is right of 1, 5 is above 4, 8 is above 1.
    expect(pad(fp, '4').x).toBeCloseTo(-pad(fp, '1').x, 3);
    expect(pad(fp, '5').x).toBeCloseTo(pad(fp, '4').x, 3);
    expect(pad(fp, '5').y).toBeCloseTo(-pad(fp, '4').y, 3);
    expect(pad(fp, '8').x).toBeCloseTo(pad(fp, '1').x, 3);
    const rows = pad(fp, '1').y - pad(fp, '8').y;
    expect(rows).toBeGreaterThan(4.9);
    expect(rows).toBeLessThan(5.5);
    const ex = extent(fp.pads);
    expect(ex.h).toBeGreaterThan(6.4); // wider than the 6.0 mm lead span
    expect(ex.h).toBeLessThan(7.4);
    expect(ex.w).toBeCloseTo(3 * 1.27 + pad(fp, '1').w, 2);
    expect(pad(fp, '1').w).toBeGreaterThan(0.5);
    expect(pad(fp, '1').w).toBeLessThan(0.7); // must leave a gap at 1.27 mm pitch
    const s = fp.model!.solids[0];
    if (s.kind === 'box') {
      expect(s.w).toBeCloseTo(4.9, 1);
      expect(s.l).toBeCloseTo(3.9, 1);
      expect(s.h).toBeCloseTo(1.7, 2); // "H1.7" in the 3D model's name
    }
  });

  it('SOT-23 (C20526)', () => {
    // JEDEC TO-236AB: 0.95 mm lead pitch (1.9 mm between pins 1 and 2), body
    // 2.9 x 1.3 mm, 2.4 mm over the leads. KiCad SOT-23: rows 1.875 mm apart.
    const fp = cad('C20526').footprint;
    const p1 = pad(fp, '1'), p2 = pad(fp, '2'), p3 = pad(fp, '3');
    expect(Math.abs(p1.y - p2.y)).toBeCloseTo(1.9, 2);
    expect(p1.x).toBeCloseTo(p2.x, 3);
    expect(p3.y).toBeCloseTo((p1.y + p2.y) / 2, 3);
    const rows = Math.abs(p3.x - p1.x);
    expect(rows).toBeGreaterThan(1.8);
    expect(rows).toBeLessThan(2.3);
    expect(extent(fp.pads).w).toBeGreaterThan(2.6); // wider than the 2.4 mm lead span
    expect(extent(fp.pads).w).toBeLessThan(3.4);
    // Seen from the top with pin 1 and 2 on one side, 3 is on the other and the
    // order 1 -> 2 -> 3 runs counter-clockwise on screen.
    const cross = (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
    expect(cross).toBeLessThan(0);
  });

  it('SOT-223 (C6186)', () => {
    // JEDEC TO-261AA: 2.30 mm pitch, body 6.5 x 3.5 mm, 7.0 mm over the leads,
    // 3.0 mm wide tab. KiCad SOT-223-3_TabPin2: pads 2 x 1.5 at x = -3.15, tab 2 x 3.8 at +3.15.
    const fp = cad('C6186').footprint;
    const [p1, p2, p3, p4] = ['1', '2', '3', '4'].map((n) => pad(fp, n));
    expect(Math.abs(p2.y - p1.y)).toBeCloseTo(2.3, 2);
    expect(Math.abs(p3.y - p2.y)).toBeCloseTo(2.3, 2);
    expect(p1.x).toBeCloseTo(p2.x, 3);
    expect(p4.y).toBeCloseTo(p2.y, 3);
    const rows = Math.abs(p4.x - p1.x);
    expect(rows).toBeGreaterThan(5.6);
    expect(rows).toBeLessThan(6.6);
    expect(extent(fp.pads).w).toBeGreaterThan(7.6); // wider than the 7.0 mm lead span
    expect(extent(fp.pads).w).toBeLessThan(8.8);
    expect(Math.max(p4.w, p4.h)).toBeGreaterThan(3.0); // the tab pad is at least as wide as the tab
    expect(Math.max(p4.w, p4.h)).toBeLessThan(4.0);
    const cross = (p3.x - p1.x) * (p4.y - p1.y) - (p3.y - p1.y) * (p4.x - p1.x);
    expect(cross).toBeLessThan(0); // 1 -> 3 -> tab runs counter-clockwise on screen
    // The symbol names the tab's net like pin 2.
    const sym = cad('C6186').symbol;
    expect(sym.pins.find((p) => p.number === '4')?.name).toBe(sym.pins.find((p) => p.number === '2')?.name);
  });

  it('RP2040 QFN-56 (C2040)', () => {
    // RP2040 datasheet: QFN-56, 7 x 7 mm, 0.4 mm pitch, 3.2 mm exposed pad.
    // Raspberry Pi's reference land (and KiCad's): pads 0.875 x 0.2 centred 3.4375 mm out.
    const fp = cad('C2040').footprint;
    const side = (from: number): Pad[] => Array.from({ length: 14 }, (_, i) => pad(fp, String(from + i)));
    const left = side(1), bottom = side(15), right = side(29), top = side(43);
    for (let i = 1; i < 14; i++) {
      expect(left[i].y - left[i - 1].y).toBeCloseTo(0.4, 3); // 1..14 run down the left side
      expect(bottom[i].x - bottom[i - 1].x).toBeCloseTo(0.4, 3); // 15..28 run right along the bottom
      expect(right[i - 1].y - right[i].y).toBeCloseTo(0.4, 3); // 29..42 run up the right side
      expect(top[i - 1].x - top[i].x).toBeCloseTo(0.4, 3); // 43..56 run left along the top
    }
    for (const p of left) expect(p.x).toBeCloseTo(left[0].x, 3);
    for (const p of bottom) expect(p.y).toBeCloseTo(bottom[0].y, 3);
    expect(left[0].x).toBeLessThan(-3.3);
    expect(left[0].x).toBeGreaterThan(-3.55);
    expect(right[0].x).toBeCloseTo(-left[0].x, 2);
    expect(bottom[0].y).toBeCloseTo(-left[0].x, 2);
    expect(top[0].y).toBeCloseTo(left[0].x, 2);
    expect(left[0].y).toBeCloseTo(-2.6, 2); // 13 pitches centred: -6.5 * 0.4
    // Pads are long toward the centre and 0.2 mm wide whatever side they are on.
    for (const p of [...left, ...right]) {
      expect(p.h).toBeCloseTo(0.2, 2);
      expect(p.w).toBeGreaterThan(0.7);
    }
    for (const p of [...top, ...bottom]) {
      expect(p.w).toBeCloseTo(0.2, 2);
      expect(p.h).toBeGreaterThan(0.7);
    }
    const ep = pad(fp, '57');
    expect(ep.x).toBeCloseTo(0, 2);
    expect(ep.y).toBeCloseTo(0, 2);
    expect(ep.w).toBeGreaterThan(3.0);
    expect(ep.w).toBeLessThan(3.3);
    expect(ep.h).toBeCloseTo(ep.w, 3);
    const ex = extent(fp.pads);
    expect(ex.w).toBeGreaterThan(7.4); // pads reach past the 7 mm body
    expect(ex.w).toBeLessThan(8.0);
    expect(ex.h).toBeCloseTo(ex.w, 2);
    expect(fp.pads.every((p) => p.type === 'smd')).toBe(true);
  });

  it('pin header 1x4, 2.54 mm (C124378)', () => {
    // 2.54 mm pitch, 0.64 mm square pins (0.9 mm across the diagonal).
    // KiCad PinHeader_1x04_P2.54mm: 1.7 mm pads, 1.0 mm drill.
    const fp = cad('C124378').footprint;
    for (let n = 1; n < 4; n++) expect(pad(fp, String(n + 1)).x - pad(fp, String(n)).x).toBeCloseTo(2.54, 3);
    for (const p of fp.pads) {
      expect(p.type).toBe('thru');
      expect(p.y).toBeCloseTo(0, 3);
      expect(p.drill).toBeGreaterThanOrEqual(0.95);
      expect(p.drill).toBeLessThanOrEqual(1.15);
      expect(p.w).toBeGreaterThan(p.drill! + 0.4); // a real annular ring
      expect(p.w).toBeLessThan(2.54 - 0.3); // and a gap to the next pad
    }
    expect(pad(fp, '1').shape).toBe('rect'); // pin 1 is the square one
    expect(pad(fp, '2').shape).toBe('circle');
    expect(pad(fp, '4').x - pad(fp, '1').x).toBeCloseTo(7.62, 3);
  });

  it('radial electrolytic capacitor, 2.5 mm pitch (C47344175)', () => {
    // 6.3 mm can, 2.5 mm lead spacing, 0.5 mm leads (the package name says the same).
    const { footprint: fp, symbol: sym } = cad('C47344175');
    expect(pad(fp, '2').x - pad(fp, '1').x).toBeCloseTo(2.5, 2);
    for (const p of fp.pads) {
      expect(p.type).toBe('thru');
      expect(p.shape).toBe('circle');
      expect(p.drill).toBeGreaterThanOrEqual(0.7);
      expect(p.drill).toBeLessThanOrEqual(1.0);
    }
    // The silkscreen circle is the 6.3 mm can.
    const can = fp.graphics.find((g) => g.kind === 'circle' && g.layer === 'silk');
    expect(can?.kind === 'circle' && can.r).toBeCloseTo(3.15, 1);
    // The source's own "+" and "-" marks are kept as strokes, the "+" beside pad 1.
    const strokes = fp.graphics.filter((g) => g.kind === 'line' && g.layer === 'silk' && g.width === 0.2032);
    expect(strokes).toHaveLength(3);
    expect(strokes.filter((g) => g.kind === 'line' && g.x1 < 0)).toHaveLength(2);
    // Capacitor pins are imported as passive although EasyEDA calls them inputs.
    expect(sym.pins.map((p) => p.type)).toEqual(['passive', 'passive']);
    // The curved plate is a real arc, on the pin 2 side.
    const arc = sym.shapes.find((s) => s.kind === 'arc');
    expect(arc?.kind === 'arc' && arc.r).toBeCloseTo(2.54, 2);
  });

  it('USB-C receptacle TYPE-C-31-M-12 (C165948)', () => {
    // 16-pin USB 2.0 Type-C receptacle. Land pattern from the manufacturer's
    // drawing as also used by KiCad's USB_C_Receptacle_HRO_TYPE-C-31-M-12:
    // eight inner contacts on 0.5 mm pitch, the doubled GND / VBUS pads 2.4 and
    // 3.2 mm from the centre line, shell stakes 8.64 mm apart in two rows
    // 4.18 mm apart, two locating pegs 5.78 mm apart.
    const c = cad('C165948');
    const fp = c.footprint;
    const inner = ['B8', 'A5', 'B7', 'A6', 'A7', 'B6', 'A8', 'B5'].map((n) => pad(fp, n));
    for (let i = 1; i < inner.length; i++) {
      expect(inner[i].x - inner[i - 1].x).toBeCloseTo(0.5, 2);
      expect(inner[i].y).toBeCloseTo(inner[0].y, 3);
    }
    expect((inner[0].x + inner[7].x) / 2).toBeCloseTo(0, 2);
    for (const p of inner) {
      expect(p.type).toBe('smd');
      expect(p.w).toBeCloseTo(0.3, 2);
      expect(p.noPaste).toBeUndefined(); // these pads do get paste
    }
    expect(pad(fp, 'A4B9').x).toBeCloseTo(-2.4, 1);
    expect(pad(fp, 'B4A9').x).toBeCloseTo(2.4, 1);
    expect(pad(fp, 'A1B12').x).toBeCloseTo(-3.2, 1);
    expect(pad(fp, 'B1A12').x).toBeCloseTo(3.2, 1);
    for (const n of ['A4B9', 'B4A9', 'A1B12', 'B1A12']) {
      expect(pad(fp, n).w).toBeCloseTo(0.6, 2);
      expect(pad(fp, n).w).toBeLessThan(0.8 - 0.15); // gap to the neighbouring pad 0.8 mm away
    }
    // Shell stakes.
    const stakes = ['1', '2', '3', '4'].map((n) => pad(fp, n));
    for (const p of stakes) {
      expect(p.type).toBe('thru');
      expect(p.shape).toBe('oval');
      expect(Math.abs(p.x)).toBeCloseTo(4.32, 1);
      expect(p.h).toBeGreaterThan(p.w); // long axis along Y, like the slots
    }
    expect(pad(fp, '1').x - pad(fp, '4').x).toBeCloseTo(8.64, 1);
    expect(pad(fp, '2').y - pad(fp, '1').y).toBeCloseTo(4.18, 1);
    expect(pad(fp, '1').y).toBeCloseTo(pad(fp, '4').y, 2);
    expect(pad(fp, '2').y).toBeCloseTo(pad(fp, '3').y, 2);
    // Slots 0.8 x 1.5 mm (front) and 0.8 x 1.2 mm (rear) are kept as slots, 0.8 mm wide.
    for (const n of ['1', '2', '3', '4']) expect(pad(fp, n).drill).toBeCloseTo(0.8, 2);
    expect(pad(fp, '1').slotLength).toBeCloseTo(1.5, 2);
    expect(pad(fp, '4').slotLength).toBeCloseTo(1.5, 2);
    expect(pad(fp, '2').slotLength).toBeCloseTo(1.2, 2);
    expect(pad(fp, '3').slotLength).toBeCloseTo(1.2, 2);
    // Each slot leaves copper all round inside its pad.
    for (const p of stakes) {
      expect(p.w - p.drill!).toBeGreaterThan(0.3);
      expect(p.h - p.slotLength!).toBeGreaterThan(0.3);
    }
    // The source lists the two ends of each slot's centre line; ours (centred on
    // the pad, along its longer side, here Y) must end at the same two points.
    const pd = fixture('C165948').result.packageDetail.dataStr;
    const slots = (pd.shape as string[]).filter((s) => s.startsWith('PAD~OVAL~'));
    expect(slots).toHaveLength(4);
    for (const s of slots) {
      const f = s.split('~');
      const p = pad(fp, f[8]);
      const ends = f[14].trim().split(/\s+/).map(Number);
      const ys = [(ends[1] - Number(pd.head.y)) * EASYEDA_UNIT, (ends[3] - Number(pd.head.y)) * EASYEDA_UNIT].sort((a, b) => a - b);
      const half = (p.slotLength! - p.drill!) / 2;
      expect(p.rot).toBeUndefined();
      expect(p.y - half).toBeCloseTo(ys[0], 2);
      expect(p.y + half).toBeCloseTo(ys[1], 2);
      expect((ends[0] - Number(pd.head.x)) * EASYEDA_UNIT).toBeCloseTo(p.x, 2);
      expect((ends[2] - Number(pd.head.x)) * EASYEDA_UNIT).toBeCloseTo(p.x, 2);
    }
    // It has surface-mount contacts, so the assembler places it: it belongs in the placement file.
    expect(fp.smd).toBe(true);
    expect((c.warnings ?? []).join(' ')).not.toMatch(/slotted holes replaced|left out of the placement/);
    // Locating pegs: plain holes without copper.
    const pegs = fp.pads.filter((p) => p.type === 'npth');
    expect(pegs).toHaveLength(2);
    expect(Math.abs(pegs[0].x - pegs[1].x)).toBeCloseTo(5.78, 1);
    for (const p of pegs) {
      expect(p.number).toBe('');
      expect(p.drill).toBeGreaterThanOrEqual(0.55);
      expect(p.drill).toBeLessThanOrEqual(0.75);
    }
    // The approximations are spelled out.
    const w = (c.warnings ?? []).join('\n');
    expect(w).toMatch(/polygon pads approximated by their bounding rectangle: A1B12 \(100% filled\)/);
    expect(w).not.toMatch(/no copper ring left/);
    // Shell pins are on the symbol too.
    expect(c.symbol.pins.filter((p) => p.name === 'EH').map((p) => p.number).sort()).toEqual(['1', '2', '3', '4']);
    expect(c.symbol.pins.every((p) => p.type === 'passive')).toBe(true);
  });
});

// ------------------------------------------------------ converter details

describe('converter details', () => {
  it('takes pin direction from the drawn path, including pins with an empty rotation field', () => {
    const sym = cad('C165948').symbol;
    const eh = sym.pins.find((p) => p.number === '4')!; // rotation field is "" in the source
    expect(eh.dir).toBe(180);
    expect(eh.x).toBeGreaterThan(0);
    const gnd = sym.pins.find((p) => p.number === 'A1B12')!;
    expect(gnd.dir).toBe(0);
    expect(gnd.x).toBeLessThan(0);
    const ne555 = cad('C7593').symbol;
    expect(ne555.pins.find((p) => p.name === 'VCC')?.dir).toBe(270); // on top, pointing down
    expect(ne555.pins.find((p) => p.name === 'GND')?.dir).toBe(90); // at the bottom, pointing up
    expect(ne555.pins.find((p) => p.name === 'VCC')!.y).toBeLessThan(0);
    expect(ne555.pins.find((p) => p.name === 'GND')!.y).toBeGreaterThan(0);
  });

  it('maps the electrical types EasyEDA gives and leaves the rest unspecified', () => {
    const rp = cad('C2040').symbol;
    const type = (name: string): string | undefined => rp.pins.find((p) => p.name === name)?.type;
    expect(type('XIN')).toBe('input'); // "1"
    expect(type('QSPI_SCLK')).toBe('output'); // "2"
    expect(type('GPIO0')).toBe('bidirectional'); // "3"
    expect(type('XOUT')).toBe('unspecified'); // ""
    expect(cad('C7593').symbol.pins.every((p) => p.type === 'unspecified')).toBe(true); // all "0"
    expect(cad('C25804').symbol.pins.every((p) => p.type === 'passive')).toBe(true); // resistor
  });

  it('hides pin names and numbers when the source hides all of them', () => {
    expect(cad('C25804').symbol).toMatchObject({ hidePinNames: true, hidePinNumbers: true });
    expect(cad('C2040').symbol.hidePinNames).toBeUndefined();
    expect(cad('C2040').symbol.hidePinNumbers).toBeUndefined();
  });

  it('converts body graphics', () => {
    // Rectangle.
    expect(cad('C25804').symbol.shapes).toEqual([{ kind: 'rect', x: -2.54, y: -1.016, w: 5.08, h: 2.032, fill: 'none' }]);
    // Polylines and a filled polygon (transistor arrow).
    const q = cad('C20526').symbol.shapes;
    expect(q.filter((s) => s.kind === 'line')).toHaveLength(4);
    const arrow = q.find((s) => s.kind === 'line' && s.fill === 'solid');
    expect(arrow?.kind === 'line' && arrow.pts.length).toBe(8); // closed triangle
    // SVG paths (LED): closed and filled.
    const led = cad('C2286').symbol.shapes.filter((s) => s.kind === 'line' && s.fill === 'solid');
    expect(led).toHaveLength(3);
    // Elliptical arcs (inductor) become polylines that start and end where the source says.
    const coil = cad('C1046').symbol.shapes;
    expect(coil).toHaveLength(4);
    for (const s of coil) expect(s.kind === 'line' && s.pts.length).toBeGreaterThan(8);
    // Free text.
    const texts = cad('C2040').symbol.shapes.filter((s) => s.kind === 'text');
    expect(texts.map((t) => (t.kind === 'text' ? t.text : ''))).toEqual(['RP2040', 'Raspberry Pi']);
    // Nothing was dropped in any fixture.
    for (const e of PARTS) expect((cad(e.id).warnings ?? []).filter((w) => /graphics dropped/.test(w)), e.id).toEqual([]);
  });

  it('draws arcs the right way round', () => {
    // SOIC-8 pin 1 notch: a half circle on the left edge, bulging into the body (to the right).
    const fp = cad('C7593').footprint;
    const arc = fp.graphics.find((g) => g.kind === 'arc');
    if (arc?.kind !== 'arc') throw new Error('no arc');
    expect(arc.layer).toBe('silk');
    expect(arc.a0).toBeCloseTo(270, 0);
    expect(arc.a1).toBeCloseTo(90, 0);
    const silkLeft = Math.min(...fp.graphics.filter((g) => g.kind === 'line' && g.layer === 'silk').map((g) => (g.kind === 'line' ? Math.min(g.x1, g.x2) : 0)));
    expect(arc.cx).toBeCloseTo(silkLeft, 2);
    // Its ends are exactly where the source path starts and stops.
    const raw = (fixture('C7593').result.packageDetail.dataStr.shape as string[]).find((s) => s.startsWith('ARC~'))!;
    const m = /M\s*([\d.]+)[ ,]([\d.]+)\s*A.*?([\d.]+)[ ,]([\d.]+)$/.exec(raw.split('~')[4])!;
    const ends = [[Number(m[1]), Number(m[2])], [Number(m[3]), Number(m[4])]].map(([x, y]) => [(x - 4000) * EASYEDA_UNIT, (y - 3000) * EASYEDA_UNIT]);
    const at = (deg: number): number[] => {
      const p = rotatePt(arc.r, 0, deg);
      return [arc.cx + p.x, arc.cy + p.y];
    };
    // Source: starts at the lower end, sweep flag 0 (counter-clockwise on screen) to the upper end.
    expect(at(arc.a0)[0]).toBeCloseTo(ends[0][0], 2);
    expect(at(arc.a0)[1]).toBeCloseTo(ends[0][1], 2);
    expect(at(arc.a1)[0]).toBeCloseTo(ends[1][0], 2);
    expect(at(arc.a1)[1]).toBeCloseTo(ends[1][1], 2);
    expect(at(0)[0]).toBeGreaterThan(arc.cx); // passes through the right-hand side
  });

  it('keeps solder paste on pads whose custom opening it cannot represent, and says so', () => {
    const c = cad('C25804'); // own paste switched off, C-shaped openings drawn over the pads
    expect(c.footprint.pads.every((p) => p.noPaste === undefined)).toBe(true);
    expect((c.warnings ?? []).join('\n')).toMatch(/custom solder-paste openings replaced by pad-sized ones: 2, 1/);
    // A pad with paste switched off and nothing drawn over it gets no paste.
    const j = structuredClone(fixture('C25804'));
    j.result.packageDetail.dataStr.shape = (j.result.packageDetail.dataStr.shape as string[]).filter((s) => !s.startsWith('SOLIDREGION~5~'));
    expect(convertEasyedaFootprint(j).pads.every((p) => p.noPaste === true)).toBe(true);
  });

  it('warns when a diode numbers its anode 1, unlike the built-in library', () => {
    const led = cad('C2286');
    expect(led.symbol.pins.find((p) => p.number === '1')?.name).toBe('A');
    expect((led.warnings ?? []).join('\n')).toMatch(/Pin 1 of this diode is the anode/);
  });

  it('uses the combined drawing of a multi-part symbol, and the sub-parts when there is none', () => {
    const whole = cad('C71035').symbol;
    expect(whole.units).toBeUndefined();
    expect(whole.pins).toHaveLength(14);
    const j = structuredClone(fixture('C71035'));
    j.result.dataStr.shape = [];
    const split = convertEasyedaSymbol(j);
    expect(split.units).toBe(4);
    expect(split.pins).toHaveLength(14);
    expect(new Set(split.pins.map((p) => p.number)).size).toBe(14);
    expect(split.pins.filter((p) => p.unit === 1).map((p) => p.number).sort()).toEqual(['1', '11', '2', '3', '4']);
    expect(split.pins.filter((p) => p.unit === 4).map((p) => p.number).sort()).toEqual(['12', '13', '14']);
    for (const p of split.pins) {
      expect(Math.abs(p.x / SCH_GRID - Math.round(p.x / SCH_GRID))).toBeLessThan(1e-6);
      expect(Math.abs(p.y / SCH_GRID - Math.round(p.y / SCH_GRID))).toBeLessThan(1e-6);
    }
    expect(split.shapes.every((s) => s.unit !== undefined)).toBe(true);
  });

  it('moves off-grid pins onto the grid without moving their inner end', () => {
    const j = structuredClone(fixture('C7593'));
    // Shift pin 5 (right side, x = 440, pointing left) outward by 2 units = 0.508 mm.
    j.result.dataStr.shape = (j.result.dataStr.shape as string[]).map((s) => (s.includes('~gge72~') ? s.replaceAll('440', '442').replace('h -10', 'h -12') : s));
    const warnings: string[] = [];
    const sym = convertEasyedaSymbol(j, warnings);
    const before = cad('C7593').symbol.pins.find((p) => p.number === '5')!;
    const after = sym.pins.find((p) => p.number === '5')!;
    expect(warnings.join('\n')).toMatch(/1 symbol pin was off the 1\.27 mm grid/);
    expect(Math.abs(after.x / SCH_GRID - Math.round(after.x / SCH_GRID))).toBeLessThan(1e-6);
    expect(after.x - after.length).toBeCloseTo(before.x - before.length, 4); // inner end unchanged
    // The other pins did not move.
    for (const p of sym.pins.filter((q) => q.number !== '5')) expect(p).toEqual(cad('C7593').symbol.pins.find((q) => q.number === p.number));
  });

  it('uses the pin number that exists on the footprint when a pin carries two different ones', () => {
    const trig = (j: Json, edit: (s: string) => string): void => {
      j.result.dataStr.shape = (j.result.dataStr.shape as string[]).map((s) => (s.includes('~gge93~') ? edit(s) : s));
    };
    // Drawn number changed to one no pad has: the other number (2) is the pad.
    const a = structuredClone(fixture('C7593'));
    trig(a, (s) => s.replace('~299~0~2~end~', '~299~0~X2~end~'));
    const wa: string[] = [];
    expect(convertEasyedaSymbol(a, wa).pins.find((p) => p.name === 'TRIG')?.number).toBe('2');
    expect(wa.join('\n')).toMatch(/Pin drawn as "X2" has no pad of that number; its other number "2" does, and is used/);
    // Simulation number changed: the drawn number still wins, with a note.
    const b = structuredClone(fixture('C7593'));
    trig(b, (s) => s.replace('P~show~0~2~360', 'P~show~0~9~360'));
    const wb: string[] = [];
    expect(convertEasyedaSymbol(b, wb).pins.find((p) => p.name === 'TRIG')?.number).toBe('2');
    expect(wb.join('\n')).toMatch(/Pin "2" has a different simulation pin number \("9"\)/);
  });

  it('draws the inversion dot and clock mark of a pin', () => {
    const j = structuredClone(fixture('C7593'));
    j.result.dataStr.shape = (j.result.dataStr.shape as string[]).map((s) => (s.includes('~gge93~') ? s.replace('^^0~367~300^^0~M 370', '^^1~367~300^^1~M 370') : s));
    const plain = cad('C7593').symbol.shapes;
    const marked = convertEasyedaSymbol(j).shapes;
    expect(marked).toHaveLength(plain.length + 2);
    const dot = marked.find((s) => s.kind === 'circle');
    expect(dot).toEqual({ kind: 'circle', cx: -8.382, cy: 0, r: 0.762, fill: 'body' });
    const clock = marked.find((s) => s.kind === 'line');
    expect(clock?.kind === 'line' && clock.pts).toEqual([-7.62, 0.762, -6.858, 0, -7.62, -0.762]);
  });

  it('checks that a slot runs along its pad, turning round pads and flagging the rest', () => {
    const withPad = (line: string): { pad: Pad; warnings: string[] } => {
      const j = structuredClone(fixture('C124378'));
      j.result.packageDetail.dataStr.shape = (j.result.packageDetail.dataStr.shape as string[]).map((s) => (s.startsWith('PAD~ELLIPSE~3980~') ? line : s));
      const warnings: string[] = [];
      return { pad: pad(convertEasyedaFootprint(j, warnings), '2'), warnings };
    };
    // Round 1.7 mm pad, slot 0.8 x 1.6 mm lying along X (ends 3 units either side of the centre).
    const round = withPad('PAD~ELLIPSE~3980~3000~6.6929~6.6929~11~~2~1.5748~~0~gge10~6.2992~3978.4252 3000 3981.5748 3000~Y~0~0~0.2~3980,3000');
    expect(round.pad).toMatchObject({ shape: 'circle', drill: 0.8, slotLength: 1.6, rot: 90 });
    expect(round.warnings.join('\n')).not.toMatch(/slots/);
    // The same slot along Y needs no rotation.
    const upright = withPad('PAD~ELLIPSE~3980~3000~6.6929~6.6929~11~~2~1.5748~~0~gge10~6.2992~3980 2998.4252 3980 3001.5748~Y~0~0~0.2~3980,3000');
    expect(upright.pad.rot).toBeUndefined();
    expect(upright.pad.slotLength).toBe(1.6);
    // An oval pad that is long in Y with its slot across it cannot be drawn that way.
    const across = withPad('PAD~OVAL~3980~3000~4.7244~7.874~11~~2~1.5748~3980 2998.4252 3980 3001.5748~0~gge10~5.9055~3978.9173 3000 3981.0827 3000~Y~0~0~0.2~3980,3000');
    expect(across.pad).toMatchObject({ shape: 'oval', w: 1.2, h: 2, drill: 0.8, slotLength: 1.5 });
    expect(across.warnings.join('\n')).toMatch(/slots that do not run along their pad \(drawn along it; check before ordering\): 2/);
    // A round hole away from the pad centre is flagged too.
    const offset = withPad('PAD~ELLIPSE~3980~3000~6.6929~6.6929~11~~2~2.1654~~0~gge10~0~~Y~0~0~0.2~3981,3000');
    expect(offset.pad.slotLength).toBeUndefined();
    expect(offset.warnings.join('\n')).toMatch(/holes that are off-centre in their pad/);
  });

  it('reports pins and pads that do not pair up', () => {
    const j = structuredClone(fixture('C7593'));
    j.result.packageDetail.dataStr.shape = (j.result.packageDetail.dataStr.shape as string[]).filter((s) => !/^PAD~OVAL~[\d.]+~[\d.]+~[\d.]+~[\d.]+~1~~8~/.test(s));
    j.result.dataStr.shape = (j.result.dataStr.shape as string[]).filter((s) => !s.includes('~gge100~'));
    const w = (convertEasyedaPart(j).warnings ?? []).join('\n');
    expect(w).toMatch(/Symbol pin without a footprint pad: 8/);
    expect(w).toMatch(/Footprint pad without a symbol pin \(left unconnected\): 1/);
  });

  it('accepts the bare result and the jlcsearch cache wrapper as well', () => {
    const full = fixture('C20526');
    const a = convertEasyedaPart(full);
    expect(convertEasyedaPart(full.result)).toEqual(a);
    expect(convertEasyedaPart({ easyeda_component_details: { lcsc: 20526, easyeda_json: full.result } })).toEqual(a);
  });

  it('rejects data that is not a component and survives malformed shapes', () => {
    expect(() => convertEasyedaPart(null)).toThrow(/not an object/);
    expect(() => convertEasyedaPart({ success: false, code: 404, message: 'Component not found' })).toThrow(/Component not found/);
    expect(() => convertEasyedaPart({ easyeda_component_details: { easyeda_json: null } })).toThrow(/not found/);
    expect(() => convertEasyedaFootprint({ result: { dataStr: { shape: [] } } })).toThrow(/no footprint/);
    const j = structuredClone(fixture('C25804'));
    j.result.dataStr.shape.push('P~show~0~3~abc~0~0~x~0^^abc~0^^M 0 0 h 10~#000', 'ZZ~1~2~3', 'PT~M 0 0 Q~#000~1~0~none~g~0', 42, null);
    j.result.packageDetail.dataStr.shape.push('PAD~RECT~NaN~3000~3~3~1~~9~0~~0~g', 'PAD~RECT~1e999~3000~3~3~1~~9~0~~0~g', 'WHATEVER~1', 'TRACK~1~3~~1 2 x y~g~0', {}, 'SVGNODE~{not json');
    const warnings: string[] = [];
    const sym = convertEasyedaSymbol(j, warnings);
    const fp = convertEasyedaFootprint(j, warnings);
    expect(sym.pins).toHaveLength(2);
    expect(fp.pads).toHaveLength(2);
    const w = warnings.join('\n');
    expect(w).toMatch(/Symbol graphics dropped: "ZZ" shape, path with unsupported path data/);
    expect(w).toMatch(/pads that could not be read \(dropped\): 9, 9/);
    expect(w).toMatch(/"WHATEVER" shapes \(not supported, dropped\)/);
    expect(JSON.stringify([sym, fp])).not.toMatch(/NaN|null|Infinity/);
  });

  it('normalises LCSC numbers', () => {
    expect(normalizeLcscId(' c25804 ')).toBe('C25804');
    expect(normalizeLcscId('25804')).toBe('C25804');
    expect(() => normalizeLcscId('C25804/../x')).toThrow(/not an LCSC part number/);
    expect(() => normalizeLcscId('')).toThrow();
    expect(() => normalizeLcscId('C0')).toThrow();
  });
});

// -------------------------------------- cross-check of the built-in library

/** Rotate a footprint's pads about its origin (counter-clockwise on screen). */
function rotatePads(pads: Pad[], deg: number): Pad[] {
  return pads.map((p) => {
    const q = rotatePt(p.x, p.y, deg);
    const swap = deg % 180 !== 0;
    return { ...p, x: q.x, y: q.y, w: swap ? p.h : p.w, h: swap ? p.w : p.h };
  });
}

interface PadPair { ours: Pad; theirs: Pad; dist: number }
interface Comparison { rot: number; pairs: PadPair[]; maxDist: number; renumbered: PadPair[] }

/** Lay the built-in footprint over the EasyEDA one at the rotation that fits best. */
function compare(builtin: FootprintDef, ee: FootprintDef): Comparison {
  let best: Comparison | null = null;
  let bestScore = Infinity;
  for (const rot of [0, 90, 180, 270]) {
    const ours = rotatePads(copperPads(builtin), rot);
    const pairs: PadPair[] = copperPads(ee).map((theirs) => {
      let hit = ours[0], d = Infinity;
      for (const o of ours) {
        const dd = Math.hypot(o.x - theirs.x, o.y - theirs.y);
        if (dd < d) {
          d = dd;
          hit = o;
        }
      }
      return { ours: hit, theirs, dist: d };
    });
    const renumbered = pairs.filter((p) => p.ours.number !== p.theirs.number);
    const score = pairs.reduce((s, p) => s + p.dist, 0) + renumbered.length * 10;
    if (score < bestScore) {
      bestScore = score;
      best = { rot, pairs, maxDist: Math.max(...pairs.map((p) => p.dist)), renumbered };
    }
  }
  return best!;
}

const f3 = (v: number): string => (Math.round(v * 1000) / 1000).toFixed(3);

function describeComparison(name: string, builtin: FootprintDef, ee: FootprintDef, c: Comparison): void {
  say(`\n${name}: built-in "${builtin.id}" vs "${ee.id}"`);
  say(`  orientation: EasyEDA's zero position is the built-in turned ${c.rot} deg counter-clockwise`);
  say(`  pads: built-in ${copperPads(builtin).length}, EasyEDA ${copperPads(ee).length}; numbering ${c.renumbered.length ? `DIFFERS: ${c.renumbered.map((p) => `EasyEDA ${p.theirs.number} = built-in ${p.ours.number}`).join(', ')}` : 'identical'}`);
  const be = extent(rotatePads(copperPads(builtin), c.rot)), ee2 = extent(copperPads(ee));
  say(`  overall pad span: built-in ${f3(be.w)} x ${f3(be.h)}, EasyEDA ${f3(ee2.w)} x ${f3(ee2.h)} (difference ${f3(ee2.w - be.w)} x ${f3(ee2.h - be.h)})`);
  say(`  largest pad-centre offset: ${f3(c.maxDist)} mm`);
  const sizes = new Map<string, number>();
  for (const p of c.pairs) {
    const key = `built-in ${f3(p.ours.w)} x ${f3(p.ours.h)} ${p.ours.shape}  /  EasyEDA ${f3(p.theirs.w)} x ${f3(p.theirs.h)} ${p.theirs.shape}`;
    sizes.set(key, (sizes.get(key) ?? 0) + 1);
  }
  for (const [k, n] of sizes) say(`  land size (${n} pad${n > 1 ? 's' : ''}): ${k}`);
}

describe('built-in library cross-check', () => {
  it('RP2040 symbol: built-in pin numbers and names against EasyEDA C2040', () => {
    const ours = getBuiltinSymbol('RP2040')!;
    const theirs = cad('C2040').symbol;
    const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const a = new Map(ours.pins.map((p) => [p.number, p]));
    const b = new Map(theirs.pins.map((p) => [p.number, p]));
    const diffs: string[] = [];
    for (let n = 1; n <= 57; n++) {
      const pa = a.get(String(n)), pb = b.get(String(n));
      if (!pa || !pb) diffs.push(`pin ${n}: ${pa ? '' : 'missing in the built-in symbol'}${pb ? '' : 'missing in the EasyEDA symbol'}`);
      else if (norm(pa.name) !== norm(pb.name)) diffs.push(`pin ${n}: built-in "${pa.name}", EasyEDA "${pb.name}"`);
    }
    for (const n of a.keys()) if (!b.has(n)) diffs.push(`pin ${n} exists only in the built-in symbol`);
    for (const n of b.keys()) if (!a.has(n)) diffs.push(`pin ${n} exists only in the EasyEDA symbol`);
    say('\nRP2040 symbol, pin number -> name, built-in vs EasyEDA C2040:');
    say(`  pins: built-in ${ours.pins.length}, EasyEDA ${theirs.pins.length}`);
    say(diffs.length ? diffs.map((d) => `  ${d}`).join('\n') : '  no differences');
    const types = [...a.values()].filter((p) => b.get(p.number) && b.get(p.number)!.type !== p.type).map((p) => `${p.number} ${p.name}: built-in ${p.type}, EasyEDA ${b.get(p.number)!.type}`);
    say(`  electrical types that differ (${types.length}): ${types.join('; ')}`);
    expect(ours.pins).toHaveLength(57);
    expect(theirs.pins).toHaveLength(57);
    // The only difference is the spelling of pin 44's name; every number carries the same signal.
    expect(diffs).toEqual(['pin 44: built-in "VREG_VIN", EasyEDA "VREG_IN"']);
    // The built-in symbol must also fit the EasyEDA footprint pad for pad.
    const padNumbers = new Set(cad('C2040').footprint.pads.map((p) => p.number));
    for (const p of ours.pins) expect(padNumbers.has(p.number)).toBe(true);
  });

  it('QFN-56 footprint', () => {
    const ours = getBuiltinFootprint('QFN-56_7x7_P0.4_EP3.2')!, theirs = cad('C2040').footprint;
    const c = compare(ours, theirs);
    describeComparison('QFN-56 (RP2040)', ours, theirs, c);
    expect(c.rot).toBe(0);
    expect(c.renumbered).toEqual([]);
    expect(c.pairs).toHaveLength(57);
    expect(c.maxDist).toBeLessThan(0.02);
  });

  it('power inductors: pads that the common parts of each size can be soldered to', () => {
    // Measured from the supplier's land patterns on 2026-12-17: pad centre from the middle, pad width, pad height (mm).
    const parts: [ours: string, part: string, x: number, w: number, h: number][] = [
      ['L_Power_2.5x2.0', 'SWPA252012S C87639', 1.028, 1.2, 2.2],
      ['L_Power_3.0x3.0', 'SMNR3015 C135243', 1.2, 1.2, 3.2], ['L_Power_3.0x3.0', 'ANR3015 C7427089', 1.15, 1.0, 2.7],
      ['L_Power_4.0x4.0', 'SWPA4020S C305171', 1.6, 1.8, 4.0], ['L_Power_4.0x4.0', 'ANR4030 C6364807', 1.6, 1.6, 3.5], ['L_Power_4.0x4.0', 'FNR4020S C167843', 1.5, 1.6, 3.9],
      ['L_Power_5.0x5.0', 'SWPA5040S C48496', 1.95, 1.8, 4.5],
      ['L_Power_6.0x6.0', 'YNR6028 C341055', 2.5, 2.2, 5.72], ['L_Power_6.0x6.0', 'VLS6045EX C307879', 2.5, 2.4, 4.9],
      ['L_Power_8.0x8.0', 'SMNR8040 C467163', 3.33, 3.02, 7.5], ['L_Power_8.0x8.0', 'FNR8040S C168140', 3.3, 3.0, 7.5],
      ['L_Molded_4.4x4.2', 'FXL0420 C167206', 2.028, 1.4, 2.12], ['L_Molded_5.4x5.2', 'FXL0530 C177246', 2.05, 1.9, 2.5],
      ['L_Molded_7.0x6.6', 'FXL0630 C167216', 3.0, 2.4, 3.2], ['L_Molded_7.0x6.6', 'APH0650 C5349694', 3.02, 2.35, 3.5],
      ['L_Molded_11.5x10.0', 'MWSA1004S C408489', 5.0, 3.0, 3.5],
    ];
    expect(new Set(parts.map((p) => p[0]))).toEqual(new Set(POWER_INDUCTORS));
    for (const [id, part, x, w, h] of parts) {
      const pad = getBuiltinFootprint(id)!.pads[1];
      // How much of the part's own pad ours covers, and how far any edge of the two is apart.
      const wide = Math.min(pad.x + pad.w / 2, x + w / 2) - Math.max(pad.x - pad.w / 2, x - w / 2);
      expect((wide * Math.min(pad.h, h)) / (w * h), `${part} on ${id}`).toBeGreaterThan(0.84);
      expect(Math.max(Math.abs(pad.x - pad.w / 2 - x + w / 2), Math.abs(pad.x + pad.w / 2 - x - w / 2)), `${part} on ${id}`).toBeLessThan(0.2);
    }
    // Two pads of one part never come close enough to bridge.
    for (const id of POWER_INDUCTORS) {
      const p = getBuiltinFootprint(id)!.pads;
      expect(p[1].x - p[1].w / 2).toBeGreaterThan(0.4);
      expect(p[0].x).toBe(-p[1].x);
    }
  });

  it('picks the smallest inductor size that takes the current', () => {
    expect(coilFootprint(10, 0.5)).toBe('L_Power_2.5x2.0');
    expect(coilFootprint(2.2, 3)).toBe('L_Power_4.0x4.0');
    expect(coilFootprint(10, 3)).toBe('L_Molded_5.4x5.2');
    expect(coilFootprint(15, 3)).toBe('L_Power_6.0x6.0');
    expect(coilFootprint(1, 20)).toBe('L_Molded_11.5x10.0');
    expect(coilFootprint(100, 10)).toBeNull();
  });

  it('SOIC-8 footprint', () => {
    const ours = getBuiltinFootprint('SOIC-8')!, theirs = cad('C7593').footprint;
    const c = compare(ours, theirs);
    describeComparison('SOIC-8', ours, theirs, c);
    expect(c.rot).toBe(90);
    expect(c.renumbered).toEqual([]);
    // Same 1.27 mm pitch; the rows are 0.25 mm further apart in EasyEDA's pattern.
    const rowsOurs = Math.abs(pad(ours, '8').x - pad(ours, '1').x), rowsTheirs = Math.abs(pad(theirs, '8').y - pad(theirs, '1').y);
    say(`  pitch: built-in ${f3(pad(ours, '2').y - pad(ours, '1').y)}, EasyEDA ${f3(pad(theirs, '2').x - pad(theirs, '1').x)}; row spacing (centres): built-in ${f3(rowsOurs)}, EasyEDA ${f3(rowsTheirs)}`);
    expect(pad(ours, '2').y - pad(ours, '1').y).toBeCloseTo(pad(theirs, '2').x - pad(theirs, '1').x, 3);
    expect(rowsTheirs - rowsOurs).toBeCloseTo(0.25, 2);
    expect(c.maxDist).toBeLessThan(0.13);
  });

  it('SOT-23 footprint', () => {
    const ours = getBuiltinFootprint('SOT-23')!, theirs = cad('C20526').footprint;
    const c = compare(ours, theirs);
    describeComparison('SOT-23', ours, theirs, c);
    expect(c.rot).toBe(180);
    expect(c.renumbered).toEqual([]);
    const rowsOurs = Math.abs(pad(ours, '3').x - pad(ours, '1').x), rowsTheirs = Math.abs(pad(theirs, '3').x - pad(theirs, '1').x);
    say(`  pitch (pin 1 to 2): built-in ${f3(Math.abs(pad(ours, '2').y - pad(ours, '1').y))}, EasyEDA ${f3(Math.abs(pad(theirs, '2').y - pad(theirs, '1').y))}; row spacing (centres): built-in ${f3(rowsOurs)}, EasyEDA ${f3(rowsTheirs)}`);
    expect(Math.abs(pad(ours, '2').y - pad(ours, '1').y)).toBeCloseTo(Math.abs(pad(theirs, '2').y - pad(theirs, '1').y), 2);
    expect(rowsTheirs - rowsOurs).toBeCloseTo(0.125, 2);
    expect(c.maxDist).toBeLessThan(0.07);
  });

  it('SOT-223 footprint', () => {
    const ours = getBuiltinFootprint('SOT-223')!, theirs = cad('C6186').footprint;
    const c = compare(ours, theirs);
    describeComparison('SOT-223', ours, theirs, c);
    expect(c.rot).toBe(180);
    // The tab is pad "2" (a second one) in the built-in and pad "4" in EasyEDA. Same net either way.
    expect(c.renumbered.map((p) => `${p.theirs.number}=${p.ours.number}`)).toEqual(['4=2']);
    const rowsOurs = 6.3, rowsTheirs = Math.abs(pad(theirs, '4').x - pad(theirs, '1').x);
    say(`  pitch: built-in ${f3(2.3)}, EasyEDA ${f3(Math.abs(pad(theirs, '2').y - pad(theirs, '1').y))}; row spacing (centres): built-in ${f3(rowsOurs)}, EasyEDA ${f3(rowsTheirs)}`);
    expect(Math.abs(pad(theirs, '2').y - pad(theirs, '1').y)).toBeCloseTo(2.3, 2);
    expect(rowsOurs - rowsTheirs).toBeCloseTo(0.36, 2);
    expect(c.maxDist).toBeLessThan(0.19);
  });

  it('0603 footprint', () => {
    const ours = getBuiltinFootprint('R_0603')!, theirs = cad('C25804').footprint;
    const c = compare(ours, theirs);
    describeComparison('R_0603', ours, theirs, c);
    expect(c.rot).toBe(0);
    expect(c.renumbered).toEqual([]);
    say(`  pad centres: built-in ${f3(pad(ours, '2').x - pad(ours, '1').x)} apart, EasyEDA ${f3(pad(theirs, '2').x - pad(theirs, '1').x)} apart`);
    expect(pad(ours, '2').x - pad(ours, '1').x - (pad(theirs, '2').x - pad(theirs, '1').x)).toBeCloseTo(0.143, 2);
    expect(c.maxDist).toBeLessThan(0.08);
  });

  it('pin header 1x4 footprint', () => {
    const ours = getBuiltinFootprint('PinHeader_1x04_P2.54')!, theirs = cad('C124378').footprint;
    const c = compare(ours, theirs);
    describeComparison('PinHeader 1x4', ours, theirs, c);
    expect(c.rot).toBe(90);
    expect(c.renumbered).toEqual([]);
    expect(c.maxDist).toBeLessThan(0.001);
    say(`  drill: built-in ${f3(pad(ours, '1').drill!)}, EasyEDA ${f3(pad(theirs, '1').drill!)}`);
  });

  it('writes the cross-check report when asked', () => {
    if (process.env.PARTS_REPORT) writeFileSync(process.env.PARTS_REPORT, `${report.join('\n')}\n`);
    expect(report.length).toBeGreaterThan(20);
  });
});

// ------------------------------------------------------------ search mapping

describe('jlcsearch mapping', () => {
  // Rows copied from live responses (2026-12-05).
  const listRow = { lcsc: 2040, mfr: 'RP2040', package: 'LQFN-56(7x7)', description: '12bit 133MHz 30 LQFN-56(7x7) Microcontrollers (MCU/MPU/SOC) ROHS', stock: 75256, price: '1-9:0.9941,10-29:0.9078,30-99:0.8249,100-499:0.7647,500-999:0.7386,1000-:0.7256', category: 'Embedded Processors & Controllers', subcategory: 'Microcontrollers (MCU/MPU/SOC)', is_basic: false, is_preferred: false };
  const apiRow = { lcsc: 7593, mfr: 'NE555DR', package: 'SOIC-8', is_basic: false, is_preferred: true, description: '0℃~+70℃ 10mA 4.5V~16V SOIC-8 555 Timers / Counters ROHS', stock: 130168, price: 0.1263 };
  const exactRow = { lcsc: 25804, mfr: '0603WAF1002T5E', package: '0603', description: '-55℃~+155℃ 100mW 10kΩ 75V Thick Film Resistor ±1% ±100ppm/℃ 0603 Chip Resistor - Surface Mount ROHS', is_basic: true, is_preferred: false, stock: null, price: 0.0024, stock_checked_at: '2026-11-03T22:33:32.000Z' };

  it('maps a /components/list.json row', () => {
    expect(toPartResult(listRow)).toEqual({
      id: 'C2040', sku: 'C2040', supplier: 'LCSC', mpn: 'RP2040', package: 'LQFN-56(7x7)',
      description: '12bit 133MHz 30 LQFN-56(7x7) Microcontrollers (MCU/MPU/SOC) ROHS',
      stock: 75256, price: 0.9941, basic: false, hasCad: true,
      category: 'Embedded Processors & Controllers / Microcontrollers (MCU/MPU/SOC)',
      url: 'https://jlcpcb.com/partdetail/C2040', datasheet: 'https://www.lcsc.com/datasheet/C2040.pdf',
      attributes: { 'JLCPCB class': 'Extended', 'Price breaks': '1+ $0.9941, 10+ $0.9078, 30+ $0.8249, 100+ $0.7647, 500+ $0.7386, 1000+ $0.7256' },
    });
  });

  it('maps an /api/search row and an exact-number row with unknown stock', () => {
    expect(toPartResult(apiRow)).toMatchObject({ id: 'C7593', mpn: 'NE555DR', price: 0.1263, stock: 130168, basic: false, attributes: { 'JLCPCB class': 'Preferred extended' } });
    const r = toPartResult(exactRow)!;
    expect(r.basic).toBe(true);
    expect('stock' in r).toBe(false); // null means unknown, not zero
    expect(r.price).toBe(0.0024);
    expect(r.attributes).toEqual({ 'JLCPCB class': 'Basic', 'Stock checked': '2026-11-03T22:33:32.000Z' });
  });

  it('rejects rows without a usable part number', () => {
    for (const bad of [null, 'x', {}, { lcsc: 0 }, { lcsc: -5 }, { lcsc: 'abc' }, { lcsc: 1.5 }]) expect(toPartResult(bad)).toBeNull();
    expect(toPartResult({ lcsc: '25804' })?.id).toBe('C25804');
  });

  it('reads price ladders in every form seen', () => {
    expect(parsePriceBreaks('1-49:0.2003,50-149:0.1553,5000-:0.105')).toEqual([{ qty: 1, price: 0.2003 }, { qty: 50, price: 0.1553 }, { qty: 5000, price: 0.105 }]);
    expect(parsePriceBreaks('1-:0.0024')).toEqual([{ qty: 1, price: 0.0024 }]);
    expect(parsePriceBreaks(0.9941)).toEqual([{ qty: 1, price: 0.9941 }]);
    expect(parsePriceBreaks('0.5')).toEqual([{ qty: 1, price: 0.5 }]);
    expect(parsePriceBreaks('[{"qFrom":10,"qTo":99,"price":0.02},{"qFrom":1,"qTo":9,"price":0.03}]')).toEqual([{ qty: 1, price: 0.03 }, { qty: 10, price: 0.02 }]);
    for (const none of ['', null, undefined, 'abc', '[oops', {}, NaN, -1]) expect(parsePriceBreaks(none)).toEqual([]);
  });

  it('recognises LCSC numbers', () => {
    expect(parseLcscNumber('C25804')).toBe(25804);
    expect(parseLcscNumber(' c25804 ')).toBe(25804);
    expect(parseLcscNumber('25804')).toBe(25804);
    for (const no of ['C', 'C0', 'RP2040', 'C25804A', '0603', '10k']) expect(parseLcscNumber(no)).toBeNull();
  });

  it('compares package names loosely but not sloppily', () => {
    expect(packageMatches('0603', '0603')).toBe(true);
    expect(packageMatches('SOIC-8', 'soic-8')).toBe(true);
    expect(packageMatches('LQFN-56(7x7)', 'LQFN-56')).toBe(true);
    expect(packageMatches('SOIC-8-EP', 'SOIC-8')).toBe(true);
    expect(packageMatches('0603x4', '0603')).toBe(false);
    expect(packageMatches('SOT-23-5', 'SOT-23')).toBe(false);
    expect(packageMatches('SOIC-16', 'SOIC-8')).toBe(false);
    expect(packageMatches('', '0603')).toBe(false);
  });
});

describe('jlcProvider.search (network stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const rows = [
    { lcsc: 1, mfr: 'A-1', package: '0603', description: 'a', stock: 500, price: '1-9:0.5,10-:0.4', category: 'Cat', subcategory: 'Sub', is_basic: true, is_preferred: false },
    { lcsc: 2, mfr: 'B-2', package: '0603x4', description: 'b', stock: 300, price: '1-:0.3', category: 'Cat', subcategory: 'Sub', is_basic: false, is_preferred: false },
    { lcsc: 3, mfr: 'C-3', package: '0805', description: 'c', stock: 0, price: '', category: 'Cat', subcategory: 'Sub', is_basic: false, is_preferred: true },
  ];
  function stub(reply: (url: URL) => unknown, status = 200): URL[] {
    const calls: URL[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      calls.push(url);
      return new Response(JSON.stringify(reply(url)), { status, headers: { 'content-type': 'application/json' } });
    });
    return calls;
  }

  it('describes itself', () => {
    expect(jlcProvider).toMatchObject({ id: 'jlc', needsKey: false });
    expect(jlcProvider.name).toBeTruthy();
  });

  it('sends the query and filters as API parameters and trims to the limit', async () => {
    const calls = stub(() => ({ components: rows }));
    // Not a bare value, so it goes to the text search (values such as "10k 0603" use the parametric tables: passives.test.ts).
    const out = await jlcProvider.search('  NE555   timer ', { limit: 2, basicOnly: false });
    expect(calls).toHaveLength(1);
    expect(calls[0].origin + calls[0].pathname).toBe('https://jlcsearch.tscircuit.com/components/list.json');
    expect(calls[0].searchParams.get('search')).toBe('NE555 timer');
    expect(calls[0].searchParams.has('package')).toBe(false);
    expect(calls[0].searchParams.has('is_basic')).toBe(false);
    expect(out.map((r) => r.id)).toEqual(['C1', 'C2']);
    expect(out[0]).toMatchObject({ sku: 'C1', supplier: 'LCSC', mpn: 'A-1', stock: 500, price: 0.5, basic: true, hasCad: true, category: 'Cat / Sub' });
  });

  it('honours basicOnly, inStockOnly and package', async () => {
    const calls = stub(() => ({ components: rows }));
    expect((await jlcProvider.search('thing', { basicOnly: true })).map((r) => r.id)).toEqual(['C1']);
    expect(calls[0].searchParams.get('is_basic')).toBe('true');
    expect((await jlcProvider.search('thing', { inStockOnly: true })).map((r) => r.id)).toEqual(['C1', 'C2']);
    expect((await jlcProvider.search('thing', { package: '0603' })).map((r) => r.id)).toEqual(['C1']);
    expect(calls[2].searchParams.get('package')).toBe('0603');
    expect((await jlcProvider.search('thing', { package: 'sot-23' })).length).toBe(0);
    expect(calls[3].searchParams.get('package')).toBe('SOT-23'); // simple codes are sent upper case
  });

  it('falls back to a text search when the exact package name finds nothing', async () => {
    const calls = stub((url) => ({ components: url.searchParams.has('package') ? [] : [{ ...rows[0], package: 'LQFN-56(7x7)' }, rows[1]] }));
    const out = await jlcProvider.search('mcu', { package: 'LQFN-56' });
    expect(calls).toHaveLength(2);
    expect(calls[1].searchParams.get('search')).toBe('mcu lqfn');
    expect(calls[1].searchParams.has('package')).toBe(false);
    expect(out.map((r) => r.package)).toEqual(['LQFN-56(7x7)']);
  });

  it('uses /api/search when more than 100 results are wanted', async () => {
    const calls = stub(() => ({ components: [{ lcsc: 7593, mfr: 'NE555DR', package: 'SOIC-8', is_basic: false, is_preferred: true, description: 'x', stock: 5, price: 0.1263 }] }));
    const out = await jlcProvider.search('ne555', { limit: 250 });
    expect(calls[0].pathname).toBe('/api/search');
    expect(calls[0].searchParams.get('q')).toBe('ne555');
    expect(calls[0].searchParams.get('limit')).toBe('250');
    expect(out[0].price).toBe(0.1263);
  });

  it('looks an LCSC number up exactly and fills unknown stock from the text index', async () => {
    const calls = stub((url) => {
      const q = url.searchParams.get('search');
      if (q === 'C2040') return { components: [{ lcsc: 2040, mfr: 'RP2040', package: 'LQFN-56(7x7)', description: 'mcu', stock: null, price: '1-:1.0865', category: '', subcategory: '', is_basic: false, is_preferred: false }] };
      return { components: [{ lcsc: 999, mfr: 'RP2040-other', stock: 5 }, { lcsc: 2040, mfr: 'RP2040', stock: 75256 }] };
    });
    for (const q of ['C2040', 'c2040', '2040']) {
      const out = await jlcProvider.search(q, { inStockOnly: true, limit: 5 });
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ id: 'C2040', sku: 'C2040', mpn: 'RP2040', stock: 75256, price: 1.0865 });
    }
    expect(calls[0].searchParams.get('search')).toBe('C2040');
    expect(calls[1].searchParams.get('search')).toBe('RP2040');
  });

  it('keeps a part whose stock is unknown, and returns nothing for an unknown number', async () => {
    stub((url) => (url.searchParams.get('search') === 'C25804' ? { components: [{ lcsc: 25804, mfr: '0603WAF1002T5E', stock: null, price: '1-999:0.0012', is_basic: true }] } : { components: [] }));
    const out = await jlcProvider.search('C25804', { inStockOnly: true, basicOnly: true });
    expect(out.map((r) => r.id)).toEqual(['C25804']);
    expect(out[0].stock).toBeUndefined();
    expect(await jlcProvider.search('C999999999')).toEqual([]);
  });

  it('makes no request for an empty query', async () => {
    const calls = stub(() => ({ components: rows }));
    expect(await jlcProvider.search('   ')).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("passes on the service's explanation when it rejects a query", async () => {
    stub(() => ({ error: 'Invalid search', error_code: 'invalid_search', message: 'Add another search term, such as "dc connector".' }), 400);
    await expect(jlcProvider.search('IC')).rejects.toThrow(/Add another search term/);
  });

  it('fails clearly on other errors and on unexpected bodies', async () => {
    stub(() => ({ nope: true }), 500);
    await expect(jlcProvider.search('resistor')).rejects.toThrow(/jlcsearch\.tscircuit\.com failed: HTTP 500/);
    stub(() => ({ components: 'no' }));
    await expect(jlcProvider.search('resistor')).rejects.toThrow(/unexpected response/);
  });
});

describe('net and fetchLcscPart (network stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fetches directly in Node with a generic client name and nothing else identifying', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('{"ok":true}');
    });
    expect(await fetchJson('https://easyeda.com/api/x?y=1')).toEqual({ ok: true });
    expect(seen?.url).toBe('https://easyeda.com/api/x?y=1');
    const h = new Headers(seen?.init.headers);
    expect([...h.keys()].sort()).toEqual(['accept', 'user-agent']);
    expect(h.get('user-agent')).toBe('circuit-studio');
    expect(seen?.init.credentials).toBe('omit');
    expect(seen?.init.referrerPolicy).toBe('no-referrer');
  });

  it('goes through the dev-server proxy in a browser', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('{"ok":true}');
    });
    await fetchJson('https://jlcsearch.tscircuit.com/api/search?q=a b&limit=3');
    expect(seen?.url).toBe(`/api/fetch?url=${encodeURIComponent('https://jlcsearch.tscircuit.com/api/search?q=a b&limit=3')}`);
    const h = new Headers(seen?.init.headers);
    expect(h.get('x-fwd-user-agent')).toBe('circuit-studio');
    expect(h.get('x-fwd-accept')).toBe('application/json');
  });

  it('throws an error carrying the HTTP status', async () => {
    vi.stubGlobal('fetch', async () => new Response('blocked', { status: 403, statusText: 'Forbidden' }));
    const err = await fetchJson('https://easyeda.com/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(403);
    expect((err as Error).message).toBe('Request to easyeda.com failed: HTTP 403 Forbidden');
    vi.stubGlobal('fetch', async () => new Response('<html>'));
    await expect(fetchJson('https://easyeda.com/api/x')).rejects.toThrow(/not valid JSON/);
    await expect(fetchJson('http://easyeda.com/api/x')).rejects.toThrow(/Only https/);
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(fetchJson('https://easyeda.com/api/x')).rejects.toThrow('Request to easyeda.com failed: fetch failed');
  });

  it('fetches and converts a part, asking once per part', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(fixture('C20526')));
    });
    const a = await fetchLcscPart('c20526');
    const b = await fetchLcscPart('C20526');
    expect(calls).toEqual(['https://easyeda.com/api/products/C20526/components?version=6.4.19.5']);
    expect(a).toEqual(cad('C20526'));
    expect(b).toEqual(a);
  });

  it('falls back to the jlcsearch cache when EasyEDA refuses the request', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      if (url.includes('easyeda.com')) return new Response('Request blocked', { status: 403 });
      return new Response(JSON.stringify({ easyeda_component_details: { lcsc: 6186, easyeda_json: fixture('C6186').result } }));
    });
    const part = await fetchLcscPart('C6186');
    expect(calls).toEqual(['https://easyeda.com/api/products/C6186/components?version=6.4.19.5', 'https://jlcsearch.tscircuit.com/api/easyeda_components/C6186']);
    expect(part).toEqual(cad('C6186'));
  });

  it('says when a part does not exist, and does not cache the failure', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async () => {
      n++;
      return new Response(JSON.stringify({ success: false, code: 404, message: 'Component not found' }));
    });
    await expect(fetchLcscPart('C999999999')).rejects.toThrow('C999999999 was not found in the EasyEDA library');
    await expect(fetchLcscPart('C999999999')).rejects.toThrow(/not found/);
    expect(n).toBe(2);
    await expect(fetchLcscPart('RP2040')).rejects.toThrow(/not an LCSC part number/);
    expect(n).toBe(2);
  });
});

// ---------------------------------------------------------------- live tests

describe.skipIf(!process.env.LIVE_TESTS)('live: jlcsearch', () => {
  it('finds a part by its LCSC number', async () => {
    const out = await jlcProvider.search('C25804');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'C25804', sku: 'C25804', supplier: 'LCSC', mpn: '0603WAF1002T5E', package: '0603', basic: true, hasCad: true });
    expect(out[0].price).toBeGreaterThan(0);
    expect(out[0].description).toMatch(/Resistor/i);
  });

  it('finds parts by text, with stock and price, and honours the options', async () => {
    const out = await jlcProvider.search('RP2040', { limit: 5, inStockOnly: true });
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(5);
    const rp = out.find((r) => r.id === 'C2040');
    expect(rp).toBeDefined();
    expect(rp?.stock).toBeGreaterThan(0);
    expect(rp?.price).toBeGreaterThan(0);
    expect(rp?.category).toMatch(/Microcontrollers/);
    for (const r of out) expect(r.id).toMatch(/^C\d+$/);
    await new Promise((r) => setTimeout(r, 1500));
    // (Basic 0603 resistors would be the obvious example, but on the day this was
    // written the service reported their stock as unknown, which hides them from
    // text search. AMS1117-3.3 in SOT-223, C6186, is a basic part it does list.)
    const basic = await jlcProvider.search('AMS1117-3.3', { limit: 5, basicOnly: true, package: 'sot-223' });
    expect(basic.length).toBeGreaterThan(0);
    expect(basic.map((r) => r.id)).toContain('C6186');
    for (const r of basic) {
      expect(r.basic).toBe(true);
      expect(r.package).toBe('SOT-223');
      expect(r.stock).toBeGreaterThan(0);
    }
  });
});

describe.skipIf(!process.env.LIVE_TESTS)('live: fetchLcscPart', () => {
  it('fetches and converts NE555DR (C7593) like the saved fixture', async () => {
    const live = await fetchLcscPart('C7593');
    expect(live.part).toMatchObject({ sku: 'C7593', mpn: 'NE555DR', supplier: 'LCSC' });
    expect(live.symbol.pins).toHaveLength(8);
    expect(live.footprint.pads).toHaveLength(8);
    // The library entry may be edited upstream, but pad numbers and positions should not move.
    const saved = cad('C7593');
    for (const p of saved.footprint.pads) {
      const q = pad(live.footprint, p.number);
      expect(q.x).toBeCloseTo(p.x, 2);
      expect(q.y).toBeCloseTo(p.y, 2);
    }
    expect(live.symbol.pins.map((p) => `${p.number}:${p.name}`).sort()).toEqual(saved.symbol.pins.map((p) => `${p.number}:${p.name}`).sort());
  });
});
