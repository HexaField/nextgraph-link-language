/**
 * NextGraph Sidecar Gateway
 *
 * A Node.js Express server wrapping the @ng-org/nextgraph WASM SDK,
 * exposing a REST API for the NextGraph Link Language.
 *
 * ## Convergence model (why this gateway rides the native CRDT)
 *
 * NextGraph is a genuine local-first CRDT with its own content-addressed
 * commit graph (Role A — the convergence substrate). This gateway does NOT
 * invent its own revision scheme or snapshot-diff an in-memory log. Instead:
 *
 *   - Every SPARQL write (`sparql_update`) returns the native commit id(s) it
 *     created (`AppResponseV0::Commits(Vec<String>)`). We surface those.
 *   - `currentRevision` is derived from the NATIVE commit DAG via
 *     `branch_history`: the head set (DAG leaves) folded into a deterministic
 *     digest. It is a real content hash into NextGraph's graph — never
 *     `Date.now()`/random.
 *   - The materialised triple set is the FOLD of the native CRDT: a SPARQL
 *     SELECT against the converged store. The broker has already merged remote
 *     commits into that store, so reading it IS reading the merged DAG.
 *   - Removals are native SPARQL DELETE commits carrying the original triple;
 *     they converge through NextGraph's CRDT against the original add.
 *
 * The gateway keeps NO authoritative link state of its own. NextGraph is the
 * source of truth; this process is a thin, stateless HTTP shell over it.
 *
 * Usage:
 *   STORAGE_PATH=/path/to/data PORT=7779 tsx index.ts
 *
 * Environment variables:
 *   PORT          — HTTP listen port (default: 7779)
 *   STORAGE_PATH  — Directory for wallet and data (default: ./data)
 *   WALLET_PASS   — Wallet password (auto-generated if not set)
 */

import express from "express";
import * as ng from "@ng-org/nextgraph";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

import type { NativeHistory } from "./native-history.js";
import { deriveHeads, revisionFromHistory } from "./native-history.js";

const app = express();
app.use(express.json({ limit: "10mb" }));

const PORT = parseInt(process.env.PORT || "7779", 10);
const STORAGE_PATH = process.env.STORAGE_PATH || "./data";
const WALLET_PASS = process.env.WALLET_PASS || "";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let session: any = null;
let walletName: string = "";
let userId: any = null;
let repoId: string = "";
let walletLoaded: boolean = false;
let walletPath: string = "";
let walletPassword: string = WALLET_PASS;

interface Triple {
    subject: string;
    predicate: string;
    object: string;
    author?: string;
    timestamp?: string;
    signature?: string;
    key?: string;
}

// ---------------------------------------------------------------------------
// Wallet management
// ---------------------------------------------------------------------------

async function initBroker(): Promise<void> {
    try {
        await ng.test();
        console.log("[gateway] NextGraph broker initialized");
    } catch (e) {
        console.error("[gateway] Failed to initialize broker:", e);
        throw e;
    }
}

async function loadOrCreateWallet(storagePath: string, password?: string): Promise<void> {
    // Idempotent AND serialized: both C1 agents hit `/wallet/init` against this
    // shared gateway. Running through the WASM lock means the second caller
    // waits for the first to finish, then sees the wallet already loaded and
    // returns — re-opening/re-creating would restart the session out from under
    // in-flight WASM calls and drop the shared store.
    return withWasmLock(() => loadOrCreateWalletInner(storagePath, password));
}

async function loadOrCreateWalletInner(storagePath: string, password?: string): Promise<void> {
    if (walletLoaded && session) {
        return;
    }

    if (!fs.existsSync(storagePath)) {
        fs.mkdirSync(storagePath, { recursive: true });
    }

    walletPath = path.join(storagePath, "wallet.ng");
    const nameFile = walletPath + ".name";
    const secretFile = walletPath + ".secret";

    if (fs.existsSync(walletPath) && fs.existsSync(nameFile)) {
        // Load existing wallet
        console.log("[gateway] Loading existing wallet...");
        const walletData = fs.readFileSync(walletPath);
        const walletBytes = new Uint8Array(walletData);
        const savedName = fs.readFileSync(nameFile, "utf-8");
        const savedPass = fs.existsSync(secretFile)
            ? fs.readFileSync(secretFile, "utf-8")
            : password || walletPassword;

        const walletObj = await ng.wallet_read_file(walletBytes);
        const opened = await ng.wallet_open_with_password(walletObj, savedPass);
        const client = await ng.wallet_import(walletObj, opened, true);

        const sessionUserId = client.user || client.id;
        const sessionInfo = await ng.session_start(savedName, sessionUserId);

        session = sessionInfo.session_id;
        userId = sessionUserId;
        walletName = savedName;
        repoId = `did:ng:repo:${sessionInfo.private_store_id || "default"}`;
        walletLoaded = true;
        walletPassword = savedPass;

        console.log(`[gateway] Wallet loaded: ${walletName}, repo: ${repoId}`);
    } else {
        // Create new wallet
        console.log("[gateway] Creating new wallet...");

        const passBytes = new Uint8Array(32);
        crypto.getRandomValues(passBytes);
        const newPassword = password || walletPassword || Buffer.from(passBytes).toString("hex");

        const dummyPeerIdBytes = new Uint8Array(32);
        crypto.getRandomValues(dummyPeerIdBytes);

        const result = await ng.wallet_create({
            security_txt: "NextGraph AD4M Gateway",
            security_img: null,
            pin: undefined,
            pazzle_length: 0,
            password: newPassword,
            mnemonic: false,
            send_bootstrap: false,
            send_wallet: false,
            result_with_wallet_file: true,
            local_save: false,
            core_bootstrap: {
                servers: [{
                    server_type: { Domain: "localhost" },
                    can_verify: true,
                    can_forward: true,
                    peer_id: { Ed25519PubKey: dummyPeerIdBytes },
                }],
            },
            core_registration: null,
            additional_bootstrap: null,
            pdf: false,
            device_name: "AD4M-Gateway",
        });

        userId = result.user;
        walletName = result.wallet_name;

        // Save wallet files
        if (result.wallet_file) {
            fs.writeFileSync(walletPath, Buffer.from(result.wallet_file));
            fs.writeFileSync(nameFile, walletName);
            fs.writeFileSync(secretFile, newPassword, "utf-8");
        }

        const sessionInfo = await ng.session_start(walletName, userId);
        session = sessionInfo.session_id;
        repoId = `did:ng:repo:${sessionInfo.private_store_id || "default"}`;
        walletLoaded = true;
        walletPassword = newPassword;

        console.log(`[gateway] Wallet created: ${walletName}, repo: ${repoId}`);
    }
}

// ---------------------------------------------------------------------------
// WASM access serialization
// ---------------------------------------------------------------------------

// The @ng-org/nextgraph WASM session is single-threaded and NOT reentrant:
// two concurrent `sparql_query` / `sparql_update` / `branch_history` calls on
// the same session drop connections mid-response ("connection closed before
// message completed" on the client). Both C1 executors sync every 3s and write
// concurrently, so serialize every native call through a promise-chain mutex.
let _wasmLock: Promise<unknown> = Promise.resolve();
function withWasmLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = _wasmLock.then(fn, fn);
    // Keep the chain alive regardless of this call's outcome.
    _wasmLock = run.then(() => undefined, () => undefined);
    return run as Promise<T>;
}

// ---------------------------------------------------------------------------
// NURI helpers
// ---------------------------------------------------------------------------

/** The document/branch NURI we operate against (`did:ng:...`). */
function docNuri(): string {
    let target = repoId;
    if (target.startsWith("did:ng:repo:")) {
        target = target.replace("did:ng:repo:", "did:ng:");
    }
    return target;
}

function escapeValue(val: string): string {
    return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// ---------------------------------------------------------------------------
// Native commit-DAG access
// ---------------------------------------------------------------------------

/**
 * Read the NATIVE commit DAG for our document from NextGraph.
 *
 * `branch_history` returns `AppHistoryJs` (see native-history.ts). This is the
 * authoritative causal graph the CRDT converges — we ride it rather than
 * inventing our own. Returns an empty history if unavailable (pre-first-commit
 * or a backend that has not populated history yet).
 */
async function nativeHistory(): Promise<NativeHistory> {
    if (!session) return { history: [], swimlane_state: [] };
    try {
        const res: any = await withWasmLock(() => ng.branch_history(session, docNuri()));
        if (res && Array.isArray(res.history)) {
            return {
                history: res.history as NativeHistory["history"],
                swimlane_state: Array.isArray(res.swimlane_state) ? res.swimlane_state : [],
            };
        }
    } catch (e) {
        console.error("[gateway] branch_history failed:", e);
    }
    return { history: [], swimlane_state: [] };
}

/**
 * The AD4M-facing revision: a deterministic digest over the NATIVE head set.
 * Real content hash into NextGraph's commit graph, or `null` at genesis.
 */
async function currentRevision(): Promise<string | null> {
    return revisionFromHistory(await nativeHistory());
}

// ---------------------------------------------------------------------------
// SPARQL — read (fold of the native CRDT) + write (native commits)
// ---------------------------------------------------------------------------

async function queryAllTriples(filter?: {
    subject?: string;
    predicate?: string;
    object?: string;
}): Promise<Triple[]> {
    if (!session) return [];

    const target = docNuri();

    let whereClause = "?s ?p ?o .";
    if (filter?.subject && filter?.predicate) {
        whereClause = `<${filter.subject}> <${filter.predicate}> ?o . BIND(<${filter.subject}> AS ?s) . BIND(<${filter.predicate}> AS ?p) .`;
    } else if (filter?.subject) {
        whereClause = `<${filter.subject}> ?p ?o . BIND(<${filter.subject}> AS ?s) .`;
    } else if (filter?.predicate) {
        whereClause = `?s <${filter.predicate}> ?o . BIND(<${filter.predicate}> AS ?p) .`;
    }

    // FILTER(isIRI(?s)) drops the RDF-star ANNOTATION rows we write for link
    // metadata: `<< s p o >> <http://nextgraph.org/core/author> "…"`. A bare
    // `?s ?p ?o` also matches those reified statements, binding ?s to a
    // quoted-triple OBJECT (not an IRI). Folding such a row crashes the client
    // (`uri.startsWith` on a non-string), so exclude them at the source — the
    // base link triples always have IRI subjects.
    const query = `
        SELECT ?s ?p ?o ?author ?timestamp ?signature ?key WHERE {
            ${whereClause}
            FILTER(isIRI(?s)) .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/author> ?author } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/timestamp> ?timestamp } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/signature> ?signature } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/key> ?key } .
        }`;

    try {
        const result = await withWasmLock(() => ng.sparql_query(session, query, null, target));
        if (result?.results?.bindings) {
            return result.results.bindings.map((b: any) => ({
                subject: b.s?.value || "",
                predicate: b.p?.value || "",
                object: b.o?.value || "",
                author: b.author?.value,
                timestamp: b.timestamp?.value,
                signature: b.signature?.value,
                key: b.key?.value,
            }));
        }
    } catch (e) {
        console.error("[gateway] SPARQL query failed:", e);
    }

    return [];
}

/** Normalize `sparql_update`'s `Commits(Vec<String>)` result to string[]. */
function commitsFromUpdate(result: any): string[] {
    if (Array.isArray(result)) return result.filter((x) => typeof x === "string");
    if (result && Array.isArray(result.commits)) return result.commits;
    return [];
}

/**
 * Apply a SPARQL INSERT of the given triples. Returns the NATIVE commit id(s)
 * NextGraph created for this write (its own content-addressed commits).
 */
async function insertTriples(triples: Triple[]): Promise<string[]> {
    if (!session || triples.length === 0) return [];

    const target = docNuri();

    let insertData = "INSERT DATA { ";
    for (const t of triples) {
        insertData += `<${t.subject}> <${t.predicate}> <${t.object}> . `;
        if (t.author) {
            insertData += `<< <${t.subject}> <${t.predicate}> <${t.object}> >> <http://nextgraph.org/core/author> "${escapeValue(t.author)}" . `;
        }
        if (t.timestamp) {
            insertData += `<< <${t.subject}> <${t.predicate}> <${t.object}> >> <http://nextgraph.org/core/timestamp> "${escapeValue(t.timestamp)}" . `;
        }
        if (t.signature) {
            insertData += `<< <${t.subject}> <${t.predicate}> <${t.object}> >> <http://nextgraph.org/core/signature> "${escapeValue(t.signature)}" . `;
        }
        if (t.key) {
            insertData += `<< <${t.subject}> <${t.predicate}> <${t.object}> >> <http://nextgraph.org/core/key> "${escapeValue(t.key)}" . `;
        }
    }
    insertData += " }";

    const res = await withWasmLock(() => ng.sparql_update(session, insertData, target));
    return commitsFromUpdate(res);
}

/**
 * Apply a SPARQL DELETE of the given triples (matched by their original
 * subject/predicate/object — i.e. the original link content). Returns the
 * NATIVE commit id(s) for the removal. NextGraph's CRDT converges this removal
 * commit against the original add across replicas.
 */
async function deleteTriples(triples: Triple[]): Promise<string[]> {
    if (!session || triples.length === 0) return [];

    const target = docNuri();

    const values = triples
        .map(t => `(<${t.subject}> <${t.predicate}> <${t.object}>)`)
        .join(" ");

    const deleteQuery = `
        DELETE {
            ?s ?p ?o .
            << ?s ?p ?o >> ?mp ?mv .
        }
        WHERE {
            VALUES (?s ?p ?o) { ${values} }
            ?s ?p ?o .
            OPTIONAL { << ?s ?p ?o >> ?mp ?mv }
        }
    `;

    const res = await withWasmLock(() => ng.sparql_update(session, deleteQuery, target));
    return commitsFromUpdate(res);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET /status — health + session info
app.get("/status", (_req, res) => {
    res.json({
        ok: true,
        version: "0.2.0",
        sessionActive: session !== null,
        repoId: repoId || undefined,
        walletLoaded,
    });
});

// POST /wallet/init — initialize/load wallet
app.post("/wallet/init", async (req, res) => {
    try {
        const { storagePath, password } = req.body || {};
        const storage = storagePath || STORAGE_PATH;
        await loadOrCreateWallet(storage, password);
        res.json({
            sessionId: String(session),
            walletName,
            userId: JSON.stringify(userId),
            repoId,
        });
    } catch (e: any) {
        console.error("[gateway] wallet init error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// GET /session — session info
app.get("/session", (_req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }
    res.json({
        sessionId: String(session),
        walletName,
        userId: JSON.stringify(userId),
        repoId,
    });
});

// GET /revision — native head digest + raw head commit ids
app.get("/revision", async (_req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }
    try {
        const history = await nativeHistory();
        res.json({
            revision: revisionFromHistory(history),
            heads: deriveHeads(history),
        });
    } catch (e: any) {
        console.error("[gateway] GET /revision error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// GET /history — raw native commit DAG (for folding / inspection)
app.get("/history", async (_req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }
    try {
        const history = await nativeHistory();
        res.json({
            revision: revisionFromHistory(history),
            heads: deriveHeads(history),
            history: history.history,
            swimlane_state: history.swimlane_state ?? [],
        });
    } catch (e: any) {
        console.error("[gateway] GET /history error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// GET /triples — query all (or filtered) triples (fold of the native CRDT)
app.get("/triples", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }

    try {
        const filter: Record<string, string> = {};
        if (req.query.subject) filter.subject = String(req.query.subject);
        if (req.query.predicate) filter.predicate = String(req.query.predicate);
        if (req.query.object) filter.object = String(req.query.object);

        const triples = await queryAllTriples(
            Object.keys(filter).length > 0 ? filter : undefined,
        );
        res.json({ triples, revision: await currentRevision() });
    } catch (e: any) {
        console.error("[gateway] GET /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// POST /triples — add triples (native INSERT commit)
app.post("/triples", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }

    try {
        const { triples } = req.body;
        if (!Array.isArray(triples) || triples.length === 0) {
            return res.status(400).json({ error: "triples array required" });
        }

        const commits = await insertTriples(triples);
        // Revision is derived from the native DAG *after* the write lands.
        res.json({
            revision: await currentRevision(),
            commits,
            inserted: triples.length,
        });
    } catch (e: any) {
        console.error("[gateway] POST /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// DELETE /triples — remove triples (native DELETE commit, matched by content)
app.delete("/triples", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }

    try {
        const { triples } = req.body;
        if (!Array.isArray(triples) || triples.length === 0) {
            return res.status(400).json({ error: "triples array required" });
        }

        const commits = await deleteTriples(triples);
        res.json({
            revision: await currentRevision(),
            commits,
            deleted: triples.length,
        });
    } catch (e: any) {
        console.error("[gateway] DELETE /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// GET /sync?since=<revision> — converge against the native CRDT
//
// The materialised triple set is the FOLD of NextGraph's commit DAG (a SPARQL
// SELECT against the already-converged store). We return that full set plus
// the native revision. When `since` already equals the current native
// revision, nothing changed → empty payload. The caller diffs the returned
// authoritative set against its local cache (add = present remotely & absent
// locally; remove = absent remotely & present locally). This is genuine
// native-CRDT convergence: the broker merged remote commits into the store, so
// reading the store IS reading the merged DAG.
app.get("/sync", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }
    try {
        const since = req.query.since ? String(req.query.since) : undefined;
        const revision = await currentRevision();

        if (since && revision && since === revision) {
            // Local replica is already at the native head — nothing to send.
            return res.json({ revision, triples: [], unchanged: true });
        }

        const triples = await queryAllTriples();
        res.json({ revision, triples, unchanged: false });
    } catch (e: any) {
        console.error("[gateway] GET /sync error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function start(): Promise<void> {
    console.log("[gateway] Starting NextGraph Gateway...");
    console.log(`[gateway] Storage: ${STORAGE_PATH}`);
    console.log(`[gateway] Port: ${PORT}`);

    await initBroker();

    // Auto-load wallet if storage exists
    if (fs.existsSync(path.join(STORAGE_PATH, "wallet.ng"))) {
        try {
            await loadOrCreateWallet(STORAGE_PATH);
        } catch (e) {
            console.warn("[gateway] Auto-load wallet failed — will retry on /wallet/init:", e);
        }
    }

    app.listen(PORT, "0.0.0.0", () => {
        console.log(`[gateway] NextGraph Gateway listening on http://0.0.0.0:${PORT}`);
    });
}

start().catch(e => {
    console.error("[gateway] Fatal:", e);
    process.exit(1);
});
