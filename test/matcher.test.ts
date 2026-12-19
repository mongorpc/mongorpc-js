import { describe, expect, it } from 'vitest';
import { applyUpdate, canMatchLocally, matches, sortDocs } from '../src/offline/matcher';

const doc = { _id: 'a', n: 5, tags: ['x', 'y'], user: { name: 'ann', age: 30 }, items: [{ sku: 'p1', qty: 2 }], when: new Date('2026-01-01') };

describe('matches', () => {
    it.each([
        [{ n: 5 }, true],
        [{ n: 6 }, false],
        [{ 'user.name': 'ann' }, true],
        [{ tags: 'x' }, true],
        [{ tags: ['x', 'y'] }, true],
        [{ 'items.sku': 'p1' }, true],
        [{ n: { $gt: 4, $lte: 5 } }, true],
        [{ n: { $lt: 5 } }, false],
        [{ n: { $in: [1, 5] } }, true],
        [{ n: { $nin: [1, 5] } }, false],
        [{ missing: { $exists: false } }, true],
        [{ n: { $exists: true } }, true],
        [{ missing: null }, true],
        [{ n: { $ne: 5 } }, false],
        [{ missing: { $ne: 1 } }, true],
        [{ $or: [{ n: 1 }, { 'user.age': { $gte: 30 } }] }, true],
        [{ $and: [{ n: 5 }, { tags: 'z' }] }, false],
        [{ $nor: [{ n: 1 }] }, true],
        [{ when: { $gte: new Date('2025-12-31') } }, true],
        [{}, true],
    ])('%j -> %s', (filter, want) => {
        expect(matches(doc, filter)).toBe(want);
    });

    it('rejects operators it cannot evaluate', () => {
        expect(canMatchLocally({ n: { $regex: 'a' } })).toBe(false);
        expect(canMatchLocally({ name: /^a/ })).toBe(false);
        expect(canMatchLocally({ name: { $in: [/^a/, 'b'] } })).toBe(false);
        expect(canMatchLocally({ $text: { $search: 'a' } })).toBe(false);
        expect(canMatchLocally({ $or: [{ n: { $gt: 1 } }] })).toBe(true);
        expect(() => matches(doc, { n: { $regex: 'a' } })).toThrow();
    });
});

describe('sortDocs', () => {
    it('sorts by several keys, missing values first', () => {
        const docs = [{ a: 2, b: 1 }, { a: 1, b: 2 }, { a: 2, b: 0 }, { b: 9 }];
        expect(sortDocs(docs, { a: 1, b: -1 })).toEqual([{ b: 9 }, { a: 1, b: 2 }, { a: 2, b: 1 }, { a: 2, b: 0 }]);
    });
});

describe('applyUpdate', () => {
    it('applies operators without touching the input', () => {
        const out = applyUpdate(doc, {
            $set: { 'user.name': 'bo', newField: 1 },
            $unset: { when: '' },
            $inc: { n: 2 },
            $push: { tags: { $each: ['z'] } },
            $addToSet: { 'user.roles': 'admin' },
            $pull: { items: { sku: 'p1' } },
        });
        expect(out).toMatchObject({ n: 7, newField: 1, tags: ['x', 'y', 'z'], user: { name: 'bo', age: 30, roles: ['admin'] }, items: [] });
        expect(out).not.toHaveProperty('when');
        expect(doc.n).toBe(5);
    });

    it('treats a document without operators as a replacement that keeps _id', () => {
        expect(applyUpdate(doc, { title: 't' })).toEqual({ _id: 'a', title: 't' });
    });
});
