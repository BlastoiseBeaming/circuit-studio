// Make a part that no library has: its pins, and its footprint from the
// dimensions in a datasheet or drawn by hand. The logic is in library/custom.ts.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PinType } from '../core/types';
import { doc, Store, ui, useStore } from '../core/store';
import { findFootprint, findSymbol, getBuiltinSymbol } from '../library';
import { arrangePins, checkPart, guessPinType, type OwnPart, type OwnPin, parsePinList, partFrom, type PinSide } from '../library/custom';
import { ownParts, swapSymbol, symbolOf, usePart } from '../library/ownParts';
import { SymbolPreview } from '../schematic/render';
import { toast } from './dialogs';
import { FootprintTab } from './FootprintTab';
import { Icon } from './icons';
import { Field, TextInput } from './PropertiesPanel';

interface Session {
  part: OwnPart;
  isNew: boolean;
  /** A placed part that is to become this one when it is saved. */
  target?: string;
}
const session = new Store<Session | null>(null);

/** Start a part from nothing. */
export function newPart(): void {
  session.set({ isNew: true, part: { id: '', name: '', refPrefix: 'U', pins: [], pads: [], body: { w: 3, l: 3, h: 1 }, changedAt: 0 } });
}

/** Change a part from the shelf. */
export function editPart(id: string): void {
  const part = ownParts.get(id);
  if (part) session.set({ isNew: false, part });
}

/** Change a placed part: the one from the shelf if it is that, otherwise an own version of it. */
export function editPlaced(compId: string): void {
  const p = doc.get();
  const c = p.sheets.flatMap((s) => s.components).find((k) => k.id === compId);
  if (!c) return;
  const mine = ownParts.get(c.symbolId);
  if (mine && (c.footprintId ?? mine.id) === mine.id) return editPart(mine.id);
  const sym = findSymbol(p, c.symbolId), fp = findFootprint(p, c.footprintId);
  const name = c.part?.mpn ?? (c.value || sym?.name || 'Part');
  // A part made here that is no longer on the shelf goes back there under the name it had.
  const lost = sym?.source === 'custom' && !mine;
  session.set({ isNew: !lost, part: partFrom(lost ? c.symbolId : '', name, sym, fp, c.part ? { part: c.part } : {}), target: c.id });
}

const TYPES: PinType[] = ['input', 'output', 'bidirectional', 'tristate', 'passive', 'power_in', 'power_out', 'open_collector', 'open_emitter', 'unspecified', 'no_connect'];
const TYPE_NAMES: Partial<Record<PinType, string>> = { power_in: 'power in', power_out: 'power out', open_collector: 'open collector', open_emitter: 'open emitter', no_connect: 'not connected' };
const SIDES: PinSide[] = ['left', 'right', 'top', 'bottom'];
/** Library symbols a part with the same pins can be drawn as. */
const LOOKS = ['R', 'C', 'CP', 'L', 'FB', 'F', 'D', 'D_Schottky', 'D_Zener', 'LED', 'Crystal', 'Crystal_GND24', 'Q_NPN_BEC', 'Q_PNP_BEC', 'Q_NMOS_GSD', 'Q_PMOS_GSD', 'Q_NMOS_GDS', 'SW_Push', 'TestPoint'];

export function PartEditorHost() {
  const s = useStore(session, (x) => x);
  return s ? <PartEditor key={s.part.id + (s.target ?? '')} start={s} /> : null;
}

function PartEditor({ start }: { start: Session }) {
  const [part, setPart] = useState(start.part);
  const [past, setPast] = useState<OwnPart[]>([]);
  const [tab, setTab] = useState<'pins' | 'footprint'>('pins');
  const [sel, setSel] = useState<number[]>([]);
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = setTimeout(() => frame.current?.querySelector<HTMLInputElement>('input')?.focus(), 40);
    return () => clearTimeout(t);
  }, []);

  /** One step that Undo takes back. */
  const change = (p: Partial<OwnPart>): void => {
    setPast((l) => [...l.slice(-99), part]);
    setPart({ ...part, ...p });
  };
  const undo = (): void => {
    const last = past[past.length - 1];
    if (!last) return;
    setPast(past.slice(0, -1));
    setPart(last);
    setSel([]);
  };
  const close = (): void => session.set(null);
  const faults = useMemo(() => checkPart(part), [part]);
  const blocked = faults.some((f) => f.severity === 'error');

  const save = (place: boolean): void => {
    if (blocked) return;
    const name = part.name.trim();
    const p: OwnPart = { ...part, name, id: part.id || ownParts.freshId(name, doc.get()) };
    try {
      ownParts.save(p);
    } catch (err) {
      toast(`The part could not be kept for other projects: ${err instanceof Error ? err.message : String(err)}. It stays in this project.`, 'error');
    }
    const { target } = start;
    const used = !!doc.get().symbols[p.id] || !!doc.get().footprints[p.id];
    if (target || place || used) {
      try {
        doc.update((d) => {
          usePart(d, p);
          const placed = () => d.sheets.flatMap((s) => s.components).find((k) => k.id === target);
          if (!target || !placed()) return;
          if (placed()!.symbolId !== p.id) swapSymbol(d, new Set([target]), symbolOf(p));
          if (p.pads.length) placed()!.footprintId = p.id;
          if (p.part) placed()!.part = p.part;
        });
      } catch (err) {
        return toast(err instanceof Error ? `${err.message}.` : String(err), 'error');
      }
    }
    close();
    if (place) {
      ui.patch({ view: 'schematic', schTool: 'place', selection: [], placing: { symbolId: p.id, footprintId: p.pads.length ? p.id : undefined, value: p.name, rot: 0, mirror: false, part: p.part } });
      toast(`Saved ${p.name}: click on the sheet to place it.`, 'ok');
    } else toast(used || target ? `Saved ${p.name}. If it is on the board already, press Update from schematic there.` : `Saved ${p.name} under My parts.`, 'ok');
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={frame} className="modal part-editor" role="dialog" aria-label="Part editor" tabIndex={-1}
        onKeyDown={(e) => {
          e.stopPropagation();
          const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
            e.preventDefault();
            undo();
          }
        }}
      >
        <div className="row gap">
          <h3>{start.isNew ? (start.target ? `Own version of ${start.part.name}` : 'New part') : `Edit ${start.part.name}`}</h3>
          <span className="spacer" />
          <button className="btn small" disabled={!past.length} onClick={undo} title="Take back the last change (Ctrl+Z)"><Icon name="undo" size={14} /> Undo</button>
        </div>
        <div className="part-head-fields">
          <Field label="Name"><TextInput value={part.name} placeholder="e.g. TLV62569" onCommit={(v) => change({ name: v })} /></Field>
          <Field label="Reference" hint="The letter in front of its number on the sheet: U for chips, Q for transistors, J for connectors"><TextInput mono value={part.refPrefix} onCommit={(v) => change({ refPrefix: v.trim() })} /></Field>
          <Field label="Description"><TextInput value={part.description ?? ''} placeholder="What it is" onCommit={(v) => change({ description: v || undefined })} /></Field>
          <Field label="LCSC number" hint="Goes on the parts list for assembly, e.g. C25804"><TextInput mono value={part.part?.sku ?? ''} placeholder="C…" onCommit={(v) => change({ part: v.trim() ? { ...part.part, sku: v.trim().toUpperCase(), supplier: part.part?.supplier ?? 'LCSC', mpn: part.part?.mpn ?? part.name } : undefined })} /></Field>
        </div>
        <div className="panel-tabs">
          <button className={`panel-tab${tab === 'pins' ? ' active' : ''}`} onClick={() => setTab('pins')}><Icon name="chip" size={15} /> Pins ({part.pins.length})</button>
          <button className={`panel-tab${tab === 'footprint' ? ' active' : ''}`} onClick={() => setTab('footprint')}><Icon name="board" size={15} /> Footprint ({part.pads.length} pad{part.pads.length === 1 ? '' : 's'})</button>
        </div>
        {tab === 'pins' ? <PinsTab part={part} change={change} /> : <FootprintTab part={part} change={change} sel={sel} setSel={setSel} focus={() => frame.current?.focus()} />}
        <div className="part-faults">
          {faults.slice(0, 4).map((f) => <div key={f.text} className={f.severity === 'error' ? 'err' : 'warn-text'}><Icon name="warn" size={13} /> {f.text}</div>)}
          {faults.length > 4 && <div className="muted">and {faults.length - 4} more</div>}
          {!faults.length && <div className="muted">Nothing is missing. Compare the pads with the datasheet before you order boards.</div>}
        </div>
        <div className="modal-actions">
          <button className="btn" onClick={close}>Cancel</button>
          <button className={`btn${start.target || !start.isNew ? ' primary' : ''}`} disabled={blocked} onClick={() => save(false)}>Save</button>
          {!start.target && <button className={`btn${start.isNew ? ' primary' : ''}`} disabled={blocked} onClick={() => save(true)}>Save and place</button>}
        </div>
      </div>
    </div>
  );
}

function PinsTab({ part, change }: { part: OwnPart; change: (p: Partial<OwnPart>) => void }) {
  const [list, setList] = useState<string | null>(part.pins.length ? null : '');
  const set = (i: number, p: Partial<OwnPin>): void => change({ pins: part.pins.map((k, j) => (j === i ? { ...k, ...p } : k)) });
  const move = (i: number, by: number): void => {
    const pins = [...part.pins], j = i + by;
    if (j < 0 || j >= pins.length) return;
    [pins[i], pins[j]] = [pins[j], pins[i]];
    change({ pins });
  };
  const add = (): void => {
    const top = Math.max(0, ...part.pins.map((p) => Number(p.number) || 0));
    const count = (side: PinSide): number => part.pins.filter((p) => p.side === side).length;
    change({ pins: [...part.pins, { number: String(top + 1), name: '', type: 'passive', side: count('left') <= count('right') ? 'left' : 'right' }] });
  };
  const symbol = useMemo(() => symbolOf(part), [part]);
  const drawnAs = (id: string): void => {
    if (!id) return change({ drawnAs: undefined });
    const like = partFrom('', '', getBuiltinSymbol(id), undefined);
    change({ drawnAs: id, pins: like.pins, refPrefix: like.refPrefix });
  };
  return (
    <div className="part-cols">
      <div className="part-side">
        <Field label="Drawn as">
          <select className="input" value={part.drawnAs ?? ''} onChange={(e) => drawnAs(e.target.value)}>
            <option value="">A box with named pins</option>
            {part.drawnAs && !LOOKS.includes(part.drawnAs) && <option value={part.drawnAs}>{getBuiltinSymbol(part.drawnAs)?.name ?? part.drawnAs}</option>}
            {LOOKS.map((id) => <option key={id} value={id}>{getBuiltinSymbol(id)?.name ?? id}{/_(BEC|GSD|GDS)$/.test(id) ? ` (pins ${[...id.split('_').pop()!].join(', ')})` : ''}</option>)}
          </select>
        </Field>
        {part.drawnAs ? <p className="muted small">The pins belong to the drawing. Choose the box to change them.</p> : (
          <>
            <div className="row gap part-tools">
              <button className="btn small" onClick={add}><Icon name="plus" size={13} /> Add pin</button>
              <button className="btn small" onClick={() => setList(list === null ? '' : null)}>Paste a list</button>
              <button className="btn small" disabled={!part.pins.length} onClick={() => change({ pins: arrangePins(part.pins) })} title="Supplies and inputs to the left, outputs to the right">Arrange sides</button>
            </div>
            {list !== null && (
              <div className="part-paste">
                <textarea className="input mono" rows={6} value={list} placeholder={'One pin per line, as in the datasheet:\n1 VIN\n2 GND\n3 EN\n4 FB\n5 SW'} onChange={(e) => setList(e.target.value)} aria-label="List of pins" />
                <button className="btn small primary" disabled={!list.trim()} onClick={() => { change({ pins: parsePinList(list) }); setList(null); }}>Use this list</button>
              </div>
            )}
            {!!part.pins.length && (
              <div className="part-table">
                <table>
                  <thead><tr><th>No.</th><th>Name</th><th>Kind</th><th>Side</th><th /></tr></thead>
                  <tbody>
                    {part.pins.map((p, i) => (
                      <tr key={i}>
                        <td className="number"><TextInput mono value={p.number} onCommit={(v) => set(i, { number: v.trim() })} /></td>
                        <td><TextInput value={p.name} onCommit={(v) => set(i, { name: v.trim(), ...(p.type === 'passive' ? { type: guessPinType(v) } : {}) })} /></td>
                        <td><select className="input" value={p.type} onChange={(e) => set(i, { type: e.target.value as PinType })}>{TYPES.map((t) => <option key={t} value={t}>{TYPE_NAMES[t] ?? t}</option>)}</select></td>
                        <td><select className="input" value={p.side} onChange={(e) => set(i, { side: e.target.value as PinSide })}>{SIDES.map((t) => <option key={t}>{t}</option>)}</select></td>
                        <td className="narrow">
                          <span className="row">
                            <button className="btn small icon-btn ghost" title={`Move pin ${p.number} up`} onClick={() => move(i, -1)}>↑</button>
                            <button className="btn small icon-btn ghost" title={`Move pin ${p.number} down`} onClick={() => move(i, 1)}>↓</button>
                            <button className="btn small icon-btn ghost" title={`Delete pin ${p.number}`} onClick={() => change({ pins: part.pins.filter((_, j) => j !== i) })}><Icon name="trash" size={13} /></button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
      <div className="part-view">{part.pins.length ? <SymbolPreview symbol={symbol} size={420} allNames /> : <span className="muted">The symbol appears here.</span>}</div>
    </div>
  );
}
