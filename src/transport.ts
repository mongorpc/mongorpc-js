/**
 * Transport selection for MongoRPC clients.
 *
 * By default the SDK talks to the server with the Connect protocol over
 * `fetch`, which works in browsers, Node 18+, Deno, Bun and edge runtimes
 * such as Cloudflare Workers and Vercel Edge. gRPC-Web is available for
 * setups that route through an existing gRPC-Web proxy. For native gRPC over
 * HTTP/2 in Node, pass your own transport from `@connectrpc/connect-node`.
 */

import type { Interceptor, Transport } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport } from '@connectrpc/connect-web';

/** Wire protocol used by the built-in fetch transports. */
export type Protocol = 'connect' | 'grpc-web';

/** Options shared by the client and admin client for building a transport. */
export interface TransportOptions {
    /** Server address as `host:port`. Ignored when `baseUrl` is set. */
    address?: string;
    /** Full base URL, e.g. `https://api.example.com`. Takes precedence over `address`. */
    baseUrl?: string;
    /** Use https when building the URL from `address`. */
    secure?: boolean;
    /** Wire protocol for the built-in transport. Defaults to `'connect'`. */
    protocol?: Protocol;
    /**
     * Send binary protobuf instead of JSON with the Connect protocol.
     * Defaults to `true` (smaller payloads). gRPC-Web is always binary.
     */
    useBinaryFormat?: boolean;
    /** Custom fetch implementation, e.g. for testing or special runtimes. */
    fetch?: typeof globalThis.fetch;
    /** Connect interceptors applied to every call. */
    interceptors?: Interceptor[];
    /**
     * Bring your own transport (for example `createGrpcTransport` from
     * `@connectrpc/connect-node` for gRPC over HTTP/2). When set, the other
     * transport options are ignored.
     */
    transport?: Transport;
}

/**
 * Resolve the server base URL from `baseUrl` or `address`.
 */
export function resolveBaseUrl(options: Pick<TransportOptions, 'address' | 'baseUrl' | 'secure'>): string {
    if (options.baseUrl) {
        return options.baseUrl.replace(/\/+$/, '');
    }
    if (!options.address) {
        throw new Error('MongoRPC: set `address`, `baseUrl` or `transport`');
    }
    if (/^https?:\/\//.test(options.address)) {
        return options.address.replace(/\/+$/, '');
    }
    return `${options.secure ? 'https' : 'http'}://${options.address}`;
}

/**
 * Build the transport described by the options.
 */
export function createTransport(options: TransportOptions): Transport {
    if (options.transport) {
        return options.transport;
    }
    const baseUrl = resolveBaseUrl(options);
    const common = {
        baseUrl,
        fetch: options.fetch,
        interceptors: options.interceptors,
    };
    if (options.protocol === 'grpc-web') {
        return createGrpcWebTransport(common);
    }
    return createConnectTransport({
        ...common,
        useBinaryFormat: options.useBinaryFormat ?? true,
    });
}
