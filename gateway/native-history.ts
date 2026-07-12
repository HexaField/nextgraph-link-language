/**
 * Native NextGraph commit-DAG helpers.
 *
 * NextGraph is a genuine local-first CRDT with its own content-addressed
 * commit graph. This module reads that native graph (via `branch_history`)
 * and derives:
 *
 *   - the current HEAD set (the DAG leaves — commits not referenced as a
 *     `past` by any other commit), and
 *   - a deterministic REVISION digest over that head set.
 *
 * The head set IS the AD4M "current revision" pointer: it is a set of native
 * content hashes into NextGraph's own commit DAG, never an invented token.
 *
 * `branch_history` returns `AppHistoryJs`:
 *
 *   {
 *     history: [ [commitId: string, CommitInfoJs], ... ],   // newest-first
 *     swimlane_state: (string | null)[]                     // per-lane tips
 *   }
 *
 * where `commitId` is a 44-char base-encoded content hash (an `ObjectId`
 * rendered via `.to_string()`), and each `CommitInfoJs.past` is the array of
 * parent commit-id strings. (See nextgraph-rs ng-net/src/app_protocol.rs
 * `AppHistory::to_js`.)
 *
 * Pure + runtime-agnostic: NO WASM import, NO Express, NO ad4m:host. This is
 * what makes the convergence logic unit-testable without a live broker.
 */

// ---------------------------------------------------------------------------
// Native shapes (subset of AppHistoryJs we consume)
// ---------------------------------------------------------------------------

export interface NativeCommitInfo {
    /** Parent commit ids (content hashes). */
    past?: string[];
    author?: string;
    timestamp?: unknown;
    commit_type?: unknown;
    branch?: string | null;
    [k: string]: unknown;
}

/** One `[commitId, CommitInfo]` entry as produced by `AppHistory::to_js`. */
export type NativeHistoryEntry = [string, NativeCommitInfo];

export interface NativeHistory {
    /** `[commitId, info]` pairs, newest-first (as NextGraph returns them). */
    history: NativeHistoryEntry[];
    /** Per-swimlane tip commit ids (may contain nulls). */
    swimlane_state?: (string | null)[];
}

// ---------------------------------------------------------------------------
// Head derivation
// ---------------------------------------------------------------------------

/**
 * Derive the current HEAD commit id(s) from a native commit DAG.
 *
 * The heads are the leaves of the DAG: commit ids that are NOT listed in any
 * other commit's `past`. With a single writer this is one id; with concurrent
 * writers (a real multi-writer CRDT) there can be several until a merge commit
 * subsumes them. Returned SORTED so the result is order-independent.
 *
 * `swimlane_state` (the tips NextGraph tracks per branch lane) is folded in as
 * an additional head source so we still report a head even in the degenerate
 * case where `history` is empty but a lane tip exists.
 */
export function deriveHeads(history: NativeHistory): string[] {
    const allIds = new Set<string>();
    const referencedAsPast = new Set<string>();

    for (const [id, info] of history.history ?? []) {
        if (!id) continue;
        allIds.add(id);
        for (const parent of info?.past ?? []) {
            if (parent) referencedAsPast.add(parent);
        }
    }

    const heads = new Set<string>();
    for (const id of allIds) {
        if (!referencedAsPast.has(id)) heads.add(id);
    }

    // Fold in swimlane tips (a native head source) — but only tips that are
    // themselves leaves (not already subsumed by a later commit's `past`).
    for (const lane of history.swimlane_state ?? []) {
        if (lane && !referencedAsPast.has(lane)) heads.add(lane);
    }

    return [...heads].sort();
}

/**
 * FNV-1a 32-bit — a small, dependency-free, deterministic string hash used
 * to fold a multi-head set into a single stable revision token. NOT a
 * security primitive; purely a stable content digest of already-content-
 * addressed head hashes.
 */
function fnv1a(input: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Compute the AD4M-facing revision from a native commit DAG.
 *
 * - No commits yet            → `null` (genesis; nothing to point at).
 * - Exactly one head          → that native commit id, verbatim (a real CID).
 * - Multiple concurrent heads → `ng-heads:<fnv1a(sorted-join)>` — a
 *   deterministic version-vector digest over the sorted native head hashes
 *   (spec §2: "a deterministic hash of the set of per-writer head hashes").
 *
 * The single-head case returns the native hash UNMODIFIED so the revision is
 * literally a pointer into NextGraph's commit graph. It is deterministic for a
 * given DAG state and stable across restarts (content-addressed).
 */
export function revisionFromHistory(history: NativeHistory): string | null {
    const heads = deriveHeads(history);
    if (heads.length === 0) return null;
    if (heads.length === 1) return heads[0];
    return `ng-heads:${fnv1a(heads.join("\n"))}`;
}
