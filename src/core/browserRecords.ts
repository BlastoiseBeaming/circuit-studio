// Texts kept in the browser under a name, each kind in a small database of its own (IndexedDB):
// the assistant's conversations, and the board states it saved. The projects' own database is
// another one and is not touched from here.
export interface BrowserRecords {
  read(key: string): Promise<string | undefined>;
  write(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export function indexedDbRecords(database: string, storeName: string): BrowserRecords {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(database, 1);
      r.onupgradeneeded = () => void r.result.createObjectStore(storeName);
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
  const change = async (work: (store: IDBObjectStore) => void): Promise<void> => {
    const t = (await open()).transaction(storeName, 'readwrite');
    const finished = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('the browser database refused the change'));
      t.onerror = () => reject(t.error ?? new Error('the browser database refused the change'));
    });
    work(t.objectStore(storeName));
    await finished;
  };
  return {
    async read(key) {
      const r = (await open()).transaction(storeName).objectStore(storeName).get(key) as IDBRequest<string | undefined>;
      return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error ?? new Error('the browser database reported an error'));
      });
    },
    write: (key, text) => change((s) => void s.put(text, key)),
    remove: (key) => change((s) => void s.delete(key)),
  };
}
