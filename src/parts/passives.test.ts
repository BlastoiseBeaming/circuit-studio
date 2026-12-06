import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePassiveQuery } from './passives';
import { jlcProvider, si } from './jlcsearch';

describe('parsePassiveQuery', () => {
  const r = (q: string, hint?: 'resistor' | 'capacitor') => parsePassiveQuery(q, hint);
  it('reads resistor values in the usual notations', () => {
    expect(r('47k 0603')).toEqual({ kind: 'resistor', value: 47000, package: '0603' });
    expect(r('4k7')?.value).toBeCloseTo(4700);
    expect(r('4.7k 1%')).toEqual({ kind: 'resistor', value: 4700, tolerance: 0.01 });
    expect(r('100R 0402')?.value).toBe(100);
    expect(r('2R2')?.value).toBeCloseTo(2.2);
    expect(r('1M')?.value).toBe(1e6);
    expect(r('330Ω')?.value).toBe(330);
    expect(r('10kohm 0805 5%')).toEqual({ kind: 'resistor', value: 10000, package: '0805', tolerance: 0.05 });
    expect(r('0R')?.value).toBe(0);
    expect(r('resistor 10k')?.kind).toBe('resistor');
  });
  it('reads capacitor values', () => {
    expect(r('100n 0603')?.kind).toBe('capacitor');
    expect(r('100n 0603')?.value).toBeCloseTo(1e-7, 15);
    expect(r('0.1uF 50V X7R')).toMatchObject({ kind: 'capacitor', voltage: 50 });
    expect(r('0.1uF')?.value).toBeCloseTo(1e-7, 15);
    expect(r('4u7')?.value).toBeCloseTo(4.7e-6, 12);
    expect(r('22p')?.value).toBeCloseTo(22e-12, 18);
    expect(r('10µF 0805 16V')).toMatchObject({ kind: 'capacitor', package: '0805', voltage: 16 });
  });
  it('uses the hint for bare numbers and refuses a contradiction', () => {
    expect(r('100')).toBeNull();
    expect(r('100', 'resistor')?.value).toBe(100);
    expect(r('100 0603', 'resistor')).toEqual({ kind: 'resistor', value: 100, package: '0603' });
    expect(r('100n', 'resistor')).toBeNull();
    expect(r('10k', 'capacitor')).toBeNull();
  });
  it('leaves everything else to the text search', () => {
    for (const q of ['2N7002', '1N4148W', 'RP2040', 'AMS1117-3.3', 'TPS563201', 'USB-C receptacle 16P', 'NE555 SOIC-8', '10k 4k7', 'LM358', 'BC547', '']) {
      expect(r(q), q).toBeNull();
    }
  });
  it('formats values', () => {
    expect(si(47000)).toBe('47 k');
    expect(si(1e-7)).toBe('100 n');
    expect(si(4.7e-6)).toBe('4.7 µ');
    expect(si(22e-12)).toBe('22 p');
    expect(si(330)).toBe('330 ');
  });
});

describe('jlcProvider value search (network stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const row = (lcsc: number, o: Record<string, unknown>) => ({ lcsc, mfr: `P${lcsc}`, description: 'x', package: '0603', stock: null, price1: 0.002, is_basic: false, is_preferred: false, tolerance_fraction: 0.01, ...o });
  function stub(reply: (url: URL) => unknown): URL[] {
    const calls: URL[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      calls.push(url);
      return new Response(JSON.stringify(reply(url)), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    return calls;
  }

  it('asks the resistor table by value and puts basic, stocked parts first', async () => {
    const calls = stub(() => ({ resistors: [
      row(1, { stock: 50 }), row(2, { is_basic: true }), row(3, { tolerance_fraction: 0.05, is_basic: true, stock: 900 }), row(4, { stock: 0 }), row(5, { stock: 700 }),
    ] }));
    const out = await jlcProvider.search('47k 0603 1%', { inStockOnly: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].pathname).toBe('/resistors/list.json');
    expect(calls[0].searchParams.get('resistance')).toBe('47000');
    expect(calls[0].searchParams.get('package')).toBe('0603');
    // 5% part dropped by the 1% request, zero-stock part dropped, basic part first, then by stock.
    expect(out.map((p) => p.id)).toEqual(['C2', 'C5', 'C1']);
    expect(out[0].attributes?.Value).toBe('47 kΩ');
    expect(out[0].attributes?.Tolerance).toBe('±1%');
    expect(out[0].price).toBe(0.002);
  });

  it('asks the capacitor table in farads and honours a voltage request', async () => {
    const calls = stub(() => ({ capacitors: [row(10, { voltage_rating: 16 }), row(11, { voltage_rating: 50, temperature_coefficient: 'X7R' })] }));
    const out = await jlcProvider.search('100n 0603 50V');
    expect(calls[0].pathname).toBe('/capacitors/list.json');
    expect(Number(calls[0].searchParams.get('capacitance'))).toBeCloseTo(1e-7, 15);
    expect(out.map((p) => p.id)).toEqual(['C11']);
    expect(out[0].attributes).toMatchObject({ Value: '100 nF', 'Voltage rating': '50 V', Dielectric: 'X7R' });
  });

  it('falls back to the text search when the table has nothing or fails', async () => {
    const calls = stub((url) => (url.pathname.startsWith('/resistors') ? { resistors: [] } : { components: [{ lcsc: 99, mfr: 'TXT', package: '0603', description: 'd', stock: 5, price: 0.01, is_basic: false, is_preferred: false }] }));
    const out = await jlcProvider.search('47k 0603');
    expect(calls.map((c) => c.pathname)).toEqual(['/resistors/list.json', '/components/list.json']);
    expect(out.map((p) => p.id)).toEqual(['C99']);
  });

  it('does not use the tables for part numbers', async () => {
    const calls = stub(() => ({ components: [] }));
    await jlcProvider.search('2N7002');
    expect(calls.every((c) => c.pathname === '/components/list.json')).toBe(true);
  });
});
