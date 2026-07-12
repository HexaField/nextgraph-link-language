/**
 * Local link store — wraps the storage adapter KV API to maintain
 * a link store with indexes.
 *
 * Key scheme:
 *   links/{link-hash}                    → serialized LinkExpression
 *   links-by-source/{source}/{hash}      → link-hash
 *   links-by-target/{target}/{hash}      → link-hash
 *   links-by-pred/{predicate}/{hash}     → link-hash
 *   links-by-triple/{tripleKeyEnc}/{hash} → link-hash  (removal lookup)
 *   revision                             → native revision (content hash)
 */

import { getStorage } from "./adapters.js";
import type { LinkExpression, PerspectiveDiff, Perspective } from "./types.js";
import { linkTripleKey } from "./translate.js";

let _hashFn: ((data: string) => string) | null = null;

export function initStore(hashFn?: (data: string) => string): void {
    _hashFn = hashFn ?? null;
}

function getHashFn(): (data: string) => string {
    if (!_hashFn) {
        throw new Error(
            "Store not initialized with a hash function. Call initStore(hashFn) during language init().",
        );
    }
    return _hashFn;
}

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

function linkKey(linkHash: string): string {
    return `links/${linkHash}`;
}

function sourceIndexKey(source: string, linkHash: string): string {
    return `links-by-source/${source}/${linkHash}`;
}

function targetIndexKey(target: string, linkHash: string): string {
    return `links-by-target/${target}/${linkHash}`;
}

function predIndexKey(predicate: string, linkHash: string): string {
    return `links-by-pred/${predicate}/${linkHash}`;
}

/**
 * Index key for the reverse "triple identity → link hash" lookup used when a
 * removal is detected during sync (we only know s/p/o and must recover the
 * original stored link). The triple key is base64-ish-encoded to keep the
 * separator (`|`) and any embedded slashes out of the KV key namespace.
 */
function tripleIndexKey(tripleKeyStr: string, linkHash: string): string {
    return `links-by-triple/${encodeURIComponent(tripleKeyStr)}/${linkHash}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function hashLink(link: LinkExpression): string {
    const content = JSON.stringify({
        source: link.data.source,
        predicate: link.data.predicate,
        target: link.data.target,
        author: link.author,
        timestamp: link.timestamp,
    });
    return getHashFn()(content);
}

export function putLink(link: LinkExpression): string {
    const h = hashLink(link);
    const storage = getStorage();
    storage.put(linkKey(h), JSON.stringify(link));

    const source = link.data.source || "";
    const target = link.data.target || "";
    const predicate = link.data.predicate || "";

    if (source) storage.put(sourceIndexKey(source, h), h);
    if (target) storage.put(targetIndexKey(target, h), h);
    if (predicate) storage.put(predIndexKey(predicate, h), h);
    storage.put(tripleIndexKey(linkTripleKey(link), h), h);

    return h;
}

export function removeLink(link: LinkExpression): void {
    const h = hashLink(link);
    const storage = getStorage();
    storage.delete(linkKey(h));

    const source = link.data.source || "";
    const target = link.data.target || "";
    const predicate = link.data.predicate || "";

    if (source) storage.delete(sourceIndexKey(source, h));
    if (target) storage.delete(targetIndexKey(target, h));
    if (predicate) storage.delete(predIndexKey(predicate, h));
    storage.delete(tripleIndexKey(linkTripleKey(link), h));
}

/**
 * Find the stored link(s) whose triple identity (s/p/o) matches the given
 * triple key. Used by sync to recover the original link when a removal is
 * detected (a removed triple is known only by s/p/o; the removal diff must
 * carry the full original link, matched by content hash).
 */
export function findLinksByTripleKey(tripleKeyStr: string): LinkExpression[] {
    const storage = getStorage();
    const keys = storage.listKeys(`links-by-triple/${encodeURIComponent(tripleKeyStr)}/`);
    const results: LinkExpression[] = [];
    for (const k of keys) {
        const h = storage.get(k);
        if (!h) continue;
        const link = getLink(h);
        if (link) results.push(link);
    }
    return results;
}

export function getLink(linkHash: string): LinkExpression | null {
    const raw = getStorage().get(linkKey(linkHash));
    if (!raw) return null;
    return JSON.parse(raw) as LinkExpression;
}

export function applyDiff(diff: PerspectiveDiff): void {
    for (const addition of diff.additions) {
        putLink(addition);
    }
    for (const removal of diff.removals) {
        removeLink(removal);
    }
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export interface LinkQuery {
    source?: string;
    target?: string;
    predicate?: string;
}

export function queryLinks(query: LinkQuery): LinkExpression[] {
    const { source, target, predicate } = query;
    const storage = getStorage();

    let candidateHashes: string[];

    if (source) {
        const keys = storage.listKeys(`links-by-source/${source}/`);
        candidateHashes = keys.map((k: string) => storage.get(k) || "").filter(Boolean);
    } else if (target) {
        const keys = storage.listKeys(`links-by-target/${target}/`);
        candidateHashes = keys.map((k: string) => storage.get(k) || "").filter(Boolean);
    } else if (predicate) {
        const keys = storage.listKeys(`links-by-pred/${predicate}/`);
        candidateHashes = keys.map((k: string) => storage.get(k) || "").filter(Boolean);
    } else {
        const keys = storage.listKeys("links/");
        candidateHashes = keys.map((k: string) => k.replace("links/", ""));
    }

    const results: LinkExpression[] = [];
    const seen = new Set<string>();

    for (const h of candidateHashes) {
        if (seen.has(h)) continue;
        seen.add(h);

        const link = getLink(h);
        if (!link) continue;

        if (source && link.data.source !== source) continue;
        if (target && link.data.target !== target) continue;
        if (predicate && link.data.predicate !== predicate) continue;

        results.push(link);
    }

    return results;
}

export function allLinks(): Perspective {
    const keys = getStorage().listKeys("links/");
    const links: LinkExpression[] = [];

    for (const key of keys) {
        const raw = getStorage().get(key);
        if (raw) {
            links.push(JSON.parse(raw) as LinkExpression);
        }
    }

    return { links };
}

// ---------------------------------------------------------------------------
// Revision tracking (sync token)
// ---------------------------------------------------------------------------

const REVISION_KEY = "revision";
const SYNC_CURSOR_KEY = "sync-cursor";

export function getRevision(): string | null {
    return getStorage().get(REVISION_KEY);
}

export function setRevision(rev: string): void {
    getStorage().put(REVISION_KEY, rev);
}

/**
 * The native head this replica has actually FOLDED into its local cache —
 * distinct from the AD4M revision above.
 *
 * The gateway fronts a shared native store, so `commit()` advances the AD4M
 * revision to the store's global head, which on a shared store may already
 * include a peer's concurrently-committed triples this replica has NOT folded.
 * If that revision were reused as the sync `since`, the gateway's
 * `since === head → unchanged` short-circuit would suppress the very sync that
 * delivers those peer triples, and the replica would stall at its own writes.
 *
 * The sync cursor therefore advances ONLY after a successful fold (see
 * `performSync`), so `since` always means "the head I have fully materialised".
 */
export function getSyncCursor(): string | null {
    return getStorage().get(SYNC_CURSOR_KEY);
}

export function setSyncCursor(cursor: string): void {
    getStorage().put(SYNC_CURSOR_KEY, cursor);
}

// ---------------------------------------------------------------------------
// Peer tracking
// ---------------------------------------------------------------------------

const PEERS_PREFIX = "peers/";

export function setPeer(did: string, meta?: Record<string, unknown>): void {
    const data = JSON.stringify({ did, lastSeen: new Date().toISOString(), ...meta });
    getStorage().put(`${PEERS_PREFIX}${did}`, data);
}

export function listPeers(): string[] {
    const keys = getStorage().listKeys(PEERS_PREFIX);
    return keys.map(k => {
        const raw = getStorage().get(k);
        if (!raw) return k.replace(PEERS_PREFIX, "");
        try {
            const peer = JSON.parse(raw);
            return peer.did || k.replace(PEERS_PREFIX, "");
        } catch {
            return k.replace(PEERS_PREFIX, "");
        }
    }).filter(Boolean);
}
