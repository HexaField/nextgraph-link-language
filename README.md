# NextGraph Link Language for AD4M

Decentralized link language using [NextGraph](https://nextgraph.org) as the storage and sync backend. Built with the modern ALDK (AD4M Language Development Kit) pattern.

## Architecture

```
┌──────────────────────────────┐
│  AD4M Executor (Deno)        │
│  ┌────────────────────────┐  │
│  │ NextGraph Link Language │  │
│  │ (ALDK — this repo)     │  │
│  └──────────┬─────────────┘  │
│             │ httpFetch       │
└─────────────┼────────────────┘
              │ HTTP
┌─────────────▼────────────────┐
│  NextGraph Gateway (Node.js) │
│  ┌────────────────────────┐  │
│  │ @ng-org/nextgraph WASM │  │
│  │ ├── Wallet management  │  │
│  │ ├── SPARQL engine      │  │
│  │ └── CRDT sync          │  │
│  └────────────────────────┘  │
└──────────────────────────────┘
```

The language runs inside the AD4M executor's Deno sandbox and communicates with a **sidecar gateway** (Node.js process) via HTTP. The gateway wraps the NextGraph WASM SDK, handling wallet management, SPARQL operations, and CRDT-based synchronization.

This follows the same pattern as the [Hypercore link language](https://github.com/HexaField/hypercore-link-language).

## Convergence model: riding the native CRDT

NextGraph is a genuine local-first CRDT with its own **content-addressed commit graph**. This link language **rides that native graph** rather than inventing a parallel one. It satisfies AD4M's `perspective-sync` contract (a hash-linked diff-DAG that converges) by delegating convergence to NextGraph:

- **`currentRevision()` returns a native content hash.** The revision is derived from NextGraph's own commit DAG via the `branch_history` API: the current head set (the DAG leaves — commits not referenced as a `past` by any other commit), folded into a deterministic digest. A single head is returned verbatim as its native commit id (a 44-char content hash / `ObjectId`); concurrent heads collapse to a deterministic `ng-heads:<digest>` version-vector over the sorted head hashes. It is **never** a timestamp, random string, or sequence counter.
- **Writes return native commit ids.** Every SPARQL `INSERT`/`DELETE` goes through NextGraph's `sparql_update`, which returns the native commit id(s) it created (`AppResponseV0::Commits`). Those are real commits in NextGraph's causal graph.
- **Sync folds the native CRDT.** The gateway exposes the fold of NextGraph's commit DAG — a SPARQL `SELECT` over the already-converged store (the broker merges remote commits into it). The language diffs that authoritative set against its local cache. There is no in-memory change-log snapshot-diffing.
- **Removals are first-class and content-matched.** A removal is a native SPARQL `DELETE` commit carrying the original triple's subject/predicate/object, so NextGraph's CRDT converges it against the original add across replicas. When sync detects a removal, the emitted diff carries the **original link** (recovered from the local cache by triple identity), not a placeholder.
- **The local KV store is a derived cache.** The native commit DAG is authoritative; the indexed KV store is a projection of it for fast local queries.

## Key Features

- **Local-first CRDT**: Data is stored in NextGraph's encrypted wallet with CRDT-based conflict resolution; the native commit graph is the source of truth
- **Native-revision convergence**: `currentRevision` is a content hash into NextGraph's commit DAG (head-set digest), not an opaque token
- **P2P sync**: Peer-to-peer synchronization via NextGraph brokers; sync folds the converged native store
- **RDF triples**: Links stored as SPARQL triples with reified metadata (author, timestamp, signature, key)
- **Sovereign identity**: NextGraph wallet-based identity (Ed25519)
- **Encrypted at rest**: All data encrypted in the NextGraph wallet
- **Offline capable**: Local reads and writes work without connectivity

## Quick Start

### 1. Start the Gateway

```bash
cd gateway/
npm install
PORT=7779 STORAGE_PATH=./data tsx index.ts
```

### 2. Build the Language

```bash
npm install
deno run --allow-all esbuild.ts
```

### 3. Publish to AD4M

Use `ad4m-cli` to publish `build/bundle.js` with the template parameters:
- `NEXTGRAPH_GATEWAY_URL` — URL of the sidecar gateway (e.g. `http://localhost:7779`)
- `NEXTGRAPH_REPO_ID` — NextGraph repo/store ID for this neighbourhood
- `NEIGHBOURHOOD_META` — AD4M neighbourhood metadata

## Template Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `NEXTGRAPH_GATEWAY_URL` | URL of the NextGraph sidecar gateway | `http://localhost:7779` |
| `NEXTGRAPH_REPO_ID` | NextGraph repo ID for this neighbourhood | `did:ng:repo:abc123` |
| `NEIGHBOURHOOD_META` | AD4M neighbourhood metadata | `My Neighbourhood` |

## Capabilities

| Capability | Status | Notes |
|------------|--------|-------|
| `perspective-commit` | ✅ | Writes triples via NextGraph `sparql_update`; returns the native commit revision |
| `perspective-sync` | ✅ | Folds NextGraph's native commit DAG; `currentRevision` is a native content hash (head-set digest). **Live C1 verified**: two co-located executors sharing one gateway reach 20/20 links in ~5.0 s, removals converge in ~6.1 s |
| `perspective-query` | ✅ | Local indexed cache (by source, target, predicate), derived from the native store |
| `peers` | ✅ | Basic peer tracking |
| `telepresence` | ❌ | No ephemeral messaging API in NextGraph yet |

## Development

### Run Tests

```bash
npm test
# or
node --experimental-vm-modules --import tsx --test tests/*.test.ts
```

### Build

```bash
npm run build
# or
deno run --allow-all esbuild.ts
```

### Project Structure

```
nextgraph-link-language/
├── index.ts              # defineLanguage() entry point
├── esbuild.ts            # Deno esbuild bundler
├── package.json
├── tsconfig.json
├── src/
│   ├── types.ts          # Shared AD4M types
│   ├── store.ts          # Local link cache with indexes (derived projection)
│   ├── adapters.ts       # Transport/Storage/Runtime/Signing interfaces + singletons
│   ├── adapters-deno.ts  # Deno adapter impls (wrap ad4m:host httpFetch/storage)
│   ├── nextgraph-api.ts  # Pure HTTP client for the gateway
│   ├── sync.ts           # Native-CRDT fold (rides branch_history revision)
│   └── translate.ts      # LinkExpression ↔ NextGraph triple translation
├── tests/
│   ├── store.test.ts         # Local cache tests
│   ├── translate.test.ts     # Translation tests
│   ├── sync.test.ts          # Sync fold tests (mock transport)
│   ├── convergence.test.ts   # DAG-authoritative + removal + order-independent
│   └── native-history.test.ts # Native head-derivation + revision digest
└── gateway/
    ├── index.ts          # NextGraph sidecar gateway (Express + WASM)
    ├── native-history.ts # Pure native commit-DAG head/revision derivation
    ├── package.json
    └── README.md
```

## How Data Flows

### Commit (local → native commit graph)

1. `commit(diff)` called by AD4M executor.
2. Links stored in the local KV cache (indexed by source/target/predicate, plus a triple-identity index for removal lookup).
3. Links translated to NextGraph triples (`linkToTriple`), with author/timestamp/signature reified.
4. Additions sent via `POST /triples`, removals via `DELETE /triples`.
5. Gateway runs NextGraph `sparql_update` (INSERT/DELETE), creating **native commits**; it returns the native commit id(s) and the head-set revision.
6. The local revision is bound to that **native revision**. NextGraph's CRDT propagates the commits to peers via the broker.

### Sync (native commit graph → local)

1. `sync()` called periodically by AD4M executor.
2. Gateway `GET /sync?since=<revision>` compares the caller's revision against the current native head digest (from `branch_history`). If equal → `unchanged`, empty payload.
3. Otherwise the gateway returns the **fold of the native CRDT** — a SPARQL `SELECT` of the converged store (the broker has already merged remote commits) — plus the native revision.
4. The language diffs that authoritative set against its local cache: additions = present remotely & absent locally; removals = present locally & absent remotely (the removal diff carries the **original link**, recovered from the cache by triple identity).
5. The diff is applied to the local cache and the revision bound to the native head digest.
6. `emitPerspectiveDiff()` notifies local subscribers.

### Current revision

`currentRevision()` reads `GET /revision`, which derives the head set from NextGraph's native commit DAG (`branch_history`) and returns a deterministic digest of it — a content hash into NextGraph's own graph. It reflects native convergence (remote commits merged by the broker) even between explicit syncs.

## License

MIT
