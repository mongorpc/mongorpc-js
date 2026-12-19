# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **Browser and edge support**: the client now uses Connect-ES v2 with `@connectrpc/connect-web`, so it runs on `fetch` in browsers, Node 18+, Deno, Bun, Cloudflare Workers and Vercel Edge.
- New client options: `baseUrl`, `protocol` (`'connect'` or `'grpc-web'`), `useBinaryFormat`, `fetch`, `interceptors`, and `transport` to bring your own (for example gRPC over HTTP/2 from `@connectrpc/connect-node`).
- `Uint8Array` values are sent as `bytesValue`.

### Changed
- **Requires MongoRPC server v1.1+** by default (Connect protocol). To keep using a v1.0 server from Node, pass `transport: createGrpcTransport(...)`.
- Runtime dependencies are now declared in `dependencies` instead of being bundled; the build dropped from about 1.2 MB to 74 KB.
- Binary values use `Uint8Array` instead of Node's `Buffer` (Buffers still work, since they are Uint8Arrays).
- `grpcClient` is now typed as Connect-ES v2 `Client<typeof MongoRPC>`; generated code moved to protobuf-es v2 (`*_pb.ts` only).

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
