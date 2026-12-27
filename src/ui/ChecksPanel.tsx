// Results of the electrical rule check (schematic) or design rule check (board).
import { useState } from 'react';
import type { Violation } from '../core/types';
import { acceptWarnings, bringBack, warningKey } from '../core/accept';
import { doc, ui, useUi } from '../core/store';
import { Icon } from './icons';

export function ChecksPanel() {
  const view = useUi((s) => s.view);
  const erc = useUi((s) => s.erc);
  const drc = useUi((s) => s.drc);
  const isSch = view === 'schematic';
  const list = isSch ? erc : drc;
  // The warning somebody is about to accept, and the reason they are typing.
  const [asked, setAsked] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  // Connections still to route are work left to do, not mistakes: listed and counted by themselves.
  const open = list.filter((v) => v.code === 'unrouted');
  const errors = list.filter((v) => v.severity === 'error' && v.code !== 'unrouted');
  // A warning that was looked into and accepted is set aside: listed last, and not counted.
  const warnings = list.filter((v) => v.severity === 'warning' && !v.accepted);
  const accepted = list.filter((v) => v.accepted);
  const go = (v: Violation) => {
    const patch: Parameters<typeof ui.patch>[0] = { selection: v.ids ?? [] };
    if (v.sheetId) patch.sheetId = v.sheetId;
    if (v.x !== undefined && v.y !== undefined) patch.focus = { x: v.x, y: v.y, view: isSch ? 'schematic' : 'pcb', nonce: Date.now() };
    ui.patch(patch);
  };
  const accept = (v: Violation) => {
    doc.update((d) => acceptWarnings(d.board, drc, [v], why.trim()));
    setAsked(null);
    setWhy('');
  };
  const row = (v: Violation, i: number) => (
    <button key={`${v.code}${i}`} className={`check-row ${v.code === 'unrouted' ? 'open' : v.severity}`} onClick={() => go(v)} title="Show on canvas">
      <Icon name={v.code === 'unrouted' ? 'route' : v.severity === 'error' ? 'close' : 'warn'} size={14} />
      <span>{v.message}</span>
    </button>
  );
  // On the board a warning can be accepted: a second, small button beside it, and a line for the reason.
  const warning = (v: Violation, i: number) => {
    if (isSch) return row(v, i);
    const key = warningKey(v);
    return (
      <div key={`${v.code}${i}`} className="check-item">
        <div className="check-pair">
          {row(v, i)}
          <button className="btn ghost small check-accept" onClick={() => { setAsked(asked === key ? null : key); setWhy(''); }} title="Looked into and harmless here: set it aside. It comes back when the copper it is about changes">Accept</button>
        </div>
        {asked === key && (
          <form className="check-why" onSubmit={(e) => { e.preventDefault(); accept(v); }}>
            <input className="input" autoFocus value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why is it fine here? (optional)" aria-label="Why this warning is fine here" />
            <button className="btn small primary" type="submit">Accept</button>
          </form>
        )}
      </div>
    );
  };
  return (
    <div className="props">
      <div className="props-head">{isSch ? 'Electrical rule check' : 'Design rule check'}</div>
      <div className="check-summary">
        <span className={errors.length ? 'badge error' : 'badge ok'}>{errors.length} error{errors.length === 1 ? '' : 's'}</span>
        {open.length > 0 && <span className="badge warn">{open.length} to route</span>}
        <span className={warnings.length ? 'badge warn' : 'badge ok'}>{warnings.length} warning{warnings.length === 1 ? '' : 's'}</span>
        {accepted.length > 0 && <span className="badge">{accepted.length} accepted</span>}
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
        {warnings.map(warning)}
      </div>
      {accepted.length > 0 && (
        <details className="check-accepted">
          <summary>Accepted ({accepted.length})</summary>
          <div className="check-list">
            {accepted.map((v, i) => (
              <div key={`${v.code}${i}`} className="check-item">
                <div className="check-pair">
                  <button className="check-row accepted" onClick={() => go(v)} title="Show on canvas">
                    <Icon name="check" size={14} />
                    <span>{v.message}{v.accepted!.note && <em className="check-note"> Accepted: {v.accepted!.note}</em>}</span>
                  </button>
                  <button className="btn ghost small check-accept" onClick={() => doc.update((d) => bringBack(d.board, [v]))} title="Count this warning again">Count again</button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
      <p className="muted small">Checks run automatically as you edit. Click a line to jump to it.</p>
    </div>
  );
}
