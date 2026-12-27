// Properties of whatever is selected, in either editor. With nothing selected
// it shows project / board settings.
import { useEffect, useMemo, useState } from 'react';
import type { CopperLayer, FootprintDef, PartInfo, PinUse, Project, SymbolDef, Zone } from '../core/types';
import { doc, ui, useDoc, useUi } from '../core/store';
import { getSheet, isGroundNetName, isPowerNetName } from '../core/build';
import { circleOutline, outlineBBox, rectOutline } from '../core/geom';
import { copperLayers } from '../core/shapes';
import { copperOf } from '../core/ampacity';
import { heatNote, trackWidthOf } from '../core/heat';
import { labelAt, placedLabel } from '../core/labels';
import { useCopper } from '../core/derive';
import { allFootprints, embedDefs, findFootprint, findSymbol, libraryDevices } from '../library';
import { moveItems, moveOfPart, moveWithTracks } from '../pcb/follow';
import { frameOfPart, frameRefs, putInFrame, takeOut } from '../schematic/frames';
import { importDxfOutline } from '../pcb/importOutline';
import { LibraryCredit } from '../parts/Credit';
import { reconnect } from '../pcb/reconnect';
import { toast } from './dialogs';
import { Icon } from './icons';
import { editPlaced } from './PartEditor';

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label" title={hint}>{label}</span>
      {children}
    </label>
  );
}

/** A few lines of text: kept when the field is left or with Ctrl+Enter, put back as it was with Escape. */
export function NoteInput({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <textarea
      className="input note-input"
      rows={3}
      value={text}
      placeholder="A sentence or two, shown under the frame"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          setText(value);
          e.currentTarget.blur();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.blur();
      }}
    />
  );
}

/** Text input that commits on Enter or blur and reverts on Escape. */
export function TextInput({ value, onCommit, placeholder, mono }: { value: string; onCommit: (v: string) => void; placeholder?: string; mono?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <input
      className={`input${mono ? ' mono' : ''}`}
      value={v}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== value && onCommit(v)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') {
          setV(value);
          setTimeout(() => (e.target as HTMLInputElement).blur());
        }
      }}
    />
  );
}

export function NumInput({ value, onCommit, step = 0.1, min, max, unit = 'mm' }: { value: number; onCommit: (v: number) => void; step?: number; min?: number; max?: number; unit?: string }) {
  const fmt = (n: number) => String(Math.round(n * 10000) / 10000);
  const [v, setV] = useState(fmt(value));
  useEffect(() => setV(fmt(value)), [value]);
  const commit = () => {
    let n = Number(v.replace(',', '.'));
    if (!Number.isFinite(n)) {
      setV(fmt(value));
      return;
    }
    if (min !== undefined) n = Math.max(min, n);
    if (max !== undefined) n = Math.min(max, n);
    setV(fmt(n));
    if (Math.abs(n - value) > 1e-9) onCommit(n);
  };
  return (
    <span className="num">
      <input
        className="input mono"
        value={v}
        inputMode="decimal"
        onChange={(e) => setV(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const n = (Number(v) || 0) + (e.key === 'ArrowUp' ? step : -step);
            setV(fmt(n));
          }
        }}
      />
      {unit && <span className="unit">{unit}</span>}
    </span>
  );
}

/** Footprints whose pads cover every pin of the symbol. */
function compatibleFootprints(project: Project, sym: SymbolDef | undefined): FootprintDef[] {
  const all = allFootprints(project);
  if (!sym || sym.pins.length === 0) return all;
  const need = new Set(sym.pins.map((p) => p.number));
  return all.filter((f) => {
    const have = new Set(f.pads.map((p) => p.number).filter(Boolean));
    if (have.size < need.size || have.size > need.size + 2) return false;
    for (const n of need) if (!have.has(n)) return false;
    return true;
  });
}

function FootprintSelect({ project, symbol, value, onChange }: { project: Project; symbol: SymbolDef | undefined; value: string | undefined; onChange: (id: string) => void }) {
  const { suggested, others } = useMemo(() => {
    const dev = libraryDevices().find((d) => d.symbolId === symbol?.id);
    const sugIds = new Set<string>([...(dev?.footprints ?? []), ...(dev?.footprintId ? [dev.footprintId] : []), ...(symbol?.defaultFootprint ? [symbol.defaultFootprint] : [])]);
    const sug = [...sugIds].map((id) => findFootprint(project, id)).filter((f): f is FootprintDef => !!f);
    const rest = compatibleFootprints(project, symbol).filter((f) => !sugIds.has(f.id)).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    return { suggested: sug, others: rest };
  }, [project.footprints, symbol]);
  const known = value && (suggested.some((f) => f.id === value) || others.some((f) => f.id === value));
  return (
    <select className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">(none)</option>
      {value && !known && <option value={value}>{value}</option>}
      {suggested.length > 0 && (
        <optgroup label="Suggested">
          {suggested.map((f) => <option key={f.id} value={f.id}>{f.id}</option>)}
        </optgroup>
      )}
      {others.length > 0 && (
        <optgroup label="Other matching footprints">
          {others.map((f) => <option key={f.id} value={f.id}>{f.id}</option>)}
        </optgroup>
      )}
    </select>
  );
}

export function PartCard({ part, onClear }: { part: PartInfo | undefined; onClear?: () => void }) {
  if (!part) {
    return (
      <div className="part-card empty-part">
        <span className="muted small">No real part assigned yet.</span>
        <button className="btn small" onClick={() => ui.patch({ panel: 'parts' })}>
          <Icon name="search" size={14} /> Find a part
        </button>
      </div>
    );
  }
  return (
    <div className="part-card">
      <div className="part-head">
        <strong>{part.mpn ?? part.sku ?? 'Part'}</strong>
        {part.basic && <span className="badge ok">basic</span>}
      </div>
      {part.manufacturer && <div className="small">{part.manufacturer}</div>}
      {part.description && <div className="small muted">{part.description}</div>}
      <div className="part-meta small">
        {part.supplier && part.sku && <span>{part.supplier} {part.sku}</span>}
        {part.price !== undefined && <span>${part.price.toFixed(part.price < 0.1 ? 4 : 2)}</span>}
        {part.stock !== undefined && <span>{part.stock.toLocaleString()} in stock</span>}
      </div>
      <div className="row gap">
        {part.datasheet && <a className="link small" href={part.datasheet} target="_blank" rel="noreferrer">Datasheet</a>}
        {part.url && <a className="link small" href={part.url} target="_blank" rel="noreferrer">Supplier page</a>}
        <button className="btn small" onClick={() => ui.patch({ panel: 'parts' })}>Change</button>
        {onClear && <button className="btn small" onClick={onClear}>Clear</button>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------- schematic

function SchematicProps() {
  const project = useDoc((p) => p);
  const sheetId = useUi((s) => s.sheetId);
  const selection = useUi((s) => s.selection);
  const sheet = getSheet(project, sheetId);
  const sel = new Set(selection);
  const comps = sheet.components.filter((c) => sel.has(c.id));
  const labels = sheet.labels.filter((l) => sel.has(l.id));
  const texts = sheet.texts.filter((t) => sel.has(t.id));
  const wires = sheet.wires.filter((w) => sel.has(w.id));
  const frames = sheet.frames.filter((f) => sel.has(f.id));
  const edit = (id: string, fn: (c: (typeof comps)[number], d: Project) => void) =>
    doc.update((d) => {
      const c = getSheet(d, sheetId).components.find((x) => x.id === id);
      if (c) fn(c, d);
    });

  if (comps.length === 1 && selection.length === 1) {
    const c = comps[0];
    const sym = findSymbol(project, c.symbolId);
    if (sym?.power) {
      return (
        <div className="props">
          <div className="props-head">Power port</div>
          <Field label="Net name"><TextInput value={c.value} onCommit={(v) => v.trim() && edit(c.id, (x) => { x.value = v.trim(); })} /></Field>
          <p className="muted small">Every power port and label with this name is one net, on every sheet.</p>
          <NetCurrent net={c.value} />
        </div>
      );
    }
    const fp = findFootprint(project, c.footprintId);
    return (
      <div className="props">
        <div className="props-head">{sym?.name ?? c.symbolId}</div>
        <div className="grid2">
          <Field label="Reference"><TextInput mono value={c.ref} onCommit={(v) => v.trim() && edit(c.id, (x) => { x.ref = v.trim(); })} /></Field>
          <Field label="Value"><TextInput value={c.value} onCommit={(v) => edit(c.id, (x) => { x.value = v; })} /></Field>
        </div>
        <Field label="Footprint" hint="The copper pattern this part gets on the board">
          <FootprintSelect project={project} symbol={sym} value={c.footprintId} onChange={(id) => edit(c.id, (x, d) => {
            if (id) {
              x.footprintId = id;
              embedDefs(d, undefined, id);
            } else delete x.footprintId;
          })} />
        </Field>
        {(sym?.units ?? 1) > 1 && (
          <Field label="Unit" hint="This symbol stands for a part with several units in one package. Units placed with the same reference are one part">
            <select className="input" value={c.unit ?? 1} onChange={(e) => edit(c.id, (x) => { x.unit = Number(e.target.value); })}>
              {Array.from({ length: sym!.units! }, (_, i) => <option key={i} value={i + 1}>{String.fromCharCode(65 + i)} (unit {i + 1} of {sym!.units})</option>)}
            </select>
          </Field>
        )}
        {sheet.frames.some((f) => f.parts?.length) && (
          <Field label="Frame" hint="The section this part belongs to. Its frame is drawn round its parts wherever they are">
            <select className="input" value={frameOfPart(sheet, c.id)?.id ?? ''} onChange={(e) => doc.update((d) => {
              const s = getSheet(d, sheetId);
              if (e.target.value) putInFrame(d, s, e.target.value, [c.id]);
              else takeOut(s, [c.id]);
            })}>
              <option value="">(none)</option>
              {sheet.frames.filter((f) => f.parts?.length).map((f) => <option key={f.id} value={f.id}>{f.title || 'Frame without a title'}</option>)}
            </select>
          </Field>
        )}
        {fp && <div className="muted small">{fp.description}</div>}
        {(sym?.source === 'easyeda' || fp?.source === 'easyeda') && (
          <div className="muted small"><LibraryCredit what={sym?.source !== 'easyeda' ? 'Footprint' : fp?.source !== 'easyeda' ? 'Symbol' : 'Symbol and footprint'} /></div>
        )}
        <button className="btn small" onClick={() => editPlaced(c.id)} title="Change the pins or the pads of this part. The library's own version stays as it is"><Icon name="edit" size={14} /> {sym?.source === 'custom' ? 'Edit this part…' : 'Make my own version…'}</button>
        <div className="props-sub">Real part</div>
        <PartCard part={c.part} onClear={() => edit(c.id, (x) => { delete x.part; })} />
        <label className="check">
          <input type="checkbox" checked={!!c.dnp} onChange={(e) => edit(c.id, (x) => { if (e.target.checked) x.dnp = true; else delete x.dnp; })} />
          Do not populate (leave out of BOM and assembly)
        </label>
        <HeatNote refName={c.ref} onBoard={false} />
        {sym && sym.pins.length > 0 && sym.pins.length <= 64 && (
          <>
            <div className="props-sub">Pins</div>
            <div className="pin-table">
              {sym.pins.map((p) => (
                <div key={p.number} className="pin-row with-use">
                  <span className="mono">{p.number}</span><span>{p.name === '~' ? '' : p.name}</span><span className="muted">{p.type.replace('_', ' ')}</span>
                  <select
                    className="input pin-use" aria-label={`What pin ${p.number} is for on a supply line`} value={c.pinUse?.[p.number] ?? ''}
                    title="On a supply line with a stated current: 'measures' for a pin that takes next to nothing, so that no wide copper has to lead to it; 'power' for a pin the whole current goes through. Left alone, the board check works it out"
                    onChange={(e) => edit(c.id, (x) => {
                      const all = { ...x.pinUse };
                      if (e.target.value) all[p.number] = e.target.value as PinUse;
                      else delete all[p.number];
                      if (Object.keys(all).length) x.pinUse = all;
                      else delete x.pinUse;
                    })}
                  >
                    <option value="">auto</option>
                    <option value="sense">measures</option>
                    <option value="power">power</option>
                  </select>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    );
  }
  if (comps.length > 1 && comps.length === selection.length) {
    const sameSymbol = new Set(comps.map((c) => c.symbolId)).size === 1;
    const sym = sameSymbol ? findSymbol(project, comps[0].symbolId) : undefined;
    const all = (fn: (c: (typeof comps)[number], d: Project) => void) => doc.update((d) => {
      for (const c of getSheet(d, sheetId).components) if (sel.has(c.id)) fn(c, d);
    });
    const commonValue = new Set(comps.map((c) => c.value)).size === 1 ? comps[0].value : '';
    const commonFp = new Set(comps.map((c) => c.footprintId)).size === 1 ? comps[0].footprintId : undefined;
    return (
      <div className="props">
        <div className="props-head">{comps.length} components</div>
        <div className="muted small">{comps.map((c) => c.ref).join(', ')}</div>
        <Field label="Value (all)"><TextInput value={commonValue} placeholder="mixed" onCommit={(v) => all((x) => { x.value = v; })} /></Field>
        {sameSymbol && (
          <Field label="Footprint (all)">
            <FootprintSelect project={project} symbol={sym} value={commonFp} onChange={(id) => all((x, d) => {
              if (id) {
                x.footprintId = id;
                embedDefs(d, undefined, id);
              }
            })} />
          </Field>
        )}
      </div>
    );
  }
  if (labels.length === 1 && selection.length === 1) {
    const l = labels[0];
    return (
      <div className="props">
        <div className="props-head">Net label</div>
        <Field label="Net name"><TextInput value={l.name} onCommit={(v) => v.trim() && doc.update((d) => {
          const t = getSheet(d, sheetId).labels.find((x) => x.id === l.id);
          if (t) t.name = v.trim();
        })} /></Field>
        <p className="muted small">Labels with the same name are connected, even on different sheets.</p>
        <NetCurrent net={l.name} />
      </div>
    );
  }
  if (frames.length === 1 && selection.length === 1) {
    const f = frames[0];
    const upd = (fn: (f: (typeof frames)[number]) => void) => doc.update((d) => {
      const x = getSheet(d, sheetId).frames.find((y) => y.id === f.id);
      if (x) fn(x);
    });
    const refs = frameRefs(sheet, f);
    return (
      <div className="props">
        <div className="props-head">Frame</div>
        <Field label="Title"><TextInput value={f.title} placeholder="What this section is" onCommit={(v) => upd((x) => { x.title = v.trim(); })} /></Field>
        <label className="field">
          <span className="field-label">What it does</span>
          <NoteInput value={f.note ?? ''} onCommit={(v) => upd((x) => { if (v.trim()) x.note = v.trim(); else delete x.note; })} />
        </label>
        {refs.length ? (
          <>
            <div className="props-sub">Parts</div>
            <div className="mono small">{refs.join(', ')}</div>
            <p className="muted small">The frame is drawn round these parts wherever they are; drag it by its line or its title and they come along. Delete removes the frame only. A part changes its frame in its own properties.</p>
          </>
        ) : (
          <>
            <div className="grid2">
              <Field label="Width"><NumInput value={f.w} min={2} step={1.27} onCommit={(v) => upd((x) => { x.w = v; })} /></Field>
              <Field label="Height"><NumInput value={f.h} min={2} step={1.27} onCommit={(v) => upd((x) => { x.h = v; })} /></Field>
            </div>
            <p className="muted small">This frame belongs to no parts and stays where it is. To frame parts, select them and press B.</p>
          </>
        )}
      </div>
    );
  }
  if (texts.length === 1 && selection.length === 1) {
    const t = texts[0];
    const upd = (fn: (t: (typeof texts)[number]) => void) => doc.update((d) => {
      const x = getSheet(d, sheetId).texts.find((y) => y.id === t.id);
      if (x) fn(x);
    });
    return (
      <div className="props">
        <div className="props-head">Text note</div>
        <Field label="Text"><TextInput value={t.text} onCommit={(v) => upd((x) => { x.text = v; })} /></Field>
        <Field label="Size"><NumInput value={t.size} min={0.5} max={20} step={0.25} onCommit={(v) => upd((x) => { x.size = v; })} /></Field>
      </div>
    );
  }
  if (selection.length > 0) {
    return (
      <div className="props">
        <div className="props-head">{selection.length} items selected</div>
        <div className="muted small">{[comps.length && `${comps.length} components`, wires.length && `${wires.length} wires`, labels.length && `${labels.length} labels`, frames.length && `${frames.length} frames`].filter(Boolean).join(', ')}</div>
        <p className="muted small">Drag to move, R to rotate, Del to delete{comps.some((c) => !findSymbol(project, c.symbolId)?.power) ? ', B puts a frame round the parts' : ''}.</p>
      </div>
    );
  }
  const parts = sheet.components.filter((c) => !findSymbol(project, c.symbolId)?.power).length;
  return (
    <div className="props">
      <div className="props-head">Project</div>
      <Field label="Name"><TextInput value={project.name} onCommit={(v) => v.trim() && doc.update((d) => { d.name = v.trim(); })} /></Field>
      <div className="stat-row"><span>Components</span><strong>{parts}</strong></div>
      <div className="stat-row"><span>Wires</span><strong>{sheet.wires.length}</strong></div>
      <div className="props-sub">Getting started</div>
      <ol className="steps small">
        <li>Pick a part in the library on the left and click on the sheet to place it.</li>
        <li>Press <kbd>W</kbd> and click pin to pin to wire them, or press <kbd>L</kbd> to connect by net name.</li>
        <li>Open the PCB tab and press <strong>Update from schematic</strong>.</li>
      </ol>
    </div>
  );
}

/** The most a net has to deliver. Nothing given means that its heat and its tracks are not judged. */
function setNetCurrent(net: string, amps: number): void {
  doc.update((d) => {
    const all = { ...d.board.rules.netCurrents };
    if (amps > 0) all[net] = amps;
    else delete all[net];
    d.board.rules.netCurrents = all;
  });
}

function NetCurrent({ net }: { net: string }) {
  const amps = useDoc((p) => p.board.rules.netCurrents?.[net]);
  if (!net || isGroundNetName(net)) return null;
  return (
    <>
      <Field label={`Largest current of ${net}`} hint="The most everything on this supply draws together. 0 when you do not know"><NumInput value={amps ?? 0} unit="A" min={0} step={0.1} onCommit={(v) => setNetCurrent(net, v)} /></Field>
      <p className="muted small">With it, the checks tell when a regulator or a track gets too hot.</p>
    </>
  );
}

function HeatNote({ refName, onBoard }: { refName: string; onBoard: boolean }) {
  const project = useDoc((p) => p);
  const note = useMemo(() => heatNote(project, refName, onBoard), [project, refName, onBoard]);
  return note && (
    <>
      <div className="props-sub">Heat</div>
      <div className={`small ${note.hot ? 'warn-text' : 'muted'}`} data-heat={note.hot ? 'hot' : 'fine'}>{note.text}</div>
    </>
  );
}

/** Current and track width of the supplies, and of every other net that has one set. */
function SupplySettings() {
  const project = useDoc((p) => p);
  const { rules } = project.board;
  const nets = useMemo(() => {
    const set = (n: string): boolean => !!rules.netCurrents?.[n] || rules.netWidths?.[n] !== undefined;
    const all = [...new Set([...project.board.components.flatMap((c) => Object.values(c.padNets)), ...Object.keys(rules.netCurrents ?? {}), ...Object.keys(rules.netWidths ?? {})])]
      .filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return { all, shown: all.filter((n) => set(n) || (isPowerNetName(n) && !isGroundNetName(n))) };
  }, [project.board.components, rules]);
  const [extra, setExtra] = useState<string[]>([]);
  const shown = [...nets.shown, ...extra.filter((n) => !nets.shown.includes(n))];
  const setWidth = (net: string, v: number): void => doc.update((d) => {
    const all = { ...d.board.rules.netWidths };
    if (v > 0) all[net] = v;
    else delete all[net];
    d.board.rules.netWidths = all;
  });
  if (!nets.all.length) return null;
  return (
    <>
      <div className="props-sub">Supplies</div>
      <div className="net-table">
        <span className="muted small">Net</span><span className="muted small">Current</span><span className="muted small">New tracks</span>
        {shown.map((n) => [
          <span key={n} className="mono small" title={n}>{n}</span>,
          <NumInput key={`${n}a`} value={rules.netCurrents?.[n] ?? 0} unit="A" min={0} step={0.1} onCommit={(v) => setNetCurrent(n, v)} />,
          <NumInput key={`${n}w`} value={trackWidthOf(rules, n)} min={0} step={0.05} onCommit={(v) => setWidth(n, v)} />,
        ])}
      </div>
      <select className="input" value="" aria-label="Add a net to the list" onChange={(e) => e.target.value && setExtra([...extra, e.target.value])}>
        <option value="">Add another net…</option>
        {nets.all.filter((n) => !shown.includes(n) && !isGroundNetName(n)).map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
      <p className="muted small">Give the most each supply has to deliver, and the checks watch for tracks and regulators that get too hot. The width follows from the current unless you set it; 0 goes back to that.</p>
    </>
  );
}

// ---------------------------------------------------------------- board

function BoardSettings() {
  const board = useDoc((p) => p.board);
  const bb = outlineBBox(board.outline);
  const w = Math.round((bb.x2 - bb.x1) * 1000) / 1000;
  const h = Math.round((bb.y2 - bb.y1) * 1000) / 1000;
  const [radius, setRadius] = useState(2);
  const rule = (k: keyof typeof board.rules, v: number) => doc.update((d) => { (d.board.rules[k] as number) = v; });
  const setRect = (nw: number, nh: number, r = radius) => doc.update((d) => { d.board.outline = rectOutline(bb.x1, bb.y1, nw, nh, r); });
  return (
    <div className="props">
      <div className="props-head">Board</div>
      <div className="props-sub">Shape</div>
      <div className="grid2">
        <Field label="Width"><NumInput value={w} min={1} max={1000} step={1} onCommit={(v) => setRect(v, h)} /></Field>
        <Field label="Height"><NumInput value={h} min={1} max={1000} step={1} onCommit={(v) => setRect(w, v)} /></Field>
      </div>
      <Field label="Corner radius"><NumInput value={radius} min={0} max={Math.min(w, h) / 2} step={0.5} onCommit={(v) => { setRadius(v); setRect(w, h, v); }} /></Field>
      <div className="row gap wrap">
        <button className="btn small" onClick={() => setRect(w, h)}>Rectangle</button>
        <button className="btn small" onClick={() => doc.update((d) => { const r = Math.min(w, h) / 2; d.board.outline = circleOutline(bb.x1 + r, bb.y1 + r, r); })}>Circle</button>
        <button className="btn small" onClick={() => ui.patch({ pcbTool: 'outline', selection: [] })}>Edit points…</button>
        <button className="btn small" onClick={() => void importDxfOutline()} title="Replace the board shape with one drawn in mechanical CAD">Import DXF…</button>
      </div>
      <p className="muted small">Setting width, height or radius replaces the outline with a rectangle. Use Edit points for any other shape.</p>
      <div className="grid2">
        <Field label="Thickness"><NumInput value={board.thickness} min={0.2} max={6} step={0.2} onCommit={(v) => doc.update((d) => { d.board.thickness = v; })} /></Field>
        <Field label="Copper layers">
          <select className="input" value={board.copperLayers} onChange={(e) => doc.update((d) => { d.board.copperLayers = Number(e.target.value) as 2 | 4; })}>
            <option value={2}>2</option>
            <option value={4}>4</option>
          </select>
        </Field>
      </div>
      <div className="props-sub">Design rules</div>
      <div className="grid2">
        <Field label="Clearance" hint="Minimum gap between copper of different nets"><NumInput value={board.rules.clearance} min={0.05} step={0.05} onCommit={(v) => rule('clearance', v)} /></Field>
        <Field label="Track width" hint="Width of new tracks"><NumInput value={board.rules.trackWidth} min={0.05} step={0.05} onCommit={(v) => rule('trackWidth', v)} /></Field>
        <Field label="Min track"><NumInput value={board.rules.minTrackWidth} min={0.05} step={0.01} onCommit={(v) => rule('minTrackWidth', v)} /></Field>
        <Field label="Edge clearance"><NumInput value={board.rules.edgeClearance} min={0} step={0.05} onCommit={(v) => rule('edgeClearance', v)} /></Field>
        <Field label="Via diameter"><NumInput value={board.rules.viaDia} min={0.2} step={0.05} onCommit={(v) => rule('viaDia', v)} /></Field>
        <Field label="Via drill"><NumInput value={board.rules.viaDrill} min={0.1} step={0.05} onCommit={(v) => rule('viaDrill', v)} /></Field>
        <Field label="Min drill"><NumInput value={board.rules.minDrill} min={0.1} step={0.05} onCommit={(v) => rule('minDrill', v)} /></Field>
        <Field label="Min ring" hint="Minimum copper ring around a hole"><NumInput value={board.rules.minAnnular} min={0.05} step={0.01} onCommit={(v) => rule('minAnnular', v)} /></Field>
        <Field label="Hole spacing" hint="Minimum distance between the edges of two drilled holes"><NumInput value={board.rules.minHoleGap} min={0.1} step={0.05} onCommit={(v) => rule('minHoleGap', v)} /></Field>
        <Field label="Copper outside" hint="Finished copper of the top and bottom layer, as ordered: 1 oz (0.035 mm) is usual. Decides how much current a track is good for">
          <NumInput value={copperOf(board.rules).outer} min={0.25} max={6} step={0.5} unit="oz" onCommit={(v) => rule('copperOz', v)} />
        </Field>
        {board.copperLayers === 4 && (
          <Field label="Copper inside" hint="Copper of the two layers inside the board: 0.5 oz is what is made unless more is ordered. Tracks there carry much less than outside">
            <NumInput value={copperOf(board.rules).inner} min={0.25} max={6} step={0.5} unit="oz" onCommit={(v) => rule('innerCopperOz', v)} />
          </Field>
        )}
      </div>
      <p className="muted small">Defaults suit JLCPCB and PCBWay standard 2-layer service.</p>
      <SupplySettings />
    </div>
  );
}

function BoardProps() {
  const project = useDoc((p) => p);
  const selection = useUi((s) => s.selection);
  const board = project.board;
  const sel = new Set(selection);
  const comps = board.components.filter((c) => sel.has(c.id));
  const tracks = board.tracks.filter((t) => sel.has(t.id));
  const vias = board.vias.filter((v) => sel.has(v.id));
  if (selection.length === 0) return <BoardSettings />;

  if (comps.length === 1 && selection.length === 1) {
    const c = comps[0];
    const fp = findFootprint(project, c.footprintId);
    const upd = (fn: (c: (typeof comps)[number]) => void) => doc.update((d) => {
      const x = d.board.components.find((y) => y.id === c.id);
      if (x) fn(x);
    });
    const move = (to: Partial<{ x: number; y: number; rot: number }>) => {
      if (c.locked) return toast(`${c.ref} is locked. Unlock it to move it.`, 'info');
      const m = moveOfPart(c, { x: to.x ?? c.x, y: to.y ?? c.y, rot: to.rot ?? c.rot });
      const before = doc.get(), follow = ui.get().followTracks;
      const next = follow ? moveWithTracks(before, [c.id], m) : moveItems(before, new Set([c.id]), m);
      doc.update((d) => { d.board = next.board; });
      if (follow) void reconnect(before);
    };
    const nets = [...new Set(Object.values(c.padNets))];
    const label = placedLabel(c, fp);
    return (
      <div className="props">
        <div className="props-head">{c.ref} <span className="muted">{c.value}</span></div>
        <div className="muted small">{fp?.description ?? c.footprintId}</div>
        {fp?.source === 'easyeda' && <div className="muted small"><LibraryCredit what="Footprint" /></div>}
        <div className="grid2">
          <Field label="X"><NumInput value={c.x} step={0.25} onCommit={(v) => move({ x: v })} /></Field>
          <Field label="Y"><NumInput value={c.y} step={0.25} onCommit={(v) => move({ y: v })} /></Field>
          <Field label="Rotation"><NumInput value={c.rot} step={45} unit="°" onCommit={(v) => move({ rot: v })} /></Field>
          <Field label="Side">
            <select className="input" value={c.side} onChange={(e) => upd((x) => { x.side = e.target.value as 'top' | 'bottom'; })}>
              <option value="top">Top</option>
              <option value="bottom">Bottom</option>
            </select>
          </Field>
        </div>
        <label className="check"><input type="checkbox" checked={!!c.locked} onChange={(e) => upd((x) => { if (e.target.checked) x.locked = true; else delete x.locked; })} /> Lock position</label>
        <div className="props-sub">Label on the board</div>
        <label className="check"><input type="checkbox" checked={!c.label?.hidden} onChange={(e) => upd((x) => {
          if (e.target.checked) {
            const { hidden: _hidden, ...rest } = x.label ?? {};
            if (Object.keys(rest).length) x.label = rest;
            else delete x.label;
          } else x.label = { ...x.label, hidden: true, fixed: true };
        })} /> Print {c.ref} on the silkscreen</label>
        {label && (
          <div className="grid2">
            <Field label="Letter height"><NumInput value={label.size} min={0.5} step={0.1} onCommit={(v) => upd((x) => { x.label = { ...labelAt(x, label.x, label.y, label.rot), ...(x.label?.fixed ? { fixed: true } : {}), size: v }; })} /></Field>
            <Field label="Angle"><NumInput value={label.rot} step={90} unit="°" onCommit={(v) => upd((x) => { x.label = { ...labelAt(x, label.x, label.y, v, x.label?.size), fixed: true }; })} /></Field>
          </div>
        )}
        {c.label && <button className="btn small" onClick={() => upd((x) => { delete x.label; })}>Reset label</button>}
        <div className="props-sub">Pads</div>
        <div className="pin-table">
          {(fp?.pads ?? []).filter((p) => p.number).slice(0, 80).map((p, i) => (
            <button key={i} className="pin-row as-btn" onClick={() => ui.patch({ highlightNet: c.padNets[p.number] ?? null })}>
              <span className="mono">{p.number}</span><span>{c.padNets[p.number] ?? <em className="muted">no net</em>}</span>
            </button>
          ))}
        </div>
        <HeatNote refName={c.ref} onBoard />
        <div className="muted small">{nets.length} nets. Click a pad to highlight its net.</div>
        <p className="muted small">Value, footprint and nets come from the schematic. Change them there, then update the board.</p>
      </div>
    );
  }
  if (tracks.length > 0 && tracks.length === selection.length) {
    const width = new Set(tracks.map((t) => t.width)).size === 1 ? tracks[0].width : 0;
    const layer = new Set(tracks.map((t) => t.layer)).size === 1 ? tracks[0].layer : '';
    const len = tracks.reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
    const all = (fn: (t: (typeof tracks)[number]) => void) => doc.update((d) => {
      for (const t of d.board.tracks) if (sel.has(t.id)) fn(t);
    });
    return (
      <div className="props">
        <div className="props-head">{tracks.length === 1 ? 'Track' : `${tracks.length} track segments`}</div>
        <div className="stat-row"><span>Net</span><strong>{[...new Set(tracks.map((t) => t.net || '—'))].join(', ')}</strong></div>
        <div className="stat-row"><span>Length</span><strong>{len.toFixed(2)} mm</strong></div>
        <Field label="Width"><NumInput value={width} min={0.05} step={0.05} onCommit={(v) => all((t) => { t.width = v; })} /></Field>
        <Field label="Layer">
          <select className="input" value={layer} onChange={(e) => all((t) => { t.layer = e.target.value as CopperLayer; })}>
            {!layer && <option value="">mixed</option>}
            {copperLayers(board.copperLayers).map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </Field>
      </div>
    );
  }
  if (vias.length > 0 && vias.length === selection.length) {
    const all = (fn: (v: (typeof vias)[number]) => void) => doc.update((d) => {
      for (const v of d.board.vias) if (sel.has(v.id)) fn(v);
    });
    return (
      <div className="props">
        <div className="props-head">{vias.length === 1 ? 'Via' : `${vias.length} vias`}</div>
        <div className="stat-row"><span>Net</span><strong>{[...new Set(vias.map((v) => v.net || '—'))].join(', ')}</strong></div>
        <div className="grid2">
          <Field label="Diameter"><NumInput value={vias[0].dia} min={0.2} step={0.05} onCommit={(v) => all((x) => { x.dia = v; })} /></Field>
          <Field label="Drill"><NumInput value={vias[0].drill} min={0.1} step={0.05} onCommit={(v) => all((x) => { x.drill = v; })} /></Field>
        </div>
      </div>
    );
  }
  const zone = selection.length === 1 ? board.zones.find((z) => z.id === selection[0]) : undefined;
  if (zone?.keepout) {
    return (
      <div className="props">
        <div className="props-head">Copper-free area</div>
        <p className="muted small">No copper may be in here on any layer: pours flow round it, the autorouter stays out, parts are not placed in it, and the checks report whatever is there. Radio modules bring one for their antenna by themselves.</p>
        <button className="btn small" onClick={() => { doc.update((d) => { d.board.zones = d.board.zones.filter((z) => z.id !== zone.id); }); ui.patch({ selection: [] }); }}>Delete area</button>
      </div>
    );
  }
  if (zone) {
    const upd = (fn: (z: Zone) => void) => doc.update((d) => {
      const z = d.board.zones.find((x) => x.id === zone.id);
      if (z) fn(z);
    });
    const nets = [...new Set(board.components.flatMap((c) => Object.values(c.padNets)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return (
      <div className="props">
        <div className="props-head">Copper pour</div>
        <Field label="Net" hint="The pour joins every pad, via and track of this net that it reaches">
          <select className="input" value={zone.net} onChange={(e) => { upd((z) => { z.net = e.target.value; }); ui.patch({ highlightNet: e.target.value }); }}>
            {!nets.includes(zone.net) && <option value={zone.net}>{zone.net || '(none)'}</option>}
            {nets.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </Field>
        <div className="grid2">
          <Field label="Layer">
            <select className="input" value={zone.layer} onChange={(e) => upd((z) => { z.layer = e.target.value as CopperLayer; })}>
              {copperLayers(board.copperLayers).map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </Field>
          <Field label="Clearance" hint="Gap kept from copper on other nets">
            <NumInput value={zone.clearance ?? board.rules.clearance} min={0.1} step={0.05} onCommit={(v) => upd((z) => { z.clearance = v; })} />
          </Field>
        </div>
        <Field label="Thermal relief" hint="Thin spokes instead of solid copper, so the pour does not draw the heat away while soldering. Choose solid for pads that carry high current or must shed heat.">
          <select className="input" value={zone.relief ?? 'through-hole'} onChange={(e) => upd((z) => { z.relief = e.target.value as Zone['relief']; })}>
            <option value="through-hole">Through-hole pads</option>
            <option value="all">All pads except large heat pads</option>
            <option value="none">None (solid)</option>
          </select>
        </Field>
        <PourCopper zone={zone} />
        <p className="muted small">The copper refills itself whenever parts or tracks move. A pad with no room for at least two spokes is joined solidly.</p>
        <button className="btn small" onClick={() => { doc.update((d) => { d.board.zones = d.board.zones.filter((z) => z.id !== zone.id); }); ui.patch({ selection: [] }); }}>Delete pour</button>
      </div>
    );
  }
  return (
    <div className="props">
      <div className="props-head">{selection.length} items selected</div>
      <div className="muted small">{[comps.length && `${comps.length} components`, tracks.length && `${tracks.length} tracks`, vias.length && `${vias.length} vias`].filter(Boolean).join(', ')}</div>
      <p className="muted small">Drag to move, R to rotate, F to flip to the other side, Del to delete.</p>
    </div>
  );
}

/** How much copper a pour has. The fill is worked out in the background (core/derive.ts): until it is known, nothing is said. */
function PourCopper({ zone }: { zone: Zone }) {
  const fill = useCopper((c) => (c.board ? c.fills.get(zone.id) : undefined));
  if (!fill) return <div className="stat-row"><span>Copper areas</span><strong>…</strong></div>;
  return (
    <>
      <div className="stat-row"><span>Copper areas</span><strong>{fill.length}</strong></div>
      {fill.length === 0 && <p className="muted small">No copper: nothing on net {zone.net || '(none)'} lies inside this pour on {zone.layer}.</p>}
    </>
  );
}

export function PropertiesPanel() {
  const view = useUi((s) => s.view);
  return view === 'schematic' ? <SchematicProps /> : <BoardProps />;
}
