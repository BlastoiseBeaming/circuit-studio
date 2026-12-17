// Says in the status bar whether the project is stored, and makes it impossible
// to miss when it is not.
import { useEffect } from 'react';
import { useStore } from '../core/store';
import { backups, vault } from '../core/browserVault';
import { toast } from './dialogs';
import { Icon } from './icons';

const clock = (t: number): string => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function SaveStatus({ onSaveFile }: { onSaveFile: () => void }) {
  const s = useStore(vault.state, (x) => x);
  const copy = useStore(backups.state, (x) => x);
  const failed = s.status === 'failed';
  useEffect(() => {
    if (failed) toast(`Your changes are not being saved: ${vault.state.get().problem}. Use File > Save to file.`, 'error');
  }, [failed]);
  if (failed) {
    return (
      <span className="save-failed" role="alert">
        <Icon name="warn" size={13} /> Not saved: {s.problem}.
        <button className="btn small" onClick={onSaveFile}>Save to file</button>
      </span>
    );
  }
  const text = s.status === 'blank' ? 'New project' : s.status === 'saving' ? 'Saving…' : `Saved${s.savedAt ? ` at ${clock(s.savedAt)}` : ''}`;
  return (
    <span className="muted" data-save={s.status} data-backup={copy.status}>
      {text}
      {copy.status === 'ok' && copy.at && s.status !== 'blank' && <span title={`Copies are kept in ${copy.folder}. File > Backups shows them.`}>, backup at {clock(copy.at)}</span>}
      {copy.status === 'failed' && <span className="warn-text" title="Your work is stored in this browser only. Use File > Save to file to keep a copy."> · No backup copy: {copy.problem}</span>}
    </span>
  );
}
