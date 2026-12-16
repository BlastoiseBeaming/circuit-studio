import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { BoardComponent, PartInfo, Project } from '../core/types';
import { newProject } from '../core/project';
import { addComponent } from '../core/build';
import { fpToWorld, rotatePt } from '../core/geom';
import { findFootprint, findSymbol } from '../library';
import { convertEasyedaPart } from '../parts/easyeda';
import type { CadPart } from '../parts/types';
import { fabFrame, generateCpl, generateFab } from './index';
import { lookUpTurns, supplierTurn, turnsNeeded, type Turns } from './orientation';

/** Saved supplier responses for real parts. */
const cad = (id: string): CadPart => convertEasyedaPart(JSON.parse(readFileSync(new URL(`../parts/fixtures/${id}.json`, import.meta.url), 'utf8')));
const fetchSaved = async (sku: string): Promise<CadPart> => cad(sku);
const lib = (footprint: string, symbol?: string) => ({ footprint: findFootprint(null, footprint)!, symbol: findSymbol(null, symbol) });

const lcsc = (sku: string): PartInfo => ({ supplier: 'LCSC', sku });

/** A board carrying the given parts at assorted angles on both sides. */
function board(parts: { ref: string; symbol: string; footprint: string; sku?: string }[]): Project {
  return produce(newProject('turns'), (d) => {
    parts.forEach((q, i) => {
      for (const [k, side] of (['top', 'bottom'] as const).entries()) {
        for (const rot of [0, 90, 215]) {
          const ref = `${q.ref}${i}${k}${rot}`;
          const c = addComponent(d, undefined, { symbolId: q.symbol, x: 0, y: 0, ref, footprintId: q.footprint });
          d.board.components.push({ id: c.id, ref, value: '', footprintId: q.footprint, x: 10 + i * 7, y: 12 + rot / 20, rot, side, padNets: {}, part: q.sku ? lcsc(q.sku) : undefined });
        }
      }
    });
  });
}

/**
 * Do what the assembler does: take its own drawing of the part, turn it by the
 * angle in the placement file, set it down at the position in the file, and see
 * on which of our pads each of its pins lands. Returns "pin>pad" pairs.
 */
function assemble(p: Project, c: BoardComponent, row: { x: number; y: number; rotation: number }, theirs: CadPart): string[] {
  const frame = fabFrame(p);
  expect(row.x).toBeCloseTo(frame.x(c.x), 3);
  expect(row.y).toBeCloseTo(frame.y(c.y), 3);
  const ours = findFootprint(p, c.footprintId)!.pads.filter((q) => q.type !== 'npth').map((q) => ({ n: q.number, ...fpToWorld(c, q.x, q.y) }));
  return theirs.footprint.pads.filter((q) => q.type !== 'npth').map((q) => {
    const t = rotatePt(q.x, q.y, row.rotation);
    // The angle of a bottom part is as seen from below, so left and right swap in our top view.
    const at = { x: c.x + (c.side === 'bottom' ? -t.x : t.x), y: c.y + t.y };
    const hit = ours.map((o) => ({ n: o.n, d: Math.hypot(o.x - at.x, o.y - at.y) })).sort((a, b) => a.d - b.d)[0];
    expect(hit.d, `${c.ref} pin ${q.number}`).toBeLessThan(0.35);
    return `${q.number}>${hit.n}`;
  });
}

describe('part rotation in the placement file', () => {
  it('finds how the supplier draws real parts', () => {
    expect(supplierTurn(lib('SOIC-8'), cad('C7593'))).toBe(90);
    expect(supplierTurn(lib('SOT-23'), cad('C20526'))).toBe(180);
    expect(supplierTurn(lib('SOT-223'), cad('C6186'))).toBe(180); // its tab is pad 4 there and pad 2 here
    expect(supplierTurn(lib('SOT-23-6'), cad('C191884'))).toBe(90);
    expect(supplierTurn(lib('QFN-56_7x7_P0.4_EP3.2'), cad('C2040'))).toBe(0);
    expect(supplierTurn(lib('R_0603'), cad('C25804'))).toBe(0);
  });

  it('goes by pole, not pin number, for an LED', () => {
    const led = cad('C2286');
    // This maker calls the anode pin 1; here pin 1 is the cathode.
    expect(led.symbol.pins.map((q) => `${q.number}${q.name}`).sort()).toEqual(['1A', '2K']);
    expect(supplierTurn(lib('LED_0603', 'LED'), led)).toBe(0);
    // By number alone it would come out backwards, so a drawing without pole names is no answer.
    expect(supplierTurn({ footprint: lib('LED_0603').footprint }, { footprint: led.footprint })).toBe(180);
    expect(supplierTurn(lib('LED_0603', 'LED'), { footprint: led.footprint })).toBeNull();
  });

  it('does not answer when the drawing is of something else', () => {
    expect(supplierTurn(lib('SOIC-8'), cad('C71035'))).toBeNull(); // a 14-pin part
    expect(supplierTurn(lib('SOT-23'), cad('C7593'))).toBeNull();
    expect(supplierTurn(lib('R_0603'), cad('C2040'))).toBeNull();
  });

  it('puts every pin of the real part on its own pad, at any angle, on both sides of the board', async () => {
    const p = board([
      { ref: 'U', symbol: 'NE555', footprint: 'SOIC-8', sku: 'C7593' },
      { ref: 'Q', symbol: 'Q_NPN_BEC', footprint: 'SOT-23', sku: 'C20526' },
      { ref: 'D', symbol: 'LED', footprint: 'LED_0603', sku: 'C2286' },
      { ref: 'R', symbol: 'R', footprint: 'R_0603', sku: 'C25804' },
      { ref: 'U9', symbol: 'RP2040', footprint: 'QFN-56_7x7_P0.4_EP3.2', sku: 'C2040' },
    ]);
    const turns = await lookUpTurns(p, fetchSaved);
    expect(turns.size).toBe(5);
    const rows = generateCpl(p, turns);
    expect(rows).toHaveLength(p.board.components.length);
    for (const row of rows) {
      const c = p.board.components.find((k) => k.ref === row.designator)!;
      const pairs = assemble(p, c, row, cad(c.part!.sku!));
      // The LED's pins are numbered the other way round; everything else matches by number.
      for (const q of pairs) expect(q, c.ref).toBe(c.part!.sku === 'C2286' ? (q.startsWith('1') ? '1>2' : '2>1') : `${q.split('>')[0]}>${q.split('>')[0]}`);
      expect(row.unconfirmed).toBeUndefined();
    }
  });

  it('asks once per part number, and survives a supplier that does not answer', async () => {
    const p = board([{ ref: 'U', symbol: 'NE555', footprint: 'SOIC-8', sku: 'C7593' }, { ref: 'D', symbol: 'LED', footprint: 'LED_0603', sku: 'C2286' }]);
    expect(turnsNeeded(p).map((n) => n.sku).sort()).toEqual(['C2286', 'C7593']);
    let asked = 0;
    const turns = await lookUpTurns(p, async (sku) => {
      asked++;
      if (sku === 'C2286') throw new Error('offline');
      return cad(sku);
    });
    expect(asked).toBe(2);
    await lookUpTurns(p, async () => { throw new Error('should not ask again'); }, turns);
    const rows = generateCpl(p, turns);
    expect(rows.filter((r) => r.unconfirmed).map((r) => r.designator[0])).toEqual(Array(6).fill('D'));
  });

  it('without a part number, trusts only families that are always drawn the same way, and says which parts to check', () => {
    const p = board([
      { ref: 'U', symbol: 'NE555', footprint: 'SOIC-8' },
      { ref: 'R', symbol: 'R', footprint: 'R_0603' },
      { ref: 'D', symbol: 'LED', footprint: 'LED_0603' },
      { ref: 'U8', symbol: 'Regulator_SOT23-5', footprint: 'SOT-23-5' },
    ]);
    const rows = generateCpl(p);
    const unsure = [...new Set(rows.filter((r) => r.unconfirmed).map((r) => r.footprint))].sort();
    expect(unsure).toEqual(['LED_0603_1608Metric', 'SOT-23-5']);
    expect(rows.find((r) => r.designator === 'U000')!.rotation).toBe(270);
    const warning = generateFab(p).warnings.find((w) => w.startsWith('Rotation not confirmed'))!;
    expect(warning).toMatch(/D200/);
    expect(warning).not.toMatch(/U000|R100/);
    // Nothing to say about a board where everything is confirmed.
    const none: Turns = new Map();
    expect(generateFab(board([{ ref: 'R', symbol: 'R', footprint: 'R_0603' }]), none).warnings.some((w) => w.startsWith('Rotation'))).toBe(false);
  });

  it('leaves imported footprints alone: they are the supplier\'s own drawing', async () => {
    const part = cad('C191884');
    const p = produce(newProject('imported'), (d) => {
      d.symbols[part.symbol.id] = part.symbol;
      d.footprints[part.footprint.id] = part.footprint;
      d.board.components.push({ id: 'u', ref: 'U1', value: '', footprintId: part.footprint.id, x: 5, y: 5, rot: 90, side: 'top', padNets: {}, part: part.part });
    });
    expect(turnsNeeded(p)).toEqual([]);
    const [row] = generateCpl(p);
    expect(row).toMatchObject({ rotation: 90 });
    expect(assemble(p, p.board.components[0], row, part).every((q) => q.split('>')[0] === q.split('>')[1])).toBe(true);
  });
});
