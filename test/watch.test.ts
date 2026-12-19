import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { resumableStream, type OpenStream, type WatchResponseLike } from '../src/watch';

const tok = (n: number) => new Uint8Array([n]);

/** Scripts a sequence of server streams: each is a list of responses, then an optional error. */
function scripted(streams: Array<{ resps: WatchResponseLike<string>[]; error?: unknown }>) {
    const starts: Array<{ resumeAfter?: Uint8Array; startAfter?: Uint8Array }> = [];
    const hang = (signal: AbortSignal) =>
        new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(new ConnectError('aborted', Code.Canceled))));
    const open: OpenStream<string> = (start, signal) => {
        starts.push(start);
        const s = streams.shift();
        return (async function* () {
            if (!s) {
                // Never returns: keeps the loop waiting until aborted.
                await hang(signal);
                return;
            }
            for (const r of s.resps) yield r;
            if (s.error) throw s.error;
            await hang(signal);
        })();
    };
    return { open, starts };
}

async function take<T>(gen: AsyncGenerator<T>, n: number): Promise<T[]> {
    const out: T[] = [];
    for await (const item of gen) {
        out.push(item);
        if (out.length === n) break;
    }
    return out;
}

const fast = { reconnect: { initialDelayMs: 1, maxDelayMs: 2 } };

describe('resumableStream', () => {
    it('resumes from the last token, including heartbeat tokens', async () => {
        const { open, starts } = scripted([
            { resps: [{ resumeToken: tok(1) }, { resumeToken: tok(2), event: 'a' }, { resumeToken: tok(3) }], error: new ConnectError('down', Code.Unavailable) },
            { resps: [{ resumeToken: tok(4), event: 'b' }] },
        ]);
        const seen: number[] = [];
        const items = await take(resumableStream(open, { ...fast, onResumeToken: (t) => seen.push(t[0]) }), 2);
        expect(items.map((i) => (i.kind === 'event' ? i.event : i.kind))).toEqual(['a', 'b']);
        expect(starts[0].resumeAfter).toBeUndefined();
        expect(starts[1].resumeAfter).toEqual(tok(3));
        // Token 4 belongs to event b; the consumer stopped while handling it, so it is not reported.
        expect(seen).toEqual([1, 2, 3]);
    });

    it('yields resync and starts fresh on OutOfRange', async () => {
        const { open, starts } = scripted([
            { resps: [{ resumeToken: tok(1), event: 'a' }], error: new ConnectError('gone', Code.OutOfRange) },
            { resps: [{ resumeToken: tok(9), event: 'b' }] },
        ]);
        const items = await take(resumableStream(open, fast), 3);
        expect(items.map((i) => (i.kind === 'event' ? i.event : i.kind))).toEqual(['a', 'resync', 'b']);
        expect(starts[1].resumeAfter).toBeUndefined();
    });

    it('reports resync only after the fresh stream answers', async () => {
        const { open, starts } = scripted([
            { resps: [], error: new ConnectError('gone', Code.OutOfRange) },
            { resps: [{ resumeToken: tok(5) }, { resumeToken: tok(6), event: 'b' }] },
        ]);
        const gen = resumableStream(open, fast);
        const first = await gen.next();
        expect(first.value).toEqual({ kind: 'resync' });
        // The second stream was already opened when resync was reported.
        expect(starts.length).toBe(2);
        await gen.return(undefined);
    });

    it('throws OutOfRange when reconnect is false', async () => {
        const { open } = scripted([{ resps: [], error: new ConnectError('gone', Code.OutOfRange) }]);
        await expect(take(resumableStream(open, { reconnect: false }), 1)).rejects.toMatchObject({ code: Code.OutOfRange });
    });

    it('throws errors a reconnect cannot fix', async () => {
        const { open } = scripted([{ resps: [], error: new ConnectError('no', Code.PermissionDenied) }]);
        await expect(take(resumableStream(open, fast), 1)).rejects.toMatchObject({ code: Code.PermissionDenied });
    });

    it('throws instead of reconnecting when reconnect is false', async () => {
        const { open } = scripted([{ resps: [], error: new ConnectError('down', Code.Unavailable) }]);
        await expect(take(resumableStream(open, { reconnect: false }), 1)).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('gives up after maxAttempts', async () => {
        const err = () => ({ resps: [], error: new ConnectError('down', Code.Unavailable) });
        const { open, starts } = scripted([err(), err(), err()]);
        await expect(take(resumableStream(open, { reconnect: { initialDelayMs: 1, maxAttempts: 2 } }), 1)).rejects.toMatchObject({ code: Code.Unavailable });
        expect(starts.length).toBe(3);
    });

    it('ends after a terminal event', async () => {
        const { open } = scripted([{ resps: [{ resumeToken: tok(1), event: 'invalidate' }, { resumeToken: tok(2), event: 'never' }] }]);
        const items: string[] = [];
        for await (const i of resumableStream(open, fast, (e) => e === 'invalidate')) {
            if (i.kind === 'event') items.push(i.event);
        }
        expect(items).toEqual(['invalidate']);
    });

    it('stops when the signal aborts', async () => {
        const { open } = scripted([{ resps: [{ resumeToken: tok(1), event: 'a' }] }]);
        const ac = new AbortController();
        const items: string[] = [];
        const done = (async () => {
            for await (const i of resumableStream(open, { signal: ac.signal })) {
                if (i.kind === 'event') items.push(i.event);
            }
        })();
        await new Promise((r) => setTimeout(r, 10));
        ac.abort();
        await done;
        expect(items).toEqual(['a']);
    });
});
