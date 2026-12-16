import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project } from '../core/types';
import { newProject } from '../core/project';
import { addComponent, connectPinToNet } from '../core/build';
import { syncBoard } from '../core/board';
import { generateBom } from '../fab';
import { applyPicks, type PartSearch, partWishes, pickParts, suits, voltsFromNet } from './autopick';
import type { PartResult } from './types';

const put = (d: Project, symbolId: string, value: string, footprintId: string | undefined, nets: string[] = []) => {
  const c = addComponent(d, undefined, { symbolId, x: d.sheets[0].components.length * 25.4, y: 0, value, footprintId });
  nets.forEach((n, i) => connectPinToNet(d, undefined, c.id, String(i + 1), n));
  return c.ref;
};
const project = (build: (d: Project) => void): Project => produce(newProject('pick'), build);

const row = (sku: string, o: Partial<PartResult> & { tol?: string; volts?: string; tc?: string; cls?: string }): PartResult => ({
  id: sku, sku, supplier: 'LCSC', mpn: `M-${sku}`, package: '0603', stock: 50_000, price: 0.01, ...o,
  attributes: { 'JLCPCB class': o.cls ?? (o.basic ? 'Basic' : 'Extended'), ...(o.tol ? { Tolerance: o.tol } : {}), ...(o.volts ? { 'Voltage rating': o.volts } : {}), ...(o.tc ? { Dielectric: o.tc } : {}) },
});
/** A catalogue that answers every query with these rows, and remembers what it was asked. */
const catalogue = (rows: PartResult[]): { search: PartSearch; asked: string[] } => {
  const asked: string[] = [];
  return { asked, search: async (q, o) => { asked.push(`${q} ${o?.package ?? ''}${o?.basicOnly ? ' basic' : ''}`); return rows; } };
};

describe('choosing real parts for generic values', () => {
  it('reads the voltage out of a net name', () => {
    expect(['+3V3', '+5V', '+12V', '+1V1', 'VBUS', 'VBUS2', 'GND', '5V_USB', 'BAT_3V7', '+24V'].map(voltsFromNet)).toEqual([3.3, 5, 12, 1.1, 5, 5, 0, 5, 3.7, 24]);
    // Names that do not say, including ones with a stray digit and V in them.
    expect(['VIN', 'VCC', 'SDA', 'U1_SS', 'REV2', 'LV1'].map(voltsFromNet)).toEqual([null, null, null, null, null, null]);
  });

  it('groups equal parts and works out what each needs', () => {
    const p = project((d) => {
      put(d, 'R', '10k', 'R_0603', ['+5V', 'A']);
      put(d, 'R', '10K', 'R_0603', ['A', 'GND']);
      put(d, 'R', '10k', 'R_0402', ['A', 'GND']);
      put(d, 'C', '100n', 'C_0603', ['+12V', 'GND']);
      put(d, 'C', '100n', 'C_0603', ['+3V3', 'GND']);
      put(d, 'C', '10u 25V', 'C_0805', ['+5V', 'GND']);
      put(d, 'C', '100n', 'C_0603', ['VIN', 'GND']);
      put(d, 'LED', 'Green', 'LED_0603');
    });
    const between = partWishes(project((d) => { put(d, 'C', '1u', 'C_0805', ['+12V', '-12V']); put(d, 'C', '1u', 'C_0805', ['+5V', '+3V3']); })).wishes;
    expect(between.map((w) => w.volts)).toEqual([48, 10]);
    const { wishes, skipped } = partWishes(p);
    expect(skipped).toEqual([]);
    expect(wishes.map((w) => [w.refs.join(), w.package, w.volts, !!w.voltsGuessed])).toEqual([
      ['C1', '0603', 24, false], // twice the 12 V rail
      ['C2', '0603', 6.6, false],
      ['C3', '0805', 25, false], // as written
      ['C4', '0603', 25, true], // VIN could be anything
      ['D1', '0603', undefined, false],
      ['R1,R2', '0603', undefined, false],
      ['R3', '0402', undefined, false],
    ]);
  });

  it('leaves what it cannot decide, and says why', () => {
    const p = project((d) => {
      put(d, 'NE555', 'NE555', 'SOIC-8');
      put(d, 'CP', '100u', 'CP_Radial_D5_P2');
      put(d, 'R', 'shunt', 'R_0603');
      put(d, 'LED', 'RGB', 'LED_0603');
      put(d, 'MountingHole', 'M3', 'MountingHole_3.2mm_M3');
      const taken = put(d, 'R', '10k', 'R_0603');
      d.sheets[0].components.find((c) => c.ref === taken)!.part = { supplier: 'LCSC', sku: 'C1' };
      const dnp = put(d, 'R', '10k', 'R_0603');
      d.sheets[0].components.find((c) => c.ref === dnp)!.dnp = true;
    });
    const { wishes, skipped } = partWishes(p);
    expect(wishes).toEqual([]);
    expect(skipped.map((s) => s.refs.join())).toEqual(['C1', 'D1', 'R1', 'U1']);
    expect(skipped.find((s) => s.refs[0] === 'R1')!.reason).toMatch(/not a resistor value/);
    // Named on purpose, a part that already has a number is looked up again.
    expect(partWishes(p, ['R2']).wishes.map((w) => w.refs)).toEqual([['R2']]);
  });

  it('turns down parts that would not do the job', () => {
    const cap = { kind: 'capacitor' as const, refs: ['C1'], value: '100n', package: '0603', amount: 1e-7, volts: 10 };
    const ok = { volts: '16 V', tc: 'X7R' };
    expect(suits(cap, row('C1', ok))).toBe(true);
    expect(suits(cap, row('C2', { ...ok, volts: '6.3 V' })), 'voltage too low').toBe(false);
    expect(suits(cap, row('C3', { volts: '16 V', tc: 'Y5V' })), 'loses most of its value').toBe(false);
    expect(suits(cap, row('C4', { tc: 'X7R' })), 'no rating given').toBe(false);
    expect(suits(cap, row('C5', { ...ok, package: '0805' })), 'another size').toBe(false);
    expect(suits(cap, row('C6', { ...ok, stock: 12 })), 'nearly sold out').toBe(false);
    const small = { ...cap, value: '15p', amount: 15e-12 };
    expect([row('C7', { volts: '50 V', tc: 'C0G' }), row('C8', { volts: '50 V', tc: 'X7R' })].map((r) => suits(small, r))).toEqual([true, false]);
    const res = { kind: 'resistor' as const, refs: ['R1'], value: '10k', package: '0603', amount: 1e4 };
    expect([row('C9', { tol: '±1%' }), row('C10', { tol: '±5%' }), row('C11', { tol: '±0.1%' }), row('C12', {})].map((r) => suits(res, r))).toEqual([true, false, true, false]);
    const led = { kind: 'led' as const, refs: ['D1'], value: 'Green', package: '0603', color: 'green' };
    const desc = (description: string) => suits(led, row('C13', { description }));
    expect(desc('20mA 2V Emerald Green 0603 LED Indication - Discrete ROHS')).toBe(true);
    expect(desc('573nm Yellow Green 0603 LED Indication - Discrete ROHS')).toBe(true);
    expect(desc('Red 0603 LED Indication - Discrete ROHS')).toBe(false);
    expect(desc('Red Green 0603 LED Indication - Discrete ROHS')).toBe(false);
    expect(desc('RGB Green 0603 LED')).toBe(false);
    expect(desc('Green connector')).toBe(false);
  });

  it('prefers basic parts, then known stock, then price, and asks with a unit', async () => {
    const p = project((d) => { put(d, 'R', '27', 'R_0603'); });
    const best = async (rows: PartResult[]) => (await pickParts(p, catalogue(rows).search)).picked[0]?.part.sku;
    const basic = row('C100', { tol: '±1%', basic: true, price: 0.02, stock: undefined });
    const cheap = row('C200', { tol: '±1%', price: 0.001, stock: undefined });
    const stocked = row('C300', { tol: '±1%', price: 0.005 });
    const dear = row('C400', { tol: '±1%', price: 0.5 });
    expect(await best([dear, cheap, stocked, basic])).toBe('C100');
    expect(await best([dear, cheap, stocked])).toBe('C300');
    expect(await best([cheap])).toBe('C200');
    const c = catalogue([basic]);
    const r = await pickParts(p, c.search);
    // "27" alone would be read as part number C27.
    expect(c.asked).toEqual(['27R 0603']);
    expect(r.picked[0].note).toMatch(/stock not confirmed/);
  });

  it('reports a value with no match and a search that fails, and carries on with the rest', async () => {
    const p = project((d) => {
      put(d, 'R', '10k', 'R_0603');
      put(d, 'R', '11k', 'R_0603');
      put(d, 'R', '12k', 'R_0603');
    });
    const r = await pickParts(p, async (q) => {
      if (q === '11000R') return [];
      if (q === '12000R') throw new Error('offline');
      return [row('C1', { tol: '±1%' })];
    });
    expect(r.picked.map((x) => x.wish.refs)).toEqual([['R1']]);
    expect(r.skipped.map((s) => `${s.refs}: ${s.reason}`).sort()).toEqual(['R2: nothing suitable in stock for 11k 0603', 'R3: the search failed (offline)']);
  });

  it('writes the choice into the schematic, the board and the bill of materials', async () => {
    const p = project((d) => {
      put(d, 'R', '10k', 'R_0603', ['A', 'B']);
      put(d, 'R', '10k', 'R_0603', ['A', 'B']);
      syncBoard(d);
    });
    const r = await pickParts(p, catalogue([row('C25804', { tol: '±1%', basic: true })]).search);
    let n = 0;
    const after = produce(p, (d) => { n = applyPicks(d, r.picked); });
    expect(n).toBe(2);
    expect(after.sheets[0].components.every((c) => c.part?.sku === 'C25804')).toBe(true);
    expect(after.board.components.every((c) => c.part?.sku === 'C25804')).toBe(true);
    expect(generateBom(after)).toMatchObject([{ sku: 'C25804', qty: 2 }]);
    expect(partWishes(after).wishes).toEqual([]);
  });
});
