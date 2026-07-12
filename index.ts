/**
 * # NextGraph Link Language for AD4M
 *
 * Decentralized link language using NextGraph as the storage/sync backend.
 * Communicates with a sidecar gateway (Node.js process wrapping @ng-org/nextgraph
 * WASM) via HTTP REST API.
 *
 * Implements perspective-commit, perspective-sync, perspective-query,
 * and peers capabilities.
 *
 * Architecture:
 * - ALDK language (Deno runtime) ↔ httpFetch ↔ NextGraph Gateway (Node.js + WASM)
 * - Gateway manages wallet, sessions, and SPARQL operations
 * - Links stored as RDF triples in NextGraph's CRDT-based graph store
 */

import {
    defineLanguage,
    agentDid,
    hash,
    emitPerspectiveDiff,
} from "@coasys/ad4m-ldk";

import type { PerspectiveDiff } from "./src/types.js";
import * as store from "./src/store.js";
import { performSync, resetKnownTriples, markTriplesKnown, unmarkTripleKnown } from "./src/sync.js";
import * as api from "./src/nextgraph-api.js";
import { diffToTriples, tripleKey } from "./src/translate.js";

// Adapter imports (interfaces for singletons, Deno impls for init)
import { initTransport, initStorage } from "./src/adapters.js";
import { DenoTransport, DenoStorageAdapter } from "./src/adapters-deno.js";

// ---------------------------------------------------------------------------
// Template Variables
// ---------------------------------------------------------------------------

//!@ad4m-template-variable
const NEXTGRAPH_GATEWAY_URL = "<to-be-filled>";

//!@ad4m-template-variable
const NEXTGRAPH_REPO_ID = "<to-be-filled>";

//!@ad4m-template-variable
const NEIGHBOURHOOD_META = "<to-be-filled>";

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let myDid: string = "";
let configured: boolean = false;
let connected: boolean = false;
let connectingPromise: Promise<void> | null = null;

function isPlaceholder(value: string): boolean {
    return !value || value === "<to-be-filled>";
}

/**
 * Lazy connection helper — initializes the gateway wallet/session on first
 * real operation (commit / sync). Runs at most once.
 */
async function ensureConnected(): Promise<void> {
    if (connected || !configured) return;
    if (connectingPromise) { await connectingPromise; return; }

    connectingPromise = (async () => {
        try {
            // Check gateway health
            const status = await api.getStatus();
            if (!status?.ok) {
                console.error("[nextgraph-link-language] gateway not healthy");
                return;
            }

            // Initialize wallet if not already loaded
            if (!status.walletLoaded) {
                const session = await api.initWallet({
                    name: NEIGHBOURHOOD_META || undefined,
                });
                if (!session) {
                    console.error("[nextgraph-link-language] wallet init failed");
                    return;
                }
                console.log(`[nextgraph-link-language] wallet initialized: ${session.walletName}`);
            }

            connected = true;
            console.log("[nextgraph-link-language] connected to NextGraph gateway");
        } catch (e) {
            console.error("[nextgraph-link-language] connection error:", e);
        } finally {
            connectingPromise = null;
        }
    })();

    await connectingPromise;
}

// ---------------------------------------------------------------------------
// Language definition
// ---------------------------------------------------------------------------

const language = defineLanguage({
    name: "@hexafield/nextgraph-link-language",
    version: "0.1.0",

    isPublic: true,

    async init() {
        // Initialize adapters before anything else
        initStorage(new DenoStorageAdapter());
        initTransport(new DenoTransport());
        store.initStore(hash);
        resetKnownTriples();

        myDid = agentDid();

        // Check whether template variables have been filled
        configured = !isPlaceholder(NEXTGRAPH_GATEWAY_URL);

        if (configured) {
            api.setGatewayUrl(NEXTGRAPH_GATEWAY_URL);
        }

        if (!configured) {
            console.warn(
                "[nextgraph-link-language] init: template variables not yet filled — " +
                "language loaded in unconfigured mode (no network ops until configured)",
            );
        }

        console.log(`[nextgraph-link-language] init: did=${myDid}, gateway=${NEXTGRAPH_GATEWAY_URL}`);
        console.log(`[nextgraph-link-language] repo: ${NEXTGRAPH_REPO_ID}`);
        console.log(`[nextgraph-link-language] configured: ${configured}`);
    },

    async teardown() {
        myDid = "";
        connected = false;
        configured = false;
        connectingPromise = null;
        resetKnownTriples();
        console.log("[nextgraph-link-language] teardown");
    },

    interactions() {
        return [];
    },

    // -----------------------------------------------------------------------
    // perspective-commit
    // -----------------------------------------------------------------------
    commit: {
        async commit(diff: PerspectiveDiff) {
            // 1. Store links in the local (derived) cache.
            store.applyDiff(diff);

            // 2. If not configured, local-only mode. The revision is a content
            //    hash of the local diff (no native DAG available yet).
            if (!configured) {
                const localRev = hash(JSON.stringify(diff));
                store.setRevision(localRev);
                emitPerspectiveDiff(diff);
                return localRev;
            }

            // 3. Ensure gateway connection.
            await ensureConnected();

            // 4. Translate links to triples and write to the native store. Each
            //    write returns the NATIVE commit id(s) + the native revision
            //    (a content hash derived from NextGraph's commit DAG).
            const { additions, removals } = diffToTriples(diff);

            if (additions.length > 0) {
                const result = await api.addTriples(additions);
                if (result.revision) store.setRevision(result.revision);
                markTriplesKnown(additions);
            }

            if (removals.length > 0) {
                const result = await api.removeTriples(removals);
                if (result.revision) store.setRevision(result.revision);
                for (const t of removals) {
                    unmarkTripleKnown(tripleKey(t));
                }
            }

            // 5. Emit diff so other local subscribers are notified.
            emitPerspectiveDiff(diff);

            // 6. Return the native revision. Fall back to a content hash of the
            //    diff only if the gateway did not report one (offline write).
            return store.getRevision() || hash(JSON.stringify(diff));
        },
    },

    // -----------------------------------------------------------------------
    // perspective-sync
    // -----------------------------------------------------------------------
    sync: {
        async sync() {
            if (!configured) {
                return { additions: [], removals: [] };
            }

            await ensureConnected();
            const diff = await performSync();

            // Emit diff if there are changes
            if (diff.additions.length > 0 || diff.removals.length > 0) {
                emitPerspectiveDiff(diff);
            }

            return diff;
        },

        async render() {
            return store.allLinks();
        },

        /**
         * The current revision is the NATIVE NextGraph head digest — a content
         * hash into NextGraph's own commit DAG (derived from `branch_history`),
         * NOT a timestamp or random token. When configured, we read it live
         * from the gateway so it reflects native convergence (e.g. remote
         * commits merged by the broker since our last sync); the locally-stored
         * native revision is the fallback if the gateway is momentarily
         * unreachable. Unconfigured local-only mode returns the stored
         * content-hash revision.
         */
        async currentRevision() {
            if (configured) {
                await ensureConnected();
                const info = await api.getRevision();
                if (info && info.revision !== null && info.revision !== undefined) {
                    store.setRevision(info.revision);
                    return info.revision;
                }
            }
            return store.getRevision() || "";
        },
    },

    // -----------------------------------------------------------------------
    // perspective-query
    // -----------------------------------------------------------------------
    query: {
        supportedKinds() {
            return ["link-pattern"];
        },

        async run(req: { kind: string; payload: unknown }) {
            if (req.kind !== "link-pattern") {
                return { kind: "error", payload: `Unsupported query kind: ${req.kind}` };
            }
            const pattern = req.payload as { source?: string; target?: string; predicate?: string };
            const links = store.queryLinks(pattern);
            return { kind: "links", payload: links };
        },
    },

    // -----------------------------------------------------------------------
    // peers
    // -----------------------------------------------------------------------
    peers: {
        setLocal(agents: string[]) {
            for (const did of agents) {
                store.setPeer(did);
            }
        },

        async remote() {
            return store.listPeers();
        },
    },
});

// ---------------------------------------------------------------------------
// Flat exports (required by the ALDK runtime)
// ---------------------------------------------------------------------------

export const {
    name,
    version,
    isPublic,
    init,
    teardown,
    interactions,
    perspectiveCommit,
    perspectiveSyncSync,
    perspectiveSyncRender,
    perspectiveSyncCurrentRevision,
    perspectiveQuerySupportedKinds,
    perspectiveQueryRun,
    peersSetLocal,
    peersRemote,
} = language;

export default language;

// ---------------------------------------------------------------------------
// Template params metadata (for language.publish / LanguageMeta)
// ---------------------------------------------------------------------------

export const possibleTemplateParams: string[] = [
    "NEXTGRAPH_GATEWAY_URL",
    "NEXTGRAPH_REPO_ID",
    "NEIGHBOURHOOD_META",
];
