/**
 * Collection operations using generated gRPC client.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import type { MongoRPC } from './gen/mongorpc/v1/mongorpc_pb.js';
import {
    type Value,
    type MapValue,
    type ArrayValue,
    type ObjectId as ProtoObjectId,
    ValueSchema,
    MapValueSchema,
    ArrayValueSchema,
    ObjectIdSchema,
    RegexSchema,
} from './gen/mongorpc/v1/value_pb.js';
import { timestampFromMs, timestampMs } from '@bufbuild/protobuf/wkt';
import { type Document as ProtoDocument, DocumentSchema, SortDirection, SortOrderSchema } from './gen/mongorpc/v1/document_pb.js';
import { type Filter, FilterSchema } from './gen/mongorpc/v1/query_pb.js';
import { type UpdateSpec, UpdateOperatorsSchema, UpdateSpecSchema } from './gen/mongorpc/v1/write_pb.js';

import type {
    Document,
    FindOptions,
    UpdateOperators as UpdateOperatorsType,
    InsertResult,
    WriteOptions,
    InsertManyResult,
    UpdateResult,
    DeleteResult,
    ObjectId
} from './types';
import type { MongoRPCClient } from './client';
import { QueryBuilder } from './query';
import { objectId } from './document';
import { isNetworkError, type LocalQuery, type OfflineSync } from './offline/sync';
import { resumableStream, type OpenStream, type WatchOptions } from './watch';
import { ChangeEventType, type ChangeEvent as ProtoChangeEvent } from './gen/mongorpc/v1/mongorpc_pb.js';
import type { ChangeEvent } from './types';

/** Where a read is served from when offline support is on. */
export interface ReadOptions {
    /**
     * `default`: the server, falling back to the cache when it cannot be
     * reached. `server`: the server only. `cache`: the cache only.
     */
    source?: 'default' | 'server' | 'cache';
}

function normalizeSort(sort: unknown): LocalQuery['sort'] {
    if (!sort) return undefined;
    const entries: Array<[string, unknown]> = Array.isArray(sort) ? sort.map(([k, d]) => [String(k), d]) : Object.entries(sort);
    const out: Record<string, 1 | -1> = {};
    for (const [k, d] of entries) out[k] = d === -1 || d === 'desc' || d === 'descending' ? -1 : 1;
    return out;
}

function localQuery(options: FindOptions<any>): LocalQuery {
    return {
        filter: options.filter as Record<string, unknown> | undefined,
        sort: normalizeSort(options.sort),
        limit: options.limit,
        skip: options.skip,
    };
}

function isNotFound(err: unknown): boolean {
    return err instanceof ConnectError && err.code === Code.NotFound;
}

const OPERATION_TYPES: Record<number, ChangeEvent['operationType']> = {
    [ChangeEventType.INSERT]: 'insert',
    [ChangeEventType.UPDATE]: 'update',
    [ChangeEventType.REPLACE]: 'replace',
    [ChangeEventType.DELETE]: 'delete',
    [ChangeEventType.DROP]: 'drop',
    [ChangeEventType.INVALIDATE]: 'invalidate',
};

/**
 * Convert a proto ChangeEvent to the SDK's ChangeEvent.
 */
export function toChangeEvent<T>(event: ProtoChangeEvent, resumeToken?: Uint8Array): ChangeEvent<T> {
    const out: ChangeEvent<T> = {
        operationType: OPERATION_TYPES[event.operationType] ?? 'unknown',
    };
    if (event.fullDocument) out.fullDocument = fromProtoDocument(event.fullDocument) as T;
    if (event.documentKey?.hex) out.documentKey = { _id: event.documentKey.hex };
    if (event.clusterTime) {
        out.clusterTime = { seconds: Number(event.clusterTime.seconds), increment: event.clusterTime.nanos };
    }
    if (resumeToken && resumeToken.length > 0) out.resumeToken = resumeToken;
    return out;
}

/**
 * Convert a JS value to proto Value.
 */
/** @internal Exported for tests. */
export function toProtoValue(jsValue: unknown): Value {
    const v = create(ValueSchema);

    if (jsValue === null || jsValue === undefined) {
        v.valueType = { case: 'nullValue', value: 0 };
        return v;
    }

    if (typeof jsValue === 'boolean') {
        v.valueType = { case: 'booleanValue', value: jsValue };
        return v;
    }

    if (typeof jsValue === 'number') {
        if (Number.isInteger(jsValue)) {
            v.valueType = { case: 'int64Value', value: BigInt(jsValue) };
        } else {
            v.valueType = { case: 'doubleValue', value: jsValue };
        }
        return v;
    }

    if (typeof jsValue === 'string') {
        v.valueType = { case: 'stringValue', value: jsValue };
        return v;
    }

    if (jsValue instanceof Uint8Array) {
        v.valueType = { case: 'bytesValue', value: jsValue };
        return v;
    }

    if (jsValue instanceof Date) {
        // Stored as a BSON date (needs server 2.0.1 or later).
        v.valueType = { case: 'timestampValue', value: timestampFromMs(jsValue.getTime()) };
        return v;
    }

    if (jsValue instanceof RegExp) {
        // MongoDB understands the i, m and s flags.
        const options = [...jsValue.flags].filter((f) => 'ims'.includes(f)).sort().join('');
        v.valueType = { case: 'regexValue', value: create(RegexSchema, { pattern: jsValue.source, options }) };
        return v;
    }

    if (Array.isArray(jsValue)) {
        v.valueType = {
            case: 'arrayValue',
            value: create(ArrayValueSchema, { values: jsValue.map(toProtoValue) })
        };
        return v;
    }

    if (typeof jsValue === 'object') {
        const fields: Record<string, Value> = {};
        for (const [k, val] of Object.entries(jsValue as Record<string, unknown>)) {
            fields[k] = toProtoValue(val);
        }
        v.valueType = { case: 'mapValue', value: create(MapValueSchema, { fields }) };
        return v;
    }

    v.valueType = { case: 'stringValue', value: String(jsValue) };
    return v;
}

/**
 * Convert proto Value to JS value.
 */
/** @internal Exported for tests. */
export function fromProtoValue(v: Value | undefined): unknown {
    if (!v || !v.valueType) return null;

    const { case: typeName, value } = v.valueType;

    switch (typeName) {
        case 'nullValue': return null;
        case 'booleanValue': return value;
        case 'int32Value': return value;
        case 'int64Value': return Number(value);
        case 'doubleValue': return value;
        case 'stringValue': return value;
        case 'bytesValue': return value;
        case 'timestampValue': return new Date(timestampMs(value));
        case 'decimal128Value': return value.value;
        case 'uuidValue': return value.value;
        case 'regexValue': {
            // JavaScript has no extended (x) mode: keep such patterns as strings.
            if (value.options.includes('x')) return value.pattern;
            const flags = [...value.options].filter((f) => 'ims'.includes(f)).join('');
            try {
                return new RegExp(value.pattern, flags);
            } catch {
                return value.pattern; // a pattern JavaScript cannot compile
            }
        }
        case 'geoPointValue': return { type: 'Point', coordinates: [value.longitude, value.latitude] };
        case 'objectIdValue': return (value as ProtoObjectId).hex;
        case 'arrayValue': return (value as ArrayValue).values.map(fromProtoValue);
        case 'mapValue': {
            const result: Record<string, unknown> = {};
            for (const [key, val] of Object.entries((value as MapValue).fields)) {
                result[key] = fromProtoValue(val as Value) as Value | undefined;
            }
            return result;
        }
        default: return null;
    }
}

/**
 * Convert proto Document to JS document.
 */
function fromProtoDocument(doc: ProtoDocument | undefined): Record<string, unknown> | null {
    if (!doc || !doc.fields) return null;

    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(doc.fields)) {
        result[key] = fromProtoValue(val as Value) as Value | undefined;
    }
    return result;
}

/**
 * Convert JS document to proto Document.
 */
function toProtoDocument(doc: Document): ProtoDocument {
    const fields: Record<string, Value> = {};
    for (const [k, v] of Object.entries(doc)) {
        if (k === '_id' && typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v)) {
            // Documents come back with ObjectId _ids as hex strings; send them
            // back as ObjectIds so client-generated ids round-trip.
            fields[k] = create(ValueSchema, { valueType: { case: 'objectIdValue', value: create(ObjectIdSchema, { hex: v }) } });
        } else if (v !== undefined) {
            fields[k] = toProtoValue(v);
        }
    }
    return create(DocumentSchema, { fields });
}

/**
 * Convert JS filter to proto Filter.
 */
function toProtoFilter(filter: any): Filter {
    const fields: Record<string, Value> = {};
    for (const [k, v] of Object.entries(filter)) {
        fields[k] = toProtoValue(v);
    }
    return create(FilterSchema, {
        filterType: {
            case: 'raw',
            value: create(MapValueSchema, { fields })
        }
    });
}

/**
 * Convert JS update operators to proto UpdateSpec.
 */
function toProtoUpdate(update: any): UpdateSpec {
    const ops = create(UpdateOperatorsSchema);

    if (update.$set) {
        const setMap: Record<string, Value> = {};
        for (const [k, v] of Object.entries(update.$set)) {
            setMap[k] = toProtoValue(v);
        }
        ops.set = setMap;
    }
    if (update.$unset) {
        if (Array.isArray(update.$unset)) {
            ops.unset = update.$unset as string[];
        } else if (typeof update.$unset === 'object') {
            ops.unset = Object.keys(update.$unset as object);
        }
    }
    if (update.$inc) {
        const incMap: Record<string, Value> = {};
        for (const [k, v] of Object.entries(update.$inc)) {
            incMap[k] = toProtoValue(v);
        }
        ops.inc = incMap;
    }

    return create(UpdateSpecSchema, {
        updateType: {
            case: 'operators',
            value: ops
        }
    });
}

/**
 * Collection provides CRUD operations for a MongoDB collection.
 */
export class Collection<T extends Record<string, unknown> = Document> {
    constructor(
        private readonly client: MongoRPCClient,
        readonly database: string,
        readonly name: string
    ) { }

    private get grpc(): Client<typeof MongoRPC> {
        return this.client.grpcClient;
    }

    private get headers(): Record<string, string> {
        return this.client.getHeaders();
    }

    private get offline(): OfflineSync | undefined {
        return this.client.offline;
    }

    /**
     * Find documents matching the filter.
     */
    async find(options: FindOptions<T> & ReadOptions = {}): Promise<T[]> {
        const off = this.offline;
        if (!off) return this.serverFind(options);
        const q = localQuery(options);
        if (options.source === 'cache') {
            return (await off.queryLocal<T>(this.database, this.name, q)).documents;
        }
        try {
            const docs = await this.serverFind(options);
            await off.recordQuery(this.database, this.name, q, docs as Document[]);
        } catch (err) {
            if (options.source === 'server' || !isNetworkError(err)) throw err;
            off.online = false;
        }
        return (await off.queryLocal<T>(this.database, this.name, q)).documents;
    }

    /** @internal Query the server, bypassing the offline cache. */
    async serverFind(options: FindOptions<T> = {}): Promise<T[]> {
        // RunQuery applies sort, skip and limit on every server version
        // (ListDocuments has no skip, and ignored sort before server 2.0.1).
        const sort = Object.entries(normalizeSort(options.sort) ?? {}).map(([field, dir]) =>
            create(SortOrderSchema, { field, direction: dir === -1 ? SortDirection.DESCENDING : SortDirection.ASCENDING }));
        const stream = this.grpc.runQuery({
            query: {
                database: this.database,
                collection: this.name,
                filter: options.filter ? toProtoFilter(options.filter) : undefined,
                sort,
                skip: BigInt(options.skip ?? 0),
                limit: options.limit ? BigInt(options.limit) : undefined,
            },
        }, { headers: this.headers });

        const docs: T[] = [];
        for await (const r of stream) {
            const doc = fromProtoDocument(r.document);
            if (doc) docs.push(doc as T);
        }
        return docs;
    }

    /**
     * Find a single document.
     */
    async findOne(filter: import('./types').Filter<T>): Promise<T | null> {
        const results = await this.find({ filter, limit: 1 });
        return results[0] ?? null;
    }

    /**
     * Find a document by ID.
     */
    async findById(id: ObjectId, options: ReadOptions = {}): Promise<T | null> {
        const off = this.offline;
        if (!off) return this.serverFindById(id);
        if (options.source !== 'cache') {
            try {
                await off.recordDoc(this.database, this.name, id, (await this.serverFindById(id)) as Document | null);
            } catch (err) {
                if (isNotFound(err)) {
                    await off.recordDoc(this.database, this.name, id, null);
                } else if (options.source === 'server' || !isNetworkError(err)) {
                    throw err;
                } else {
                    off.online = false;
                }
            }
        }
        return (await off.getLocal<T>(this.database, this.name, id)).doc;
    }

    /** @internal Read one document from the server, bypassing the offline cache. */
    async serverFindById(id: ObjectId): Promise<T | null> {
        const response = await this.grpc.getDocument({
            database: this.database,
            collection: this.name,
            id: create(ObjectIdSchema, { hex: id }),
        }, { headers: this.headers });

        return fromProtoDocument(response.document) as T | null;
    }

    /**
     * Insert a single document.
     */
    async insertOne(doc: Omit<T, '_id'> & { _id?: ObjectId }, options: WriteOptions = {}): Promise<InsertResult> {
        const off = this.offline;
        if (!off) return this.serverInsertOne(doc, options);
        // Client-generated ids make replays safe and let the app use the id at once.
        const id = (doc as Document)._id ? String((doc as Document)._id) : objectId();
        await off.enqueue({ database: this.database, collection: this.name, id, op: 'insert', doc: { ...(doc as Document), _id: id }, key: options.idempotencyKey });
        return { insertedId: id, acknowledged: false };
    }

    /** @internal Insert on the server, bypassing the offline cache. */
    async serverInsertOne(doc: Omit<T, '_id'> & { _id?: ObjectId }, options: WriteOptions = {}): Promise<InsertResult> {
        const response = await this.grpc.createDocument({
            database: this.database,
            collection: this.name,
            document: toProtoDocument(doc as Document),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        // Extract _id from the returned document
        const returnedDoc = fromProtoDocument(response.document);
        const insertedId = returnedDoc?._id as string ?? '';

        return {
            insertedId,
            acknowledged: true,
        };
    }

    /**
     * Insert multiple documents.
     */
    async insertMany(docs: Omit<T, '_id'>[], options: WriteOptions = {}): Promise<InsertManyResult> {
        const response = await this.grpc.insertMany({
            database: this.database,
            collection: this.name,
            documents: docs.map(d => toProtoDocument(d as Document)),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        // Extract IDs from write result or returned info
        const insertedCount = response.writeResult?.insertedCount
            ? Number(response.writeResult.insertedCount)
            : docs.length;

        // Correctly map insertedIds from response if available
        const insertedIds = response.insertedIds.map(oid => oid.hex);

        return {
            insertedIds,
            insertedCount,
            acknowledged: true,
        };
    }

    /**
     * Update a single document by ID.
     */
    async updateById(id: ObjectId, update: UpdateOperatorsType<T>, options: WriteOptions = {}): Promise<UpdateResult> {
        const off = this.offline;
        if (!off) return this.serverUpdateById(id, update, options);
        await off.enqueue({ database: this.database, collection: this.name, id, op: 'update', update: update as Document, key: options.idempotencyKey });
        return { matchedCount: 1, modifiedCount: 1, acknowledged: false };
    }

    /** @internal Update on the server, bypassing the offline cache. */
    async serverUpdateById(id: ObjectId, update: UpdateOperatorsType<T>, options: WriteOptions = {}): Promise<UpdateResult> {
        const response = await this.grpc.updateDocument({
            database: this.database,
            collection: this.name,
            id: create(ObjectIdSchema, { hex: id }),
            update: toProtoUpdate(update),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        return {
            matchedCount: response.writeResult?.matchedCount ? Number(response.writeResult.matchedCount) : 1,
            modifiedCount: response.writeResult?.modifiedCount ? Number(response.writeResult.modifiedCount) : 1,
            acknowledged: true,
        };
    }

    /**
     * Update a single document.
     */
    async updateOne(filter: import('./types').Filter<T>, update: UpdateOperatorsType<T>, options: WriteOptions = {}): Promise<UpdateResult> {
        const id = await this.oneId(filter);
        if (id === undefined) return { matchedCount: 0, modifiedCount: 0, acknowledged: true };
        return this.updateById(id, update, options);
    }

    /**
     * The id of the one document `filter` selects: the filter's own `_id`
     * when that is all it has, otherwise the first match (undefined if none).
     * The lookup and the write are separate calls, so a document changed in
     * between is still written by id; rules are checked on the write.
     */
    private async oneId(filter: import('./types').Filter<T>): Promise<ObjectId | undefined> {
        const f = (filter ?? {}) as Record<string, unknown>;
        const keys = Object.keys(f);
        if (keys.length === 1 && typeof f._id === 'string') return f._id;
        const [doc] = await this.find({ filter, limit: 1 });
        return (doc as { _id?: ObjectId } | undefined)?._id;
    }

    /**
     * Update multiple documents.
     */
    async updateMany(filter: import('./types').Filter<T>, update: UpdateOperatorsType<T>, options: WriteOptions = {}): Promise<UpdateResult> {
        const response = await this.grpc.updateMany({
            database: this.database,
            collection: this.name,
            filter: toProtoFilter(filter),
            update: toProtoUpdate(update),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        return {
            matchedCount: response.writeResult?.matchedCount ? Number(response.writeResult.matchedCount) : 0,
            modifiedCount: response.writeResult?.modifiedCount ? Number(response.writeResult.modifiedCount) : 0,
            acknowledged: true,
        };
    }

    /**
     * Delete a document by ID.
     */
    async deleteById(id: ObjectId, options: WriteOptions = {}): Promise<DeleteResult> {
        const off = this.offline;
        if (!off) return this.serverDeleteById(id, options);
        await off.enqueue({ database: this.database, collection: this.name, id, op: 'delete', key: options.idempotencyKey });
        return { deletedCount: 1, acknowledged: false };
    }

    /** @internal Delete on the server, bypassing the offline cache. */
    async serverDeleteById(id: ObjectId, options: WriteOptions = {}): Promise<DeleteResult> {
        await this.grpc.deleteDocument({
            database: this.database,
            collection: this.name,
            id: create(ObjectIdSchema, { hex: id }),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        return {
            deletedCount: 1,
            acknowledged: true,
        };
    }

    /**
     * Delete a single document.
     */
    async deleteOne(filter: import('./types').Filter<T>, options: WriteOptions = {}): Promise<DeleteResult> {
        const id = await this.oneId(filter);
        if (id === undefined) return { deletedCount: 0, acknowledged: true };
        return this.deleteById(id, options);
    }

    /**
     * Delete multiple documents.
     */
    async deleteMany(filter: import('./types').Filter<T>, options: WriteOptions = {}): Promise<DeleteResult> {
        const response = await this.grpc.deleteMany({
            database: this.database,
            collection: this.name,
            filter: toProtoFilter(filter),
            idempotencyKey: options.idempotencyKey ?? '',
        }, { headers: this.headers });

        return {
            deletedCount: response.writeResult?.deletedCount ? Number(response.writeResult.deletedCount) : 0,
            acknowledged: true,
        };
    }

    /**
     * Count documents matching the filter.
     */
    async countDocuments(filter: import('./types').Filter<T> = {} as import('./types').Filter<T>): Promise<number> {
        const response = await this.grpc.countDocuments({
            database: this.database,
            collection: this.name,
            filter: toProtoFilter(filter),
        }, { headers: this.headers });

        return Number(response.count);
    }

    /**
     * Get distinct values for a field.
     */
    async distinct<K extends keyof T>(field: K, filter: import('./types').Filter<T> = {} as import('./types').Filter<T>): Promise<T[K][]> {
        const response = await this.grpc.distinct({
            database: this.database,
            collection: this.name,
            field: String(field),
            filter: toProtoFilter(filter),
        }, { headers: this.headers });

        return response.values.map(v => fromProtoValue(v)) as T[K][];
    }

    /**
     * Run an aggregation pipeline.
     */
    async aggregate<R = T>(pipeline: object[]): Promise<R[]> {
        const results: R[] = [];

        const stages = pipeline.map(stage => {
            const protoValue = toProtoValue(stage);
            // protoValue.valueType.value is MapValue
            if (protoValue.valueType.case !== 'mapValue') {
                throw new Error('Pipeline stage must be an object');
            }
            return {
                stageType: {
                    case: 'raw',
                    value: protoValue.valueType.value
                }
            };
        });

        const request = {
            database: this.database,
            collection: this.name,
            pipeline: {
                database: this.database,
                collection: this.name,
                stages: stages as any // Type assertion needed due to complex proto types? or assume it matches
            }
        };

        for await (const response of this.grpc.aggregate(request, { headers: this.headers })) {
            if (response.document) {
                results.push(fromProtoDocument(response.document) as R);
            }
        }

        return results;
    }

    /**
     * Watch the collection for changes.
     *
     * The stream is resumable: it reconnects with backoff after network
     * failures and continues from the last resume token, so no change is
     * missed. If the server can no longer resume (the token left the oplog),
     * it yields a `{ operationType: 'resync' }` event: re-read your data,
     * then keep consuming. Pass `resumeAfter` (from an event's `resumeToken`
     * or `onResumeToken`) to continue a stream from a previous session.
     *
     * A resumed stream can repeat the last change, so apply events
     * idempotently by `documentKey`.
     */
    async *watch(options: WatchOptions = {}): AsyncGenerator<ChangeEvent<T>> {
        const open: OpenStream<ProtoChangeEvent> = (start, signal) =>
            this.grpc.watch({
                database: this.database,
                collection: this.name,
                options: {
                    resumeAfter: start.resumeAfter ?? new Uint8Array(),
                    startAfter: start.startAfter ?? new Uint8Array(),
                },
            }, { headers: this.headers, signal });

        const isInvalidate = (e: ProtoChangeEvent) => e.operationType === ChangeEventType.INVALIDATE;
        for await (const item of resumableStream(open, options, isInvalidate)) {
            if (item.kind === 'resync') {
                yield { operationType: 'resync' };
                continue;
            }
            yield toChangeEvent<T>(item.event, item.resumeToken);
        }
    }

    /**
     * Stream real-time updates for a specific document.
     *
     * First yields the current state of the document, then yields updates
     * whenever the document is modified, replaced, or deleted. Survives
     * disconnects; after a resync it re-reads the document.
     *
     * @param docId The 24-character hex ObjectId of the document.
     * @param options Optional abort signal and reconnect settings.
     */
    async *onSnapshot(docId: string, options: Pick<WatchOptions, 'signal' | 'reconnect'> = {}): AsyncGenerator<DocumentSnapshot<T>> {
        if (docId.length !== 24 || !/^[a-fA-F0-9]+$/.test(docId)) {
            throw new Error('Invalid document ID: must be 24 character hex string');
        }
        const off = this.offline;
        if (off) {
            yield* this.liveFromCache(off, options.signal, () => this.findById(docId, { source: 'server' }), async (fromCache) => {
                const { doc, hasPendingWrites } = await off.getLocal<T>(this.database, this.name, docId);
                return { id: docId, data: doc, exists: doc !== null, metadata: { fromCache, hasPendingWrites } };
            });
            return;
        }

        const read = async (): Promise<DocumentSnapshot<T>> => {
            let doc: T | null = null;
            try {
                doc = await this.findById(docId);
            } catch {
                doc = null;
            }
            return { id: docId, data: doc, exists: doc !== null };
        };

        // Open the stream before the first read so no change slips between them.
        const stream = this.watch(options);
        const first = stream.next();
        yield await read();

        let pending: Promise<IteratorResult<ChangeEvent<T>>> | null = first;
        while (pending) {
            const { value: event, done } = await pending;
            if (done) return;
            pending = stream.next();

            if (event.operationType === 'resync') {
                yield await read();
                continue;
            }
            if (event.documentKey?._id !== docId) continue;

            switch (event.operationType) {
                case 'insert':
                case 'update':
                case 'replace':
                    yield { id: docId, data: event.fullDocument ?? null, exists: event.fullDocument !== undefined };
                    break;
                case 'delete':
                    yield { id: docId, data: null, exists: false };
                    break;
            }
        }
    }

    /**
     * Stream real-time updates for a filtered query.
     *
     * First yields the initial matching documents, then yields updates
     * whenever documents enter, change in or leave the result set. Survives
     * disconnects; after a resync it re-runs the query.
     *
     * Note: watches the whole collection and filters on the client.
     */
    async *onQuerySnapshot(
        filter: import('./types').Filter<T>,
        options: Pick<WatchOptions, 'signal' | 'reconnect'> = {},
    ): AsyncGenerator<QuerySnapshot<T>> {
        const off = this.offline;
        if (off) {
            const q = localQuery({ filter });
            yield* this.liveFromCache(off, options.signal, () => this.find({ filter, source: 'server' }), async (fromCache) => {
                const { documents, hasPendingWrites } = await off.queryLocal<T>(this.database, this.name, q);
                return { documents, count: documents.length, metadata: { fromCache, hasPendingWrites } };
            });
            return;
        }
        const state = new Map<string, T>();
        const load = async () => {
            state.clear();
            for (const doc of await this.find({ filter })) {
                const id = (doc as any)._id as string;
                if (id) state.set(id, doc);
            }
        };
        const snapshot = (): QuerySnapshot<T> => ({ documents: Array.from(state.values()), count: state.size });

        const stream = this.watch(options);
        let pending: Promise<IteratorResult<ChangeEvent<T>>> | null = stream.next();
        await load();
        yield snapshot();

        while (pending) {
            const { value: event, done } = await pending;
            if (done) return;
            pending = stream.next();

            if (event.operationType === 'resync') {
                await load();
                yield snapshot();
                continue;
            }

            const docId = event.documentKey?._id;
            if (!docId) continue;
            let changed = false;

            switch (event.operationType) {
                case 'insert':
                case 'update':
                case 'replace': {
                    const doc = event.fullDocument;
                    if (doc && this.matchesFilter(doc, filter)) {
                        state.set(docId, doc);
                        changed = true;
                    } else if (state.delete(docId)) {
                        changed = true;
                    }
                    break;
                }
                case 'delete':
                    changed = state.delete(docId);
                    break;
                case 'drop':
                case 'invalidate':
                    changed = state.size > 0;
                    state.clear();
                    break;
            }

            if (changed) yield snapshot();
        }
    }

    /**
     * Drives a live snapshot from the offline cache: emits the cached view at
     * once, then after the first server read, then whenever the cache changes
     * (change events from the shared collection watch, or local writes).
     */
    private async *liveFromCache<S extends { metadata?: SnapshotMetadata }>(
        off: OfflineSync,
        signal: AbortSignal | undefined,
        readServer: () => Promise<unknown>,
        build: (fromCache: boolean) => Promise<S>,
    ): AsyncGenerator<S> {
        let dirty = false;
        let resync = false;
        let wake: (() => void) | null = null;
        const poke = () => {
            const w = wake;
            wake = null;
            w?.();
        };
        const unsubscribe = off.subscribe(this.database, this.name, (needsResync) => {
            dirty = true;
            resync ||= needsResync;
            poke();
        });
        const release = this.client.retainWatch(this.database, this.name);
        signal?.addEventListener('abort', poke, { once: true });

        let fromServer = false;
        const refresh = async () => {
            try {
                await readServer();
                fromServer = true;
            } catch (err) {
                if (!isNetworkError(err)) throw err;
                fromServer = false;
            }
        };

        try {
            let last = '';
            const emit = async (): Promise<S | null> => {
                const snap = await build(!fromServer || !off.online);
                const key = JSON.stringify(snap, (_k, v) =>
                    typeof v === 'bigint' ? v.toString() : v instanceof RegExp ? `/${v.source}/${v.flags}` : v);
                if (key === last) return null;
                last = key;
                return snap;
            };

            const cached = await emit();
            if (cached) yield cached;
            dirty = false;
            await refresh();

            while (!signal?.aborted) {
                const snap = await emit();
                if (snap) yield snap;
                if (!dirty) {
                    await new Promise<void>((resolve) => {
                        wake = resolve;
                    });
                }
                if (signal?.aborted) return;
                dirty = false;
                if (resync) {
                    resync = false;
                    await refresh();
                }
            }
        } finally {
            unsubscribe();
            release();
            signal?.removeEventListener('abort', poke);
        }
    }

    /**
     * Simple filter matching for top-level field equality.
     */
    private matchesFilter(doc: T, filter: import('./types').Filter<T>): boolean {
        if (!filter || Object.keys(filter).length === 0) return true;

        for (const [key, filterValue] of Object.entries(filter)) {
            const docValue = (doc as any)[key];
            if (docValue === undefined) return false;
            if (String(docValue) !== String(filterValue)) return false;
        }
        return true;
    }

    /**
     * Create a query builder for this collection.
     */
    query(): QueryBuilder<T> {
        return new QueryBuilder<T>(this);
    }
}

/**
 * Represents the current state of a document.
 */
/** Where a snapshot came from, when offline support is on. */
export interface SnapshotMetadata {
    /** True when the data may be stale: the server has not confirmed it yet, or is unreachable. */
    fromCache: boolean;
    /** True when the data includes local writes the server has not confirmed. */
    hasPendingWrites: boolean;
}

export interface DocumentSnapshot<T = Record<string, unknown>> {
    /** The document's unique identifier. */
    id: string;
    /** The document's data. Null if the document doesn't exist. */
    data: T | null;
    /** Whether the document exists. */
    exists: boolean;
    /** Set when offline support is on. */
    metadata?: SnapshotMetadata;
}

/**
 * Represents the current state of a query result.
 */
export interface QuerySnapshot<T = Record<string, unknown>> {
    /** Documents currently matching the query. */
    documents: T[];
    /** Number of documents in the result. */
    count: number;
    /** Set when offline support is on. */
    metadata?: SnapshotMetadata;
}
