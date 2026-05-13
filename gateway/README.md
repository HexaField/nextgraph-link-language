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

### `GET /status`
Health check + session info.

```json
{
  "ok": true,
  "version": "0.1.0",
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

### `GET /triples`
Query all triples. Optional query parameters: `subject`, `predicate`, `object`.

```json
{ "triples": [{ "subject": "...", "predicate": "...", "object": "...", "author": "...", "timestamp": "..." }] }
```

### `POST /triples`
Add triples (SPARQL INSERT).

```json
// Request
{ "triples": [{ "subject": "s", "predicate": "p", "object": "o", "author": "did:...", "timestamp": "..." }] }

// Response
{ "revision": "rev-...", "inserted": 1 }
```

### `DELETE /triples`
Remove triples (SPARQL DELETE).

```json
// Request
{ "triples": [{ "subject": "s", "predicate": "p", "object": "o" }] }

// Response
{ "revision": "rev-...", "deleted": 1 }
```

### `GET /sync?since=<revision>`
Get changes since a revision. If `since` is omitted or unknown, returns all changes.

```json
{ "revision": "rev-...", "additions": [...], "removals": [...] }
```

## Architecture

```
AD4M Executor (Deno)
  └── NextGraph Link Language (ALDK)
        └── httpFetch → HTTP → NextGraph Gateway (Node.js)
                                  └── @ng-org/nextgraph WASM
                                        ├── Wallet management
                                        ├── SPARQL operations
                                        └── CRDT sync (NextGraph broker)
```
