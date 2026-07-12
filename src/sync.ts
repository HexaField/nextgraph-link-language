/**
 * Sync logic — rides NextGraph's native CRDT.
 *
 * NextGraph converges commits natively through its broker into a single
 * merged store. The gateway exposes the FOLD of that native commit DAG (a
 * SPARQL SELECT of the converged store) plus the native revision (a content
 * hash derived from `branch_history`). This module folds that authoritative
 * set against the local cache to produce the AD4M PerspectiveDiff.
 *
 * There is NO snapshot-diffing of an in-memory change log and NO invented
 * revision token. The native CRDT is the merge authority; the local KV store
 * is a derived cache.
 *
 * Uses Transport and Storage adapters (never imports ad4m:host directly).
 */

import type { PerspectiveDiff, LinkExpression } from "./types.js";
import * as store from "./store.js";
import * as api from "./nextgraph-api.js";
import { tripleToLink, tripleKey, isBaseTriple } from "./translate.js";
import type { NextGraphTriple } from "./nextgraph-api.js";

// ---------------------------------------------------------------------------
// Known triple tracking
// ---------------------------------------------------------------------------

/**
 * Triple keys we have folded into the local cache. This mirrors the local
 * materialised set and lets us detect removals (present locally, absent in the
 * native fold) without re-deriving them from a mutable log.
 */
let _knownTripleKeys: Set<string> = new Set();

/** Reset the known triple set (called during init or teardown). */
export function resetKnownTriples(): void {
    _knownTripleKeys = new Set();
}

/** Mark triples as known (called after a local commit). */
export function markTriplesKnown(triples: NextGraphTriple[]): void {
    for (const t of triples) {
        _knownTripleKeys.add(tripleKey(t));
    }
}

/** Mark a single triple key as removed from the known set (after a removal). */
export function unmarkTripleKnown(key: string): void {
    _knownTripleKeys.delete(key);
}

// ---------------------------------------------------------------------------
// Sync implementation
// ---------------------------------------------------------------------------

/**
 * Perform a sync cycle by folding the native CRDT:
 *
 * 1. Ask the gateway to converge against NextGraph's native commit DAG and
 *    return the folded authoritative triple set + native revision.
 * 2. Bind the local revision to that native revision (a content hash).
 * 3. Diff the authoritative set against the local cache:
 *      - addition  = present remotely, absent locally
 *      - removal   = present locally, absent remotely
 *    Removals carry the ORIGINAL link (reconstructed from the local store so
 *    the diff references the exact content hash of the removed link).
 * 4. Apply the diff to the local cache.
 */
export async function performSync(): Promise<PerspectiveDiff> {
    // `since` is the head we have FOLDED, never the AD4M revision — commit()
    // advances the revision to the shared store's global head (which may already
    // carry unfolded peer triples), so reusing it would let the gateway's
    // `since === head → unchanged` short-circuit skip peer triples we never
    // materialised. See store.getSyncCursor.
    const since = store.getSyncCursor() || undefined;

    const syncResp = await api.syncSince(since);

    if (!syncResp) {
        // Gateway unreachable / errored — no convergence this cycle. Return an
        // empty diff rather than fabricating a full-fetch fallback with a fake
        // timestamp revision.
        return { additions: [], removals: [] };
    }

    // Bind the AD4M revision to the native head (content hash of the head set).
    if (syncResp.revision !== null && syncResp.revision !== undefined) {
        store.setRevision(syncResp.revision);
    }

    if (syncResp.unchanged) {
        // We have already folded the native head this cursor points at.
        return { additions: [], removals: [] };
    }

    const diff = foldAuthoritativeSet(syncResp.triples);

    // Advance the fold cursor ONLY now — every triple up to this native head is
    // materialised in the local cache, so a subsequent `since === head` genuinely
    // means "converged". Advancing earlier (e.g. in commit) reintroduces the
    // false-`unchanged` stall this cursor exists to prevent.
    if (syncResp.revision !== null && syncResp.revision !== undefined) {
        store.setSyncCursor(syncResp.revision);
    }

    return diff;
}

/**
 * Fold an authoritative triple set (the native CRDT projection) against the
 * local cache, producing the diff and applying it.
 *
 * Exported for regression testing of the convergence semantics against the
 * exact native triple shape, without a live broker.
 */
export function foldAuthoritativeSet(remoteTriples: NextGraphTriple[]): PerspectiveDiff {
    const remoteKeys = new Set<string>();

    const additions: LinkExpression[] = [];
    for (const t of remoteTriples) {
        // Defensive: the gateway filters annotation rows at the SPARQL level
        // (`FILTER(isIRI(?s))`), but never let one non-base row (a quoted-triple
        // subject/object, or a `core/*` metadata predicate) reach tripleToLink
        // and abort the whole fold. Skip it — base link triples only.
        if (!isBaseTriple(t)) continue;
        const key = tripleKey(t);
        remoteKeys.add(key);
        if (!_knownTripleKeys.has(key)) {
            additions.push(tripleToLink(t));
        }
    }

    // Removals: known locally but absent from the authoritative set. Recover
    // the ORIGINAL link(s) from the local store by matching triple identity
    // (source/predicate/target) so the removal diff carries the exact content
    // hash of the link that was added.
    const removals: LinkExpression[] = [];
    for (const key of _knownTripleKeys) {
        if (remoteKeys.has(key)) continue;
        for (const original of store.findLinksByTripleKey(key)) {
            removals.push(original);
        }
    }

    // Reconcile the known set to exactly mirror the authoritative fold.
    _knownTripleKeys = remoteKeys;

    const diff: PerspectiveDiff = { additions, removals };
    if (additions.length > 0 || removals.length > 0) {
        store.applyDiff(diff);
    }
    return diff;
}
