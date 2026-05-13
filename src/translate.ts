/**
 * Link ↔ NextGraph triple translation.
 *
 * Converts between AD4M LinkExpression objects and NextGraph SPARQL-style
 * triples. Each LinkExpression maps to a single triple with metadata
 * (author, timestamp, proof) stored alongside.
 *
 * No ad4m:host imports. Pure translation logic.
 */

import type { LinkExpression, PerspectiveDiff } from "./types.js";
import type { NextGraphTriple } from "./nextgraph-api.js";

// ---------------------------------------------------------------------------
// URI encoding
// ---------------------------------------------------------------------------

/**
 * Ensure a value is a valid URI for SPARQL. If it doesn't look like a URI,
 * wrap it in a literal namespace.
 */
function ensureUri(value: string): string {
    if (!value) return "urn:ad4m:empty";
    // Already a URI-like string
    if (value.includes("://") || value.startsWith("urn:") || value.startsWith("did:")) {
        return value;
    }
    // Wrap bare strings as literals
    return `literal://string:${encodeURIComponent(value)}`;
}

/**
 * Decode a potentially-wrapped literal URI back to a string.
 */
function decodeUri(uri: string): string {
    if (uri === "urn:ad4m:empty") return "";
    if (uri.startsWith("literal://string:")) {
        return decodeURIComponent(uri.slice("literal://string:".length));
    }
    return uri;
}

// ---------------------------------------------------------------------------
// Link → Triple
// ---------------------------------------------------------------------------

/**
 * Convert a LinkExpression to a NextGraphTriple.
 */
export function linkToTriple(link: LinkExpression): NextGraphTriple {
    return {
        subject: ensureUri(link.data.source),
        predicate: ensureUri(link.data.predicate || ""),
        object: ensureUri(link.data.target),
        author: link.author,
        timestamp: link.timestamp,
        signature: link.proof?.signature || "",
        key: link.proof?.key || "",
    };
}

/**
 * Convert a PerspectiveDiff to addition/removal triple arrays.
 */
export function diffToTriples(diff: PerspectiveDiff): {
    additions: NextGraphTriple[];
    removals: NextGraphTriple[];
} {
    return {
        additions: diff.additions.map(linkToTriple),
        removals: diff.removals.map(linkToTriple),
    };
}

// ---------------------------------------------------------------------------
// Triple → Link
// ---------------------------------------------------------------------------

/**
 * Convert a NextGraphTriple to a LinkExpression.
 */
export function tripleToLink(triple: NextGraphTriple): LinkExpression {
    return {
        author: triple.author || "did:ng:unknown",
        timestamp: triple.timestamp || new Date().toISOString(),
        data: {
            source: decodeUri(triple.subject),
            target: decodeUri(triple.object),
            predicate: decodeUri(triple.predicate) || undefined,
        },
        proof: {
            signature: triple.signature || "",
            key: triple.key || "",
        },
    };
}

/**
 * Convert an array of triples to a PerspectiveDiff (all as additions).
 */
export function triplesToDiff(
    additions: NextGraphTriple[],
    removals: NextGraphTriple[] = [],
): PerspectiveDiff {
    return {
        additions: additions.map(tripleToLink),
        removals: removals.map(tripleToLink),
    };
}

// ---------------------------------------------------------------------------
// Diff computation
// ---------------------------------------------------------------------------

/**
 * Compute a canonical key for a triple (for dedup / diff tracking).
 */
export function tripleKey(triple: NextGraphTriple): string {
    return `${triple.subject}|${triple.predicate}|${triple.object}`;
}

/**
 * Compute the diff between a set of known triples and a set of remote triples.
 *
 * Returns additions (remote has, local doesn't) and removals
 * (local has, remote doesn't).
 */
export function computeTripleDiff(
    knownKeys: Set<string>,
    remoteTriples: NextGraphTriple[],
): { additions: NextGraphTriple[]; removals: Set<string> } {
    const remoteKeys = new Set<string>();
    const additions: NextGraphTriple[] = [];

    for (const triple of remoteTriples) {
        const key = tripleKey(triple);
        remoteKeys.add(key);
        if (!knownKeys.has(key)) {
            additions.push(triple);
        }
    }

    const removals = new Set<string>();
    for (const key of knownKeys) {
        if (!remoteKeys.has(key)) {
            removals.add(key);
        }
    }

    return { additions, removals };
}
