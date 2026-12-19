# @mongorpc/client

TypeScript/JavaScript client for MongoRPC - a gRPC proxy for MongoDB.

## Installation

```bash
pnpm add @mongorpc/client
# or npm install @mongorpc/client
```

## Quick Start

```typescript
import { MongoRPCClient, where, orderBy, query, addDoc, getDocs } from '@mongorpc/client';

const client = new MongoRPCClient({ address: 'localhost:50051' });
const db = client.db('mydb');
```

## Runs everywhere

The client uses the [Connect protocol](https://connectrpc.com/docs/protocol) over `fetch`, so the same package works in browsers, Node 18+, Deno, Bun, and edge runtimes such as Cloudflare Workers and Vercel Edge. It needs a MongoRPC server v1.1 or later, which serves gRPC, gRPC-Web and Connect on one port.

```typescript
// Browser or edge: point at the public URL
const client = new MongoRPCClient({ baseUrl: 'https://api.example.com', token: jwt });

// gRPC-Web (for example behind an existing Envoy gRPC-Web filter)
const viaGrpcWeb = new MongoRPCClient({ baseUrl: 'https://api.example.com', protocol: 'grpc-web' });

// JSON on the wire, handy for debugging in devtools
const debug = new MongoRPCClient({ address: 'localhost:50051', useBinaryFormat: false });
```

For native gRPC over HTTP/2 in Node (or to talk to a v1.0 server), bring your own transport:

```typescript
import { createGrpcTransport } from '@connectrpc/connect-node';

const client = new MongoRPCClient({
  transport: createGrpcTransport({ baseUrl: 'http://localhost:50051' }),
});
```

Calling from a browser on another origin needs the server started with `--cors-origins https://your.app`. Keep `MongoRPCAdminClient` on the server side: admin credentials bypass security rules.

| Option | Default | Description |
|--------|---------|-------------|
| `address` | | `host:port` of the server |
| `baseUrl` | | Full URL, overrides `address` |
| `secure` | https unless loopback | Scheme for a bare `address`: `true` for https, `false` for plain http |
| `protocol` | `'connect'` | `'connect'` or `'grpc-web'` |
| `useBinaryFormat` | `true` | Binary protobuf instead of JSON (Connect only) |
| `fetch` | `globalThis.fetch` | Custom fetch implementation |
| `interceptors` | | Connect interceptors for every call |
| `transport` | | Your own Connect transport; other transport options are ignored |
| `apiKey` / `token` | | Sent as `x-api-key` / `Authorization: Bearer` |

### Connecting securely

A bare `address` uses https for every host except loopback (`localhost`, `127.0.0.1`, `[::1]`), so API keys and tokens are never sent in plaintext over the network. A local dev server needs no setup. Pass `secure: false` (or an `http://` `baseUrl`) to talk plain http to another host, for example a dev server on your LAN; credentials then travel unencrypted.

The runtime's `fetch` does the TLS, with the platform's trust store. For a server with a private or self-signed CA in Node, either start Node with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, or use the Node transport with the CA:

```typescript
import { readFileSync } from 'node:fs';
import { createGrpcTransport } from '@connectrpc/connect-node';

const client = new MongoRPCClient({
  transport: createGrpcTransport({
    baseUrl: 'https://mongorpc.internal:50051',
    nodeOptions: { ca: readFileSync('/etc/mongorpc/ca.pem') },
  }),
  token: jwt,
});
```

Browsers only trust CAs installed in the operating system or browser.

## Two API Styles

### Class-based (ORM-like)

```typescript
const users = db.collection<User>('users');

// CRUD
await users.insertOne({ name: 'Alice', age: 30 });
const user = await users.findById('user-id');
await users.updateById('user-id', { $set: { verified: true } });
await users.deleteById('user-id');

// Fluent queries
const results = await users.query()
  .where('active', true)
  .gte('age', 21)
  .sortDesc('createdAt')
  .limit(10)
  .toArray();
```

### Functional (Firebase-like)

```typescript
import { collection, addDoc, getDoc, getDocs, query, where, orderBy, limit } from '@mongorpc/client';

const users = collection<User>(db, 'users');

// Create
await addDoc(users, { name: 'Alice', age: 30 });

// Query with constraints
const q = query(users, 
  where('active', '==', true),
  where('age', '>=', 21),
  orderBy('createdAt', 'desc'),
  limit(10)
);
const results = await getDocs(q);
```

## FieldValue Helpers

```typescript
import { FieldValue } from '@mongorpc/client';

await users.updateById('user-id', {
  $set: {
    views: FieldValue.increment(1),
    tags: FieldValue.arrayUnion('new-tag'),
    updatedAt: FieldValue.serverTimestamp(),
  }
});
```

## API Reference

### Query Constraints

| Function | Description |
|----------|-------------|
| `where(field, op, value)` | Filter (==, !=, <, <=, >, >=, in, not-in) |
| `orderBy(field, dir)` | Sort (asc/desc) |
| `limit(n)` | Limit results |

### FieldValue

| Method | Description |
|--------|-------------|
| `FieldValue.increment(n)` | Increment number |
| `FieldValue.arrayUnion(...items)` | Add to array |
| `FieldValue.arrayRemove(...items)` | Remove from array |
| `FieldValue.serverTimestamp()` | Server timestamp |
| `FieldValue.delete()` | Delete field |

### Collection Methods

| Method | Description |
|--------|-------------|
| `find(options)` | Find documents |
| `findOne(filter)` | Find single document |
| `findById(id)` | Find by ID |
| `insertOne(doc)` | Insert document |
| `insertMany(docs)` | Insert multiple |
| `updateOne/Many(filter, update)` | Update |
| `deleteOne/Many(filter)` | Delete |
| `countDocuments(filter)` | Count |
| `aggregate(pipeline)` | Aggregation |
| `watch(options?)` | Resumable change stream |
| `onSnapshot(id)` / `onQuerySnapshot(filter)` | Live document / query results |
| `query()` | Fluent query builder |

## Real-time updates

`watch()` reconnects on its own after network failures and resumes where it
left off, so no change is missed. Keep the last resume token to continue
after a restart:

```typescript
const ac = new AbortController();
for await (const change of users.watch({
  resumeAfter: savedToken,               // optional: continue a previous session
  onResumeToken: (t) => (savedToken = t), // persist this somewhere durable
  signal: ac.signal,
})) {
  if (change.operationType === 'resync') {
    // The server could not resume (offline longer than the oplog window).
    await reloadEverything();
    continue;
  }
  console.log(change.operationType, change.documentKey?._id, change.fullDocument);
}
```

A resumed stream can repeat the last change, so apply changes idempotently
by `documentKey._id`.

## Offline support

Turn on the offline cache and the app keeps working without a connection:
reads fall back to cached data, and writes by id are applied locally at once
and sent, in order, when the connection returns.

```typescript
import { MongoRPCClient, indexedDBStore } from '@mongorpc/client';

const client = new MongoRPCClient({
  baseUrl: 'https://api.example.com',
  token,
  offline: {
    store: indexedDBStore('my-app'), // memoryStore() in Node or tests
    onSyncError: ({ write, error }) => console.warn('write rejected', write, error),
  },
});

const todos = client.db('app').collection<Todo>('todos');

// Emits the cached result at once, then the server result, then every change.
for await (const snap of todos.onQuerySnapshot({ done: false })) {
  render(snap.documents, snap.metadata); // { fromCache, hasPendingWrites }
}

// Works offline: the new todo shows up in the snapshot immediately.
const { insertedId } = await todos.insertOne({ title: 'Buy milk', done: false });
await todos.updateById(insertedId, { $set: { done: true } });

await client.waitForPendingWrites(); // resolves once the server has them
await client.clearPersistence();     // on sign-out
```

How it behaves:

- `find`, `findOne` and `findById` take `{ source: 'default' | 'server' | 'cache' }`. `default` asks the server and uses the cache when the server cannot be reached.
- Queries using `$eq $ne $gt $gte $lt $lte $in $nin $exists $and $or $nor` and dotted paths are answered from the cache. Other filters return their last server result.
- `insertOne`, `updateById`, `deleteById` (and `updateOne`/`deleteOne` by `_id`) are queued and return at once with `acknowledged: false`. Inserts get a client-generated ObjectId, so a replay never creates a duplicate. Other writes (`updateMany`, `deleteMany`, `insertMany`, ...) go straight to the server.
- Conflicts resolve as server wins, with your pending writes re-applied on top. A write the server rejects is dropped, its local effect undone, and reported to `onSyncError`.
- Every queued write carries an idempotency key, so with a v2.0 server a replay after a dropped connection is applied once, `$inc` and `$push` included. Older servers ignore the key; there `$inc`, `$push` and similar can apply twice if the connection drops after the server committed but before it replied.
- Online writes can pass a key too: `await todos.updateById(id, { $inc: { n: 1 } }, { idempotencyKey: crypto.randomUUID() })`. Send the same key when you retry that write.
- Use one client per store: two browser tabs sharing an `indexedDBStore` can both send the same queued write.
- The cache is kept per user (the token's `sub`), and live snapshots share one resumable change stream per collection, which picks up where it left off after a reconnect.
- Only what the server returns is cached, so server read rules decide what the cache can hold. Use server v2.0, which applies read rules to each document `find` returns.

## TypeScript

```typescript
// Use a type alias (not an interface) so it fits the document constraint.
type User = {
  _id?: string;
  name: string;
  email: string;
  age: number;
  createdAt?: Date; // stored as a BSON date (server 2.0.1+)
};

// Type-safe operations
const users = db.collection<User>('users');
await users.insertOne({ name: 'Bob', email: 'bob@test.com', age: 25 });
```

## License

Apache-2.0
