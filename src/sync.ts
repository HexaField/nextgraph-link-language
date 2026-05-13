/**
 * Sync logic — polls the NextGraph gateway for remote changes
 * and applies the diff to the local store.
 *
 * Uses Transport and Storage adapters (never imports ad4m:host directly).
 */

import type { PerspectiveDiff, LinkExpression } from "./types.js";
import * as store from "./store.js";
import * as api from "./nextgraph-api.js";
import { tripleToLink, tripleKey, computeTripleDiff, linkToTriple } from "./translate.js";
import type { NextGraphTriple } from "./nextgraph-api.js";

// ---------------------------------------------------------------------------
// Known triple tracking
// ---------------------------------------------------------------------------

/** Set of triple keys we've already seen / applied locally. */
let _knownTripleKeys: Set<string> = new Set();

/**
 * Reset the known triple set (called during init or teardown).
 */
export function resetKnownTriples(): void {
    _knownTripleKeys = new Set();
}

/**
 * Mark triples as known (called after commit).
 */
export function markTriplesKnown(triples: NextGraphTriple[]): void {
    for (const t of triples) {
        _knownTripleKeys.add(tripleKey(t));
    }
}

/**
 * Mark a single triple key as removed from known set.
 */
export function unmarkTripleKnown(key: string): void {
    _knownTripleKeys.delete(key);
}

// ---------------------------------------------------------------------------
// Sync implementation
// ---------------------------------------------------------------------------

/**
 * Perform a sync cycle: fetch remote triples from the gateway,
 * compute the diff against known state, apply to local store.
 */
export async function performSync(): Promise<PerspectiveDiff> {
    const currentRevision = store.getRevision() || undefined;

    // Try incremental sync first
    const syncResp = await api.syncSince(currentRevision);

    if (syncResp) {
        // Gateway supports incremental sync — use the provided diff
        if (syncResp.revision) {
            store.setRevision(syncResp.revision);
        }

        const additions: LinkExpression[] = syncResp.additions.map(tripleToLink);
        const removals: LinkExpression[] = syncResp.removals.map(tripleToLink);

        // Update known triple keys
        for (const t of syncResp.additions) {
            _knownTripleKeys.add(tripleKey(t));
        }
        for (const t of syncResp.removals) {
            _knownTripleKeys.delete(tripleKey(t));
        }

        // Apply to local store
        const diff: PerspectiveDiff = { additions, removals };
        if (additions.length > 0 || removals.length > 0) {
            store.applyDiff(diff);
        }

        return diff;
    }

    // Fallback: full triple fetch + diff computation
    const remoteTriples = await api.getTriples();

    const { additions: newTriples, removals: removedKeys } = computeTripleDiff(
        _knownTripleKeys,
        remoteTriples,
    );

    const additions: LinkExpression[] = newTriples.map(tripleToLink);

    // For removals, we need to find the links in our store that correspond
    // to the removed triple keys
    const removals: LinkExpression[] = [];
    for (const key of removedKeys) {
        const [subject, predicate, object] = key.split("|");
        // Query local store for matching links
        const matching = store.queryLinks({ source: subject });
        for (const link of matching) {
            if (link.data.target === object &&
                (link.data.predicate || "") === (predicate || "")) {
                removals.push(link);
            }
        }
    }

    // Update known triple keys
    _knownTripleKeys = new Set(remoteTriples.map(tripleKey));

    // Update revision to current time (full-fetch fallback)
    store.setRevision(`full-sync-${Date.now()}`);

    // Apply to local store
    const diff: PerspectiveDiff = { additions, removals };
    if (additions.length > 0 || removals.length > 0) {
        store.applyDiff(diff);
    }

    return diff;
}
