// Results of the electrical rule check (schematic) or design rule check (board).
import type { Violation } from '../core/types';
import { ui, useUi } from '../core/store';
import { Icon } from './icons';

export function ChecksPanel() {
  const view = useUi((s) => s.view);
  const erc = useUi((s) => s.erc);
  const drc = useUi((s) => s.drc);
  const isSch = view === 'schematic';
  const list = isSch ? erc : drc;
  // Connections still to route are work left to do, not mistakes: listed and counted by themselves.
  const open = list.filter((v) => v.code === 'unrouted');
  const errors = list.filter((v) => v.severity === 'error' && v.code !== 'unrouted');
  const warnings = list.filter((v) => v.severity === 'warning');
  const go = (v: Violation) => {
    const patch: Parameters<typeof ui.patch>[0] = { selection: v.ids ?? [] };
    if (v.sheetId) patch.sheetId = v.sheetId;
    if (v.x !== undefined && v.y !== undefined) patch.focus = { x: v.x, y: v.y, view: isSch ? 'schematic' : 'pcb', nonce: Date.now() };
    ui.patch(patch);
  };
  const row = (v: Violation, i: number) => (
    <button key={`${v.code}${i}`} className={`check-row ${v.code === 'unrouted' ? 'open' : v.severity}`} onClick={() => go(v)} title="Show on canvas">
      <Icon name={v.code === 'unrouted' ? 'route' : v.severity === 'error' ? 'close' : 'warn'} size={14} />
      <span>{v.message}</span>
    </button>
  );
  return (
    <div className="props">
      <div className="props-head">{isSch ? 'Electrical rule check' : 'Design rule check'}</div>
      <div className="check-summary">
        <span className={errors.length ? 'badge error' : 'badge ok'}>{errors.length} error{errors.length === 1 ? '' : 's'}</span>
        {open.length > 0 && <span className="badge warn">{open.length} to route</span>}
        <span className={warnings.length ? 'badge warn' : 'badge ok'}>{warnings.length} warning{warnings.length === 1 ? '' : 's'}</span>
      </div>
      {list.length === 0 && (
        <div className="all-clear">
          <Icon name="check" size={22} />
          <span>{isSch ? 'No electrical problems found.' : 'No design rule problems found.'}</span>
        </div>
      )}
      <div className="check-list">
        {errors.map(row)}
        {open.map(row)}
        {warnings.map(row)}
      </div>
      <p className="muted small">Checks run automatically as you edit. Click a line to jump to it.</p>
    </div>
  );
}
