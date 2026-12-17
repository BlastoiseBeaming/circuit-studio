// Searchable list of built-in parts. Clicking one attaches it to the cursor.
import { useMemo, useState } from 'react';
import { doc, ui, useStore, useUi } from '../core/store';
import { findSymbol, searchDevices, type Device } from '../library';
import type { OwnPart } from '../library/custom';
import { ownParts, symbolOf, usePart } from '../library/ownParts';
import { SymbolPreview } from '../schematic/render';
import { askConfirm, toast } from './dialogs';
import { Icon } from './icons';
import { editPart, newPart } from './PartEditor';

const QUICK_POWER = ['GND', '+3V3', '+5V', 'VCC', 'VBUS'];

export function startPlacing(dev: Pick<Device, 'symbolId' | 'footprintId' | 'value'>): void {
  ui.patch({
    view: 'schematic',
    schTool: 'place',
    selection: [],
    placing: { symbolId: dev.symbolId, footprintId: dev.footprintId, value: dev.value, rot: 0, mirror: false },
  });
}

function placeOwn(p: OwnPart): void {
  doc.update((d) => usePart(d, p));
  ui.patch({ view: 'schematic', schTool: 'place', selection: [], placing: { symbolId: p.id, footprintId: p.pads.length ? p.id : undefined, value: p.name, rot: 0, mirror: false, part: p.part } });
}

async function removeOwn(p: OwnPart): Promise<void> {
  if (!(await askConfirm({ title: 'Delete part', message: `"${p.name}" will be deleted from My parts. Projects that use it keep their own copy.`, okLabel: 'Delete', danger: true }))) return;
  try {
    ownParts.remove(p.id);
  } catch (err) {
    toast(`"${p.name}" could not be deleted: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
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
  const shelf = useStore(ownParts.state, (s) => s.parts);
  const mine = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/);
    return shelf.filter((p) => terms.every((t) => `${p.name} ${p.description ?? ''} my part`.toLowerCase().includes(t)));
  }, [shelf, query]);
  const [hoverOwn, setHoverOwn] = useState<OwnPart | null>(null);
  const previewSym = hoverOwn ? symbolOf(hoverOwn) : preview ? findSymbol(null, preview.symbolId) : undefined;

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
        <div className="lib-cat row"><span>My parts</span><button className="btn small" onClick={newPart} title="Make a part that is in no library"><Icon name="plus" size={13} /> New part</button></div>
        {mine.map((p) => (
          <div key={p.id} className="lib-row" onMouseEnter={() => setHoverOwn(p)} onMouseLeave={() => setHoverOwn(null)}>
            <button className={`lib-item${placing?.symbolId === p.id ? ' active' : ''}`} onClick={() => placeOwn(p)}>
              <span className="lib-name">{p.name}</span>
              <span className="lib-fp">{p.pads.length ? `${p.pads.length} pad${p.pads.length === 1 ? '' : 's'}` : 'no footprint'}</span>
            </button>
            <button className="btn small icon-btn ghost" title={`Edit ${p.name}`} onClick={() => editPart(p.id)}><Icon name="edit" size={14} /></button>
            <button className="btn small icon-btn ghost" title={`Delete ${p.name}`} onClick={() => void removeOwn(p)}><Icon name="trash" size={14} /></button>
          </div>
        ))}
        {groups.length === 0 && !mine.length && <div className="empty">No built-in part matches. Try the Parts tab to search real supplier parts, or make it yourself with New part.</div>}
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
              <strong>{hoverOwn?.name ?? preview!.name}</strong>
              <span>{hoverOwn ? hoverOwn.description ?? 'Your own part' : preview!.description ?? previewSym.description ?? ''}</span>
              {!hoverOwn && preview!.footprintId && <span className="muted">Footprint: {preview!.footprintId}</span>}
            </div>
          </>
        ) : (
          <div className="muted small">Click a part, then click on the sheet to place it.</div>
        )}
      </div>
    </div>
  );
}
