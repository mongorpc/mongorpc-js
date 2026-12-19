/**
 * MongoRPC client built on Connect-ES. Runs anywhere `fetch` exists:
 * browsers, Node 18+, Deno, Bun and edge runtimes.
 */

import { createClient, type Client, type Transport } from '@connectrpc/connect';
import { MongoRPC } from './gen/mongorpc/v1/mongorpc_pb.js';
import type { MongoRPCClientOptions } from './types';
import { createTransport } from './transport';
import { Collection } from './collection';
import { OfflineSync, tokenSubject } from './offline/sync';

/**
 * MongoRPCClient provides a connection to a MongoRPC server.
 */
export class MongoRPCClient {
    private readonly transport: Transport;
    private readonly client: Client<typeof MongoRPC>;
    private readonly options: MongoRPCClientOptions;

    private readonly offlineSync?: OfflineSync;
    private readonly watches = new Map<string, { count: number; abort: AbortController }>();

    constructor(options: MongoRPCClientOptions) {
        this.options = options;

        this.transport = createTransport(options);
        this.client = createClient(MongoRPC, this.transport);

        if (options.offline) {
            const coll = (db: string, name: string) => this.db(db).collection(name);
            this.offlineSync = new OfflineSync(options.offline, {
                insert: async (db, c, doc, key) => void (await coll(db, c).serverInsertOne(doc, { idempotencyKey: key })),
                update: async (db, c, id, update, key) => void (await coll(db, c).serverUpdateById(id, update, { idempotencyKey: key })),
                delete: async (db, c, id, key) => void (await coll(db, c).serverDeleteById(id, { idempotencyKey: key })),
            }, tokenSubject(options.token));
        }
    }

    /** @internal The offline engine, when offline support is on. */
    get offline(): OfflineSync | undefined {
        return this.offlineSync;
    }

    /**
     * @internal Keep one change stream per collection open while live
     * snapshots need it, feeding changes into the offline cache.
     */
    retainWatch(database: string, collection: string): () => void {
        const off = this.offlineSync;
        if (!off) return () => {};
        const key = `${database}\u0000${collection}`;
        let entry = this.watches.get(key);
        if (!entry) {
            entry = { count: 0, abort: new AbortController() };
            this.watches.set(key, entry);
            void this.runWatch(off, database, collection, entry.abort.signal);
        }
        entry.count++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (--entry!.count === 0) {
                entry!.abort.abort();
                this.watches.delete(key);
            }
        };
    }

    private async runWatch(off: OfflineSync, database: string, collection: string, signal: AbortSignal): Promise<void> {
        const store = this.options.offline!.store;
        const tokenKey = off.tokenKey(database, collection);
        const saved = await store.get<Uint8Array>(tokenKey);
        try {
            const changes = this.db(database).collection(collection).watch({
                signal,
                resumeAfter: saved,
                onResumeToken: (token) => void store.write([[tokenKey, token]]),
            });
            for await (const change of changes) {
                if (change.operationType === 'resync') {
                    await store.write([[tokenKey, undefined]]);
                    off.resync(database, collection);
                } else {
                    await off.applyChange(database, collection, change as never);
                }
            }
        } catch (err) {
            // Errors a reconnect cannot fix (for example PermissionDenied):
            // stop watching; snapshots keep serving the cache.
            this.options.offline?.onSyncError?.({ error: err });
        }
    }

    /**
     * Resolves once every write queued while offline has been confirmed or
     * rejected by the server. Resolves at once when offline support is off.
     */
    async waitForPendingWrites(): Promise<void> {
        await this.offlineSync?.waitForPendingWrites();
    }

    /** Number of queued writes the server has not confirmed yet. */
    async pendingWriteCount(): Promise<number> {
        return (await this.offlineSync?.pendingCount()) ?? 0;
    }

    /**
     * Delete this user's cached data and any writes still queued. Call on
     * sign-out.
     */
    async clearPersistence(): Promise<void> {
        await this.offlineSync?.clear();
    }

    /**
     * Get a database reference.
     */
    db(name: string): Database {
        return new Database(this, name);
    }

    /**
     * Get the underlying gRPC client for advanced usage.
     */
    get grpcClient(): Client<typeof MongoRPC> {
        return this.client;
    }

    /**
     * Get the server address.
     */
    get address(): string | undefined {
        return this.options.address;
    }

    /**
     * Get authentication headers.
     */
    getHeaders(): Record<string, string> {
        const headers: Record<string, string> = {};
        if (this.options.apiKey) {
            headers['x-api-key'] = this.options.apiKey;
        }
        if (this.options.token) {
            headers['authorization'] = `Bearer ${this.options.token}`;
        }
        return headers;
    }

    /**
     * Close the client connection.
     */
    async close(): Promise<void> {
        for (const { abort } of this.watches.values()) abort.abort();
        this.watches.clear();
        this.offlineSync?.close();
    }
}

/**
 * Database provides access to collections.
 */
export class Database {
    constructor(
        private readonly client: MongoRPCClient,
        readonly name: string
    ) { }

    /**
     * Get a collection reference.
     */
    collection<T extends Record<string, unknown> = Record<string, unknown>>(name: string): Collection<T> {
        return new Collection<T>(this.client, this.name, name);
    }

    /**
     * Get the underlying gRPC client.
     */
    get grpcClient() {
        return this.client.grpcClient;
    }

    /**
     * Get authentication headers.
     */
    getHeaders() {
        return this.client.getHeaders();
    }

    /**
     * List collections in this database.
     */
    async listCollections(): Promise<string[]> {
        const response = await this.grpcClient.listCollections({
            database: this.name,
        }, { headers: this.getHeaders() });
        return response.collections.map(c => c.name);
    }

    /**
     * Create a new collection.
     */
    async createCollection(name: string): Promise<Collection> {
        await this.grpcClient.createCollection({
            database: this.name,
            collection: name,
        }, { headers: this.getHeaders() });
        return this.collection(name);
    }

    /**
     * Drop a collection.
     */
    async dropCollection(name: string): Promise<void> {
        await this.grpcClient.dropCollection({
            database: this.name,
            collection: name,
        }, { headers: this.getHeaders() });
    }
}
