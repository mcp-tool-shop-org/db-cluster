/**
 * Wave G8 security & accessibility regression suite.
 *
 * Covers:
 *  - [5c6298c6] PolicyEnforcedKernel.resolveObject + ClusterSDK.resolve/getReceipt
 *  - [c05cd9a1] explainIndex source-store policy + merged redaction + kind visibility
 *  - [f18fa772] scope.kinds visibility, trust-zone visibilityRules, per-node trace
 *               policy & unconditional metadata stripping, store-accurate traceProvenance
 *  - [f8e38508] Trust-zone approvalMode (requiresApproval) across all 6 write gates
 *  - [f2d7fa71] Command/Receipt redaction on all mutation & write-helper returns
 *  - [2a4ff6ab] & [ded046b4] Dashboard non-color cues, live-region copy status, role="alert"
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLocalCluster } from '../src/adapters/local/index.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import { ProvenanceMissingError } from '../src/kernel/errors.js';
import { PolicyEnforcedKernel, PolicyDeniedError } from '../src/kernel/policy-enforced-kernel.js';
import type { PolicyContext } from '../src/kernel/policy-enforced-kernel.js';
import { recordProvenance } from '../src/kernel/provenance.js';
import { checkVisibility, matchVisibilityRule } from '../src/policy/policy-engine.js';
import { DEFAULT_TRUST_ZONES } from '../src/policy/default-policies.js';
import { REDACTED } from '../src/policy/redactor.js';
import { ResolveError } from '../src/resolver/cluster-resolver.js';
import { ClusterSDK } from '../src/sdk/cluster-sdk.js';
import type { ClusterStores } from '../src/contracts/index.js';
import type { Artifact } from '../src/types/artifact.js';
import type { Entity } from '../src/types/entity.js';
import type { IndexRecord } from '../src/types/index-record.js';
import type { ProvenanceEvent } from '../src/types/provenance-event.js';
import type { Receipt } from '../src/types/receipt.js';
import type {
    Capability,
    Policy,
    PolicyMatch,
    Principal,
    RedactionRule,
    TrustZone,
    VisibilityRule,
} from '../src/types/policy.js';

const reader: Principal = { id: 'reader-1', name: 'Reader', roles: ['reader'], trustZone: 'internal' };

const ALL_CAPABILITIES: Capability[] = [
    'discover_existence', 'read_owner_truth', 'read_derivative', 'trace_provenance',
    'propose_mutation', 'validate_command', 'approve_command', 'reject_command',
    'commit_command', 'compensate_command', 'read_receipts', 'read_command', 'explain_retrieval',
];

const ALL_VISIBLE: VisibilityRule = {
    id: 'all-visible',
    scope: { stores: ['*'] },
    existenceVisible: true,
    emitPlaceholder: false,
};

function allow(
    id: string,
    capabilities: Capability[],
    match: Partial<PolicyMatch> = {},
    priority = 20,
    redaction?: RedactionRule,
): Policy {
    return {
        id,
        name: id,
        priority,
        match: { principals: ['reader'], capabilities, ...match },
        decision: 'allow',
        reason: `${id} grants it.`,
        ...(redaction ? { redaction } : {}),
    };
}

function deny(id: string, capabilities: Capability[], match: Partial<PolicyMatch> = {}, priority = 10): Policy {
    return {
        id,
        name: id,
        priority,
        match: { principals: ['reader'], capabilities, ...match },
        decision: 'deny',
        reason: `${id} refuses it.`,
    };
}

function strip(target: RedactionRule['target']): RedactionRule {
    return { id: `strip-${target}`, target, behavior: 'strip', reason: `${target} withheld.` };
}

interface Fixture {
    dir: string;
    stores: ClusterStores;
    raw: ClusterKernel;
    entity: Entity;
    secretEntity: Entity;
    artifact: Artifact;
    receipt: Receipt;
    ledgerEvent: ProvenanceEvent;
    entityUri: string;
    secretUri: string;
    artifactUri: string;
    receiptUri: string;
    ledgerUri: string;
    entityIndex: IndexRecord;
    artifactIndex: IndexRecord;
    ledgerIndex: IndexRecord;
}

const dirs: string[] = [];

afterEach(() => {
    for (const d of dirs.splice(0)) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
});

async function seed(): Promise<Fixture> {
    const dir = mkdtempSync(join(tmpdir(), 'wave-g8-'));
    dirs.push(dir);
    const stores = createLocalCluster(dir);
    const raw = new ClusterKernel(stores, { dataDir: dir });

    const { entity, receipt } = await raw.createEntity({
        kind: 'concept',
        name: 'Zebra Handbook',
        attributes: { habitat: 'savanna', secretCode: 'Z-99' },
        actorId: 'operator',
    });
    const { entity: secretEntity } = await raw.createEntity({
        kind: 'secret',
        name: 'Classified Dossier',
        attributes: { clearance: 'top-secret' },
        actorId: 'operator',
    });
    const { artifact } = await raw.ingestArtifact({
        filename: 'zebra.md',
        content: Buffer.from('zebra stripes are unique to each animal'),
        mimeType: 'text/markdown',
        actorId: 'operator',
    });
    await raw.linkEvidence({ artifactId: artifact.id, entityId: entity.id, actorId: 'operator' });

    const ledgerEvent = await recordProvenance(
        stores.ledger,
        'audit_note',
        'operator',
        entity.id,
        'canonical',
        { note: 'internal audit' },
    );
    const ledgerIndex = await stores.index.index({
        sourceId: ledgerEvent.id,
        sourceStore: 'ledger',
        text: 'audit note entry',
        metadata: { tag: 'audit' },
    });

    const entityRecords = await stores.index.search({ text: 'Zebra Handbook' });
    const artifactRecords = await stores.index.search({ text: 'zebra.md' });
    const entityIndex = entityRecords.find((r) => r.sourceId === entity.id)!;
    const artifactIndex = artifactRecords.find((r) => r.sourceId === artifact.id)!;

    return {
        dir,
        stores,
        raw,
        entity,
        secretEntity,
        artifact,
        receipt,
        ledgerEvent,
        entityUri: `cluster://canonical/${entity.id}`,
        secretUri: `cluster://canonical/${secretEntity.id}`,
        artifactUri: `cluster://artifact/${artifact.id}`,
        receiptUri: `cluster://receipt/${receipt.id}`,
        ledgerUri: `cluster://ledger/${ledgerEvent.id}`,
        entityIndex,
        artifactIndex,
        ledgerIndex,
    };
}

function policed(
    f: Fixture,
    policies: Policy[],
    opts: { context?: Partial<PolicyContext>; visibilityRules?: VisibilityRule[]; trustZones?: TrustZone[] } = {},
): PolicyEnforcedKernel {
    return new PolicyEnforcedKernel(
        f.stores,
        { principal: reader, ...opts.context },
        { policies, visibilityRules: opts.visibilityRules ?? [ALL_VISIBLE], trustZones: opts.trustZones, dataDir: f.dir },
    );
}

async function denialOf(p: Promise<unknown>): Promise<PolicyDeniedError> {
    try {
        await p;
    } catch (err) {
        if (err instanceof PolicyDeniedError) return err;
        throw err;
    }
    throw new Error('expected PolicyDeniedError');
}

// ─── [5c6298c6] resolveObject & ClusterSDK.resolve / getReceipt ───────────

describe('[5c6298c6] PolicyEnforcedKernel.resolveObject & ClusterSDK.resolve/getReceipt', () => {
    it('ClusterKernel.resolveObject resolves URIs directly across stores', async () => {
        const f = await seed();
        const resolved = await f.raw.resolveObject(f.entityUri);
        expect(resolved.store).toBe('canonical');
        if (resolved.store === 'canonical') {
            expect(resolved.object.id).toBe(f.entity.id);
        }
    });

    it('enforces store-specific capabilities across all 5 URI stores', async () => {
        const f = await seed();
        const noAccess = policed(f, []);
        expect((await denialOf(noAccess.resolveObject(f.entityUri))).decision.capability).toBe('read_owner_truth');
        expect((await denialOf(noAccess.resolveObject(f.artifactUri))).decision.capability).toBe('read_owner_truth');
        expect((await denialOf(noAccess.resolveObject(`cluster://index/${f.entityIndex.id}`))).decision.capability).toBe('read_derivative');
        expect((await denialOf(noAccess.resolveObject(f.receiptUri))).decision.capability).toBe('read_receipts');
        expect((await denialOf(noAccess.resolveObject(f.ledgerUri))).decision.capability).toBe('trace_provenance');
    });

    it('closes per-resource existence oracle and handles missing objects cleanly', async () => {
        const f = await seed();
        const withPerResourceDeny = policed(f, [
            allow('read-canonical', ['read_owner_truth'], { stores: ['canonical'] }, 5),
            deny('deny-secret', ['read_owner_truth'], { kinds: ['secret'] }, 10),
        ]);
        const denied = await denialOf(withPerResourceDeny.resolveObject('cluster://canonical/does-not-exist'));
        expect(denied.decision.matchedPolicyId).toBe('__refined_deny');

        const allowOnly = policed(f, [allow('read-canonical', ['read_owner_truth'], { stores: ['canonical'] })]);
        await expect(allowOnly.resolveObject('cluster://canonical/does-not-exist')).rejects.toBeInstanceOf(ResolveError);
    });

    it('applies visibility rules (ResolveError when hidden silently, PolicyDeniedError when placeholder)', async () => {
        const f = await seed();
        const silentHide: VisibilityRule = {
            id: 'silent-hide',
            scope: { stores: ['canonical'], kinds: ['secret'] },
            existenceVisible: false,
            emitPlaceholder: false,
        };
        const placeholderHide: VisibilityRule = {
            id: 'placeholder-hide',
            scope: { stores: ['canonical'], kinds: ['secret'] },
            existenceVisible: false,
            emitPlaceholder: true,
        };
        const kSilent = policed(f, [allow('all', ALL_CAPABILITIES)], { visibilityRules: [silentHide, ALL_VISIBLE] });
        await expect(kSilent.resolveObject(f.secretUri)).rejects.toBeInstanceOf(ResolveError);

        const kPlaceholder = policed(f, [allow('all', ALL_CAPABILITIES)], { visibilityRules: [placeholderHide, ALL_VISIBLE] });
        const err = await denialOf(kPlaceholder.resolveObject(f.secretUri));
        expect(err.decision.matchedPolicyId).toBe('__visibility_deny');
    });

    it('enforces source-store capability and source visibility when resolving index URIs', async () => {
        const f = await seed();
        const indexUri = `cluster://index/${f.entityIndex.id}`;
        const ledgerIndexUri = `cluster://index/${f.ledgerIndex.id}`;

        // Only read_derivative -> denied when resolving canonical-backed or ledger-backed index records
        const derivOnly = policed(f, [allow('deriv', ['read_derivative'])]);
        expect((await denialOf(derivOnly.resolveObject(indexUri))).decision.capability).toBe('read_owner_truth');
        expect((await denialOf(derivOnly.resolveObject(ledgerIndexUri))).decision.capability).toBe('trace_provenance');

        // Hidden source (silent vs placeholder)
        const hideSilent: VisibilityRule = {
            id: 'hide-src-silent',
            scope: { stores: ['canonical'], uris: [f.entityUri] },
            existenceVisible: false,
            emitPlaceholder: false,
        };
        const hidePlaceholder: VisibilityRule = {
            id: 'hide-src-placeholder',
            scope: { stores: ['canonical'], uris: [f.entityUri] },
            existenceVisible: false,
            emitPlaceholder: true,
        };
        await expect(
            policed(f, [allow('all', ALL_CAPABILITIES)], { visibilityRules: [hideSilent, ALL_VISIBLE] }).resolveObject(indexUri),
        ).rejects.toBeInstanceOf(ResolveError);

        const err = await denialOf(
            policed(f, [allow('all', ALL_CAPABILITIES)], { visibilityRules: [hidePlaceholder, ALL_VISIBLE] }).resolveObject(indexUri),
        );
        expect(err.decision.matchedPolicyId).toBe('__visibility_deny');
    });

    it('applies per-store redaction across all 5 stores and returns unredacted when no rules apply', async () => {
        const f = await seed();
        const clean = policed(f, [allow('all', ALL_CAPABILITIES)]);
        const plain = await clean.resolveObject(f.entityUri);
        expect(plain.store === 'canonical' && plain.object.attributes).toEqual({ habitat: 'savanna', secretCode: 'Z-99' });

        const canonicalRes = await policed(f, [allow('c', ['read_owner_truth'], {}, 20, strip('entity_attributes'))])
            .resolveObject(f.entityUri);
        expect(canonicalRes.store === 'canonical' && canonicalRes.object.attributes).toEqual({});

        const artifactRes = await policed(f, [allow('a', ['read_owner_truth'], {}, 20, strip('artifact_content'))])
            .resolveObject(f.artifactUri);
        expect(artifactRes.store === 'artifact' && artifactRes.object.storagePath).toBe(REDACTED);

        const receiptRes = await policed(f, [allow('r', ['read_receipts'], {}, 20, strip('receipt_details'))])
            .resolveObject(f.receiptUri);
        expect(receiptRes.store === 'receipt' && receiptRes.object.resultSummary).toBe(REDACTED);

        const ledgerRes = await policed(f, [allow('l', ['trace_provenance'], {}, 20, strip('provenance_actors'))])
            .resolveObject(f.ledgerUri);
        expect(ledgerRes.store === 'ledger' && ledgerRes.object.actorId).toBe(REDACTED);

        const indexRes = await policed(f, [
            allow('idx', ['read_derivative', 'read_owner_truth'], {}, 20, strip('entity_name')),
        ]).resolveObject(`cluster://index/${f.entityIndex.id}`);
        expect(indexRes.store).toBe('index');
        if (indexRes.store === 'index') {
            expect(indexRes.object.text).toBe(REDACTED);
        }
    });

    it('ClusterSDK.resolve routes through PolicyEnforcedKernel and getReceipt propagates PolicyDeniedError', async () => {
        const f = await seed();
        const deniedSdk = new ClusterSDK({
            clusterDir: f.dir,
            principal: reader,
            policies: [allow('only-deriv', ['read_derivative'])],
            visibilityRules: [ALL_VISIBLE],
        });
        try {
            await expect(deniedSdk.resolve(f.entityUri)).rejects.toBeInstanceOf(PolicyDeniedError);
            await expect(deniedSdk.getReceipt(f.receipt.id)).rejects.toBeInstanceOf(PolicyDeniedError);
        } finally {
            await deniedSdk.close();
        }

        const allowedSdk = new ClusterSDK({
            clusterDir: f.dir,
            principal: reader,
            policies: [
                allow('read-ent', ['read_owner_truth'], { stores: ['canonical'] }, 20, strip('entity_attributes')),
                allow('read-art', ['read_owner_truth'], { stores: ['artifact'] }, 20, strip('artifact_content')),
                allow('read-rcpt', ['read_receipts'], { stores: ['ledger'] }, 20, strip('receipt_details')),
            ],
            visibilityRules: [ALL_VISIBLE],
        });
        try {
            const ent = await allowedSdk.resolve(f.entityUri);
            expect(ent.store).toBe('canonical');
            expect((ent.object as Entity).attributes).toEqual({});

            const art = await allowedSdk.resolve(f.artifactUri);
            expect(art.store).toBe('artifact');
            expect((art.object as Record<string, unknown>).storagePath).toBeUndefined();

            const rcpt = await allowedSdk.getReceipt(f.receipt.id);
            expect(rcpt?.resultSummary).toBe(REDACTED);
            expect(await allowedSdk.getReceipt('non-existent-receipt')).toBeNull();
        } finally {
            await allowedSdk.close();
        }

        // Unpoliced SDK still resolves via ClusterResolver directly
        const rawSdk = new ClusterSDK({ clusterDir: f.dir });
        try {
            const resolved = await rawSdk.resolve(f.entityUri);
            expect(resolved.store).toBe('canonical');
        } finally {
            await rawSdk.close();
        }
    });
});

// ─── [c05cd9a1] explainIndex source-store policy & merged redaction ───────

describe('[c05cd9a1] explainIndex enforces source-store policy and merges source redaction', () => {
    it('withholds sourceObject when caller holds explain_retrieval without source store read permission', async () => {
        const f = await seed();
        const k = policed(f, [allow('explain-only', ['explain_retrieval'])]);
        for (const rec of [f.entityIndex, f.artifactIndex, f.ledgerIndex]) {
            const exp = await k.explainIndex(rec.id);
            expect(exp.sourceObject).toBeNull();
            expect(exp.sourceExists).toBe(false);
        }
    });

    it('merges explain_retrieval redaction with source-policy redaction across canonical, artifact, and ledger', async () => {
        const f = await seed();
        const k = policed(f, [
            allow('explain', ['explain_retrieval'], { stores: ['index'] }, 20),
            allow('src-canonical', ['read_owner_truth'], { stores: ['canonical'] }, 20, strip('entity_attributes')),
            allow('src-artifact', ['read_owner_truth'], { stores: ['artifact'] }, 20, strip('artifact_content')),
            allow('src-ledger', ['trace_provenance'], { stores: ['ledger'] }, 20, strip('provenance_actors')),
        ]);
        const entExp = await k.explainIndex(f.entityIndex.id);
        expect((entExp.sourceObject as Entity).attributes).toEqual({});

        const artExp = await k.explainIndex(f.artifactIndex.id);
        expect((artExp.sourceObject as Artifact).storagePath).toBe(REDACTED);

        const ledExp = await k.explainIndex(f.ledgerIndex.id);
        expect((ledExp.sourceObject as ProvenanceEvent).actorId).toBe(REDACTED);
    });

    it('enforces kind-scoped visibility on explainIndex and fails closed on non-source stores', async () => {
        const f = await seed();
        const secretRecs = await f.stores.index.search({ text: 'Classified Dossier' });
        const hideSecret: VisibilityRule = {
            id: 'hide-secret',
            scope: { stores: ['canonical'], kinds: ['secret'] },
            existenceVisible: false,
            emitPlaceholder: false,
        };
        const k = policed(f, [allow('all', ALL_CAPABILITIES)], { visibilityRules: [hideSecret, ALL_VISIBLE] });
        const secretExp = await k.explainIndex(secretRecs[0].id);
        expect(secretExp.sourceObject).toBeNull();
        expect(secretExp.sourceExists).toBe(false);

        const normalExp = await k.explainIndex(f.entityIndex.id);
        expect((normalExp.sourceObject as Entity).id).toBe(f.entity.id);

        // Synthetic index-backed index record hits the fail-closed non-source branch
        const selfIndexRec = await f.stores.index.index({
            sourceId: f.entityIndex.id,
            sourceStore: 'index',
            text: 'synthetic index self-ref',
            metadata: {},
        });
        const selfExp = await k.explainIndex(selfIndexRec.id);
        expect(selfExp.sourceObject).toBeNull();
    });
});

// ─── [f18fa772] scope.kinds, trust-zone visibility, per-node trace & metadata ─

describe('[f18fa772] scope.kinds visibility, trust-zone visibilityRules, and trace enforcement', () => {
    it('matchVisibilityRule and checkVisibility enforce scope.kinds', () => {
        expect(matchVisibilityRule(undefined, undefined, [ALL_VISIBLE])).toBeUndefined();
        expect(checkVisibility(undefined, undefined, [ALL_VISIBLE])).toEqual({
            existenceVisible: false,
            emitPlaceholder: false,
        });

        const hideSecret: VisibilityRule = {
            id: 'hide-secret',
            scope: { stores: ['canonical'], kinds: ['secret'] },
            existenceVisible: false,
            emitPlaceholder: true,
        };
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [hideSecret, ALL_VISIBLE], 'secret'))
            .toEqual({ existenceVisible: false, emitPlaceholder: true });
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [hideSecret, ALL_VISIBLE], 'concept'))
            .toEqual({ existenceVisible: true, emitPlaceholder: false });
        // Missing kind conservatively triggers hide rule in checkVisibility
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [hideSecret, ALL_VISIBLE]))
            .toEqual({ existenceVisible: false, emitPlaceholder: true });
        // Non-conservative match skips hide rule when kind is unknown
        expect(matchVisibilityRule('cluster://canonical/e1', 'canonical', [hideSecret, ALL_VISIBLE], undefined, {
            conservativeHideOnMissingKind: false,
        })?.id).toBe('all-visible');

        // Disclosing rule with scope.kinds fails closed when kind is missing or mismatched
        const allowPublic: VisibilityRule = {
            id: 'allow-public',
            scope: { stores: ['canonical'], kinds: ['public'] },
            existenceVisible: true,
            emitPlaceholder: false,
        };
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [allowPublic], 'public').existenceVisible).toBe(true);
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [allowPublic], 'secret').existenceVisible).toBe(false);
        expect(checkVisibility('cluster://canonical/e1', 'canonical', [allowPublic]).existenceVisible).toBe(false);
    });

    it('traceObject and traceBundle enforce per-node policy, per-node redaction, trust-zone visibility, and strip metadata unconditionally', async () => {
        const f = await seed();
        const bundle = await f.raw.retrieveBundle('zebra');

        // 1. Unconditional metadata stripping even with zero redaction rules
        const plainKernel = policed(f, [allow('trace', ['trace_provenance'])]);
        const plainGraph = await plainKernel.traceObject(f.entityUri, { direction: 'bidirectional' });
        expect(plainGraph.nodes.length).toBeGreaterThan(0);
        for (const node of plainGraph.nodes) {
            expect(node.metadata).toBeUndefined();
        }
        const plainBundleGraph = await plainKernel.traceBundle(bundle);
        for (const node of plainBundleGraph.nodes) {
            expect(node.metadata).toBeUndefined();
        }

        // 2. Per-node cross-store policy deny hides artifact nodes even when root entity is allowed
        const noArtifactTrace = policed(f, [
            allow('trace-all', ['trace_provenance'], {}, 20),
            deny('deny-artifact-trace', ['trace_provenance'], { stores: ['artifact'] }, 10),
        ]);
        const restrictedGraph = await noArtifactTrace.traceObject(f.entityUri, { direction: 'bidirectional' });
        expect(JSON.stringify(restrictedGraph)).not.toContain(f.artifactUri);
        expect(restrictedGraph.nodes.some((n) => n.label === '[Access restricted]')).toBe(true);

        const restrictedBundle = await noArtifactTrace.traceBundle(bundle);
        expect(JSON.stringify(restrictedBundle)).not.toContain(f.artifactUri);
        await expect(policed(f, []).traceBundle(bundle)).rejects.toBeInstanceOf(PolicyDeniedError);

        // 3. Per-node redaction rule applies to matching store node without leaking raw filename
        const perNodeRedacted = policed(f, [
            allow('trace-root', ['trace_provenance'], { stores: ['canonical', 'ledger', 'index'] }, 20),
            allow('trace-art-redact', ['trace_provenance'], { stores: ['artifact'] }, 15, strip('artifact_filename')),
        ]);
        const perNodeGraph = await perNodeRedacted.traceObject(f.entityUri, { direction: 'bidirectional' });
        const artNode = perNodeGraph.nodes.find((n) => n.uri === f.artifactUri);
        expect(artNode).toBeDefined();
        expect(artNode?.label).not.toContain('zebra.md');
        const perNodeBundle = await perNodeRedacted.traceBundle(bundle);
        const bundleArtNode = perNodeBundle.nodes.find((n) => n.uri === f.artifactUri);
        expect(bundleArtNode?.label).not.toContain('zebra.md');

        // 4. Active trust zone visibilityRules (external-hide-ledger) take effect across checkVisibility, trace, findSources, listStaleRecords
        const externalKernel = policed(
            f,
            [allow('all', ALL_CAPABILITIES)],
            { context: { trustZone: 'external' }, trustZones: DEFAULT_TRUST_ZONES, visibilityRules: [ALL_VISIBLE] },
        );
        expect(externalKernel.checkVisibility(f.ledgerUri, 'ledger').existenceVisible).toBe(false);
        const extGraph = await externalKernel.traceObject(f.entityUri, { direction: 'bidirectional' });
        expect(extGraph.nodes.some((n) => n.ownerStore === 'ledger')).toBe(false);
        const found = await externalKernel.findSources({ query: 'audit note' });
        expect(found.indexRecords.some((r) => r.sourceStore === 'ledger')).toBe(false);
        await f.stores.index.index({ sourceId: 'missing-ledger-ev', sourceStore: 'ledger', text: 'stale ledger', metadata: {} });
        const stale = await externalKernel.listStaleRecords();
        expect(stale.some((r) => r.sourceStore === 'ledger')).toBe(false);
    });

    it('traceProvenance enforces actual subjectStore, trust-zone visibility, redaction, and empty-subject denial', async () => {
        const f = await seed();

        // Missing subject still enforces policy BEFORE surfacing ProvenanceMissingError
        await expect(policed(f, []).traceProvenance('no-events-here')).rejects.toBeInstanceOf(PolicyDeniedError);
        await expect(policed(f, [allow('trace', ['trace_provenance'])]).traceProvenance('no-events-here'))
            .rejects.toBeInstanceOf(ProvenanceMissingError);

        // Artifact subject must be evaluated against ownerStore: 'artifact' (not hardcoded canonical)
        const denyArtifactTrace = policed(f, [
            allow('trace-canonical', ['trace_provenance'], { stores: ['canonical'] }, 20),
            deny('deny-artifact', ['trace_provenance'], { stores: ['artifact'] }, 10),
        ]);
        await expect(denyArtifactTrace.traceProvenance(f.artifact.id)).rejects.toBeInstanceOf(PolicyDeniedError);

        // Trust-zone visibility filters hidden ledger events
        const hideArtifactZone: TrustZone = {
            id: 'hide-art-zone',
            name: 'Hide Artifact Zone',
            defaultCapabilities: [],
            defaultScope: { stores: ['*'] },
            approvalMode: 'auto',
            redactionRules: [],
            visibilityRules: [{
                id: 'hide-art-vis',
                scope: { stores: ['artifact'] },
                existenceVisible: false,
                emitPlaceholder: false,
            }],
        };
        const hiddenTrace = await policed(
            f,
            [allow('trace-all', ['trace_provenance'])],
            { context: { trustZone: 'hide-art-zone' }, trustZones: [hideArtifactZone] },
        ).traceProvenance(f.artifact.id);
        expect(hiddenTrace).toEqual([]);

        // Redaction vs unredacted return
        const redactedEvents = await policed(
            f,
            [allow('trace-redact', ['trace_provenance'], {}, 20, strip('provenance_actors'))],
        ).traceProvenance(f.artifact.id);
        expect(redactedEvents.length).toBeGreaterThan(0);
        expect(redactedEvents[0].actorId).toBe(REDACTED);

        const plainEvents = await policed(f, [allow('trace-plain', ['trace_provenance'])])
            .traceProvenance(f.artifact.id);
        expect(plainEvents.length).toBeGreaterThan(0);
        expect(plainEvents[0].actorId).toBe('operator');
    });
});

// ─── [f8e38508] Trust-zone approvalMode enforcement ───────────────────────

describe('[f8e38508] Trust-zone requiresApproval enforcement across all 6 write gates', () => {
    it('refuses unapproved commitMutation and all direct writes in ai-facing/external zones, allows approved commitMutation', async () => {
        const f = await seed();
        const aiKernel = policed(
            f,
            [allow('all', ALL_CAPABILITIES)],
            { context: { trustZone: 'ai-facing' }, trustZones: DEFAULT_TRUST_ZONES },
        );

        const proposed = await aiKernel.proposeMutation({
            verb: 'update_entity',
            targetStore: 'canonical',
            payload: { entityId: f.entity.id, patch: { attributes: { habitat: 'plains' } } },
            proposedBy: 'ai-agent',
        });
        await aiKernel.validateMutation(proposed.id);

        // Unapproved commit is refused
        const unapprovedErr = await denialOf(aiKernel.commitMutation(proposed.id, 'ai-agent'));
        expect(unapprovedErr.decision.matchedPolicyId).toBe('__trust_zone_approval_required');

        // Explicit approval unlocks commitMutation
        await aiKernel.approveMutation(proposed.id, 'human-operator', 'reviewed');
        const committed = await aiKernel.commitMutation(proposed.id, 'ai-agent');
        expect(committed.command.status).toBe('committed');

        // Direct auto-commit writes are all refused when requiresApproval is true
        for (const call of [
            () => aiKernel.compensateMutation(proposed.id, 'ai-agent', 'revert'),
            () => aiKernel.ingestArtifact({
                filename: 'blocked.txt',
                content: Buffer.from('blocked'),
                mimeType: 'text/plain',
                actorId: 'ai-agent',
            }),
            () => aiKernel.createEntity({
                kind: 'concept',
                name: 'Blocked Entity',
                attributes: {},
                actorId: 'ai-agent',
            }),
            () => aiKernel.linkEvidence({ artifactId: f.artifact.id, entityId: f.entity.id, actorId: 'ai-agent' }),
            () => aiKernel.rebuildIndex('ai-agent'),
        ]) {
            const err = await denialOf(call());
            expect(err.decision.matchedPolicyId).toBe('__trust_zone_approval_required');
        }
    });
});

// ─── [f2d7fa71] Mutation & write-helper return redaction ──────────────────

describe('[f2d7fa71] Mutation lifecycle and write-helper returns apply command/receipt redaction', () => {
    it('redacts returned Command payloads and Receipt details across all 6 lifecycle verbs and 3 write helpers', async () => {
        const f = await seed();
        const redactionZone: TrustZone = {
            id: 'redacted-writes',
            name: 'Redacted Writes',
            defaultCapabilities: [],
            defaultScope: { stores: ['*'] },
            approvalMode: 'auto',
            redactionRules: [strip('command_payload'), strip('receipt_details')],
            visibilityRules: [],
        };
        const k = policed(
            f,
            [allow('all', ALL_CAPABILITIES)],
            { context: { trustZone: 'redacted-writes' }, trustZones: [redactionZone] },
        );

        const proposed = await k.proposeMutation({
            verb: 'update_entity',
            targetStore: 'canonical',
            payload: { entityId: f.entity.id, patch: { attributes: { secret: 'redact-me' } } },
            proposedBy: 'operator',
        });
        expect(proposed.payload).toEqual({});

        const validated = await k.validateMutation(proposed.id);
        expect(validated.payload).toEqual({});

        const approved = await k.approveMutation(proposed.id, 'approver', 'ok');
        expect(approved.payload).toEqual({});

        const committed = await k.commitMutation(proposed.id, 'operator');
        expect(committed.command.payload).toEqual({});
        expect(committed.receipt.resultSummary).toBe(REDACTED);
        expect(committed.receipt.affectedIds).toEqual([]);

        const compensated = await k.compensateMutation(proposed.id, 'operator', 'undo');
        expect(compensated.compensatingCommand.payload).toEqual({});
        expect(compensated.originalCommand.payload).toEqual({});
        expect(compensated.receipt.resultSummary).toBe(REDACTED);

        // rejectMutation redacts returned command payload
        const toReject = await k.proposeMutation({
            verb: 'update_entity',
            targetStore: 'canonical',
            payload: { entityId: f.entity.id, patch: { attributes: { secret: 'nope' } } },
            proposedBy: 'operator',
        });
        const rejected = await k.rejectMutation(toReject.id, 'reviewer', 'rejected');
        expect(rejected.payload).toEqual({});

        // Helper writes redact returned receipts
        const ing = await k.ingestArtifact({
            filename: 'note.txt',
            content: Buffer.from('hello'),
            mimeType: 'text/plain',
            actorId: 'operator',
        });
        expect(ing.receipt.resultSummary).toBe(REDACTED);

        const ent = await k.createEntity({
            kind: 'concept',
            name: 'New Concept',
            attributes: { x: 1 },
            actorId: 'operator',
        });
        expect(ent.receipt.resultSummary).toBe(REDACTED);

        const link = await k.linkEvidence({
            artifactId: ing.artifact.id,
            entityId: ent.entity.id,
            actorId: 'operator',
        });
        expect(link.receipt.resultSummary).toBe(REDACTED);

        // Verify unredacted write path (rules.length === 0) preserves receipt summary
        const plain = policed(f, [allow('all', ALL_CAPABILITIES)]);
        const plainLink = await plain.linkEvidence({
            artifactId: f.artifact.id,
            entityId: f.entity.id,
            actorId: 'operator',
        });
        expect(plainLink.receipt.resultSummary).not.toBe(REDACTED);
        const proposed2 = await plain.proposeMutation({
            verb: 'update_entity',
            targetStore: 'canonical',
            payload: { entityId: f.entity.id, patch: { attributes: { plain: true } } },
            proposedBy: 'operator',
        });
        await plain.validateMutation(proposed2.id);
        await plain.approveMutation(proposed2.id, 'approver', 'ok');
        await plain.commitMutation(proposed2.id, 'operator');
        const plainComp = await plain.compensateMutation(proposed2.id, 'operator', 'plain undo');
        expect(plainComp.receipt.resultSummary).not.toBe(REDACTED);
    });
});

// ─── [2a4ff6ab] & [ded046b4] Dashboard accessibility regressions ───────────

describe('[2a4ff6ab] & [ded046b4] Dashboard non-color cues, live-region announcements, and alert roles', () => {
    const repoRoot = resolve(import.meta.dirname, '..');

    it('dashboard/index.html styles active navigation with non-color bold + underline cue', () => {
        const html = readFileSync(join(repoRoot, 'dashboard/index.html'), 'utf8');
        expect(html).toContain('nav a[aria-current="page"]');
        expect(html).toContain('text-decoration:underline');
        expect(html).toContain('aria-current="page" class="text-ink-100 font-semibold"');
    });

    it('dashboard/ClusterTruthInspector.jsx marks focal timeline items with non-color cues and re-announces copy status', () => {
        const jsx = readFileSync(join(repoRoot, 'dashboard/ClusterTruthInspector.jsx'), 'utf8');
        expect(jsx).toContain("aria-current={onFocal ? 'true' : undefined}");
        expect(jsx).toContain("borderLeft: '3px solid #7fcf9f'");
        expect(jsx).toContain('{onFocal && <Badge kind="ok">focal</Badge>}');
        expect(jsx).toContain('const announceNotice = (msg) =>');
        expect(jsx).toContain('<span role="status" aria-live="polite" aria-atomic="true">{notice}</span>');
    });

    it('dashboard/lib/state-boundary.jsx gives role="alert" to both malformed and unknown-kind error boundaries', () => {
        const jsx = readFileSync(join(repoRoot, 'dashboard/lib/state-boundary.jsx'), 'utf8');
        const matches = jsx.match(/<div role="alert" className="state-error /g) ?? [];
        expect(matches).toHaveLength(2);
    });
});
