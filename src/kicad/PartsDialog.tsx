// Parts read from KiCad symbol and footprint files: pick a symbol to place.
// Only what is placed goes into the project; a library has hundreds of symbols.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { SymbolDef } from '../core/types';
import { doc, ui } from '../core/store';
import { getBuiltinFootprint } from '../library';
import { SymbolPreview } from '../schematic/render';
import { toast } from '../ui/dialogs';
import type { KicadParts } from './open';

const SHOWN = 150;

export function KicadPartsDialog({ parts, onClose }: { parts: KicadParts; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [hover, setHover] = useState<SymbolDef | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const t = setTimeout(() => input.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);
  const found = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return parts.symbols.filter((s) => {
      const hay = `${s.name} ${s.description ?? ''} ${(s.keywords ?? []).join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [parts, query]);

  /** The footprints of the files go into the project as they are: there are few, and they are what was asked for. */
  const keepFootprints = (): void => {
    if (!parts.footprints.length) return;
    doc.update((d) => {
      for (const f of parts.footprints) d.footprints[f.id] = f;
    });
  };
  const place = (s: SymbolDef): void => {
    const own = parts.footprints.find((f) => f.id === s.defaultFootprint);
    const builtin = !own && s.defaultFootprint ? getBuiltinFootprint(s.defaultFootprint) : undefined;
    // A lone footprint opened together with a lone symbol is meant for it.
    const only = !own && !builtin && parts.symbols.length === 1 && parts.footprints.length === 1 ? parts.footprints[0] : undefined;
    const fp = own ?? builtin ?? only;
    doc.update((d) => {
      for (const f of parts.footprints) d.footprints[f.id] = f;
      d.symbols[s.id] = fp ? { ...s, defaultFootprint: fp.id } : s;
      if (fp) d.footprints[fp.id] = fp;
    });
    ui.patch({ view: 'schematic', schTool: 'place', selection: [], placing: { symbolId: s.id, footprintId: fp?.id, value: s.defaultValue ?? s.name, rot: 0, mirror: false } });
    toast(`${s.name}: click on the sheet to place it.${(s.units ?? 1) > 1 ? ` It has ${s.units} units: place it once for each and choose the unit in Properties.` : ''}`, 'ok');
    onClose();
  };
  const done = (): void => {
    keepFootprints();
    if (parts.footprints.length) toast(`${parts.footprints.length} footprint${parts.footprints.length === 1 ? ' is' : 's are'} now in this project: choose ${parts.footprints.length === 1 ? 'it' : 'them'} under Footprint in a part's properties.`, 'ok');
    onClose();
  };

  return (
    <div className="modal-backdrop" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal wide kicad-parts" role="dialog" aria-label="Parts from KiCad" onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') onClose(); }}>
        <h3>Parts from KiCad</h3>
        <p className="modal-text">
          {parts.symbols.length} symbol{parts.symbols.length === 1 ? '' : 's'}{parts.footprints.length ? ` and ${parts.footprints.length} footprint${parts.footprints.length === 1 ? '' : 's'} (${parts.footprints.slice(0, 3).map((f) => f.name).join(', ')}${parts.footprints.length > 3 ? ', …' : ''})` : ''}.
          {parts.symbols.length ? ' Pick a symbol to place it on the sheet.' : ''}
        </p>
        {parts.symbols.length > 8 && <input ref={input} className="input" value={query} placeholder="Search by name or description…" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />}
        {parts.symbols.length > 0 && (
          <div className="project-list">
            {found.slice(0, SHOWN).map((s) => (
              <div key={s.id} className="project-row" onPointerEnter={() => setHover(s)}>
                <div className="project-what">
                  <strong>{s.name}</strong>
                  <span className="muted small">{[s.description, `${s.pins.length} pin${s.pins.length === 1 ? '' : 's'}`, (s.units ?? 1) > 1 ? `${s.units} units` : '', s.defaultFootprint ? `footprint ${s.defaultFootprint.replace(/^kicad:/, '')}` : 'no footprint named'].filter(Boolean).join(' · ')}</span>
                </div>
                <button className="btn small primary" onClick={() => place(s)}>Place</button>
              </div>
            ))}
            {found.length > SHOWN && <p className="modal-text small">{found.length - SHOWN} more: search to narrow it down.</p>}
            {!found.length && <p className="modal-text">No symbol matches.</p>}
          </div>
        )}
        {hover && parts.symbols.length > 1 && <div className="row gap"><SymbolPreview symbol={hover} size={96} /><span className="muted small">{hover.name}</span></div>}
        {parts.notes.length > 0 && <ul className="modal-list">{parts.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>Cancel</button>
          {parts.footprints.length > 0 && <button className="btn primary" onClick={done}>{parts.symbols.length ? 'Keep the footprints only' : `Add ${parts.footprints.length === 1 ? 'the footprint' : 'the footprints'} to this project`}</button>}
        </div>
      </div>
    </div>
  );
}
