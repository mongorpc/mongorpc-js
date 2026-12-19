import { describe, expect, it } from 'vitest';
import {
    cloneDocument,
    fromJSON,
    isObjectId,
    limit,
    mergeDocuments,
    objectId,
    orderBy,
    toJSON,
    where,
} from '../src/index';
import { constraintsToFilter } from '../src/constraints';

describe('objectId', () => {
    it('generates 24-char hex ids', () => {
        const id = objectId();
        expect(isObjectId(id)).toBe(true);
    });

    it('rejects non-ObjectId values', () => {
        expect(isObjectId('xyz')).toBe(false);
        expect(isObjectId(123)).toBe(false);
    });
});

describe('JSON conversion', () => {
    it('round-trips dates and binary', () => {
        const doc = {
            when: new Date('2026-01-05T00:00:00.000Z'),
            blob: Buffer.from('hello'),
            nested: { list: [1, 'two', null] },
        };
        const json = toJSON(doc);
        expect(json.when).toEqual({ $date: '2026-01-05T00:00:00.000Z' });
        expect(json.blob).toEqual({ $binary: Buffer.from('hello').toString('base64') });

        const back = fromJSON<typeof doc>(json);
        expect(back.when).toBeInstanceOf(Date);
        expect((back.when as Date).toISOString()).toBe('2026-01-05T00:00:00.000Z');
        expect(back.blob).toBeInstanceOf(Uint8Array);
        expect(new TextDecoder().decode(back.blob as Uint8Array)).toBe('hello');
        expect(back.nested).toEqual({ list: [1, 'two', null] });
    });

    it('clones deeply and merges shallowly', () => {
        const a = { x: 1, inner: { y: 2 } };
        const c = cloneDocument(a);
        expect(c).toEqual(a);
        expect(c.inner).not.toBe(a.inner);
        expect(mergeDocuments<{ x: number; z: number }>({ x: 1 }, { z: 2 })).toEqual({ x: 1, z: 2 });
    });
});

describe('query constraints', () => {
    it('maps Firebase-style constraints to a Mongo filter', () => {
        const result = constraintsToFilter([
            where('age', '>=', 21),
            where('status', '==', 'active'),
            where('role', 'in', ['admin', 'owner']),
            orderBy('age', 'desc'),
            limit(10),
        ]);
        expect(result).toEqual({
            filter: {
                age: { $gte: 21 },
                status: 'active',
                role: { $in: ['admin', 'owner'] },
            },
            sort: { age: -1 },
            limit: 10,
        });
    });
});
