import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { indexedDBStore, memoryStore, type CacheStore } from '../src/offline/store';

const stores: Array<[string, () => CacheStore]> = [
    ['memoryStore', () => memoryStore()],
    ['indexedDBStore', () => indexedDBStore(`test-${Math.random()}`)],
];

describe.each(stores)('%s', (_name, make) => {
    it('gets, scans in key order, writes atomically and clears by prefix', async () => {
        const s = make();
        await s.write([
            ['u|d|b', { n: 2, when: new Date(0), bytes: new Uint8Array([1]) }],
            ['u|d|a', { n: 1 }],
            ['v|d|a', { n: 3 }],
        ]);
        expect(await s.get('u|d|a')).toEqual({ n: 1 });
        const b = await s.get<{ when: Date; bytes: Uint8Array }>('u|d|b');
        expect(b?.when).toBeInstanceOf(Date);
        expect(b?.bytes).toBeInstanceOf(Uint8Array);
        expect((await s.scan('u|')).map(([k]) => k)).toEqual(['u|d|a', 'u|d|b']);

        await s.write([['u|d|a', undefined], ['u|d|c', 1]]);
        expect((await s.scan('u|')).map(([k]) => k)).toEqual(['u|d|b', 'u|d|c']);

        await s.clear('u|');
        expect(await s.scan('u|')).toEqual([]);
        expect(await s.get('v|d|a')).toEqual({ n: 3 });
        await s.clear();
        expect(await s.scan('')).toEqual([]);
    });

    it('returns copies, not live references', async () => {
        const s = make();
        const v = { n: 1 };
        await s.write([['k', v]]);
        v.n = 2;
        const got = await s.get<{ n: number }>('k');
        expect(got?.n).toBe(1);
    });
});
