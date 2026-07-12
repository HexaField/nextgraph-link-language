/**
 * Regression tests for the NATIVE commit-DAG revision logic.
 *
 * These assert the litmus test from the diff-DAG convergence spec (§5):
 *   - `currentRevision` is a content hash into NextGraph's own commit graph
 *     (NOT a timestamp/random), derived from `branch_history`.
 *   - It changes deterministically with committed content.
 *   - It is stable across restarts for the same DAG state.
 *   - Multi-head (concurrent-writer) state yields a deterministic,
 *     order-independent version-vector digest.
 *
 * `native-history.ts` is pure (no WASM), so the exact `AppHistoryJs` shape
 * NextGraph returns can be regression-tested without a live broker.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    deriveHeads,
    revisionFromHistory,
    type NativeHistory,
    type NativeHistoryEntry,
} from "../gateway/native-history.js";

// Real base-encoded ObjectId strings are 44 chars; these fixtures mimic that
// shape (content, not timestamp/random).
const C_GENESIS = "Genesis00000000000000000000000000000000AAAA";
const C_A = "CommitA00000000000000000000000000000000AAAA";
const C_B = "CommitB00000000000000000000000000000000BBBB";
const C_MERGE = "MergeAB00000000000000000000000000000000MMMM";

/** Build an AppHistoryJs, newest-first, from `[id, parents]` pairs. */
function history(entries: Array<[string, string[]]>): NativeHistory {
    const hist: NativeHistoryEntry[] = entries.map(([id, past]) => [
        id,
        { past, author: "did:ng:test", timestamp: 0 },
    ]);
    return { history: hist, swimlane_state: [] };
}

describe("native-history: revision is a native content hash", () => {
    it("returns null at genesis (no commits)", () => {
        assert.equal(revisionFromHistory(history([])), null);
    });

    it("returns the single native commit id verbatim (a real CID, not a token)", () => {
        const rev = revisionFromHistory(history([[C_GENESIS, []]]));
        assert.equal(rev, C_GENESIS);
        // Not a timestamp/random tell.
        assert.ok(!/^rev-\d+/.test(rev!));
        assert.ok(!/^full-sync-/.test(rev!));
    });

    it("advances the head as the linear chain grows (deterministic with content)", () => {
        const r1 = revisionFromHistory(history([[C_GENESIS, []]]));
        const r2 = revisionFromHistory(history([
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.equal(r1, C_GENESIS);
        assert.equal(r2, C_A); // head moved to the tip
        assert.notEqual(r1, r2);
    });

    it("is stable across 'restarts' for the same DAG state", () => {
        const state: Array<[string, string[]]> = [
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ];
        assert.equal(revisionFromHistory(history(state)), revisionFromHistory(history(state)));
    });
});

describe("native-history: head derivation", () => {
    it("derives the single leaf of a linear chain", () => {
        const heads = deriveHeads(history([
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.deepEqual(heads, [C_A]);
    });

    it("derives multiple heads for concurrent (unmerged) writers", () => {
        // C_A and C_B both descend from genesis; neither is anyone's parent.
        const heads = deriveHeads(history([
            [C_B, [C_GENESIS]],
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.deepEqual(heads, [C_A, C_B].sort());
    });

    it("collapses back to one head after a merge commit", () => {
        const heads = deriveHeads(history([
            [C_MERGE, [C_A, C_B]],
            [C_B, [C_GENESIS]],
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.deepEqual(heads, [C_MERGE]);
    });

    it("folds in swimlane tips that are DAG leaves", () => {
        const h: NativeHistory = {
            history: [[C_A, { past: [C_GENESIS] }], [C_GENESIS, { past: [] }]],
            swimlane_state: [C_A, null],
        };
        assert.deepEqual(deriveHeads(h), [C_A]);
    });
});

describe("native-history: multi-head digest is order-independent", () => {
    it("same head set in either commit order → same revision", () => {
        const forward = revisionFromHistory(history([
            [C_B, [C_GENESIS]],
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        const reversed = revisionFromHistory(history([
            [C_A, [C_GENESIS]],
            [C_B, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.equal(forward, reversed);
        // Multi-head digest form (version-vector digest over sorted heads).
        assert.ok(forward!.startsWith("ng-heads:"));
    });

    it("different head sets → different revisions", () => {
        const ab = revisionFromHistory(history([
            [C_B, [C_GENESIS]],
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        const aOnly = revisionFromHistory(history([
            [C_A, [C_GENESIS]],
            [C_GENESIS, []],
        ]));
        assert.notEqual(ab, aOnly);
    });
});
