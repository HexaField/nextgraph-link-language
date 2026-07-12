# NextGraph Sidecar Gateway

REST API gateway wrapping the `@ng-org/nextgraph` WASM SDK for use by the NextGraph Link Language.

## Why a sidecar?

The NextGraph SDK is a WASM module that requires a Node.js (or browser) runtime. The AD4M executor runs languages in a Deno sandbox with `ad4m:host` for I/O. Rather than trying to bundle WASM into the Deno executor (fragile), we follow the **sidecar gateway pattern** (same as Hypercore language) — a standalone Node.js process exposing NextGraph operations via HTTP.

## Quick Start

```bash
cd gateway/
npm install
PORT=7779 STORAGE_PATH=./data tsx index.ts
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `7779` | HTTP listen port |
| `STORAGE_PATH` | `./data` | Directory for wallet + data files |
| `WALLET_PASS` | (auto-generated) | Wallet encryption password |

## API

The gateway is a thin, **stateless** shell over NextGraph. It keeps no authoritative link state of its own: revisions come from NextGraph's native commit DAG (`branch_history`), writes return the native commit ids from `sparql_update`, and reads are a fold (SPARQL SELECT) of the converged store.

### `GET /status`
Health check + session info.

```json
{
  "ok": true,
  "version": "0.2.0",
  "sessionActive": true,
  "repoId": "did:ng:repo:...",
  "walletLoaded": true
}
```

### `POST /wallet/init`
Initialize or load wallet. Auto-creates if no wallet exists.

```json
// Request (all fields optional)
{ "storagePath": "/path/to/data", "password": "secret", "name": "My Wallet" }

// Response
{ "sessionId": "...", "walletName": "...", "userId": "...", "repoId": "..." }
```

### `GET /session`
Current session info.

### `GET /revision`
The native head digest (a content hash into NextGraph's commit DAG) + the raw head commit ids. Derived from `branch_history`.

```json
{ "revision": "<44-char native commit id | ng-heads:...>", "heads": ["<commitId>", ...] }
```

`revision` is `null` before the first commit. A single head is returned verbatim; multiple concurrent heads collapse to `ng-heads:<digest>` over the sorted head hashes.

### `GET /history`
The raw native commit DAG (for folding / inspection).

```json
{
  "revision": "...",
  "heads": ["..."],
  "history": [["<commitId>", { "past": ["<parentId>", ...], "author": "...", "timestamp": 0 }], ...],
  "swimlane_state": ["<tipCommitId>", null]
}
```

### `GET /triples`
Query the folded triple set (SPARQL SELECT of the converged native store). Optional query parameters: `subject`, `predicate`, `object`.

```json
{ "triples": [{ "subject": "...", "predicate": "...", "object": "...", "author": "...", "timestamp": "..." }], "revision": "..." }
```

### `POST /triples`
Add triples via NextGraph `sparql_update` (INSERT), creating native commits.

```json
// Request
{ "triples": [{ "subject": "s", "predicate": "p", "object": "o", "author": "did:...", "timestamp": "..." }] }

// Response — `commits` are the NATIVE commit id(s); `revision` is the head digest after the write
{ "revision": "<native commit id>", "commits": ["<native commit id>"], "inserted": 1 }
```

### `DELETE /triples`
Remove triples via NextGraph `sparql_update` (DELETE), matched by their original subject/predicate/object so the removal commit converges against the original add.

```json
// Request
{ "triples": [{ "subject": "s", "predicate": "p", "object": "o" }] }

// Response
{ "revision": "<native commit id>", "commits": ["<native commit id>"], "deleted": 1 }
```

### `GET /sync?since=<revision>`
Converge against the native CRDT. Returns the fold of NextGraph's commit DAG (the full authoritative triple set) + the native revision. When `since` already equals the current native revision, returns `unchanged: true` with an empty set. The caller diffs the returned set against its local cache.

```json
{ "revision": "<native commit id>", "triples": [...], "unchanged": false }
```

## Architecture

```
AD4M Executor (Deno)
  └── NextGraph Link Language (ALDK)
        └── httpFetch → HTTP → NextGraph Gateway (Node.js, stateless)
                                  └── @ng-org/nextgraph WASM
                                        ├── Wallet management
                                        ├── SPARQL INSERT/DELETE → native commits
                                        ├── branch_history → native head/revision
                                        └── CRDT sync (NextGraph broker)
```
