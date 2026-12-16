// The projects kept in this browser: open one, save it to a file, or delete it.
import { useEffect, useRef, useState } from 'react';
import { vault } from '../core/browserVault';
import { askConfirm, downloadBlob, safeFileName, toast } from './dialogs';
import { Icon } from './icons';

type Row = Awaited<ReturnType<typeof vault.list>>[number];

const when = (t: number): string => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function ProjectsDialog({ onOpen, onClose }: { onOpen: (id: string, name: string) => Promise<boolean>; onClose: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [problem, setProblem] = useState('');
  const close = useRef<HTMLButtonElement>(null);
  const refresh = async (): Promise<void> => {
    try {
      // What is on screen should be listed as it is now.
      await vault.flush();
      setRows(await vault.list());
    } catch (err) {
      setRows([]);
      setProblem(`The projects in this browser could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  useEffect(() => {
    void refresh();
    const t = setTimeout(() => close.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);

  const save = async (r: Row): Promise<void> => {
    const json = await vault.read(r.id).catch(() => undefined);
    if (json === undefined) toast(`"${r.name}" could not be read.`, 'error');
    else downloadBlob(`${safeFileName(r.name)}.circuit.json`, json, 'application/json');
  };
  const remove = async (r: Row): Promise<void> => {
    if (!(await askConfirm({ title: 'Delete project', message: `"${r.name}" (${r.parts} part${r.parts === 1 ? '' : 's'}, saved ${when(r.savedAt)}) will be deleted from this browser. This cannot be undone. Files you saved yourself are not touched.`, okLabel: 'Delete', danger: true }))) return;
    try {
      await vault.remove(r.id);
      toast(`Deleted "${r.name}".`, 'ok');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
    await refresh();
  };

  return (
    <div className="modal-backdrop" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal wide" role="dialog" aria-label="Projects in this browser" onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') onClose(); }}>
        <h3>Projects in this browser</h3>
        {problem && <div className="callout bad">{problem}</div>}
        {rows && !rows.length && !problem && <p className="modal-text">Nothing here yet. A project is kept from its first change on.</p>}
        {!!rows?.length && (
          <div className="project-list">
            {rows.map((r) => (
              <div key={r.id} className={`project-row${r.here ? ' here' : ''}`}>
                <div className="project-what">
                  <strong>{r.name}</strong>
                  <span className="muted small">{r.parts} part{r.parts === 1 ? '' : 's'}, saved {when(r.savedAt)}</span>
                </div>
                {r.here && <span className="pill ok">Open now</span>}
                {r.elsewhere && <span className="pill warn">Open in another tab</span>}
                {!r.here && <button className="btn small primary" disabled={r.elsewhere} onClick={() => void onOpen(r.id, r.name).then((ok) => ok && onClose())}>Open</button>}
                <button className="btn small icon-btn" title={`Save ${r.name} to a file`} onClick={() => void save(r)}><Icon name="save" size={14} /></button>
                <button className="btn small icon-btn" title={`Delete ${r.name}`} disabled={r.here || r.elsewhere} onClick={() => void remove(r)}><Icon name="trash" size={14} /></button>
              </div>
            ))}
          </div>
        )}
        <p className="modal-text small">These stay in this browser on this computer. For a backup, or to move to another computer, save a project to a file.</p>
        <div className="modal-actions"><button ref={close} className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}
