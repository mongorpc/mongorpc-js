import { describe, expect, it } from 'vitest';
import { createRouterTransport } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { MongoRPC } from '../src/gen/mongorpc/v1/mongorpc_pb';
import { DocumentSchema } from '../src/gen/mongorpc/v1/document_pb';
import { MongoRPCClient } from '../src';

function setup(matches: string[]) {
    const calls: string[] = [];
    const transport = createRouterTransport(({ service }) => {
        service(MongoRPC, {
            async *runQuery(req) {
                const limit = Number(req.query?.limit ?? 0);
                calls.push(`query limit=${limit}`);
                for (const hex of matches.slice(0, limit || matches.length)) {
                    yield {
                        document: create(DocumentSchema, {
                            id: { hex },
                            fields: { _id: { valueType: { case: 'objectIdValue', value: { hex } } } },
                        }),
                    };
                }
            },
            updateDocument(req) {
                calls.push(`update ${req.id?.hex}`);
                return { writeResult: { matchedCount: 1n, modifiedCount: 1n } };
            },
            deleteDocument(req) {
                calls.push(`delete ${req.id?.hex}`);
                return { writeResult: { deletedCount: 1n } };
            },
            updateMany() {
                calls.push('updateMany');
                return { writeResult: { matchedCount: 2n, modifiedCount: 2n } };
            },
            deleteMany() {
                calls.push('deleteMany');
                return { writeResult: { deletedCount: 2n } };
            },
        } as any);
    });
    const coll = new MongoRPCClient({ transport }).db('d').collection('c');
    return { coll, calls };
}

const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';

describe('updateOne and deleteOne', () => {
    it('change only the first match of a non-id filter', async () => {
        const { coll, calls } = setup([A, B]);
        expect((await coll.deleteOne({ status: 'old' })).deletedCount).toBe(1);
        expect((await coll.updateOne({ status: 'old' }, { $set: { status: 'new' } })).modifiedCount).toBe(1);
        expect(calls).toEqual(['query limit=1', `delete ${A}`, 'query limit=1', `update ${A}`]);
    });

    it('do nothing when nothing matches', async () => {
        const { coll, calls } = setup([]);
        expect((await coll.deleteOne({ status: 'none' })).deletedCount).toBe(0);
        expect((await coll.updateOne({ status: 'none' }, { $set: { x: 1 } })).matchedCount).toBe(0);
        expect(calls).toEqual(['query limit=1', 'query limit=1']);
    });

    it('go straight to the id when the filter is only _id', async () => {
        const { coll, calls } = setup([]);
        await coll.deleteOne({ _id: B });
        expect(calls).toEqual([`delete ${B}`]);
    });

    it('honour the other fields of a filter with _id', async () => {
        const { coll, calls } = setup([]);
        await coll.deleteOne({ _id: B, owner: 'someone-else' });
        expect(calls).toEqual(['query limit=1']);
    });
});

describe('find', () => {
    it('sends sort, skip and limit', async () => {
        let seen: any;
        const transport = createRouterTransport(({ service }) => {
            service(MongoRPC, {
                async *runQuery(req) {
                    seen = req.query;
                },
            } as any);
        });
        const coll = new MongoRPCClient({ transport }).db('d').collection('c');
        await coll.find({ filter: { a: 1 }, sort: { createdAt: -1, title: 1 }, skip: 5, limit: 10 });
        expect(seen.sort.map((s: any) => [s.field, s.direction])).toEqual([['createdAt', 2], ['title', 1]]);
        expect(seen.skip).toBe(5n);
        expect(seen.limit).toBe(10n);
    });
});
