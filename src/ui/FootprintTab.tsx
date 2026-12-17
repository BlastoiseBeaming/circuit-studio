// The footprint half of the part editor: pads from datasheet dimensions, from a
// library footprint, in a table, and dragged about on a drawing.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardComponent, BoardLayer, Pad } from '../core/types';
import { rotatePt } from '../core/geom';
import { allFootprints } from '../library';
import { DEFAULT_SPEC, drawOutline, guessBody, type OwnPart, type PackageSpec, padExtents, padsFor, partFootprint, partFrom, specProblem } from '../library/custom';
import { FootprintView } from '../pcb/render';
import { Icon } from './icons';
import { Field, NumInput, TextInput } from './PropertiesPanel';

const NUMBER_FIELDS = ['x', 'y', 'w', 'h'] as const;
const SHAPES: { id: string; label: string; set: Partial<Pad> }[] = [
  { id: 'smd-roundrect', label: 'Solder pad, rounded', set: { type: 'smd', shape: 'roundrect', rratio: 0.2 } },
  { id: 'smd-rect', label: 'Solder pad, square', set: { type: 'smd', shape: 'rect' } },
  { id: 'smd-circle', label: 'Solder pad, round', set: { type: 'smd', shape: 'circle' } },
  { id: 'smd-oval', label: 'Solder pad, oval', set: { type: 'smd', shape: 'oval' } },
  { id: 'thru-circle', label: 'Hole, round', set: { type: 'thru', shape: 'circle' } },
  { id: 'thru-oval', label: 'Hole, oval', set: { type: 'thru', shape: 'oval' } },
  { id: 'thru-rect', label: 'Hole, square', set: { type: 'thru', shape: 'rect' } },
  { id: 'thru-roundrect', label: 'Hole, rounded', set: { type: 'thru', shape: 'roundrect', rratio: 0.2 } },
  { id: 'npth-circle', label: 'Plain hole, no copper', set: { type: 'npth', shape: 'circle' } },
];

interface Props {
  part: OwnPart;
  change: (p: Partial<OwnPart>) => void;
  /** Indexes of the selected pads. */
  sel: number[];
  setSel: (s: number[]) => void;
  focus: () => void;
}

export function FootprintTab({ part, change, sel, setSel, focus }: Props) {
  const [spec, setSpec] = useState<PackageSpec | null>(part.pads.length ? null : { ...DEFAULT_SPEC, pins: part.pins.length >= 4 && part.pins.length % 2 === 0 ? part.pins.length : DEFAULT_SPEC.pins });
  const library = useMemo(() => allFootprints(null).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })), []);
  const { pads } = part;
  /** New pads; outlines taken from another footprint no longer fit and are drawn anew. */
  const setPads = (next: Pad[], body = part.body): void => change({ pads: next, body, graphics: undefined });
  /** Change one pad, or all that are selected when it is one of them. */
  const set = (i: number, p: Partial<Pad>): void => {
    const which = sel.includes(i) ? sel : [i];
    setPads(pads.map((k, j) => {
      if (!which.includes(j)) return k;
      const q: Pad = { ...k, ...p };
      if (q.type === 'smd') {
        delete q.drill;
        delete q.slotLength;
      } else q.drill ??= Math.round(Math.min(q.w, q.h) * 50) / 100;
      if (q.type === 'npth') Object.assign(q, { number: '', w: q.drill, h: q.drill });
      if (q.shape !== 'roundrect') delete q.rratio;
      return q;
    }));
  };
  const remove = (): void => {
    setPads(pads.filter((_, i) => !sel.includes(i)));
    setSel([]);
  };
  const add = (): void => {
    const last = pads[sel[sel.length - 1] ?? pads.length - 1];
    const top = Math.max(0, ...pads.map((p) => Number(p.number) || 0));
    setPads([...pads, last
      ? { ...last, number: last.type === 'npth' ? '' : String(top + 1), y: Math.round((last.y + Math.max(last.h * 1.5, 0.5)) * 100) / 100 }
      : { number: '1', type: 'smd', shape: 'roundrect', rratio: 0.2, x: 0, y: 0, w: 1, h: 0.6 }]);
    setSel([pads.length]);
  };
  const start = (id: string): void => {
    const f = library.find((k) => k.id === id);
    if (!f) return;
    const from = partFrom('', '', undefined, f);
    change({ pads: from.pads, body: from.body, graphics: from.graphics });
    setSpec(null);
    setSel([]);
  };
  const make = (): void => {
    const made = padsFor(spec!);
    // A heat pad says nothing about where the body ends.
    const round = spec!.epW > 0 ? made.slice(0, -1) : made;
    setPads(made, guessBody(round, part.body.h));
    setSel([]);
  };
  const problem = spec ? specProblem(spec) : '';
  const num = (key: keyof PackageSpec, label: string, hint?: string, unit = 'mm') => (
    <Field label={label} hint={hint}><NumInput value={spec![key] as number} step={unit ? 0.05 : 1} unit={unit} onCommit={(v) => setSpec({ ...spec!, [key]: v })} /></Field>
  );
  const picked = sel.map((i) => pads[i]).filter(Boolean);
  const pick = (e: React.PointerEvent, i: number): void => {
    if ((e.target as HTMLElement).tagName !== 'TD') return;
    if (!e.shiftKey && !e.ctrlKey) setSel([i]);
    else setSel(sel.includes(i) ? sel.filter((k) => k !== i) : [...sel, i]);
  };

  return (
    <div className="part-cols">
      <div className="part-side">
        <div className="row gap part-tools">
          <select className="input" value="" aria-label="Start from a library footprint" onChange={(e) => start(e.target.value)}>
            <option value="">Start from a library footprint…</option>
            {library.map((f) => <option key={f.id} value={f.id}>{f.id}</option>)}
          </select>
          <button className={`btn small${spec ? ' primary' : ''}`} onClick={() => setSpec(spec ? null : DEFAULT_SPEC)}>From dimensions</button>
        </div>
        {spec && (
          <div className="part-spec">
            <div className="grid3">
              <Field label="Pins are">
                <select className="input" value={spec.layout} onChange={(e) => setSpec({ ...spec, layout: e.target.value as PackageSpec['layout'] })}>
                  <option value="two">two pads</option>
                  <option value="dual">in two rows</option>
                  <option value="quad">on four sides</option>
                  <option value="grid">in a grid</option>
                </select>
              </Field>
              <Field label="Mounted">
                <select className="input" value={spec.mount} onChange={(e) => setSpec({ ...spec, ...(e.target.value === 'thru' ? { mount: 'thru', padL: 1.6, padW: 1.6, pitch: 2.54, spanX: 7.62, epW: 0, epL: 0 } : { mount: 'smd' }) })}>
                  <option value="smd">on the surface</option>
                  <option value="thru">through holes</option>
                </select>
              </Field>
              {spec.layout === 'dual' && num('pins', 'Pins in all', undefined, '')}
              {spec.layout === 'quad' && <>{num('rows', 'Pins at the left', 'The same number is put at the right', '')}{num('cols', 'Pins at the bottom', 'The same number is put at the top', '')}</>}
              {spec.layout === 'grid' && <>{num('rows', 'Rows', undefined, '')}{num('cols', 'Columns', undefined, '')}</>}
              {spec.layout !== 'two' && num('pitch', 'Pitch', 'From the middle of one pin to the middle of the next')}
              {spec.layout !== 'grid' && num('spanX', spec.layout === 'quad' ? 'Left to right' : 'Row to row', 'Between the middles of opposite pads')}
              {spec.layout === 'quad' && num('spanY', 'Top to bottom', 'Between the middles of opposite pads')}
              {num('padL', spec.layout === 'grid' ? 'Pad width' : 'Pad length', spec.layout === 'grid' ? undefined : 'Along the pin, away from the body')}
              {num('padW', spec.layout === 'grid' ? 'Pad height' : 'Pad width', spec.layout === 'grid' ? undefined : 'Across the pin')}
              {spec.mount === 'thru' && num('drill', 'Hole')}
              {spec.mount === 'smd' && spec.layout !== 'two' && spec.layout !== 'grid' && <>{num('epW', 'Heat pad width', 'The pad in the middle; 0 for none')}{num('epL', 'Heat pad length')}</>}
            </div>
            <div className="row gap">
              <button className="btn small primary" disabled={!!problem} onClick={make}>{pads.length ? 'Replace the pads' : 'Make the pads'}</button>
              {problem ? <span className="err small">{problem}</span> : <span className="muted small">The datasheet calls this the land pattern.</span>}
            </div>
          </div>
        )}
        <div className="grid3">
          <Field label="Body width"><NumInput value={part.body.w} min={0.1} onCommit={(v) => change({ body: { ...part.body, w: v }, graphics: undefined })} /></Field>
          <Field label="Body length"><NumInput value={part.body.l} min={0.1} onCommit={(v) => change({ body: { ...part.body, l: v }, graphics: undefined })} /></Field>
          <Field label="Height"><NumInput value={part.body.h} min={0} onCommit={(v) => change({ body: { ...part.body, h: v } })} /></Field>
        </div>
        <div className="row gap part-tools">
          <button className="btn small" onClick={add}><Icon name="plus" size={13} /> Add pad</button>
          <button className="btn small" disabled={!sel.length} onClick={remove}><Icon name="trash" size={13} /> Delete{sel.length > 1 ? ` ${sel.length}` : ''}</button>
          <button className="btn small" disabled={!pads.length} onClick={() => setSel(pads.map((_, i) => i))}>Select all</button>
        </div>
        {!!pads.length && (
          <div className="part-table">
            <table>
              <thead><tr><th>Pad</th><th>X</th><th>Y</th><th>Width</th><th>Height</th><th>Kind</th><th>Hole</th></tr></thead>
              <tbody>
                {pads.map((p, i) => (
                  <tr key={i} className={sel.includes(i) ? 'on' : ''} onPointerDown={(e) => pick(e, i)}>
                    <td className="number"><TextInput mono value={p.number} onCommit={(v) => setPads(pads.map((k, j) => (j === i ? { ...k, number: v.trim() } : k)))} /></td>
                    {NUMBER_FIELDS.map((f) => (
                      <td key={f} className="narrow"><NumInput unit="" value={p[f]} step={0.05} onCommit={(v) => (f === 'x' || f === 'y' ? setPads(pads.map((k, j) => (j === i ? { ...k, [f]: v } : k))) : set(i, { [f]: v }))} /></td>
                    ))}
                    <td><select className="input" value={`${p.type}-${p.shape}`} onChange={(e) => set(i, SHAPES.find((k) => k.id === e.target.value)!.set)}>{SHAPES.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select></td>
                    <td className="narrow">{p.type !== 'smd' && <NumInput unit="" value={p.drill ?? 0} step={0.05} onCommit={(v) => set(i, { drill: v })} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="part-view">
        <PadCanvas
          part={part} sel={sel} setSel={setSel} onDelete={remove} focus={focus}
          onMove={(dx, dy) => setPads(pads.map((p, i) => (sel.includes(i) ? { ...p, x: Math.round((p.x + dx) * 1000) / 1000, y: Math.round((p.y + dy) * 1000) / 1000 } : p)))}
        />
        <div className="part-measure small">
          {picked.length === 2 ? `Pad ${picked[0].number || '-'} to pad ${picked[1].number || '-'}: ${Math.abs(picked[1].x - picked[0].x).toFixed(3)} mm across, ${Math.abs(picked[1].y - picked[0].y).toFixed(3)} mm down, middle to middle`
            : pads.length ? 'Drag pads to move them, arrow keys for small steps. Select two (Shift) to measure between them. A change of size or kind goes to all that are selected.'
              : 'The pads appear here, seen from above.'}
        </div>
      </div>
    </div>
  );
}

const HIDDEN = new Set<BoardLayer>(['F.Paste', 'F.Mask', 'B.Cu']);

function PadCanvas({ part, sel, setSel, onMove, onDelete, focus }: Pick<Props, 'part' | 'sel' | 'setSel' | 'focus'> & { onMove: (dx: number, dy: number) => void; onDelete: () => void }) {
  const svg = useRef<SVGSVGElement>(null);
  const [zoom, setZoom] = useState(1);
  const drag = useRef<{ x: number; y: number; hit: number; was: boolean; add: boolean } | null>(null);
  const [shift, setShift] = useState<{ dx: number; dy: number } | null>(null);
  const shown = useMemo(() => (shift ? { ...part, graphics: undefined, pads: part.pads.map((p, i) => (sel.includes(i) ? { ...p, x: p.x + shift.dx, y: p.y + shift.dy } : p)) } : part), [part, shift, sel]);
  const fp = useMemo(() => partFootprint(shown), [shown]);
  const comp = useMemo<BoardComponent>(() => ({ id: 'part', ref: `${part.refPrefix || 'U'}1`, value: part.name, footprintId: part.id, x: 0, y: 0, rot: 0, side: 'top', padNets: {} }), [part.refPrefix, part.name, part.id]);
  // Follows the part as it is stored, so the picture keeps still while something is dragged.
  const half = useMemo(() => {
    let r = Math.max(part.body.w, part.body.l, 1) / 2;
    for (const p of part.pads.map(padExtents)) r = Math.max(r, Math.abs(p.x1), Math.abs(p.x2), Math.abs(p.y1), Math.abs(p.y2));
    for (const g of part.graphics ?? drawOutline(part.pads, part.body)) if (g.kind === 'text') r = Math.max(r, Math.abs(g.y) + g.size);
    return (r * 1.12 + 0.3) / zoom;
  }, [part, zoom]);
  const at = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.current!.getScreenCTM()!.inverse());
    return { x: p.x, y: p.y };
  };
  /** The smallest pad under the pointer: a heat pad must not hide what lies in it. */
  const hitAt = (x: number, y: number): number => {
    let best = -1, area = Infinity;
    part.pads.forEach((p, i) => {
      const q = rotatePt(x - p.x, y - p.y, -(p.rot ?? 0));
      if (Math.abs(q.x) > p.w / 2 || Math.abs(q.y) > p.h / 2 || p.w * p.h >= area) return;
      best = i;
      area = p.w * p.h;
    });
    return best;
  };
  const step = (v: number): number => Math.round(v / 0.05) * 0.05;
  useEffect(() => {
    const el = svg.current!;
    const wheel = (e: WheelEvent): void => {
      e.preventDefault();
      setZoom((z) => Math.min(20, Math.max(0.3, z * Math.exp(-e.deltaY * 0.0015))));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName ?? '') || !sel.length) return;
      const by = e.shiftKey ? 0.5 : 0.05;
      const d = ({ ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] } as Record<string, [number, number]>)[e.key];
      if (d) onMove(...d);
      else if (e.key === 'Delete' || e.key === 'Backspace') onDelete();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // Before the dialog, which keeps every key from the editors behind it.
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  return (
    <svg
      ref={svg} className="pad-canvas" viewBox={`${-half} ${-half} ${half * 2} ${half * 2}`}
      onPointerDown={(e) => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        focus();
        const p = at(e), hit = hitAt(p.x, p.y), add = e.shiftKey || e.ctrlKey;
        if (hit < 0) {
          if (!add) setSel([]);
          return;
        }
        const was = sel.includes(hit);
        if (!was) setSel(add ? [...sel, hit] : [hit]);
        drag.current = { ...p, hit, was, add };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const p = at(e), dx = step(p.x - d.x), dy = step(p.y - d.y);
        if (dx || dy || shift) setShift({ dx, dy });
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (shift && (shift.dx || shift.dy)) onMove(shift.dx, shift.dy);
        else if (d?.was) setSel(d.add ? sel.filter((i) => i !== d.hit) : [d.hit]);
        setShift(null);
      }}
    >
      <path className="pad-axes" d={`M${-half} 0H${half}M0 ${-half}V${half}`} strokeWidth={half / 300} />
      <FootprintView comp={comp} fp={fp} hidden={HIDDEN} padText />
      {shown.pads.map((p, i) => sel.includes(i) && (
        <rect key={i} className="pad-picked" x={-p.w / 2} y={-p.h / 2} width={p.w} height={p.h} strokeWidth={half / 120} transform={`translate(${p.x} ${p.y}) rotate(${-(p.rot ?? 0)})`} />
      ))}
    </svg>
  );
}
