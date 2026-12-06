// JLCPCB / LCSC catalogue search through the community "jlcsearch" service
// (https://jlcsearch.tscircuit.com, source: github.com/tscircuit/jlcsearch).
//
// Endpoints used (confirmed against the live service and its source):
//   GET /components/list.json?search=<text>&package=<exact>&is_basic=true
//       -> { components: [{ lcsc, mfr, package, description, stock, price,
//            category, subcategory, is_basic, is_preferred }] }
//       `price` is a ladder string "1-9:0.9941,10-29:0.9078,...". At most 100 rows.
//   GET /api/search?q=<text>&limit=<1..1000>&package=<exact>&is_basic=true
//       -> { components: [{ lcsc, mfr, package, description, stock, price,
//            is_basic, is_preferred, stock_checked_at? }] }
//       `price` is the quantity-1 price as a number. Used when more than 100
//       results are wanted.
//
// Things worth knowing about the service:
//   - `lcsc` is the number without the "C". A query that is only digits, or
//     "C" + digits, is an exact part-number lookup, never a text search.
//   - Text search only returns parts whose stock was recently verified as
//     greater than zero, ordered by stock. Every term must match.
//   - `stock` is null when the quantity is unknown (not verified lately). That
//     is not the same as zero.
//   - There is no manufacturer or datasheet field.
//   - Text queries need one term of three or more characters, otherwise the
//     service answers HTTP 400 with a message, which is passed on as the error.
//   - Because of the stock rule above, the text index misses many of the most
//     common basic resistors and capacitors. Queries that read as a value
//     ("47k 0603 1%") therefore go to the parametric tables instead:
//   GET /resistors/list.json?resistance=<ohms>&package=<exact>
//   GET /capacitors/list.json?capacitance=<farads>&package=<exact>
//       -> { resistors | capacitors: [{ lcsc, mfr, description, stock, price1,
//            package, tolerance_fraction, is_basic, ... }] }  (at most 100 rows)
import type { PartResult, PartsProvider, SearchOpts } from './types';
import { fetchJson, HttpError } from './net';
import { type PassiveQuery, parsePassiveQuery } from './passives';

const BASE = 'https://jlcsearch.tscircuit.com';
const LIST_LIMIT = 100;
const API_LIMIT = 1000;
const DEFAULT_LIMIT = 50;
const MAX_QUERY = 256;

interface PriceBreak {
  qty: number;
  price: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** "C25804", "c25804" or "25804" -> 25804. Anything else -> null. */
export function parseLcscNumber(text: string): number | null {
  const m = /^C?([1-9]\d{0,11})$/i.exec(text.trim());
  return m ? Number(m[1]) : null;
}

/**
 * Price breaks from whatever the API sent: a number, a numeric string, a
 * ladder "1-9:0.99,10-29:0.90,100-:0.76", or a JSON list of { qFrom, price }.
 */
export function parsePriceBreaks(raw: unknown): PriceBreak[] {
  const ok = (qty: number, price: number): boolean => Number.isFinite(qty) && qty >= 0 && Number.isFinite(price) && price >= 0;
  const out: PriceBreak[] = [];
  if (typeof raw === 'number') {
    if (ok(1, raw)) out.push({ qty: 1, price: raw });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const t of raw) {
      if (!isRecord(t)) continue;
      const qty = Number(t.qFrom ?? t.qty ?? 1);
      const price = Number(t.price);
      if (t.price != null && t.price !== '' && ok(qty, price)) out.push({ qty: Math.max(1, qty), price });
    }
    return out.sort((a, b) => a.qty - b.qty);
  }
  if (typeof raw !== 'string') return out;
  const text = raw.trim();
  if (!text) return out;
  if (text.startsWith('[')) {
    try {
      return parsePriceBreaks(JSON.parse(text) as unknown);
    } catch {
      return out;
    }
  }
  if (/^\d+(\.\d+)?$/.test(text)) return [{ qty: 1, price: Number(text) }];
  for (const part of text.split(',')) {
    const m = /^\s*(\d+)\s*-\s*\d*\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(part);
    if (!m) continue;
    const qty = Number(m[1]);
    const price = Number(m[2]);
    if (ok(qty, price)) out.push({ qty: Math.max(1, qty), price });
  }
  return out.sort((a, b) => a.qty - b.qty);
}

const normPkg = (s: string): string => s.toUpperCase().replace(/\s+/g, '');

/**
 * Loose package comparison for the client-side filter: equal, or the catalogue
 * name continues with a qualifier ("LQFN-56" matches "LQFN-56(7x7)", "SOIC-8"
 * matches "SOIC-8-EP") but not with more of the name ("0603" does not match
 * "0603x4", "SOT-23" does not match "SOT-23-5").
 */
export function packageMatches(candidate: string, wanted: string): boolean {
  const c = normPkg(candidate);
  const w = normPkg(wanted);
  if (!w) return true;
  if (c === w) return true;
  if (!c.startsWith(w)) return false;
  const rest = c.slice(w.length);
  if (/^[(_,]/.test(rest)) return true;
  return /^-[^0-9]/.test(rest);
}

/** One row of either endpoint -> PartResult, or null when the row is unusable. */
export function toPartResult(raw: unknown): PartResult | null {
  if (!isRecord(raw)) return null;
  const n = typeof raw.lcsc === 'number' ? raw.lcsc : Number(raw.lcsc);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const id = `C${n}`;
  const breaks = parsePriceBreaks(raw.price ?? raw.price1);
  const basic = raw.is_basic === true || raw.is_basic === 1;
  const preferred = raw.is_preferred === true || raw.is_preferred === 1;

  const attributes: Record<string, string> = {
    'JLCPCB class': basic ? 'Basic' : preferred ? 'Preferred extended' : 'Extended',
  };
  if (breaks.length > 1) attributes['Price breaks'] = breaks.map((b) => `${b.qty}+ $${b.price}`).join(', ');
  if (raw.is_standard_only === true) attributes['Assembly'] = 'Standard PCBA only';
  const checked = str(raw.stock_checked_at);
  if (checked && checked.length <= 40) attributes['Stock checked'] = checked;

  const result: PartResult = {
    id,
    sku: id,
    supplier: 'LCSC',
    basic,
    hasCad: true,
    url: `https://jlcpcb.com/partdetail/${id}`,
    datasheet: `https://www.lcsc.com/datasheet/${id}.pdf`,
    attributes,
  };
  const mpn = str(raw.mfr);
  if (mpn) result.mpn = mpn;
  const manufacturer = str(raw.manufacturer);
  if (manufacturer) result.manufacturer = manufacturer;
  const description = str(raw.description);
  if (description) result.description = description;
  const pkg = str(raw.package);
  if (pkg) result.package = pkg;
  // null / missing stock means "unknown", so it is left out rather than shown as 0.
  if (typeof raw.stock === 'number' && Number.isFinite(raw.stock) && raw.stock >= 0) result.stock = Math.floor(raw.stock);
  if (breaks.length) result.price = breaks[0].price;
  const category = [str(raw.category), str(raw.subcategory)].filter(Boolean).join(' / ');
  if (category) result.category = category;
  return result;
}

interface Query {
  text: string;
  limit: number;
  /** Exact package name passed to the API. */
  pkg?: string;
  basicOnly: boolean;
}

function buildUrl(q: Query): string {
  const p = new URLSearchParams();
  const useApi = q.limit > LIST_LIMIT;
  p.set(useApi ? 'q' : 'search', q.text);
  if (useApi) p.set('limit', String(Math.min(q.limit, API_LIMIT)));
  if (q.pkg) p.set('package', q.pkg);
  if (q.basicOnly) p.set('is_basic', 'true');
  return `${BASE}${useApi ? '/api/search' : '/components/list.json'}?${p.toString()}`;
}

async function runQuery(q: Query): Promise<PartResult[]> {
  let json: unknown;
  try {
    json = await fetchJson<unknown>(buildUrl(q));
  } catch (err) {
    // The service explains rejected queries ("Add another search term ...") in the body.
    if (err instanceof HttpError && err.body) {
      let message = '';
      try {
        const body = JSON.parse(err.body) as unknown;
        if (isRecord(body)) message = str(body.message) || str(body.error);
      } catch {
        // not JSON; fall through to the HTTP error
      }
      if (message) throw new Error(`JLC parts search: ${message.slice(0, 300)}`);
    }
    throw err;
  }
  if (!isRecord(json) || !Array.isArray(json.components)) throw new Error('JLC parts search returned an unexpected response');
  const out: PartResult[] = [];
  const seen = new Set<string>();
  for (const row of json.components) {
    const r = toPartResult(row);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

function applyFilters(list: PartResult[], opts: SearchOpts, pkg: string | undefined): PartResult[] {
  return list.filter((r) => {
    if (opts.basicOnly && !r.basic) return false;
    // Unknown stock is kept: the service reports "unknown" for many parts that are in stock.
    if (opts.inStockOnly && r.stock === 0) return false;
    if (pkg && !packageMatches(r.package ?? '', pkg)) return false;
    return true;
  });
}

const SI: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
/** 47000 -> "47 k", 1e-7 -> "100 n". */
export function si(value: number): string {
  if (!(value > 0)) return '0 ';
  for (const [m, p] of SI) if (value >= m * 0.9995) return `${Number((value / m).toPrecision(4))} ${p}`;
  return `${value} `;
}

/** Resistors or capacitors of one value, from the catalogue's parametric tables. */
async function searchPassive(q: PassiveQuery, opts: SearchOpts, wantedPkg: string | undefined): Promise<PartResult[]> {
  const table = q.kind === 'resistor' ? 'resistors' : 'capacitors';
  const p = new URLSearchParams();
  p.set(q.kind === 'resistor' ? 'resistance' : 'capacitance', String(Number(q.value.toPrecision(6))));
  const pkg = wantedPkg ?? q.package;
  if (pkg) p.set('package', pkg.toUpperCase());
  const json = await fetchJson<unknown>(`${BASE}/${table}/list.json?${p.toString()}`);
  const rows = isRecord(json) && Array.isArray(json[table]) ? (json[table] as unknown[]) : [];
  const out: PartResult[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const tol = typeof row.tolerance_fraction === 'number' ? row.tolerance_fraction : undefined;
    const volts = typeof row.voltage_rating === 'number' ? row.voltage_rating : undefined;
    if (q.tolerance !== undefined && tol !== undefined && tol > q.tolerance + 1e-9) continue;
    if (q.voltage !== undefined && volts !== undefined && volts < q.voltage - 1e-9) continue;
    const r = toPartResult(row);
    if (!r || seen.has(r.id)) continue;
    if (opts.basicOnly && !r.basic) continue;
    if (opts.inStockOnly && r.stock === 0) continue;
    seen.add(r.id);
    const a = (r.attributes ??= {});
    a.Value = `${si(q.value)}${q.kind === 'resistor' ? 'Ω' : 'F'}`;
    if (tol !== undefined) a.Tolerance = `±${Number((tol * 100).toPrecision(3))}%`;
    if (volts !== undefined) a['Voltage rating'] = `${volts} V`;
    const tc = str(row.temperature_coefficient);
    if (tc) a.Dielectric = tc;
    out.push(r);
  }
  // Basic parts first (no extended-part fee), then the best stocked, then the cheapest.
  out.sort((x, y) => Number(!!y.basic) - Number(!!x.basic) || (y.stock ?? -1) - (x.stock ?? -1) || (x.price ?? Infinity) - (y.price ?? Infinity));
  return out;
}

async function search(query: string, opts: SearchOpts = {}): Promise<PartResult[]> {
  const text = query.trim().replace(/\s+/g, ' ').slice(0, MAX_QUERY);
  if (!text) return [];
  const limit = Math.max(1, Math.min(API_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
  const basicOnly = opts.basicOnly === true;
  const wantedPkg = opts.package?.trim() || undefined;
  // The API compares package names exactly; simple codes are upper case in the catalogue.
  const apiPkg = wantedPkg && /^[a-z0-9-]+$/i.test(wantedPkg) ? wantedPkg.toUpperCase() : wantedPkg;

  const lcsc = parseLcscNumber(text);
  if (lcsc !== null) {
    // Exact part number. Filters are applied here so the lookup itself stays unfiltered.
    const found = await runQuery({ text: `C${lcsc}`, limit: 1, basicOnly: false });
    const exact = found.filter((r) => r.id === `C${lcsc}`);
    if (exact.length === 1 && exact[0].stock === undefined && exact[0].mpn) {
      // The exact lookup reports stock only when it was checked in the last few
      // hours. The text index may still hold a recent quantity for the part.
      try {
        const byName = await runQuery({ text: exact[0].mpn.slice(0, MAX_QUERY), limit: LIST_LIMIT, basicOnly: false });
        const same = byName.find((r) => r.id === exact[0].id);
        if (same?.stock !== undefined) exact[0].stock = same.stock;
      } catch {
        // best effort; stock stays unknown
      }
    }
    return applyFilters(exact, opts, wantedPkg).slice(0, limit);
  }

  // A value such as "47k 0603" is looked up in the parametric tables first.
  const passive = parsePassiveQuery(text, opts.kind);
  if (passive) {
    try {
      const found = await searchPassive(passive, opts, wantedPkg);
      if (found.length) return found.slice(0, limit);
    } catch {
      // The tables are a shortcut; if they fail, the text search below still runs.
    }
  }

  let list = applyFilters(await runQuery({ text, limit, pkg: apiPkg, basicOnly }), opts, wantedPkg);
  if (list.length === 0 && wantedPkg) {
    // Nothing under that exact package name. Search with the package as one
    // more term instead and match the name loosely on this side.
    const tokens = text.toLowerCase().split(/[^a-z0-9]+/);
    const extra = wantedPkg.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !tokens.includes(t));
    const wider = [text, ...extra].join(' ').slice(0, MAX_QUERY);
    list = applyFilters(await runQuery({ text: wider, limit: Math.max(limit, LIST_LIMIT), basicOnly }), opts, wantedPkg);
  }
  return list.slice(0, limit);
}

export const jlcProvider: PartsProvider = {
  id: 'jlc',
  name: 'JLCPCB / LCSC',
  needsKey: false,
  search,
};
