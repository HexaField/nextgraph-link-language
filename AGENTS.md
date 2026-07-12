# AGENTS.md — nextgraph-link-language

AD4M link language that binds Perspective convergence to **NextGraph's native CRDT
commit graph**. NextGraph already provides a content-addressed, causal,
verifiable commit DAG, so this language rides it directly rather than emulating
one. A small **Node/TS sidecar gateway** (`gateway/`) bridges the language sandbox
to the NextGraph client SDK.

## Architecture (the load-bearing idea)

- **Role A — convergence substrate (source of truth).** NextGraph's own CRDT
  commit graph. PerspectiveDiffs become commits; NextGraph's CRDT merge resolves
  concurrency (native authority — no OR-Set needed on top).
- **Role B — native projection (derived).** None beyond the raw NextGraph
  document; the local link cache is a derived read model of the commit graph.

Invariants — do not break these:

- `currentRevision()` is the **native NextGraph commit CID** (a content hash of
  the head). For a single-head document it is the head CID verbatim. **Never** a
  broker sequence number, a wallet nonce, or a timestamp.
- Merge is NextGraph's **native CRDT authority** — do not re-implement a
  parallel OR-Set that could diverge from the substrate's own resolution.
- Sync follows the commit graph exposed by the SDK; the local cache is rebuilt
  from commits, never treated as the source of truth.

## Layout

Language (`src/`):

- `src/nextgraph-api.ts` — NextGraph client SDK calls (via the gateway).
- `src/sync.ts` — commit-graph head tracking → re-fold → diff.
- `src/translate.ts` — link ↔ NextGraph triple/commit translation.
- `src/store.ts` — derived link cache + query indexes.
- `src/{types}.ts` — shared types.
- `src/adapters.ts` / `src/adapters-deno.ts` — injected Transport / Storage /
  Runtime / Signing; `ad4m:host` confined to `adapters-deno.ts` + `index.ts`.

Gateway (`gateway/`) — Node/TS, flat layout:

- `index.ts` — HTTP server bridging to the NextGraph SDK (`npm start` = `tsx index.ts`).
- `native-history.ts` — exposes the native commit history to the language.

## Build / test / typecheck

```bash
NODE_ENV=development pnpm install     # NODE_ENV=production skips devDeps — installs look broken
deno run --allow-all esbuild.ts       # bundle → build/ (needs @coasys/ad4m-ldk at ../ad4m/ad4m-ldk/js or AD4M_LDK_ENTRY)
npx tsc --noEmit                      # typecheck — the ONLY type gate; tsx/esbuild transpile without checking
node --experimental-vm-modules --import tsx --test tests/*.test.ts   # language suite

cd gateway && npm start              # run the gateway: tsx index.ts
```

ESM imports use explicit `.js` extensions even for `.ts` sources. `npm test`
summary lines are `ℹ tests N` / `ℹ pass N` / `ℹ fail N`.

## What's unit-tested vs what needs a live backend

Hermetic: the revision-binds-to-commit-CID mapping, translation, and fold against
in-memory fixtures. **Not** in CI: a live NextGraph broker + wallet
(ReadCap/WriteCap) and real CRDT propagation across agents through the gateway.

## Gotchas

- `deno.lock` is a build artifact and is **git-ignored** in this repo — a deno
  build leaves it dangling; do not commit it.
- Telepresence is unavailable: the NextGraph client SDK exposes no ephemeral
  messaging channel. Do not fabricate a presence path.
