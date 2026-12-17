// The browser side of the vault: IndexedDB for the records, Web Locks to keep a
// project in one tab, and the page events that must not lose work.
import { doc, ui } from './store';
import { ownParts } from '../library/ownParts';
import { Backups, localServer, type Source } from './backup';
import { type Backend, type ProjectInfo, type TextStorage, Vault, type VaultEnv } from './vault';

const DB = 'circuit-studio';
const LOCK = 'circuit-studio.project.';

const done = <T,>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error ?? new Error('the browser database reported an error'));
});

function indexedDbBackend(): Backend {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      // The list is kept apart from the projects, so that showing it does not read them all.
      r.onupgradeneeded = () => {
        r.result.createObjectStore('info', { keyPath: 'id' });
        r.result.createObjectStore('data');
      };
      r.onsuccess = () => {
        r.result.onclose = () => { opening = null; };
        // Let a newer version of the app in another tab change the database layout.
        r.result.onversionchange = () => r.result.close();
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
  const change = async (work: (info: IDBObjectStore, data: IDBObjectStore) => void): Promise<void> => {
    const t = (await open()).transaction(['info', 'data'], 'readwrite');
    const finished = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('the browser database refused the change'));
      t.onerror = () => reject(t.error ?? new Error('the browser database refused the change'));
    });
    work(t.objectStore('info'), t.objectStore('data'));
    await finished;
  };
  return {
    async list() {
      const all = await done((await open()).transaction('info').objectStore('info').getAll() as IDBRequest<ProjectInfo[]>);
      return all.sort((a, b) => b.savedAt - a.savedAt);
    },
    async read(id) {
      return done((await open()).transaction('data').objectStore('data').get(id) as IDBRequest<string | undefined>);
    },
    write: (info, json) => change((i, d) => {
      i.put(info);
      d.put(json, info.id);
    }),
    remove: (id) => change((i, d) => {
      i.delete(id);
      d.delete(id);
    }),
  };
}

/** Storage can be switched off altogether, in which case even looking at it throws. */
const storage = (get: () => Storage): TextStorage | null => {
  try {
    return get();
  } catch {
    return null;
  }
};

const env: VaultEnv = {
  backend: indexedDbBackend(),
  claim: (id) => new Promise((resolve) => {
    if (!navigator.locks) return resolve(() => {});
    navigator.locks.request(LOCK + id, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return undefined;
      }
      return new Promise<void>((release) => resolve(() => release()));
    }).catch(() => resolve(() => {}));
  }),
  async claimed() {
    const held = navigator.locks ? (await navigator.locks.query()).held ?? [] : [];
    return new Set(held.map((l) => l.name ?? '').filter((n) => n.startsWith(LOCK)).map((n) => n.slice(LOCK.length)));
  },
  tab: storage(() => sessionStorage),
  shared: storage(() => localStorage),
  now: () => Date.now(),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export const vault = new Vault(doc, env);
/** Under this id the shelf of own parts is kept safe along with the projects, as one more of them. */
export const SHELF = 'own-parts';
const everything: Source = {
  get currentId() { return vault.currentId; },
  state: vault.state,
  async list() {
    const { savedAt, parts } = ownParts.state.get();
    return [...await vault.list(), ...(savedAt ? [{ id: SHELF, name: 'My parts', savedAt, parts: parts.length }] : [])];
  },
  read: async (id) => (id === SHELF ? ownParts.json() : vault.read(id)),
};
/** Copies of the stored projects as files on this computer. */
export const backups = new Backups(everything, localServer);
ownParts.onSave = () => backups.touch(SHELF);

/** Load the project and start watching it. Returns a sentence for the user, or null when all is well. */
export async function startVault(): Promise<string | null> {
  const note = await vault.start();
  ui.patch({ sheetId: doc.get().sheets[0].id });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void vault.flush().then(() => backups.flush());
  });
  window.addEventListener('pagehide', () => {
    vault.rescue();
    void vault.flush();
  });
  window.addEventListener('beforeunload', (e) => {
    // Only when leaving really would lose something: the last-second copy could not be made either.
    if (!vault.rescue()) e.preventDefault();
  });
  // Ask the browser not to clear the projects when it runs short of space.
  void navigator.storage?.persist?.().catch(() => {});
  void backups.start();
  return note;
}
