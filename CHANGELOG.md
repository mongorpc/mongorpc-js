# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Security
- **https by default.** A bare `address` used plain http unless `secure: true` was set, so tokens and admin secrets could cross the network unencrypted. It now uses https for every host except loopback (`localhost`, `127.0.0.0/8`, `[::1]`). `secure: false` is the explicit opt-in to plain http; an explicit `http://` or `https://` URL is used as given. **Behaviour change:** a bare non-loopback `address` served over plain http now needs `secure: false`. README covers private CAs in Node.
- `isLoopbackHost` is exported.

### Changed
- `Date` values are sent as BSON dates instead of ISO strings, so they sort, compare and index as dates and match what the other SDKs write. **Needs server 2.0.1 or later**, which accepts dates; server 2.0.0 rejects them.
  - Upgrading: fields written by 2.0.0 hold ISO strings, and a `Date` in a filter (`{ createdAt: { $gte: new Date(...) } }`) does not match them. Convert them once, for example in `mongosh`: `db.todos.updateMany({ createdAt: { $type: 'string' } }, [{ $set: { createdAt: { $toDate: '$createdAt' } } }])`, or compare such fields with ISO strings until you do.
- `RegExp` values are sent as MongoDB regexes (flags `i`, `m`, `s`).

### Fixed
- **`updateOne` and `deleteOne` with a filter other than `{ _id }` changed or deleted every matching document**, like `updateMany` and `deleteMany`. They now change only the first match, and do nothing when nothing matches. A filter with `_id` and other fields is no longer reduced to the `_id` alone.
- `find()` ignored `sort` and `skip`. It now runs through `RunQuery`, which applies sort, skip and limit on every server version.
- Dates read from the server keep their milliseconds. Decimal128 and UUID values are returned as strings, regexes as `RegExp` and geo points as GeoJSON, instead of `null`.

## [2.0.0] - 2026-12-19

### Added
- **Idempotent writes.** `insertOne`, `insertMany`, `updateById`, `updateOne`, `updateMany`, `deleteById`, `deleteOne` and `deleteMany` take `{ idempotencyKey }`; a v2.0 server applies a write with a given key once. The offline outbox gives every queued write a key and sends it on each retry, so replayed `$inc`/`$push` no longer apply twice.
- **Browser and edge support**: the client now uses Connect-ES v2 with `@connectrpc/connect-web`, so it runs on `fetch` in browsers, Node 18+, Deno, Bun, Cloudflare Workers and Vercel Edge.
- New client options: `baseUrl`, `protocol` (`'connect'` or `'grpc-web'`), `useBinaryFormat`, `fetch`, `interceptors`, and `transport` to bring your own (for example gRPC over HTTP/2 from `@connectrpc/connect-node`).
- `Uint8Array` values are sent as `bytesValue`.
- **Resumable `watch()`**: reconnects with backoff after network failures and resumes from the last resume token (including server heartbeats), so no change is missed. Yields `{ operationType: 'resync' }` when the server can no longer resume, once the fresh stream is open, so a re-read after it misses nothing (with `reconnect: false` the `OutOfRange` error is thrown instead). New options `resumeAfter`, `startAfter`, `signal`, `reconnect` and `onResumeToken`; events carry `documentKey`, `clusterTime` and `resumeToken`. Needs server v2.0 for heartbeats; works with older servers without them.
- **Offline support** (`offline: { store }`): a cache of documents and query results (`memoryStore()` or `indexedDBStore(name)`), a write queue for `insertOne`, `updateById` and `deleteById` that is applied locally at once and replayed in order when online, local query evaluation for common operators, snapshot `metadata: { fromCache, hasPendingWrites }`, `source` read option, `onSyncError`, `waitForPendingWrites()`, `pendingWriteCount()` and `clearPersistence()`.
- Documents with a 24-hex-character string `_id` are sent with an ObjectId `_id`, so ids read from the server round-trip.
- `onSnapshot` and `onQuerySnapshot` survive disconnects, re-read after a resync, and accept `{ signal, reconnect }`.

### Changed
- **Requires MongoRPC server v1.1+** by default (Connect protocol). To keep using a v1.0 server from Node, pass `transport: createGrpcTransport(...)`.
- Runtime dependencies are now declared in `dependencies` instead of being bundled; the build dropped from about 1.2 MB to 74 KB.
- Binary values use `Uint8Array` instead of Node's `Buffer` (Buffers still work, since they are Uint8Arrays).
- `watch()` yields `ChangeEvent` objects (`operationType` as a string such as `'insert'`, `fullDocument`, `documentKey`) instead of `{ operationType, document }`, whose `operationType` was a number.
- `grpcClient` is now typed as Connect-ES v2 `Client<typeof MongoRPC>`; generated code moved to protobuf-es v2 (`*_pb.ts` only).

### Fixed
- `onSnapshot` and `onQuerySnapshot` never reacted to changes, because event types arrived as numbers and deletes have no `fullDocument` to take the id from.
- Unit test expected a Node `Buffer` from `fromJSON`, which now returns a `Uint8Array`.

## [1.0.0] - 2026-01-05

### Added
- **Admin SDK**: Full `AdminClient` for schema and index management using Admin Key.
- **Rules Engine Support**: Handling for permission errors and data-driven rule contexts.
- **Change Streams**: Real-time `onQuerySnapshot` support.
- **Filters**: Advanced filtering (map-based and builder-based).

### Changed
- **Client API**: Streamlined connection and instantiation interface.
- **Types**: Improved strict typing for Documents ($set, $inc, etc.).

### Fixed
- **Build Issues**: Resolved TypeScript compilation errors.
