import { describe, expect, it } from 'vitest';
import { MongoRPCClient, fromJSON, toJSON } from '../src/index';
import { isLoopbackHost, resolveBaseUrl } from '../src/transport';

type Captured = { url: string; headers: Headers; body: string };

function fakeFetch(captured: Captured[], respond: () => Response): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        captured.push({ url: req.url, headers: req.headers, body: await req.text() });
        return respond();
    }) as typeof fetch;
}

describe('resolveBaseUrl', () => {
    it('builds URLs from address and secure', () => {
        expect(resolveBaseUrl({ address: 'localhost:50051' })).toBe('http://localhost:50051');
        expect(resolveBaseUrl({ address: 'api.example.com', secure: true })).toBe('https://api.example.com');
    });

    it('uses https for non-loopback hosts by default', () => {
        expect(resolveBaseUrl({ address: 'api.example.com' })).toBe('https://api.example.com');
        expect(resolveBaseUrl({ address: 'api.example.com:8443' })).toBe('https://api.example.com:8443');
        expect(resolveBaseUrl({ address: '10.0.0.5:50051' })).toBe('https://10.0.0.5:50051');
        expect(resolveBaseUrl({ address: 'localhost.example.com:1' })).toBe('https://localhost.example.com:1');
    });

    it('uses http for loopback hosts by default', () => {
        expect(resolveBaseUrl({ address: '127.0.0.1:50051' })).toBe('http://127.0.0.1:50051');
        expect(resolveBaseUrl({ address: '[::1]:50051' })).toBe('http://[::1]:50051');
        expect(resolveBaseUrl({ address: 'app.localhost:3000' })).toBe('http://app.localhost:3000');
        expect(resolveBaseUrl({ address: '127.1:50051' })).toBe('http://127.1:50051');
        expect(resolveBaseUrl({ address: '[0:0::1]:50051' })).toBe('http://[0:0::1]:50051');
    });

    it('classifies the real hostname, not query or userinfo text', () => {
        expect(resolveBaseUrl({ address: 'api.example.com?x=.localhost' })).toMatch(/^https:/);
        expect(resolveBaseUrl({ address: 'api.example.com/x.localhost' })).toMatch(/^https:/);
        expect(resolveBaseUrl({ address: 'localhost@api.example.com:1' })).toMatch(/^https:/);
    });

    it('keeps explicit schemes in any case', () => {
        expect(resolveBaseUrl({ address: 'HTTP://host:1' })).toBe('HTTP://host:1');
        expect(resolveBaseUrl({ address: 'Https://host:1/' })).toBe('Https://host:1');
    });

    it('lets secure override the default', () => {
        expect(resolveBaseUrl({ address: '192.168.1.20:50051', secure: false })).toBe('http://192.168.1.20:50051');
        expect(resolveBaseUrl({ address: 'localhost:50051', secure: true })).toBe('https://localhost:50051');
    });

    it('prefers baseUrl and trims trailing slashes', () => {
        expect(resolveBaseUrl({ address: 'ignored:1', baseUrl: 'https://edge.example/rpc/' })).toBe('https://edge.example/rpc');
        expect(resolveBaseUrl({ address: 'https://full.example/' })).toBe('https://full.example');
    });

    it('requires an address, baseUrl or transport', () => {
        expect(() => resolveBaseUrl({})).toThrow(/address/);
    });
});

describe('isLoopbackHost', () => {
    it('recognises loopback hosts', () => {
        for (const h of ['localhost', 'LOCALHOST', 'a.localhost', 'localhost.', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
            expect(isLoopbackHost(h), h).toBe(true);
        }
    });

    it('rejects other hosts', () => {
        for (const h of ['example.com', 'localhost.example.com', '10.0.0.1', '0.0.0.0', '::', '127.0.0.1.nip.io', '127.0.0.256']) {
            expect(isLoopbackHost(h), h).toBe(false);
        }
    });
});

describe('Connect transport over fetch', () => {
    it('calls the Connect JSON endpoint with auth headers', async () => {
        const captured: Captured[] = [];
        const client = new MongoRPCClient({
            baseUrl: 'https://api.example',
            apiKey: 'k1',
            useBinaryFormat: false,
            fetch: fakeFetch(captured, () =>
                new Response(JSON.stringify({ collections: [{ name: 'users' }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
            ),
        });

        const names = await client.db('app').listCollections();

        expect(names).toEqual(['users']);
        expect(captured).toHaveLength(1);
        expect(captured[0].url).toBe('https://api.example/mongorpc.v1.MongoRPC/ListCollections');
        expect(captured[0].headers.get('content-type')).toBe('application/json');
        expect(captured[0].headers.get('x-api-key')).toBe('k1');
        expect(JSON.parse(captured[0].body)).toEqual({ database: 'app' });
    });

    it('maps Connect errors to ConnectError codes', async () => {
        const client = new MongoRPCClient({
            address: 'localhost:50051',
            useBinaryFormat: false,
            fetch: fakeFetch([], () =>
                new Response(JSON.stringify({ code: 'unauthenticated', message: 'missing api key' }), {
                    status: 401,
                    headers: { 'content-type': 'application/json' },
                }),
            ),
        });

        await expect(client.db('app').listCollections()).rejects.toThrow(/missing api key/);
    });

    it('uses gRPC-Web framing when asked', async () => {
        const captured: Captured[] = [];
        const client = new MongoRPCClient({
            address: 'localhost:50051',
            protocol: 'grpc-web',
            fetch: fakeFetch(captured, () =>
                new Response(null, {
                    status: 200,
                    headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '0' },
                }),
            ),
        });

        await client.db('app').listCollections().catch(() => undefined);

        expect(captured[0].headers.get('content-type')).toBe('application/grpc-web+proto');
        expect(captured[0].url).toBe('http://localhost:50051/mongorpc.v1.MongoRPC/ListCollections');
    });
});

describe('binary values without Buffer', () => {
    it('round-trips Uint8Array through $binary', () => {
        const bytes = new Uint8Array([0, 1, 2, 250, 255]);
        const json = toJSON({ data: bytes });
        expect(json).toEqual({ data: { $binary: 'AAEC+v8=' } });
        const back = fromJSON<{ data: Uint8Array }>(json);
        expect(Array.from(back.data)).toEqual(Array.from(bytes));
    });
});
