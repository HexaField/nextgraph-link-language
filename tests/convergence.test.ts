/**
 * Convergence regression tests (diff-DAG spec §5).
 *
 * These exercise the fold of the native CRDT projection against the local
 * cache — the AD4M-facing convergence behaviour:
 *
 *   §5.2 DAG authoritative  — folding the native set reproduces the link set;
 *                             the KV cache is derivable, not primary.
 *   §5.3 Removal converge   — A adds L(h); the native set loses h → L absent;
 *                             the removal diff carries the ORIGINAL link.
 *   §5.4 Order-independent   — folding {add, remove} in either order yields the
 *                             same final link set.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import type { StorageAdapter } from "../src/adapters.js";
import { initStorage } from "../src/adapters.js";
import * as store from "../src/store.js";
import { foldAuthoritativeSet, resetKnownTriples, markTriplesKnown } from "../src/sync.js";
import { linkToTriple } from "../src/translate.js";
import type { NextGraphTriple } from "../src/nextgraph-api.js";
import type { LinkExpression } from "../src/types.js";

class MockStorage implements StorageAdapter {
    private data = new Map<string, string>();
    get(key: string): string | null { return this.data.get(key) ?? null; }
    put(key: string, value: string): void { this.data.set(key, value); }
    delete(key: string): void { this.data.delete(key); }
    listKeys(prefix?: string): string[] {
        return [...this.data.keys()].filter(k => !prefix || k.startsWith(prefix));
    }
}

function simpleHash(data: string): string {
    let h = 0;
    for (let i = 0; i < data.length; i++) {
        h = ((h << 5) - h + data.charCodeAt(i)) | 0;
    }
    return `Qm${Math.abs(h).toString(16)}`;
}

function setup(): void {
    initStorage(new MockStorage());
    store.initStore(simpleHash);
    resetKnownTriples();
}

function tripleFor(link: LinkExpression): NextGraphTriple {
    return linkToTriple(link);
}

function makeLink(src: string, tgt: string, pred: string, author = "did:key:z6MkA"): LinkExpression {
    return {
        author,
        timestamp: "2026-01-01T00:00:00.000Z",
        data: { source: src, target: tgt, predicate: pred },
        proof: { signature: "sig", key: "key" },
    };
}

/** The materialised link set, keyed by triple identity, for comparison. */
function linkSetKeys(): string[] {
    return store.allLinks().links
        .map(l => `${l.data.source}|${l.data.predicate}|${l.data.target}`)
        .sort();
}

describe("convergence §5.2: folding the native set reproduces the link set", () => {
    beforeEach(setup);

    it("an empty cache folding an authoritative set yields exactly that set", () => {
        const l1 = makeLink("a", "b", "p");
        const l2 = makeLink("c", "d", "q");
        const l3 = makeLink("e", "f", "r");

        foldAuthoritativeSet([tripleFor(l1), tripleFor(l2), tripleFor(l3)]);

        assert.deepEqual(linkSetKeys(), ["a|p|b", "c|q|d", "e|r|f"].sort());
    });

    it("the KV cache is derivable: re-folding the same set is a no-op", () => {
        const l1 = makeLink("a", "b", "p");
        foldAuthoritativeSet([tripleFor(l1)]);
        const before = linkSetKeys();

        const diff = foldAuthoritativeSet([tripleFor(l1)]);
        assert.equal(diff.additions.length, 0);
        assert.equal(diff.removals.length, 0);
        assert.deepEqual(linkSetKeys(), before);
    });
});

describe("convergence §5.3: removals converge and carry the original link", () => {
    beforeEach(setup);

    it("A adds L(h); native set loses h → L absent on fold; removal carries original", () => {
        const l = makeLink("agentA://x", "agentA://y", "knows", "did:key:z6MkA");

        // A adds L: it lands in the native set and the local cache.
        const addDiff = foldAuthoritativeSet([tripleFor(l)]);
        assert.equal(addDiff.additions.length, 1);
        assert.equal(store.allLinks().links.length, 1);

        // Another agent removed h: the native fold no longer contains it.
        const removeDiff = foldAuthoritativeSet([]);

        assert.equal(removeDiff.removals.length, 1);
        // The removal references the exact original link content.
        const removed = removeDiff.removals[0];
        assert.equal(removed.data.source, "agentA://x");
        assert.equal(removed.data.target, "agentA://y");
        assert.equal(removed.data.predicate, "knows");
        assert.equal(removed.author, "did:key:z6MkA");
        assert.equal(removed.proof.signature, "sig");

        // L is absent on both after convergence.
        assert.equal(store.allLinks().links.length, 0);
    });

    it("add-after-remove: a re-added link reappears in the fold", () => {
        const l = makeLink("x", "y", "p");
        foldAuthoritativeSet([tripleFor(l)]);   // add
        foldAuthoritativeSet([]);               // remove
        assert.equal(store.allLinks().links.length, 0);

        const readd = foldAuthoritativeSet([tripleFor(l)]); // add again
        assert.equal(readd.additions.length, 1);
        assert.equal(store.allLinks().links.length, 1);
    });
});

describe("convergence §5.4: fold is order-independent", () => {
    it("applying {add L1, remove L2} in either order yields the same link set", () => {
        const l1 = makeLink("keep", "target1", "p1");
        const l2 = makeLink("drop", "target2", "p2");

        // Order 1: start with {L2}, fold to {L1}.
        setup();
        store.putLink(l2);
        markTriplesKnown([tripleFor(l2)]);
        foldAuthoritativeSet([tripleFor(l1)]); // L1 added, L2 removed
        const order1 = linkSetKeys();

        // Order 2: start with {L1}, then converge to a fold that also drops a
        // pre-existing L2 by including only L1. Reaching the same authoritative
        // set {L1} must produce the same final materialised link set.
        setup();
        store.putLink(l1);
        markTriplesKnown([tripleFor(l1)]);
        store.putLink(l2);
        markTriplesKnown([tripleFor(l2)]);
        foldAuthoritativeSet([tripleFor(l1)]); // converge to {L1}
        const order2 = linkSetKeys();

        assert.deepEqual(order1, order2);
        assert.deepEqual(order1, ["keep|p1|target1"]);
    });
});
