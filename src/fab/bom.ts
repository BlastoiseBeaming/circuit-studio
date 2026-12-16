// Bill of materials in the layout JLCPCB's assembly service takes:
// Comment, Designator, Footprint, LCSC Part # (plus MPN, Manufacturer, Qty and
// the supplier, which JLCPCB ignores and people ordering elsewhere need).
import type { BoardComponent, Project } from '../core/types';
import { findFootprint } from '../library';
import { csvLine } from './csv';

export interface BomRow {
  /** The component value, e.g. "10k". */
  comment: string;
  /** Reference designators, naturally sorted (R2 before R10). */
  designators: string[];
  footprint: string;
  /** Supplier's part number. It is an LCSC number only when `supplier` is LCSC. */
  sku: string;
  mpn: string;
  manufacturer: string;
  qty: number;
  /** Supplier the SKU belongs to, e.g. "LCSC" or "Digi-Key"; empty when unknown. */
  supplier: string;
}

/** "R2" < "R10" < "U1": text compared as text, digit runs compared as numbers. */
export function naturalCompare(a: string, b: string): number {
  const ta = a.match(/\d+|\D+/g) ?? [];
  const tb = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const x = ta[i];
    const y = tb[i];
    const nx = /^\d/.test(x);
    const ny = /^\d/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d) return d;
      if (x.length !== y.length) return x.length - y.length;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return ta.length - tb.length;
}

const clean = (s: string | undefined): string => (s ?? '').trim();

/** Footprint name as it is shown in the BOM and placement files. */
export function footprintLabel(project: Pick<Project, 'footprints'>, c: Pick<BoardComponent, 'footprintId'>): string {
  return findFootprint(project, c.footprintId)?.name || c.footprintId || '';
}

/** True when the SKU can go in the "LCSC Part #" column. */
export function isLcscSku(supplier: string, sku: string): boolean {
  if (!sku) return false;
  const s = supplier.toLowerCase().replace(/[^a-z]/g, '');
  if (s === 'lcsc' || s === 'jlcpcb' || s === 'jlc') return true;
  // No supplier recorded: accept what looks like an LCSC number (C followed by digits).
  return s === '' && /^C\d+$/i.test(sku);
}

/** Populated components grouped by value + footprint + supplier SKU. */
export function generateBom(project: Project): BomRow[] {
  const groups = new Map<string, BomRow>();
  for (const c of project.board.components) {
    // A bare hole in the board is nothing to buy.
    if (c.dnp || /^MountingHole/.test(c.footprintId)) continue;
    const supplier = clean(c.part?.supplier);
    const sku = clean(c.part?.sku);
    const key = JSON.stringify([c.value, c.footprintId, supplier.toLowerCase(), sku]);
    let row = groups.get(key);
    if (!row) {
      row = { comment: c.value, designators: [], footprint: footprintLabel(project, c), sku, mpn: '', manufacturer: '', qty: 0, supplier };
      groups.set(key, row);
    }
    row.designators.push(c.ref);
    row.qty++;
    // Parts in one group share a SKU; take the maker's details from whichever one has them.
    if (!row.mpn) row.mpn = clean(c.part?.mpn);
    if (!row.manufacturer) row.manufacturer = clean(c.part?.manufacturer);
  }
  const rows = [...groups.values()];
  for (const r of rows) r.designators.sort(naturalCompare);
  rows.sort((a, b) => naturalCompare(a.designators[0], b.designators[0]));
  return rows;
}

export const BOM_HEADER = ['Comment', 'Designator', 'Footprint', 'LCSC Part #', 'MPN', 'Manufacturer', 'Qty', 'Supplier', 'Supplier Part #'];

export function bomCsv(rows: BomRow[]): string {
  const lines = [csvLine(BOM_HEADER)];
  for (const r of rows) {
    const supplier = r.supplier ?? '';
    lines.push(csvLine([
      r.comment,
      r.designators.join(','),
      r.footprint,
      isLcscSku(supplier, r.sku) ? r.sku : '',
      r.mpn,
      r.manufacturer,
      r.qty,
      supplier,
      r.sku,
    ]));
  }
  return lines.join('');
}
