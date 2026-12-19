import { describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { memoryStore } from '../src/offline/store';
import { OfflineSync, tokenSubject, type ServerWriter, type SyncError } from '../src/offline/sync';

type Call = [string, ...unknown[]];

function fakeWriter() {
    const calls: Call[] = [];
    let fail: (() => unknown) | null = null;
    const run = async (call: Call) => {
        calls.push(call);
        if (fail) throw fail();
    };
    const writer: ServerWriter = {
        insert: (db, c, doc, key) => run(['insert', doc._id, doc, key]),
        update: (db, c, id, update, key) => run(['update', id, update, key]),
        delete: (db, c, id, key) => run(['delete', id, key]),
    };
    return { writer, calls, setFail: (f: (() => unknown) | null) => (fail = f) };
}

const offline = () => new ConnectError('fetch failed', Code.Unavailable);
const flushAll = async (s: OfflineSync) => {
    await s.flush();
    await s.flush();
};

describe('OfflineSync', () => {
    it('sends the same idempotency key on every retry of a write', async () => {
        const w = fakeWriter();
        w.setFail(offline);
        const sync = new OfflineSync({ store: memoryStore() }, w.writer, 'alice');
        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'update', update: { $inc: { n: 1 } } });
        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'delete', key: 'mine' });
        await flushAll(sync);
        w.setFail(null);
        await sync.waitForPendingWrites();

        const updates = w.calls.filter((c) => c[0] === 'update');
        expect(updates.length).toBeGreaterThan(1);
        const key = updates[0][3];
        expect(typeof key).toBe('string');
        expect((key as string).length).toBeGreaterThan(0);
        expect(updates.every((c) => c[3] === key)).toBe(true);
        expect(w.calls.find((c) => c[0] === 'delete')?.[2]).toBe('mine');
        sync.close();
    });

    it('derives a stable key for writes queued before keys existed', async () => {
        const store = memoryStore();
        const w = fakeWriter();
        // An outbox entry from an older SDK version, without a key.
        await store.write([['alice|o|00000000000000000042', { seq: 42, database: 'd', collection: 'c', id: 'a', op: 'delete' }]]);
        const sync = new OfflineSync({ store }, w.writer, 'alice');
        await sync.waitForPendingWrites();
        const call = w.calls.find((c) => c[0] === 'delete');
        expect(call?.[2]).toBe('outbox-42-a');
        sync.close();
    });

    it('shows queued writes at once and sends them in order when back online', async () => {
        const store = memoryStore();
        const w = fakeWriter();
        w.setFail(offline);
        const sync = new OfflineSync({ store }, w.writer, 'alice');

        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'insert', doc: { _id: 'a', n: 1 } });
        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'update', update: { $inc: { n: 1 } } });
        await flushAll(sync);

        expect(sync.online).toBe(false);
        expect(await sync.getLocal('d', 'c', 'a')).toEqual({ doc: { _id: 'a', n: 2 }, hasPendingWrites: true });
        expect(await sync.pendingCount()).toBe(2);

        w.setFail(null);
        w.calls.length = 0;
        await sync.waitForPendingWrites();

        expect(w.calls.map((c) => c[0])).toEqual(['insert', 'update']);
        expect(await sync.pendingCount()).toBe(0);
        expect(await sync.getLocal('d', 'c', 'a')).toEqual({ doc: { _id: 'a', n: 2 }, hasPendingWrites: false });
        sync.close();
    });

    it('rolls back and reports a write the server rejects', async () => {
        const w = fakeWriter();
        const errors: SyncError[] = [];
        const sync = new OfflineSync({ store: memoryStore(), onSyncError: (e) => errors.push(e) }, w.writer, 'alice');
        await sync.recordDoc('d', 'c', 'a', { _id: 'a', n: 1 });

        w.setFail(() => new ConnectError('denied', Code.PermissionDenied));
        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'update', update: { $set: { n: 99 } } });
        await sync.waitForPendingWrites();

        expect(errors).toHaveLength(1);
        expect(errors[0].write?.op).toBe('update');
        expect((await sync.getLocal('d', 'c', 'a')).doc).toEqual({ _id: 'a', n: 1 });
        sync.close();
    });

    it('treats a duplicate-key insert as already applied', async () => {
        const w = fakeWriter();
        const onSyncError = vi.fn();
        const sync = new OfflineSync({ store: memoryStore(), onSyncError }, w.writer, 'alice');
        w.setFail(() => new ConnectError('E11000 duplicate key error', Code.Internal));
        await sync.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'insert', doc: { n: 1 } });
        await sync.waitForPendingWrites();
        expect(onSyncError).not.toHaveBeenCalled();
        expect((await sync.getLocal('d', 'c', 'a')).doc).toEqual({ _id: 'a', n: 1 });
        sync.close();
    });

    it('answers queries from the cache with pending writes applied', async () => {
        const w = fakeWriter();
        w.setFail(offline);
        const sync = new OfflineSync({ store: memoryStore() }, w.writer, 'alice');
        const q = { filter: { done: false }, sort: { n: 1 as const } };
        await sync.recordQuery('d', 'c', q, [
            { _id: 'a', n: 2, done: false },
            { _id: 'b', n: 1, done: false },
            { _id: 'c', n: 3, done: false },
        ]);
        await sync.enqueue({ database: 'd', collection: 'c', id: 'b', op: 'update', update: { $set: { done: true } } });
        await sync.enqueue({ database: 'd', collection: 'c', id: 'c', op: 'delete' });
        await sync.enqueue({ database: 'd', collection: 'c', id: 'z', op: 'insert', doc: { n: 0, done: false } });

        const res = await sync.queryLocal<{ _id: string }>('d', 'c', q);
        expect(res.documents.map((d) => d._id)).toEqual(['z', 'a']);
        expect(res.hasPendingWrites).toBe(true);
        sync.close();
    });

    it('drops cached documents a fresh unlimited server result no longer contains', async () => {
        const sync = new OfflineSync({ store: memoryStore() }, fakeWriter().writer, 'alice');
        const q = { filter: { list: 1 } };
        await sync.recordQuery('d', 'c', q, [{ _id: 'a', list: 1 }, { _id: 'b', list: 1 }]);
        await sync.recordQuery('d', 'c', q, [{ _id: 'a', list: 1 }]);
        const res = await sync.queryLocal<{ _id: string }>('d', 'c', q);
        expect(res.documents.map((d) => d._id)).toEqual(['a']);
        sync.close();
    });

    it('serves unsupported filters from their last server result', async () => {
        const sync = new OfflineSync({ store: memoryStore() }, fakeWriter().writer, 'alice');
        const q = { filter: { name: { $regex: '^a' } } };
        await sync.recordQuery('d', 'c', q, [{ _id: 'a', name: 'ann' }]);
        await sync.recordDoc('d', 'c', 'b', { _id: 'b', name: 'bob' });
        const res = await sync.queryLocal<{ _id: string }>('d', 'c', q);
        expect(res.documents.map((d) => d._id)).toEqual(['a']);
        sync.close();
    });

    it('applies change events and notifies listeners', async () => {
        const sync = new OfflineSync({ store: memoryStore() }, fakeWriter().writer, 'alice');
        const seen: boolean[] = [];
        const off = sync.subscribe('d', 'c', (resync) => seen.push(resync));
        await sync.applyChange('d', 'c', { operationType: 'insert', documentKey: { _id: 'a' }, fullDocument: { _id: 'a', n: 1 } });
        expect((await sync.getLocal('d', 'c', 'a')).doc).toEqual({ _id: 'a', n: 1 });
        await sync.applyChange('d', 'c', { operationType: 'delete', documentKey: { _id: 'a' } });
        expect((await sync.getLocal('d', 'c', 'a')).doc).toBeNull();
        sync.resync('d', 'c');
        off();
        expect(seen).toEqual([false, false, true]);
        sync.close();
    });

    it('keeps users apart and resumes the outbox after a restart', async () => {
        const store = memoryStore();
        const w = fakeWriter();
        w.setFail(offline);
        const alice = new OfflineSync({ store }, w.writer, 'alice');
        await alice.enqueue({ database: 'd', collection: 'c', id: 'a', op: 'insert', doc: { n: 1 } });
        alice.close();

        const bob = new OfflineSync({ store }, w.writer, 'bob');
        expect((await bob.getLocal('d', 'c', 'a')).doc).toBeNull();
        expect(await bob.pendingCount()).toBe(0);
        bob.close();

        w.setFail(null);
        const alice2 = new OfflineSync({ store }, w.writer, 'alice');
        await alice2.waitForPendingWrites();
        expect(w.calls.filter((c) => c[0] === 'insert').length).toBeGreaterThanOrEqual(1);
        expect(await alice2.pendingCount()).toBe(0);
        await alice2.clear();
        expect(await store.scan('alice')).toEqual([]);
        alice2.close();
    });

    it('reads the subject from a JWT', () => {
        const payload = btoa(JSON.stringify({ sub: 'u-1' })).replace(/=+$/, '');
        expect(tokenSubject(`h.${payload}.s`)).toBe('u-1');
        expect(tokenSubject(undefined)).toBe('anonymous');
        expect(tokenSubject('garbage')).toBe('anonymous');
    });
});
