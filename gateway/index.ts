/**
 * NextGraph Sidecar Gateway
 *
 * A Node.js Express server wrapping the @ng-org/nextgraph WASM SDK,
 * exposing a REST API for the NextGraph Link Language.
 *
 * The gateway manages:
 * - Wallet creation/loading/recovery
 * - Session lifecycle
 * - SPARQL triple operations (INSERT, DELETE, SELECT)
 * - Change tracking for incremental sync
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

// Change tracking for incremental sync
interface ChangeEntry {
    revision: string;
    timestamp: number;
    additions: Triple[];
    removals: Triple[];
}

interface Triple {
    subject: string;
    predicate: string;
    object: string;
    author?: string;
    timestamp?: string;
    signature?: string;
    key?: string;
}

const changeLog: ChangeEntry[] = [];
let currentRevision: string = "0";

function nextRevision(): string {
    currentRevision = `rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return currentRevision;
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
// SPARQL helpers
// ---------------------------------------------------------------------------

function tripleToNuri(triple: Triple): string {
    let target = repoId;
    if (target.startsWith("did:ng:repo:")) {
        target = target.replace("did:ng:repo:", "did:ng:");
    }
    return target;
}

function escapeValue(val: string): string {
    return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function queryAllTriples(filter?: {
    subject?: string;
    predicate?: string;
    object?: string;
}): Promise<Triple[]> {
    if (!session) return [];

    let target = repoId;
    if (target.startsWith("did:ng:repo:")) {
        target = target.replace("did:ng:repo:", "did:ng:");
    }

    let whereClause = "?s ?p ?o .";
    if (filter?.subject) {
        whereClause = `<${filter.subject}> ?p ?o . BIND(<${filter.subject}> AS ?s) .`;
    }
    if (filter?.predicate) {
        whereClause = `?s <${filter.predicate}> ?o . BIND(<${filter.predicate}> AS ?p) .`;
    }
    if (filter?.subject && filter?.predicate) {
        whereClause = `<${filter.subject}> <${filter.predicate}> ?o . BIND(<${filter.subject}> AS ?s) . BIND(<${filter.predicate}> AS ?p) .`;
    }

    const query = `
        SELECT ?s ?p ?o ?author ?timestamp ?signature ?key WHERE {
            ${whereClause}
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/author> ?author } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/timestamp> ?timestamp } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/signature> ?signature } .
            OPTIONAL { << ?s ?p ?o >> <http://nextgraph.org/core/key> ?key } .
        }`;

    try {
        const result = await ng.sparql_query(session, query, null, target);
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

async function insertTriples(triples: Triple[]): Promise<void> {
    if (!session || triples.length === 0) return;

    let target = repoId;
    if (target.startsWith("did:ng:repo:")) {
        target = target.replace("did:ng:repo:", "did:ng:");
    }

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

    await ng.sparql_update(session, insertData, target);
}

async function deleteTriples(triples: Triple[]): Promise<void> {
    if (!session || triples.length === 0) return;

    let target = repoId;
    if (target.startsWith("did:ng:repo:")) {
        target = target.replace("did:ng:repo:", "did:ng:");
    }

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

    await ng.sparql_update(session, deleteQuery, target);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET /status — health + session info
app.get("/status", (_req, res) => {
    res.json({
        ok: true,
        version: "0.1.0",
        sessionActive: session !== null,
        repoId: repoId || undefined,
        walletLoaded,
    });
});

// POST /wallet/init — initialize/load wallet
app.post("/wallet/init", async (req, res) => {
    try {
        const { storagePath, password, name } = req.body || {};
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

// GET /triples — query all (or filtered) triples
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
        res.json({ triples });
    } catch (e: any) {
        console.error("[gateway] GET /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// POST /triples — add triples
app.post("/triples", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }

    try {
        const { triples } = req.body;
        if (!Array.isArray(triples) || triples.length === 0) {
            return res.status(400).json({ error: "triples array required" });
        }

        await insertTriples(triples);
        const rev = nextRevision();

        // Log the change
        changeLog.push({
            revision: rev,
            timestamp: Date.now(),
            additions: triples,
            removals: [],
        });

        res.json({ revision: rev, inserted: triples.length });
    } catch (e: any) {
        console.error("[gateway] POST /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// DELETE /triples — remove triples
app.delete("/triples", async (req, res) => {
    if (!session) {
        return res.status(503).json({ error: "No active session" });
    }

    try {
        const { triples } = req.body;
        if (!Array.isArray(triples) || triples.length === 0) {
            return res.status(400).json({ error: "triples array required" });
        }

        await deleteTriples(triples);
        const rev = nextRevision();

        // Log the change
        changeLog.push({
            revision: rev,
            timestamp: Date.now(),
            additions: [],
            removals: triples,
        });

        res.json({ revision: rev, deleted: triples.length });
    } catch (e: any) {
        console.error("[gateway] DELETE /triples error:", e);
        res.status(500).json({ error: e.message || String(e) });
    }
});

// GET /sync?since=<revision> — incremental sync
app.get("/sync", (req, res) => {
    const since = req.query.since ? String(req.query.since) : undefined;

    if (!since) {
        // No since token — return all changes
        const allAdditions: Triple[] = [];
        const allRemovals: Triple[] = [];
        for (const entry of changeLog) {
            allAdditions.push(...entry.additions);
            allRemovals.push(...entry.removals);
        }
        return res.json({
            revision: currentRevision,
            additions: allAdditions,
            removals: allRemovals,
        });
    }

    // Find changes since the given revision
    const sinceIndex = changeLog.findIndex(e => e.revision === since);
    if (sinceIndex === -1) {
        // Unknown revision — return everything
        const allAdditions: Triple[] = [];
        const allRemovals: Triple[] = [];
        for (const entry of changeLog) {
            allAdditions.push(...entry.additions);
            allRemovals.push(...entry.removals);
        }
        return res.json({
            revision: currentRevision,
            additions: allAdditions,
            removals: allRemovals,
        });
    }

    // Aggregate changes after the since revision
    const additions: Triple[] = [];
    const removals: Triple[] = [];
    for (let i = sinceIndex + 1; i < changeLog.length; i++) {
        additions.push(...changeLog[i].additions);
        removals.push(...changeLog[i].removals);
    }

    res.json({
        revision: currentRevision,
        additions,
        removals,
    });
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
