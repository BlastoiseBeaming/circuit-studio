// Search real, orderable parts and either attach one to the selected
// component or import its symbol and footprint and place it.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PartInfo } from '../core/types';
import { doc, ui, useDoc, useUi } from '../core/store';
import { getSheet } from '../core/build';
import { findSymbol } from '../library';
import { toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { jlcProvider } from './jlcsearch';
import { fetchLcscPart } from './easyeda';
import { LibraryCredit } from './Credit';
import type { PartResult } from './types';

function packageHint(footprintId: string | undefined): string {
  if (!footprintId) return '';
  const chip = /_(0201|0402|0603|0805|1206|1210|2512)$/.exec(footprintId);
  if (chip) return chip[1];
  const m = /^(SOIC-\d+|TSSOP-\d+|SOT-23(?:-\d)?|SOT-223|DIP-\d+)/.exec(footprintId);
  return m ? m[1] : '';
}

function toPartInfo(r: PartResult): PartInfo {
  const { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic } = r;
  return { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic };
}

const money = (v: number) => `$${v < 0.1 ? v.toFixed(4) : v.toFixed(2)}`;

export function PartsPanel() {
  const project = useDoc((p) => p);
  const view = useUi((s) => s.view);
  const sheetId = useUi((s) => s.sheetId);
  const selection = useUi((s) => s.selection);
  const sheet = getSheet(project, sheetId);
  const targets = useMemo(
    () => (view === 'schematic' ? sheet.components.filter((c) => selection.includes(c.id) && !findSymbol(project, c.symbolId)?.power) : []),
    [view, sheet.components, selection, project.symbols],
  );
  const target = targets[0];

  const [query, setQuery] = useState('');
  const [basicOnly, setBasicOnly] = useState(false);
  const [inStock, setInStock] = useState(true);
  const [results, setResults] = useState<PartResult[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const seq = useRef(0);
  const prefilled = useRef<string | null>(null);

  // Offer a starting query for the selected component, once per component.
  useEffect(() => {
    if (!target || prefilled.current === target.id) return;
    prefilled.current = target.id;
    const suggestion = [target.part?.mpn ?? target.value, packageHint(target.footprintId)].filter(Boolean).join(' ');
    setQuery(suggestion);
    setResults(null);
    setError(null);
  }, [target]);

  const run = async (q = query) => {
    const text = q.trim();
    if (!text) return;
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      // When the query names the selected part's package, hold results to exactly that
      // package, so "47k 0603" does not surface 0603x4 resistor arrays first.
      const hint = packageHint(target?.footprintId);
      const pkg = hint && text.toLowerCase().includes(hint.toLowerCase()) ? hint : undefined;
      const symbolId = target?.symbolId;
      const kind = symbolId === 'R' ? 'resistor' : symbolId === 'C' || symbolId === 'CP' ? 'capacitor' : undefined;
      const list = await jlcProvider.search(text, { limit: 40, basicOnly, inStockOnly: inStock, package: pkg, kind });
      // Basic parts first (no extra assembly fee), then the best stocked.
      list.sort((a, b) => Number(!!b.basic) - Number(!!a.basic) || (b.stock ?? -1) - (a.stock ?? -1));
      if (mine === seq.current) setResults(list);
    } catch (err) {
      if (mine === seq.current) {
        setResults(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  const assign = (r: PartResult) => {
    const ids = new Set(targets.map((t) => t.id));
    const part = toPartInfo(r);
    doc.update((d) => {
      for (const c of getSheet(d, sheetId).components) if (ids.has(c.id)) c.part = part;
    });
    toast(`${r.mpn ?? r.id} assigned to ${targets.map((t) => t.ref).join(', ')}`, 'ok');
  };

  const place = async (r: PartResult) => {
    setImporting(r.id);
    try {
      const project = doc.generation;
      const cad = await fetchLcscPart(r.id);
      if (doc.generation !== project) return;
      doc.update((d) => {
        d.symbols[cad.symbol.id] = cad.symbol;
        d.footprints[cad.footprint.id] = cad.footprint;
      });
      ui.patch({
        view: 'schematic', schTool: 'place', selection: [],
        placing: { symbolId: cad.symbol.id, footprintId: cad.footprint.id, value: cad.part.mpn ?? r.mpn ?? r.id, rot: 0, mirror: false, part: { ...toPartInfo(r), ...cad.part } },
      });
      toast(`Imported ${cad.part.mpn ?? r.id}: click on the sheet to place it`, 'ok');
      for (const w of (cad.warnings ?? []).slice(0, 3)) toast(w, 'error');
    } catch (err) {
      toast(`Could not import ${r.id}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="parts">
      <div className="parts-head">
        {target ? (
          <div className="small">
            Choosing a real part for <strong>{targets.map((t) => t.ref).join(', ')}</strong>
            <span className="muted"> ({target.value}{target.footprintId ? `, ${target.footprintId}` : ''})</span>
          </div>
        ) : (
          <div className="small muted">Search the JLCPCB / LCSC catalogue. Select a component in the schematic first to attach a part to it.</div>
        )}
        <form className="search" onSubmit={(e) => { e.preventDefault(); void run(); }}>
          <Icon name="search" size={15} />
          <input className="input bare" value={query} placeholder="e.g. 10k 0603 1%, AMS1117-3.3, C2040" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
          <button className="btn small primary" type="submit" disabled={loading || !query.trim()}>Search</button>
        </form>
        <div className="row gap wrap">
          <label className="check inline"><input type="checkbox" checked={inStock} onChange={(e) => setInStock(e.target.checked)} /> In stock</label>
          <label className="check inline" title="JLCPCB basic parts carry no extra assembly fee"><input type="checkbox" checked={basicOnly} onChange={(e) => setBasicOnly(e.target.checked)} /> Basic parts only</label>
        </div>
      </div>
      <div className="parts-list">
        {loading && <div className="empty">Searching…</div>}
        {error && <div className="empty err">Search failed: {error}</div>}
        {!loading && !error && results && results.length === 0 && <div className="empty">No parts found. Try fewer words, or untick the filters.</div>}
        {!loading && !error && !results && <div className="empty">Results show live stock and price. "Place" also brings in the part's own schematic symbol and footprint.</div>}
        {!loading && (results ?? []).map((r) => (
          <div key={r.id} className="part-row">
            <div className="part-head">
              <strong>{r.mpn ?? r.id}</strong>
              {r.basic && <span className="badge ok" title="JLCPCB basic part">basic</span>}
              <span className="spacer" />
              <span className="mono small muted">{r.id}</span>
            </div>
            {r.description && <div className="small">{r.description}</div>}
            <div className="part-meta small">
              {r.manufacturer && <span>{r.manufacturer}</span>}
              {r.package && <span>{r.package}</span>}
              {r.stock !== undefined && <span className={r.stock > 0 ? '' : 'err'}>{r.stock.toLocaleString()} in stock</span>}
              {r.price !== undefined && <span>{money(r.price)}</span>}
            </div>
            <div className="row gap">
              {target && <button className="btn small primary" onClick={() => assign(r)}>Use for {targets.length === 1 ? target.ref : `${targets.length} parts`}</button>}
              <button className="btn small" disabled={importing !== null} onClick={() => void place(r)} title="Import this part's symbol and footprint and place it on the schematic">
                {importing === r.id ? 'Importing…' : 'Place'}
              </button>
              {r.datasheet && <a className="link small" href={r.datasheet} target="_blank" rel="noreferrer">Datasheet</a>}
              {r.url && <a className="link small" href={r.url} target="_blank" rel="noreferrer">Supplier page</a>}
            </div>
          </div>
        ))}
      </div>
      <div className="parts-foot muted small">
        <LibraryCredit what="Symbols, footprints and 3D models of imported parts" /> Search, stock and prices: the community jlcsearch service.
        Imported footprints are converted automatically: check the pads against the datasheet before ordering.
      </div>
    </div>
  );
}
