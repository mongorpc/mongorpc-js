/**
 * Storage for the offline cache.
 *
 * A CacheStore is a small async key-value store with ordered keys and prefix
 * scans. Values must be structured-cloneable (plain objects, arrays, strings,
 * numbers, booleans, null, Date, Uint8Array).
 */

export interface CacheStore {
    get<V = unknown>(key: string): Promise<V | undefined>;
    /** All entries whose key starts with `prefix`, in key order. */
    scan<V = unknown>(prefix: string): Promise<Array<[string, V]>>;
    /** Apply puts (value defined) and deletes (value undefined) atomically. */
    write(changes: Array<[string, unknown | undefined]>): Promise<void>;
    /** Remove every key that starts with `prefix` ('' removes everything). */
    clear(prefix?: string): Promise<void>;
}

/** Upper bound for prefix scans: no key we write contains this character. */
const PREFIX_END = '\uffff';

/** In-memory store. Data is lost when the process exits. */
export function memoryStore(): CacheStore {
    const data = new Map<string, unknown>();
    const sortedKeys = (prefix: string) =>
        [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
    return {
        async get(key) {
            return structuredClone(data.get(key)) as never;
        },
        async scan(prefix) {
            return sortedKeys(prefix).map((k) => [k, structuredClone(data.get(k))]) as never;
        },
        async write(changes) {
            for (const [k, v] of changes) {
                if (v === undefined) data.delete(k);
                else data.set(k, structuredClone(v));
            }
        },
        async clear(prefix = '') {
            for (const k of sortedKeys(prefix)) data.delete(k);
        },
    };
}

/**
 * IndexedDB store for browsers. Data survives reloads; each database name is
 * a separate cache.
 */
export function indexedDBStore(name = 'mongorpc-cache', idb: IDBFactory | undefined = globalThis.indexedDB): CacheStore {
    if (!idb) throw new Error('indexedDBStore: IndexedDB is not available in this environment; use memoryStore()');
    const STORE = 'kv';
    const dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = idb.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });

    const run = async <R>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<R> | void): Promise<R> => {
        const db = await dbPromise;
        return new Promise<R>((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const req = fn(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(req ? req.result : (undefined as R));
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    };
    const range = (prefix: string) => IDBKeyRange.bound(prefix, prefix + PREFIX_END);

    return {
        get(key) {
            return run('readonly', (s) => s.get(key)) as never;
        },
        async scan(prefix) {
            const db = await dbPromise;
            return new Promise((resolve, reject) => {
                const out: Array<[string, unknown]> = [];
                const tx = db.transaction(STORE, 'readonly');
                const req = tx.objectStore(STORE).openCursor(range(prefix));
                req.onsuccess = () => {
                    const cursor = req.result;
                    if (cursor) {
                        out.push([cursor.key as string, cursor.value]);
                        cursor.continue();
                    }
                };
                tx.oncomplete = () => resolve(out as never);
                tx.onerror = () => reject(tx.error);
            });
        },
        async write(changes) {
            await run('readwrite', (s) => {
                for (const [k, v] of changes) {
                    if (v === undefined) s.delete(k);
                    else s.put(v, k);
                }
            });
        },
        async clear(prefix = '') {
            await run('readwrite', (s) => (prefix ? s.delete(range(prefix)) : s.clear()));
        },
    };
}
