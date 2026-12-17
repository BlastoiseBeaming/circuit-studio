// Earlier states of the projects, kept as files by the local server. Opening one
// makes a project of its own, so nothing is ever overwritten by looking back.
import { useEffect, useRef, useState } from 'react';
import type { CopyList } from '../core/backup';
import { backups, SHELF, vault } from '../core/browserVault';
import { ownParts, readShelf } from '../library/ownParts';
import { toast } from './dialogs';

const when = (t: number): string => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(new Date(t).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });

export function BackupsDialog({ onOpen, onClose }: { onOpen: (json: string, when: string) => Promise<boolean>; onClose: () => void }) {
  const [list, setList] = useState<CopyList | null>(null);
  const [problem, setProblem] = useState('');
  const [chosen, setChosen] = useState('');
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    void (async () => {
      try {
        // The latest state belongs in the list too.
        await vault.flush();
        await backups.flush();
        const l = await backups.list();
        setList(l);
        setChosen((l.projects.find((p) => p.id === vault.currentId) ?? l.projects[0])?.id ?? '');
      } catch (err) {
        setProblem(err instanceof Error ? err.message : String(err));
      }
    })();
    const t = setTimeout(() => close.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);

  const open = async (id: string, file: string, at: number): Promise<void> => {
    try {
      if (id === SHELF) {
        const shelf = readShelf(await backups.read(id, file));
        if (!shelf) throw new Error('it is not a list of parts');
        const n = ownParts.restore(shelf.parts);
        toast(n ? `Put back ${n} part${n === 1 ? '' : 's'} as of ${when(at)}. The others are still there.` : 'My parts already holds all of these.', 'ok');
        onClose();
        return;
      }
      if (await onOpen(await backups.read(id, file), when(at))) onClose();
    } catch (err) {
      toast(`That copy could not be read: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };
  const project = list?.projects.find((p) => p.id === chosen);

  return (
    <div className="modal-backdrop" onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal wide" role="dialog" aria-label="Backup copies" onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') onClose(); }}>
        <h3>Backup copies</h3>
        {problem && <div className="callout bad">No backup copies can be shown: {problem}.</div>}
        {list && !list.projects.length && <p className="modal-text">No copies yet. One is made by itself whenever a project is saved.</p>}
        {!!list?.projects.length && (
          <>
            <label className="field-label" htmlFor="backup-project">Project</label>
            <select id="backup-project" className="input" value={chosen} onChange={(e) => setChosen(e.target.value)}>
              {list.projects.map((p) => <option key={p.id} value={p.id}>{p.name}{p.id === vault.currentId ? ' (open now)' : ''}</option>)}
            </select>
            <div className="project-list backups">
              {project?.copies.map((c, i) => (
                <div key={c.file} className="project-row">
                  <div className="project-what"><strong>{when(c.savedAt)}</strong></div>
                  {i === 0 && <span className="pill ok">Latest</span>}
                  <button className="btn small primary" onClick={() => void open(project.id, c.file, c.savedAt)}>{project.id === SHELF ? 'Put back' : 'Open'}</button>
                </div>
              ))}
            </div>
            <p className="modal-text small">{chosen === SHELF ? 'Putting a copy back keeps the parts that are not in it.' : 'A copy opens as a new project; the one it was made from stays as it is.'} Old copies thin out: one per hour after a few hours, one per day after two days, one per month after a month.</p>
          </>
        )}
        {list && <p className="modal-text small">Folder: <span className="path">{list.folder}</span></p>}
        <div className="modal-actions"><button ref={close} className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}
