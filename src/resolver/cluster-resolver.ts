import type { ClusterStores } from '../contracts/index.js';
import type { Entity } from '../types/entity.js';
import type { Artifact } from '../types/artifact.js';
import type { IndexRecord } from '../types/index-record.js';
import type { ProvenanceEvent } from '../types/provenance-event.js';
import type { Receipt } from '../types/receipt.js';
import { parseClusterUri } from '../uri/cluster-uri.js';
import { mapConcurrent } from '../util/concurrency.js';

/**
 * The resolved object returned by the resolver.
 * Always includes the URI and the owner store name.
 */
export type ResolvedObject =
    | { kind: 'entity'; uri: string; store: 'canonical'; object: Entity }
    | { kind: 'artifact'; uri: string; store: 'artifact'; object: Artifact }
    | { kind: 'index-record'; uri: string; store: 'index'; object: IndexRecord }
    | { kind: 'event'; uri: string; store: 'ledger'; object: ProvenanceEvent }
    | { kind: 'receipt'; uri: string; store: 'receipt'; object: Receipt };

/**
 * A well-formed cluster URI whose owner store holds no such object. The CLI's
 * `resolve` surfaces it as `RESOLVE_NOT_FOUND`, exit 1, with a hint.
 *
 * Resolver-layer error (extends Error, not ClusterError). Carries the code /
 * remediationHint / retryable fields that the CLI exit-code map and the MCP
 * boundary read; before it did, the CLI printed no hint.
 */
export class ResolveError extends Error {
    public readonly code = 'RESOLVE_NOT_FOUND';
    public readonly remediationHint: string =
        'The cluster URI does not resolve. Confirm the store name and ID with `db-cluster find <query>`.';
    public readonly retryable: boolean = false;
    constructor(
        public readonly uri: string,
        message: string,
    ) {
        super(message);
        this.name = 'ResolveError';
    }
}

/**
 * Resolve a single cluster URI directly against the provided owner stores.
 * Shared by {@link ClusterResolver} and {@link ClusterKernel.resolveObject}
 * without instantiating a raw resolver outside the SDK boundary (R3).
 *
 * @param stores - Cluster store bundle.
 * @param uri - Cluster URI (`cluster://<store>/<id>`).
 * @returns Resolved owner-store object envelope.
 */
export async function resolveFromStores(stores: ClusterStores, uri: string): Promise<ResolvedObject> {
    const parsed = parseClusterUri(uri);
    switch (parsed.store) {
        case 'canonical': {
            const entity = await stores.canonical.get(parsed.id);
            if (!entity) throw new ResolveError(parsed.raw, `Entity not found: ${parsed.id}`);
            return { kind: 'entity', uri: parsed.raw, store: 'canonical', object: entity };
        }
        case 'artifact': {
            const artifact = await stores.artifact.get(parsed.id);
            if (!artifact) throw new ResolveError(parsed.raw, `Artifact not found: ${parsed.id}`);
            return { kind: 'artifact', uri: parsed.raw, store: 'artifact', object: artifact };
        }
        case 'index': {
            const record = await stores.index.get(parsed.id);
            if (!record) throw new ResolveError(parsed.raw, `Index record not found: ${parsed.id}`);
            return { kind: 'index-record', uri: parsed.raw, store: 'index', object: record };
        }
        case 'ledger': {
            const event = await stores.ledger.getEvent(parsed.id);
            if (!event) throw new ResolveError(parsed.raw, `Provenance event not found: ${parsed.id}`);
            return { kind: 'event', uri: parsed.raw, store: 'ledger', object: event };
        }
        case 'receipt': {
            const receipt = await stores.ledger.getReceipt(parsed.id);
            if (!receipt) throw new ResolveError(parsed.raw, `Receipt not found: ${parsed.id}`);
            return { kind: 'receipt', uri: parsed.raw, store: 'receipt', object: receipt };
        }
    }
}

/**
 * ClusterResolver — resolves cluster URIs to their owner-store objects.
 *
 * Resolution always goes to the owner store. Never the index.
 * If the URI points to a missing object, throws ResolveError.
 */
export class ClusterResolver {
    constructor(private readonly stores: ClusterStores) { }

    /**
     * Resolve a single cluster URI to its owner-store object.
     */
    async resolve(uri: string): Promise<ResolvedObject> {
        return resolveFromStores(this.stores, uri);
    }

    /**
     * Resolve multiple URIs. Returns results in the same order.
     * Throws on the first unresolvable URI.
     */
    async resolveAll(uris: string[]): Promise<ResolvedObject[]> {
        const outcomes = await mapConcurrent(
            uris,
            8,
            async (uri): Promise<{ ok: true; value: ResolvedObject } | { ok: false; err: unknown }> => {
                try {
                    return { ok: true, value: await this.resolve(uri) };
                } catch (err) {
                    return { ok: false, err };
                }
            },
        );
        const results: ResolvedObject[] = [];
        for (const outcome of outcomes) {
            if (!outcome.ok) throw outcome.err;
            results.push(outcome.value);
        }
        return results;
    }

    /**
     * Try to resolve a URI. Returns null instead of throwing on missing objects.
     */
    async tryResolve(uri: string): Promise<ResolvedObject | null> {
        try {
            return await this.resolve(uri);
        } catch (err) {
            if (err instanceof ResolveError) return null;
            throw err;
        }
    }
}
