/**
 * Tests for sync logic — folding the native CRDT projection.
 *
 * The gateway returns the FOLD of NextGraph's native commit DAG (a full
 * authoritative triple set) + the native revision. `performSync` diffs it
 * against the local cache. These tests drive that with a mock transport.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import type { StorageAdapter } from "../src/adapters.js";
import { initStorage } from "../src/adapters.js";
import type { Transport, TransportResponse } from "../src/adapters.js";
import { initTransport } from "../src/adapters.js";
import * as store from "../src/store.js";
import * as api from "../src/nextgraph-api.js";
import { performSync, resetKnownTriples, markTriplesKnown } from "../src/sync.js";
import { linkToTriple, tripleKey } from "../src/translate.js";
import type { NextGraphTriple } from "../src/nextgraph-api.js";
import type { LinkExpression } from "../src/types.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

class MockStorage implements StorageAdapter {
    private data = new Map<string, string>();
    get(key: string): string | null { return this.data.get(key) ?? null; }
    put(key: string, value: string): void { this.data.set(key, value); }
    delete(key: string): void { this.data.delete(key); }
    listKeys(prefix?: string): string[] {
        return [...this.data.keys()].filter(k => !prefix || k.startsWith(prefix));
    }
}

/** Mock transport returning canned responses keyed by URL substring. */
class MockTransport implements Transport {
    private responses: Map<string, TransportResponse> = new Map();

    respond(urlPattern: string, status: number, body: unknown): void {
        this.responses.set(urlPattern, {
            status,
            headers: {},
            body: typeof body === "string" ? body : JSON.stringify(body),
        });
    }

    async fetch(
        url: string,
        _method: string,
        _headers: Record<string, string>,
        _body: string,
    ): Promise<TransportResponse> {
        for (const [pattern, resp] of this.responses) {
            if (url.includes(pattern)) return resp;
        }
        return { status: 404, headers: {}, body: "Not found" };
    }
}

function simpleHash(data: string): string {
    let h = 0;
    for (let i = 0; i < data.length; i++) {
        h = ((h << 5) - h + data.charCodeAt(i)) | 0;
    }
    return `Qm${Math.abs(h).toString(16)}`;
}

function makeTriple(overrides?: Partial<NextGraphTriple>): NextGraphTriple {
    return {
        subject: "ad4m://subject/1",
        predicate: "ad4m://predicate/knows",
        object: "ad4m://object/1",
        author: "did:key:z6MkTest",
        timestamp: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function makeLink(overrides?: Partial<LinkExpression["data"]>): LinkExpression {
    return {
        author: "did:key:z6MkTest",
        timestamp: "2026-01-01T00:00:00.000Z",
        data: {
            source: "ad4m://subject/1",
            target: "ad4m://object/1",
            predicate: "ad4m://predicate/knows",
            ...overrides,
        },
        proof: { signature: "", key: "" },
    };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let mockTransport: MockTransport;

function setup(): void {
    initStorage(new MockStorage());
    mockTransport = new MockTransport();
    initTransport(mockTransport);
    store.initStore(simpleHash);
    resetKnownTriples();
    api.setGatewayUrl("http://mock-gateway:7779");
}

// ---------------------------------------------------------------------------
// Tests — folding the authoritative native set
// ---------------------------------------------------------------------------

describe("sync: performSync folds the native CRDT projection", () => {
    beforeEach(setup);

    it("binds the local revision to the native revision", async () => {
        mockTransport.respond("/sync", 200, {
            revision: "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJJJJKKKK", // 44-char native CID
            triples: [makeTriple()],
            unchanged: false,
        });

        await performSync();
        assert.equal(store.getRevision(), "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJJJJKKKK");
    });

    it("applies additions present in the native fold but absent locally", async () => {
        mockTransport.respond("/sync", 200, {
            revision: "rev-native-1",
            triples: [makeTriple()],
            unchanged: false,
        });

        const diff = await performSync();

        assert.equal(diff.additions.length, 1);
        assert.equal(diff.removals.length, 0);
        assert.equal(diff.additions[0].data.source, "ad4m://subject/1");
        assert.equal(diff.additions[0].data.target, "ad4m://object/1");
        assert.equal(store.allLinks().links.length, 1);
    });

    it("detects removals: known locally but absent from the native fold", async () => {
        // Seed local cache with a link + mark its triple known.
        const link = makeLink({ source: "ad4m://old" });
        store.putLink(link);
        markTriplesKnown([linkToTriple(link)]);
        assert.equal(store.allLinks().links.length, 1);

        // Native fold no longer contains it → removal, carrying the original.
        mockTransport.respond("/sync", 200, {
            revision: "rev-native-2",
            triples: [],
            unchanged: false,
        });

        const diff = await performSync();

        assert.equal(diff.additions.length, 0);
        assert.equal(diff.removals.length, 1);
        assert.equal(diff.removals[0].data.source, "ad4m://old");
        // The removal carries the ORIGINAL link content (author preserved).
        assert.equal(diff.removals[0].author, "did:key:z6MkTest");
        assert.equal(store.allLinks().links.length, 0);
    });

    it("returns empty diff and does not re-add when native head is unchanged", async () => {
        store.setRevision("rev-native-head");
        mockTransport.respond("/sync", 200, {
            revision: "rev-native-head",
            triples: [],
            unchanged: true,
        });

        const diff = await performSync();
        assert.equal(diff.additions.length, 0);
        assert.equal(diff.removals.length, 0);
    });

    it("does not re-add a triple already folded (idempotent across syncs)", async () => {
        const triple = makeTriple();
        mockTransport.respond("/sync", 200, {
            revision: "rev-a",
            triples: [triple],
            unchanged: false,
        });

        const diff1 = await performSync();
        assert.equal(diff1.additions.length, 1);

        // Same authoritative set on the next cycle → no new additions.
        const diff2 = await performSync();
        assert.equal(diff2.additions.length, 0);
        assert.equal(diff2.removals.length, 0);
    });

    it("returns an empty diff (no fake full-fetch) when the gateway errors", async () => {
        mockTransport.respond("/sync", 500, "Internal error");

        const diff = await performSync();
        assert.equal(diff.additions.length, 0);
        assert.equal(diff.removals.length, 0);
        // No fabricated full-sync-<timestamp> revision was written.
        assert.equal(store.getRevision(), null);
    });
});
