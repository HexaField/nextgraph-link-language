/**
 * NextGraph Sidecar Gateway API client.
 *
 * Pure HTTP client — uses the Transport interface, no ad4m:host imports.
 * Communicates with the NextGraph gateway (Node.js process wrapping
 * @ng-org/nextgraph WASM) via REST endpoints.
 *
 * Endpoints:
 *   GET    /status                      — health + session info
 *   POST   /wallet/init                 — initialize/load wallet
 *   GET    /session                     — session info
 *   GET    /triples                     — query all triples
 *   GET    /triples?subject=&predicate=&object= — filtered query
 *   POST   /triples                     — add triples (SPARQL INSERT)
 *   DELETE /triples                     — remove triples (SPARQL DELETE)
 *   GET    /sync?since=<revision>       — get changes since revision
 */

import { getTransport } from "./transport.js";
import type { TransportResponse } from "./transport.js";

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

export interface SyncResponse {
    revision: string;
    additions: NextGraphTriple[];
    removals: NextGraphTriple[];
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
 * Add triples — POST /triples
 */
export async function addTriples(triples: NextGraphTriple[]): Promise<string | null> {
    const transport = getTransport();
    const resp = await transport.fetch(
        `${_gatewayUrl}/triples`,
        "POST",
        headers(),
        JSON.stringify({ triples }),
    );
    const result = parseJson<{ revision: string }>(resp);
    return result?.revision ?? null;
}

/**
 * Remove triples — DELETE /triples
 */
export async function removeTriples(triples: NextGraphTriple[]): Promise<string | null> {
    const transport = getTransport();
    const resp = await transport.fetch(
        `${_gatewayUrl}/triples`,
        "DELETE",
        headers(),
        JSON.stringify({ triples }),
    );
    const result = parseJson<{ revision: string }>(resp);
    return result?.revision ?? null;
}

/**
 * Get changes since revision — GET /sync?since=<revision>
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
