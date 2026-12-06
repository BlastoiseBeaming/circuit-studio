// Searchable list of built-in parts. Clicking one attaches it to the cursor.
import { useMemo, useState } from 'react';
import { ui, useUi } from '../core/store';
import { findSymbol, searchDevices, type Device } from '../library';
import { SymbolPreview } from '../schematic/render';
import { Icon } from './icons';

const QUICK_POWER = ['GND', '+3V3', '+5V', 'VCC', 'VBUS'];

export function startPlacing(dev: Pick<Device, 'symbolId' | 'footprintId' | 'value'>): void {
  ui.patch({
    view: 'schematic',
    schTool: 'place',
    selection: [],
    placing: { symbolId: dev.symbolId, footprintId: dev.footprintId, value: dev.value, rot: 0, mirror: false },
  });
}

export function LibraryPanel() {
  const [query, setQuery] = useState('');
  const [hover, setHover] = useState<Device | null>(null);
  const placing = useUi((s) => s.placing);
  const results = useMemo(() => searchDevices(query), [query]);
  const groups = useMemo(() => {
    const m = new Map<string, Device[]>();
    for (const d of results) {
      const l = m.get(d.category);
      if (l) l.push(d);
      else m.set(d.category, [d]);
    }
    return [...m.entries()];
  }, [results]);
  const preview = hover ?? results.find((d) => d.symbolId === placing?.symbolId) ?? null;
  const previewSym = preview ? findSymbol(null, preview.symbolId) : undefined;

  return (
    <div className="panel library">
      <div className="panel-title">Parts library</div>
      <div className="search">
        <Icon name="search" size={15} />
        <input className="input bare" placeholder="Search parts…" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
      </div>
      <div className="quick">
        {QUICK_POWER.map((n) => (
          <button key={n} className="chip" title={`Place ${n} power port`} onClick={() => startPlacing({ symbolId: `PWR:${n}`, value: n })}>
            {n}
          </button>
        ))}
      </div>
      <div className="lib-list">
        {groups.length === 0 && <div className="empty">No built-in part matches. Try the Parts tab to search real supplier parts.</div>}
        {groups.map(([cat, list]) => (
          <div key={cat}>
            <div className="lib-cat">{cat}</div>
            {list.map((d) => (
              <button
                key={d.id}
                className={`lib-item${placing?.symbolId === d.symbolId ? ' active' : ''}`}
                onClick={() => startPlacing(d)}
                onMouseEnter={() => setHover(d)}
                onMouseLeave={() => setHover(null)}
              >
                <span className="lib-name">{d.name}</span>
                {d.footprintId && <span className="lib-fp">{d.footprintId}</span>}
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="lib-preview">
        {previewSym ? (
          <>
            <SymbolPreview symbol={previewSym} size={96} />
            <div className="lib-preview-text">
              <strong>{preview!.name}</strong>
              <span>{preview!.description ?? previewSym.description ?? ''}</span>
              {preview!.footprintId && <span className="muted">Footprint: {preview!.footprintId}</span>}
            </div>
          </>
        ) : (
          <div className="muted small">Click a part, then click on the sheet to place it.</div>
        )}
      </div>
    </div>
  );
}
