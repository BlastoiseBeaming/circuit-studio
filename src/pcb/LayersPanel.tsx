// Layer visibility, the active copper layer, grid and net list for the board editor.
import { useMemo } from 'react';
import type { BoardLayer, CopperLayer } from '../core/types';
import { ui, useDoc, useUi } from '../core/store';
import { Icon } from '../ui/icons';
import { editorLayers, GRIDS } from './layers';

export function LayersPanel() {
  const board = useDoc((p) => p.board);
  const active = useUi((s) => s.activeLayer);
  const hidden = useUi((s) => s.hiddenLayers);
  const grid = useUi((s) => s.pcbGrid);
  const rats = useUi((s) => s.showRatsnest);
  const highlightNet = useUi((s) => s.highlightNet);
  const layers = editorLayers(board.copperLayers);
  const toggle = (id: BoardLayer) => ui.patch({ hiddenLayers: hidden.includes(id) ? hidden.filter((l) => l !== id) : [...hidden, id] });
  const nets = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of board.components) for (const n of Object.values(c.padNets)) m.set(n, (m.get(n) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  }, [board.components]);

  return (
    <div className="panel">
      <div className="panel-title">Layers</div>
      <div>
        {layers.map((l) => {
          const off = hidden.includes(l.id);
          return (
            <div
              key={l.id}
              className={`layer-row${l.copper && active === l.id ? ' active' : ''}${off ? ' hidden' : ''}`}
              title={l.copper ? `${l.label}: click to route on this layer` : l.label}
              onClick={() => l.copper && ui.patch({ activeLayer: l.id as CopperLayer, hiddenLayers: hidden.filter((h) => h !== l.id) })}
            >
              <span className="layer-swatch" style={{ background: l.color }} />
              <span className="layer-name">{l.id}</span>
              <button className="layer-eye" title={off ? 'Show layer' : 'Hide layer'} onClick={(e) => { e.stopPropagation(); toggle(l.id); }}>
                <Icon name={off ? 'eyeoff' : 'eye'} size={15} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="panel-title">View</div>
      <div className="props compact">
        <label className="field">
          <span className="field-label">Grid</span>
          <select className="input" value={grid} onChange={(e) => ui.patch({ pcbGrid: Number(e.target.value) })}>
            {GRIDS.map((g) => <option key={g} value={g}>{g} mm</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={rats} onChange={(e) => ui.patch({ showRatsnest: e.target.checked })} /> Show unrouted connections</label>
      </div>
      <div className="panel-title">Nets ({nets.length})</div>
      <div className="net-list">
        {nets.length === 0 && <div className="empty">No nets yet. Update the board from the schematic.</div>}
        {nets.map(([name, pads]) => (
          <button key={name} className={`net-row${highlightNet === name ? ' active' : ''}`} onClick={() => ui.patch({ highlightNet: highlightNet === name ? null : name })} title="Highlight this net">
            <span>{name}</span>
            <span className="muted">{pads}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
