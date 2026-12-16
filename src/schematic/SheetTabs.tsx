// The sheets of the schematic, as tabs over the canvas. Nets with the same name
// are one net on every sheet, so a design can be spread out without extra wiring.
import { doc, ui, useDoc, useUi } from '../core/store';
import { addSheet, removeSheet, sheetIsEmpty } from '../core/project';
import { getSheet } from '../core/build';
import { askConfirm, askText, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';

const show = (sheetId: string): void => ui.patch({ sheetId, selection: [], schTool: 'select', placing: null });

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
    </div>
  );
}
