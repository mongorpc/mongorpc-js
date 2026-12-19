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
| `secure` | `false` | Use https when building the URL from `address` |
| `protocol` | `'connect'` | `'connect'` or `'grpc-web'` |
| `useBinaryFormat` | `true` | Binary protobuf instead of JSON (Connect only) |
| `fetch` | `globalThis.fetch` | Custom fetch implementation |
| `interceptors` | | Connect interceptors for every call |
| `transport` | | Your own Connect transport; other transport options are ignored |
| `apiKey` / `token` | | Sent as `x-api-key` / `Authorization: Bearer` |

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

## TypeScript

```typescript
interface User {
  _id?: string;
  name: string;
  email: string;
  age: number;
}

// Type-safe operations
const users = db.collection<User>('users');
await users.insertOne({ name: 'Bob', email: 'bob@test.com', age: 25 });
```

## License

Apache-2.0
