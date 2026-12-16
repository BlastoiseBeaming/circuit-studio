// The sheets of the schematic, as tabs over the canvas. Nets with the same name
// are one net on every sheet, so a design can be spread out without extra wiring.
// Beside them the button that arranges and wires a sheet.
import { useState } from 'react';
import { doc, ui, useDoc, useUi } from '../core/store';
import { addSheet, removeSheet, sheetIsEmpty } from '../core/project';
import { getSheet } from '../core/build';
import { askConfirm, askText, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { findSymbol } from '../library';
import { arrangeInBackground } from '../pcb/background';
import { applyArranged } from './arrange';

const show = (sheetId: string): void => ui.patch({ sheetId, selection: [], schTool: 'select', placing: null });

function ArrangeButton({ sheetId }: { sheetId: string }) {
  const project = useDoc((p) => p);
  const selection = useUi((s) => s.selection);
  const [busy, setBusy] = useState(false);
  const parts = getSheet(project, sheetId).components.filter((c) => !findSymbol(project, c.symbolId)?.power);
  const picked = parts.filter((c) => selection.includes(c.id)).map((c) => c.ref);
  const some = picked.length > 1 && picked.length < parts.length;
  if (parts.length < 2) return null;
  const run = async () => {
    setBusy(true);
    try {
      const p = doc.get();
      const r = await arrangeInBackground(p, sheetId, some ? { refs: picked } : {});
      if (doc.get().sheets !== p.sheets) return toast('The schematic was changed meanwhile, so the result no longer fits. Try again.', 'info');
      if (!r) return toast(some ? 'These parts are wired to others, so they cannot be moved on their own. Select those too, or nothing to arrange the whole sheet.' : 'This sheet could not be rearranged without changing a connection, so it was left as it is.', 'info');
      doc.update((d) => applyArranged(d, r));
      ui.patch({ selection: [], highlightNet: null, fit: Date.now() });
      toast(`Arranged and wired ${r.refs.length} parts. The connections are the same as before; Ctrl+Z puts the old drawing back.`, 'ok');
    } catch (err) {
      toast(`Could not arrange the sheet: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className="sheet-tab action" disabled={busy} onClick={() => void run()} title="Move the parts into a readable arrangement and draw the wires between them. No connection changes.">
      <Icon name="wire" size={13} /> {busy ? 'Arranging…' : some ? `Arrange ${picked.length} selected` : 'Arrange and wire'}
    </button>
  );
}

export function SheetTabs() {
  const sheets = useDoc((p) => p.sheets);
  const wanted = useUi((s) => s.sheetId);
  const current = sheets.find((s) => s.id === wanted) ?? sheets[0];

  const add = async () => {
    const name = await askText({ title: 'New sheet', label: 'Name. Nets with the same name are connected on every sheet.', value: `Sheet ${sheets.length + 1}` });
    if (!name?.trim()) return;
    let id = '';
    doc.update((d) => { id = addSheet(d, name.trim()).id; });
    show(id);
  };
  const rename = async () => {
    const name = await askText({ title: 'Rename sheet', label: 'Name', value: current.name });
    if (name?.trim()) doc.update((d) => { getSheet(d, current.id).name = name.trim(); });
  };
  const remove = async () => {
    const s = getSheet(doc.get(), current.id);
    if (!sheetIsEmpty(s)) {
      const ok = await askConfirm({ title: `Delete "${s.name}"?`, message: `Everything drawn on it goes too (${s.components.filter((c) => !c.ref.startsWith('#')).length} parts). You can undo this with Ctrl+Z.`, okLabel: 'Delete sheet', danger: true });
      if (!ok) return;
    }
    const at = doc.get().sheets.findIndex((k) => k.id === s.id);
    doc.update((d) => removeSheet(d, s.id));
    const left = doc.get().sheets;
    show(left[Math.min(at, left.length - 1)].id);
    toast(`Deleted ${s.name}.`, 'info');
  };

  return (
    <div className="sheet-tabs" role="tablist" aria-label="Schematic sheets">
      {sheets.map((s) => (
        <button key={s.id} role="tab" aria-selected={s.id === current.id} className={`sheet-tab${s.id === current.id ? ' active' : ''}`} onClick={() => s.id !== current.id && show(s.id)} onDoubleClick={() => void rename()} title={s.id === current.id ? 'Double-click to rename' : `Show ${s.name}`}>
          {s.name}
        </button>
      ))}
      <button className="sheet-tab icon" onClick={() => void add()} title="Add a sheet" aria-label="Add a sheet"><Icon name="plus" size={13} /></button>
      {sheets.length > 1 && <button className="sheet-tab icon" onClick={() => void remove()} title={`Delete ${current.name}`} aria-label={`Delete ${current.name}`}><Icon name="trash" size={13} /></button>}
      <ArrangeButton sheetId={current.id} />
    </div>
  );
}
