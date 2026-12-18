// The browser side of the assistant's conversations: a small database of their
// own beside the projects' one (which is left exactly as it was), and the page
// events on which the last words must not be lost.
import { doc } from '../core/store';
import { vault } from '../core/browserVault';
import { toast } from '../ui/dialogs';
import { type ChatRecords, chats } from './conversations';

const DB = 'circuit-studio-chat';
const TALKS = 'talks';

function indexedDbRecords(): ChatRecords {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => void r.result.createObjectStore(TALKS);
      r.onsuccess = () => {
        r.result.onclose = () => { opening = null; };
        r.result.onversionchange = () => {
          r.result.close();
          opening = null;
        };
        resolve(r.result);
      };
      r.onerror = () => reject(r.error ?? new Error('the browser database could not be opened'));
    }).catch((err) => {
      opening = null;
      throw err;
    });
    return opening;
  };
  /** Run a change and wait until it is really on disk, not merely accepted. */
  const change = async (work: (talks: IDBObjectStore) => void): Promise<void> => {
    const t = (await open()).transaction(TALKS, 'readwrite');
    const finished = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('the browser database refused the change'));
      t.onerror = () => reject(t.error ?? new Error('the browser database refused the change'));
    });
    work(t.objectStore(TALKS));
    await finished;
  };
  return {
    async read(key) {
      const r = (await open()).transaction(TALKS).objectStore(TALKS).get(key) as IDBRequest<string | undefined>;
      return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error ?? new Error('the browser database reported an error'));
      });
    },
    write: (key, text) => change((s) => void s.put(text, key)),
    remove: (key) => change((s) => void s.delete(key)),
  };
}

/** Bring back the conversation of the project on screen and keep every conversation from now on. Call once the vault has started. */
export function startChats(): void {
  chats.use(indexedDbRecords());
  chats.onLeft = () => toast('The assistant stopped, because another project was opened. What it had done is kept in the project it was working on.', 'info');
  chats.follow(vault, doc);
  // A write may be cut off while the page goes away, so it starts as soon as the page is hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void chats.flush();
  });
  window.addEventListener('pagehide', () => void chats.flush());
}
