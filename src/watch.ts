/**
 * Resumable change streams.
 *
 * Implements the client side of the server's resume protocol (see the
 * server's docs/watch.md): keep the latest resume token from every response,
 * reconnect with backoff after transient failures, and report `resync` when
 * the server says the resume point is gone (`OutOfRange`).
 */

import { Code, ConnectError } from '@connectrpc/connect';

/** Error codes that a reconnect cannot fix. */
const FATAL_CODES = new Set<Code>([
    Code.Unauthenticated,
    Code.PermissionDenied,
    Code.InvalidArgument,
    Code.Unimplemented,
    Code.NotFound,
    Code.FailedPrecondition,
]);

export interface ReconnectOptions {
    /** First delay before reconnecting, in milliseconds. Default 500. */
    initialDelayMs?: number;
    /** Longest delay between reconnects, in milliseconds. Default 30000. */
    maxDelayMs?: number;
    /** Give up after this many consecutive failed attempts. Default: never. */
    maxAttempts?: number;
}

export interface WatchOptions {
    /** Resume after this token (from a previous event or `onResumeToken`). */
    resumeAfter?: Uint8Array;
    /** Like `resumeAfter`, but also works after an `invalidate` event. */
    startAfter?: Uint8Array;
    /** Stop watching when this signal aborts. */
    signal?: AbortSignal;
    /** Reconnect automatically after transient failures. Default true. */
    reconnect?: boolean | ReconnectOptions;
    /**
     * Called with every resume token the server sends, including heartbeats
     * that carry no event. For a token that came with an event, it is called
     * after the consumer has handled that event. Persist the latest one to
     * resume across restarts.
     */
    onResumeToken?: (token: Uint8Array) => void;
}

/** Minimal shape of a WatchResponse used by the resume loop. */
export interface WatchResponseLike<E> {
    resumeToken: Uint8Array;
    event?: E;
}

/** Opens one server stream starting at the given point. */
export type OpenStream<E> = (
    start: { resumeAfter?: Uint8Array; startAfter?: Uint8Array },
    signal: AbortSignal,
) => AsyncIterable<WatchResponseLike<E>>;

/** What the resume loop yields: a server event, or a resync marker. */
export type ResumableItem<E> =
    | { kind: 'event'; event: E; resumeToken?: Uint8Array }
    | { kind: 'resync' };

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        }
        signal.addEventListener('abort', done, { once: true });
    });
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
    if (signal.aborted) return true;
    return err instanceof ConnectError && err.code === Code.Canceled;
}

/**
 * Runs a change stream that survives disconnects. `isTerminal` tells the loop
 * which events end the stream for good (an `invalidate` without `startAfter`).
 */
export async function* resumableStream<E>(
    open: OpenStream<E>,
    options: WatchOptions,
    isTerminal: (event: E) => boolean = () => false,
): AsyncGenerator<ResumableItem<E>> {
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) controller.abort();

    const reconnect = options.reconnect ?? true;
    const backoff: ReconnectOptions = typeof reconnect === 'object' ? reconnect : {};
    const initialDelay = backoff.initialDelayMs ?? 500;
    const maxDelay = backoff.maxDelayMs ?? 30_000;

    let resumeAfter = options.resumeAfter;
    let startAfter = options.startAfter;
    let attempts = 0;
    // Set after OutOfRange. The resync marker waits until the fresh stream has
    // answered, so a re-read that follows it cannot miss changes made while
    // the new stream was opening.
    let pendingResync = false;

    try {
        while (!signal.aborted) {
            let error: unknown;
            try {
                for await (const resp of open({ resumeAfter, startAfter }, signal)) {
                    attempts = 0;
                    if (pendingResync) {
                        pendingResync = false;
                        yield { kind: 'resync' };
                    }
                    const token = resp.resumeToken && resp.resumeToken.length > 0 ? resp.resumeToken : undefined;
                    if (token) {
                        resumeAfter = token;
                        startAfter = undefined;
                    }
                    if (resp.event !== undefined) {
                        yield { kind: 'event', event: resp.event, resumeToken: resumeAfter };
                        // Report the token only once the consumer has handled the event,
                        // so a persisted token never skips an unprocessed change.
                        if (token) options.onResumeToken?.(token);
                        if (isTerminal(resp.event)) return;
                    } else if (token) {
                        options.onResumeToken?.(token);
                    }
                }
                // The server closed the stream cleanly; reconnect from the token.
            } catch (err) {
                if (isAbort(err, signal)) return;
                error = err;
            }

            if (error instanceof ConnectError && error.code === Code.OutOfRange) {
                if (!reconnect) throw error;
                // The resume point left the oplog: start fresh, and tell the
                // caller once the new stream is open.
                resumeAfter = undefined;
                startAfter = undefined;
                attempts = 0;
                pendingResync = true;
                continue;
            }
            if (error instanceof ConnectError && FATAL_CODES.has(error.code)) throw error;
            if (error !== undefined && !reconnect) throw error;
            if (error === undefined && !reconnect) return;

            attempts++;
            if (backoff.maxAttempts !== undefined && attempts > backoff.maxAttempts) {
                throw error ?? new Error('change stream closed');
            }
            const base = Math.min(maxDelay, initialDelay * 2 ** (attempts - 1));
            await sleep(base / 2 + Math.random() * (base / 2), signal);
        }
    } finally {
        options.signal?.removeEventListener('abort', abort);
        controller.abort();
    }
}
