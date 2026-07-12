/**
 * NextGraph Sidecar Gateway API client.
 *
 * Pure HTTP client — uses the Transport interface, no ad4m:host imports.
 * Communicates with the NextGraph gateway (Node.js process wrapping
 * @ng-org/nextgraph WASM) via REST endpoints.
 *
 * The gateway rides NextGraph's native commit DAG: writes return the native
 * commit id(s); revisions are content hashes derived from `branch_history`;
 * sync returns the FOLD of the native CRDT (a SPARQL SELECT of the converged
 * store) plus that native revision. No invented tokens.
 *
 * Endpoints:
 *   GET    /status                      — health + session info
 *   POST   /wallet/init                 — initialize/load wallet
 *   GET    /session                     — session info
 *   GET    /revision                    — native head digest + head commit ids
 *   GET    /history                     — raw native commit DAG
 *   GET    /triples                     — query all triples (fold of the CRDT)
 *   GET    /triples?subject=&predicate=&object= — filtered query
 *   POST   /triples                     — add triples (native INSERT commit)
 *   DELETE /triples                     — remove triples (native DELETE commit)
 *   GET    /sync?since=<revision>       — converge against the native CRDT
 */

import { getTransport } from "./adapters.js";
import type { TransportResponse } from "./adapters.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NextGraphTriple {
    subject: string;
    predicate: string;
    object: string;
    author?: string;
    timestamp?: string;
    signature?: string;
    key?: string;
}

export interface GatewayStatus {
    ok: boolean;
    version: string;
    sessionActive: boolean;
    repoId?: string;
    walletLoaded: boolean;
}

export interface SessionInfo {
    sessionId: string;
    walletName: string;
    userId: string;
    repoId: string;
}

/** Result of a write — the NATIVE commit id(s) NextGraph created + revision. */
export interface WriteResult {
    /** Native head digest after the write (content hash / version digest). */
    revision: string | null;
    /** Native commit id(s) produced by this write (`Commits(Vec<String>)`). */
    commits: string[];
}

/** Native head digest + raw head commit ids from the native commit DAG. */
export interface RevisionInfo {
    revision: string | null;
    heads: string[];
}

/**
 * Result of a sync cycle. `triples` is the FULL authoritative link set —
 * the fold of NextGraph's native commit DAG (a SPARQL SELECT of the converged
 * store). The caller diffs it against its local cache. `revision` is the
 * native head digest; `unchanged` is true when the caller's `since` already
 * matched it.
 */
export interface SyncResponse {
    revision: string | null;
    triples: NextGraphTriple[];
    unchanged: boolean;
}

export interface WalletInitParams {
    storagePath?: string;
    password?: string;
    name?: string;
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

let _gatewayUrl: string = "";

export function setGatewayUrl(url: string): void {
    _gatewayUrl = url.replace(/\/$/, "");
}

export function getGatewayUrl(): string {
    return _gatewayUrl;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function headers(): Record<string, string> {
    return { "Content-Type": "application/json" };
}

function parseJson<T>(response: TransportResponse): T | null {
    if (response.status < 200 || response.status >= 300) {
        console.error(`[nextgraph-api] request failed: ${response.status} ${response.body}`);
        return null;
    }
    try {
        return JSON.parse(response.body) as T;
    } catch {
        console.error(`[nextgraph-api] failed to parse response: ${response.body}`);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Health check — GET /status
 */
export async function getStatus(): Promise<GatewayStatus | null> {
    const transport = getTransport();
    const resp = await transport.fetch(`${_gatewayUrl}/status`, "GET", headers(), "");
    return parseJson<GatewayStatus>(resp);
}

/**
 * Initialize or load wallet — POST /wallet/init
 */
export async function initWallet(params: WalletInitParams = {}): Promise<SessionInfo | null> {
    const transport = getTransport();
    const resp = await transport.fetch(
        `${_gatewayUrl}/wallet/init`,
        "POST",
        headers(),
        JSON.stringify(params),
    );
    return parseJson<SessionInfo>(resp);
}

/**
 * Get session info — GET /session
 */
export async function getSession(): Promise<SessionInfo | null> {
    const transport = getTransport();
    const resp = await transport.fetch(`${_gatewayUrl}/session`, "GET", headers(), "");
    return parseJson<SessionInfo>(resp);
}

/**
 * Query triples — GET /triples[?subject=&predicate=&object=]
 */
export async function getTriples(filter?: {
    subject?: string;
    predicate?: string;
    object?: string;
}): Promise<NextGraphTriple[]> {
    const params = new URLSearchParams();
    if (filter?.subject) params.set("subject", filter.subject);
    if (filter?.predicate) params.set("predicate", filter.predicate);
    if (filter?.object) params.set("object", filter.object);

    const qs = params.toString();
    const url = `${_gatewayUrl}/triples${qs ? `?${qs}` : ""}`;

    const transport = getTransport();
    const resp = await transport.fetch(url, "GET", headers(), "");
    const result = parseJson<{ triples: NextGraphTriple[] }>(resp);
    return result?.triples ?? [];
}

/**
 * Native head digest + head commit ids — GET /revision.
 * The revision is a content hash into NextGraph's own commit graph.
 */
export async function getRevision(): Promise<RevisionInfo | null> {
    const transport = getTransport();
    const resp = await transport.fetch(`${_gatewayUrl}/revision`, "GET", headers(), "");
    return parseJson<RevisionInfo>(resp);
}

/**
 * Add triples — POST /triples. Returns the native commit id(s) + revision.
 */
export async function addTriples(triples: NextGraphTriple[]): Promise<WriteResult> {
    const transport = getTransport();
    const resp = await transport.fetch(
        `${_gatewayUrl}/triples`,
        "POST",
        headers(),
        JSON.stringify({ triples }),
    );
    const result = parseJson<WriteResult>(resp);
    return { revision: result?.revision ?? null, commits: result?.commits ?? [] };
}

/**
 * Remove triples — DELETE /triples. Returns the native commit id(s) + revision.
 * Removals carry the original triple content so NextGraph's CRDT converges the
 * removal commit against the original add.
 */
export async function removeTriples(triples: NextGraphTriple[]): Promise<WriteResult> {
    const transport = getTransport();
    const resp = await transport.fetch(
        `${_gatewayUrl}/triples`,
        "DELETE",
        headers(),
        JSON.stringify({ triples }),
    );
    const result = parseJson<WriteResult>(resp);
    return { revision: result?.revision ?? null, commits: result?.commits ?? [] };
}

/**
 * Converge against the native CRDT — GET /sync?since=<revision>.
 * Returns the folded authoritative triple set + native revision.
 */
export async function syncSince(revision?: string): Promise<SyncResponse | null> {
    const params = new URLSearchParams();
    if (revision) params.set("since", revision);

    const qs = params.toString();
    const url = `${_gatewayUrl}/sync${qs ? `?${qs}` : ""}`;

    const transport = getTransport();
    const resp = await transport.fetch(url, "GET", headers(), "");
    return parseJson<SyncResponse>(resp);
}
