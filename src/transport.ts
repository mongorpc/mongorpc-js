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
    /**
     * Scheme for a bare `address`. `true` uses https, `false` uses plain
     * http (credentials travel unencrypted). Left unset, https is used for
     * every host except loopback (`localhost`, `127.0.0.1`, `[::1]`).
     */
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
    const secure = options.secure ?? !isLoopbackHost(hostOf(options.address));
    return `${secure ? 'https' : 'http'}://${options.address}`;
}

/** The host part of `host`, `host:port` or `[ipv6]:port`. */
function hostOf(address: string): string {
    const withoutPath = address.split('/')[0];
    if (withoutPath.startsWith('[')) {
        const end = withoutPath.indexOf(']');
        return end > 0 ? withoutPath.slice(1, end) : withoutPath;
    }
    const colons = withoutPath.split(':').length - 1;
    if (colons === 1) {
        return withoutPath.slice(0, withoutPath.indexOf(':'));
    }
    return withoutPath; // bare host, or a bare IPv6 address
}

/**
 * Whether `host` names this machine: `localhost`, `*.localhost`,
 * `127.0.0.0/8` or `::1`.
 */
export function isLoopbackHost(host: string): boolean {
    let h = host.toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
    if (h.endsWith('.')) h = h.slice(0, -1);
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
    const parts = h.split('.');
    return (
        parts.length === 4 &&
        parts[0] === '127' &&
        parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
    );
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
