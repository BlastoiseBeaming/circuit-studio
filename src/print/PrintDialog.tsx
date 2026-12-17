// File > Print or save as PDF: what goes on paper, what it will look like, and out with it.
import { useEffect, useMemo, useRef, useState } from 'react';
import { doc } from '../core/store';
import { downloadBlob, safeFileName, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { homePaper, type Paper, PAPERS, type PrintOptions, projectPages } from './pages';
import { toPdf, toSvg } from './pdf';

const KEY = 'circuit-studio.print';
const remembered = (): Partial<PrintOptions> => {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<PrintOptions>;
    return o.paper && PAPERS[o.paper] ? { paper: o.paper, black: !!o.black } : {};
  } catch {
    return {};
  }
};

/** Hand the file to the browser's own print window. */
function print(data: Uint8Array<ArrayBuffer>): void {
  const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
  const frame = document.createElement('iframe');
  frame.className = 'print-frame';
  frame.src = url;
  frame.onload = () => {
    try {
      frame.contentWindow!.focus();
      frame.contentWindow!.print();
    } catch {
      // A browser that shows PDF files elsewhere: let it, the person can print from there.
      window.open(url, '_blank');
    }
  };
  document.querySelectorAll('.print-frame').forEach((f) => f.remove());
  document.body.appendChild(frame);
  // The print window reads from it for as long as it is open, which nothing tells.
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}

export function PrintDialog({ onClose }: { onClose: () => void }) {
  const project = doc.get();
  const hasBoard = project.board.components.length > 0;
  const [o, setO] = useState<PrintOptions>(() => ({ paper: homePaper(navigator.language), schematic: true, board: hasBoard, parts: true, ...remembered() }));
  const [at, setAt] = useState(0);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const t = setTimeout(() => close.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);
  const set = (p: Partial<PrintOptions>): void => {
    const next = { ...o, ...p };
    setO(next);
    setAt(0);
    try {
      localStorage.setItem(KEY, JSON.stringify({ paper: next.paper, black: next.black }));
    } catch {
      // Only means that the choice is asked for again next time.
    }
  };
  const { pages, problem } = useMemo(() => {
    try {
      return { pages: projectPages(project, o), problem: '' };
    } catch (err) {
      return { pages: [], problem: err instanceof Error ? err.message : String(err) };
    }
  }, [project, o]);
  const page = pages[Math.min(at, pages.length - 1)];
  const svg = useMemo(() => (page ? toSvg(page) : ''), [page]);
  const out = (how: (data: Uint8Array<ArrayBuffer>) => void): void => {
    try {
      how(toPdf(pages, { title: project.name }));
    } catch (err) {
      toast(`The PDF could not be made: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };
  const tick = (key: 'schematic' | 'board' | 'parts' | 'black', label: string, disabled = false) => (
    <label className="check"><input type="checkbox" checked={!!o[key] && !disabled} disabled={disabled} onChange={(e) => set({ [key]: e.target.checked })} /> {label}</label>
  );
  return (
    <div className="modal-backdrop" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal print-dialog" role="dialog" aria-label="Print or save as PDF" onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') onClose(); }}>
        <h3>Print or save as PDF</h3>
        <div className="print-cols">
          <div className="print-side">
            {tick('schematic', project.sheets.length > 1 ? 'Schematic, every sheet' : 'Schematic')}
            {tick('board', 'Board with the parts on it', !hasBoard)}
            {tick('parts', 'Parts list')}
            <div className="menu-sep" />
            {tick('black', 'Black and white')}
            <label className="field"><span className="field-label">Paper</span>
              <select className="input" value={o.paper} onChange={(e) => set({ paper: e.target.value as Paper })}>
                {Object.entries(PAPERS).map(([id, p]) => <option key={id} value={id}>{p.name}</option>)}
              </select>
            </label>
            {problem && <div className="callout bad">{problem}</div>}
          </div>
          <div className="print-view">
            {page ? <div className="print-page" dangerouslySetInnerHTML={{ __html: svg }} /> : <span className="muted">There is nothing to print yet.</span>}
            {pages.length > 1 && (
              <div className="row gap">
                <button className="btn small" disabled={at === 0} onClick={() => setAt(at - 1)}>Previous</button>
                <span className="small">Page {at + 1} of {pages.length}</span>
                <button className="btn small" disabled={at >= pages.length - 1} onClick={() => setAt(at + 1)}>Next</button>
              </div>
            )}
          </div>
        </div>
        <div className="modal-actions">
          <button ref={close} className="btn" onClick={onClose}>Close</button>
          <button className="btn" disabled={!pages.length} onClick={() => out(print)}><Icon name="print" size={15} /> Print…</button>
          <button className="btn primary" disabled={!pages.length} onClick={() => out((d) => downloadBlob(`${safeFileName(project.name)}.pdf`, d, 'application/pdf'))}><Icon name="save" size={15} /> Save as PDF</button>
        </div>
      </div>
    </div>
  );
}
