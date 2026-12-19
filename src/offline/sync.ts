/**
 * Offline cache and write queue for the JS SDK.
 *
 * The cache keeps the last server copy of every document the app has read,
 * the ids returned by each query, a queue (outbox) of writes not yet
 * confirmed by the server, and one resume token per watched collection. What
 * the app sees is the server copy with every pending write applied on top.
 * Conflicts resolve as server wins, with pending local writes re-applied.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { CacheStore } from './store';
import { applyUpdate, canMatchLocally, matches, sortDocs } from './matcher';

type Doc = Record<string, unknown>;

export type PendingOp = 'insert' | 'update' | 'delete';

/** A write waiting to be sent to the server. */
export interface PendingWrite {
    seq: number;
    database: string;
    collection: string;
    id: string;
    op: PendingOp;
    /** The document for insert. */
    doc?: Doc;
    /** The update operators for update. */
    update?: Doc;
    /** Sent with the write so a replay is applied once. */
    key?: string;
}

/**
 * A sync failure. With `write`, the server rejected that queued write and its
 * local effect has been undone. Without it, a background change stream
 * stopped with an error a reconnect cannot fix (such as PermissionDenied).
 */
export interface SyncError {
    write?: PendingWrite;
    error: unknown;
}

export interface OfflineOptions {
    /** Where cached data and pending writes are kept. */
    store: CacheStore;
    /** Called when the server rejects a queued write. */
    onSyncError?: (err: SyncError) => void;
}

/** Sends writes to the server, bypassing the cache. */
export interface ServerWriter {
    insert(database: string, collection: string, doc: Doc, key: string): Promise<void>;
    update(database: string, collection: string, id: string, update: Doc, key: string): Promise<void>;
    delete(database: string, collection: string, id: string, key: string): Promise<void>;
}

/** A random idempotency key. */
export function newIdempotencyKey(): string {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
    return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

/** Change events the cache applies; mirrors the SDK's ChangeEvent. */
export interface CacheChange {
    operationType: string;
    documentKey?: { _id: string };
    fullDocument?: Doc;
}

export interface LocalQuery {
    filter?: Doc;
    sort?: Record<string, 1 | -1 | 'asc' | 'desc'>;
    limit?: number;
    skip?: number;
}

export interface LocalResult<T> {
    documents: T[];
    hasPendingWrites: boolean;
}

/** Whether an error means the server could not be reached. */
export function isNetworkError(err: unknown): boolean {
    if (err instanceof ConnectError) {
        if (err.code === Code.Unavailable || err.code === Code.DeadlineExceeded) return true;
        // fetch() failures surface as Unknown with the TypeError as cause.
        return err.code === Code.Unknown && err.cause instanceof TypeError;
    }
    return err instanceof TypeError;
}

/** Whether a failed insert means the document is already on the server. */
function isAlreadyExists(err: unknown): boolean {
    if (!(err instanceof ConnectError)) return false;
    return err.code === Code.AlreadyExists || /E11000|duplicate key/i.test(err.rawMessage);
}

/** Subject of a JWT, without verifying it: only used to keep users' caches apart. */
export function tokenSubject(token: string | undefined): string {
    if (!token) return 'anonymous';
    try {
        const payload = token.split('.')[1];
        const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
        const sub = (JSON.parse(json) as { sub?: unknown }).sub;
        return typeof sub === 'string' && sub ? sub : 'anonymous';
    } catch {
        return 'anonymous';
    }
}

/** JSON with sorted keys, for stable query keys. */
function stableStringify(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
    if (v instanceof Date) return JSON.stringify({ $date: v.toISOString() });
    if (v instanceof RegExp) return JSON.stringify({ $regex: v.source, $options: v.flags });
    if (typeof v === 'bigint') return v.toString();
    if (v && typeof v === 'object') {
        return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((v as Doc)[k])}`).join(',')}}`;
    }
    return JSON.stringify(v) ?? 'null';
}

const enc = encodeURIComponent;

export class OfflineSync {
    private readonly store: CacheStore;
    private readonly prefix: string;
    private readonly listeners = new Map<string, Set<(resync: boolean) => void>>();
    private seq = 0;
    private seqLoaded: Promise<void>;
    private flushing: Promise<void> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryDelay = 500;
    private idleWaiters: Array<() => void> = [];
    private onlineHandler = () => void this.flush();
    /** False after a network failure, until the next successful call. */
    online = true;

    constructor(
        private readonly options: OfflineOptions,
        private readonly writer: ServerWriter,
        scope: string,
    ) {
        this.store = options.store;
        this.prefix = `${enc(scope)}|`;
        this.seqLoaded = this.store.scan<PendingWrite>(this.prefix + 'o|').then((entries) => {
            const last = entries[entries.length - 1];
            this.seq = last ? last[1].seq : 0;
            if (entries.length > 0) void this.flush();
        });
        globalThis.addEventListener?.('online', this.onlineHandler);
    }

    // Keys ---------------------------------------------------------------

    private collPrefix(db: string, coll: string): string {
        return `${this.prefix}d|${enc(db)}|${enc(coll)}|`;
    }
    private docKey(db: string, coll: string, id: string): string {
        return this.collPrefix(db, coll) + enc(id);
    }
    private queryKey(db: string, coll: string, q: LocalQuery): string {
        return `${this.prefix}q|${enc(db)}|${enc(coll)}|${stableStringify([q.filter ?? {}, q.sort ?? {}, q.limit ?? 0, q.skip ?? 0])}`;
    }
    private outboxKey(seq: number): string {
        return `${this.prefix}o|${String(seq).padStart(20, '0')}`;
    }
    tokenKey(db: string, coll: string): string {
        return `${this.prefix}t|${enc(db)}|${enc(coll)}`;
    }

    // Listeners ----------------------------------------------------------

    /** Call `fn` whenever the local view of a collection may have changed. */
    subscribe(db: string, coll: string, fn: (resync: boolean) => void): () => void {
        const key = `${db}\u0000${coll}`;
        let set = this.listeners.get(key);
        if (!set) this.listeners.set(key, (set = new Set()));
        set.add(fn);
        return () => set!.delete(fn);
    }

    private notify(db: string, coll: string, resync = false): void {
        for (const fn of this.listeners.get(`${db}\u0000${coll}`) ?? []) fn(resync);
    }

    // Reads --------------------------------------------------------------

    private async pending(db?: string, coll?: string): Promise<PendingWrite[]> {
        await this.seqLoaded;
        const all = (await this.store.scan<PendingWrite>(this.prefix + 'o|')).map(([, w]) => w);
        return db === undefined ? all : all.filter((w) => w.database === db && w.collection === coll);
    }

    /** Server copies of every cached document in a collection, by id. */
    private async serverDocs(db: string, coll: string): Promise<Map<string, Doc>> {
        const out = new Map<string, Doc>();
        for (const [, doc] of await this.store.scan<Doc>(this.collPrefix(db, coll))) {
            out.set(String(doc._id), doc);
        }
        return out;
    }

    /** Applies pending writes on top of server copies. */
    private overlay(docs: Map<string, Doc>, writes: PendingWrite[]): Set<string> {
        const touched = new Set<string>();
        for (const w of writes) {
            touched.add(w.id);
            const current = docs.get(w.id);
            switch (w.op) {
                case 'insert':
                    docs.set(w.id, { ...structuredClone(w.doc!), _id: w.id });
                    break;
                case 'update':
                    if (current) docs.set(w.id, applyUpdate(current, w.update!));
                    break;
                case 'delete':
                    docs.delete(w.id);
                    break;
            }
        }
        return touched;
    }

    /** The document as the app sees it, or null if absent or deleted. */
    async getLocal<T>(db: string, coll: string, id: string): Promise<{ doc: T | null; hasPendingWrites: boolean }> {
        const docs = new Map<string, Doc>();
        const server = await this.store.get<Doc>(this.docKey(db, coll, id));
        if (server) docs.set(id, server);
        const touched = this.overlay(docs, (await this.pending(db, coll)).filter((w) => w.id === id));
        return { doc: (docs.get(id) as T) ?? null, hasPendingWrites: touched.size > 0 };
    }

    /**
     * Runs a query against the cache. Filters with operators the local matcher
     * does not support return the ids of their last server result instead.
     */
    async queryLocal<T>(db: string, coll: string, q: LocalQuery): Promise<LocalResult<T>> {
        const docs = await this.serverDocs(db, coll);
        const writes = await this.pending(db, coll);
        const touched = this.overlay(docs, writes);

        let result: Doc[];
        if (canMatchLocally(q.filter)) {
            result = sortDocs([...docs.values()].filter((d) => matches(d, q.filter)), q.sort);
            result = result.slice(q.skip ?? 0, q.limit ? (q.skip ?? 0) + q.limit : undefined);
        } else {
            const ids = (await this.store.get<string[]>(this.queryKey(db, coll, q))) ?? [];
            result = ids.map((id) => docs.get(id)).filter((d): d is Doc => d !== undefined);
        }
        return {
            documents: result as T[],
            hasPendingWrites: result.some((d) => touched.has(String(d._id))),
        };
    }

    // Recording server data ------------------------------------------------

    /** Store a server query result. */
    async recordQuery(db: string, coll: string, q: LocalQuery, docs: Doc[]): Promise<void> {
        const changes: Array<[string, unknown]> = [];
        const ids = new Set<string>();
        for (const doc of docs) {
            const id = String(doc._id);
            ids.add(id);
            changes.push([this.docKey(db, coll, id), doc]);
        }
        // With no limit, a cached document that matches locally but was not
        // returned has been deleted or changed on the server: drop it.
        if (!q.limit && !q.skip && canMatchLocally(q.filter)) {
            for (const [id, doc] of await this.serverDocs(db, coll)) {
                if (!ids.has(id) && matches(doc, q.filter)) changes.push([this.docKey(db, coll, id), undefined]);
            }
        }
        changes.push([this.queryKey(db, coll, q), [...ids]]);
        await this.store.write(changes);
        this.markOnline();
        this.notify(db, coll);
    }

    /** Store a server read of one document (null if it does not exist). */
    async recordDoc(db: string, coll: string, id: string, doc: Doc | null): Promise<void> {
        await this.store.write([[this.docKey(db, coll, id), doc ?? undefined]]);
        this.markOnline();
        this.notify(db, coll);
    }

    /** Apply a change event from the server. */
    async applyChange(db: string, coll: string, change: CacheChange): Promise<void> {
        const id = change.documentKey?._id;
        switch (change.operationType) {
            case 'insert':
            case 'update':
            case 'replace':
                if (id && change.fullDocument) await this.store.write([[this.docKey(db, coll, id), change.fullDocument]]);
                else if (id) await this.store.write([[this.docKey(db, coll, id), undefined]]); // no longer readable
                break;
            case 'delete':
                if (id) await this.store.write([[this.docKey(db, coll, id), undefined]]);
                break;
            case 'drop':
            case 'invalidate':
                await this.store.clear(this.collPrefix(db, coll));
                break;
            default:
                return;
        }
        this.markOnline();
        this.notify(db, coll);
    }

    /** The server can no longer resume: tell listeners to re-read. */
    resync(db: string, coll: string): void {
        this.notify(db, coll, true);
    }

    // Writes ---------------------------------------------------------------

    /** Queue a write, show it locally at once, and try to send it. */
    async enqueue(write: Omit<PendingWrite, 'seq'>): Promise<void> {
        await this.seqLoaded;
        // Time-based sequence numbers keep order across restarts, and make it
        // unlikely that two tabs sharing one store pick the same key.
        this.seq = Math.max(this.seq + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000));
        const entry: PendingWrite = { ...write, key: write.key ?? newIdempotencyKey(), seq: this.seq };
        await this.store.write([[this.outboxKey(entry.seq), entry]]);
        this.notify(write.database, write.collection);
        void this.flush();
    }

    /** Number of writes not yet confirmed by the server. */
    async pendingCount(): Promise<number> {
        return (await this.pending()).length;
    }

    /** Resolves once every queued write has been confirmed or rejected. */
    async waitForPendingWrites(): Promise<void> {
        if ((await this.pendingCount()) === 0) return;
        await new Promise<void>((resolve) => {
            this.idleWaiters.push(resolve);
            void this.flush();
        });
    }

    /** Send queued writes in order. Stops at the first network failure. */
    flush(): Promise<void> {
        if (!this.flushing) {
            this.flushing = this.drain().finally(() => {
                this.flushing = null;
            });
        }
        return this.flushing;
    }

    private async drain(): Promise<void> {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        for (;;) {
            const [next] = await this.pending();
            if (!next) break;
            try {
                await this.send(next);
            } catch (error) {
                if (isNetworkError(error)) {
                    this.online = false;
                    this.scheduleRetry();
                    return;
                }
                // Rejected: drop it; the local view no longer includes it.
                await this.store.write([[this.outboxKey(next.seq), undefined]]);
                this.notify(next.database, next.collection);
                this.options.onSyncError?.({ write: next, error });
                continue;
            }
            await this.confirm(next);
        }
        this.markOnline();
        const waiters = this.idleWaiters.splice(0);
        for (const resolve of waiters) resolve();
    }

    private async send(w: PendingWrite): Promise<void> {
        // Entries queued before keys existed get one derived from their slot.
        const key = w.key ?? `outbox-${w.seq}-${w.id}`;
        switch (w.op) {
            case 'insert':
                try {
                    await this.writer.insert(w.database, w.collection, { ...w.doc!, _id: w.id }, key);
                } catch (err) {
                    if (!isAlreadyExists(err)) throw err; // a replay of an insert that landed
                }
                return;
            case 'update':
                return this.writer.update(w.database, w.collection, w.id, w.update!, key);
            case 'delete':
                return this.writer.delete(w.database, w.collection, w.id, key);
        }
    }

    /** Remove a confirmed write and fold it into the server copy. */
    private async confirm(w: PendingWrite): Promise<void> {
        const key = this.docKey(w.database, w.collection, w.id);
        const server = await this.store.get<Doc>(key);
        const docs = new Map<string, Doc>();
        if (server) docs.set(w.id, server);
        this.overlay(docs, [w]);
        await this.store.write([
            [this.outboxKey(w.seq), undefined],
            [key, docs.get(w.id)],
        ]);
        this.markOnline();
        this.notify(w.database, w.collection);
    }

    private markOnline(): void {
        this.online = true;
        this.retryDelay = 500;
    }

    private scheduleRetry(): void {
        if (this.retryTimer) return;
        const delay = this.retryDelay;
        this.retryDelay = Math.min(30_000, this.retryDelay * 2);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.flush();
        }, delay / 2 + Math.random() * (delay / 2));
    }

    /** Delete everything this user has cached, including pending writes. */
    async clear(): Promise<void> {
        await this.store.clear(this.prefix);
        this.seq = 0;
    }

    /** Stop background retries. */
    close(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        globalThis.removeEventListener?.('online', this.onlineHandler);
    }
}
