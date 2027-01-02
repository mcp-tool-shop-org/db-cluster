import type { ClusterStores } from '../contracts/index.js';
import type { Principal, Capability, PolicyDecision, TrustZone, Policy, VisibilityRule, RedactionRule } from '../types/policy.js';
import type { Entity } from '../types/entity.js';
import type { Artifact } from '../types/artifact.js';
import type { IndexRecord } from '../types/index-record.js';
import type { ProvenanceEvent } from '../types/provenance-event.js';
import type { EvidenceBundle, ResolvedEvidence } from '../types/evidence-bundle.js';
import type { ProvenanceGraph, TraceOptions, ProvenanceNode } from '../types/provenance-graph.js';
import type { Receipt } from '../types/receipt.js';
import type { Command } from '../types/command.js';
import { evaluatePolicy, checkVisibility, matchVisibilityRule } from '../policy/policy-engine.js';
import type { PolicyEngineOptions } from '../policy/policy-engine.js';
import { parseClusterUri } from '../uri/cluster-uri.js';
import { ResolveError, type ResolvedObject } from '../resolver/cluster-resolver.js';
import {
    redactArtifact,
    redactEntity,
    redactCommand,
    redactReceipt,
    redactProvenanceActors,
    redactProvenanceEvent,
    redactGraphNodes,
    redactIndexRecord,
    sanitizeWarnings,
} from '../policy/redactor.js';
import { renderProvenanceLabel, type LabelData } from '../provenance/trace-builder.js';
import { ClusterKernel, type IngestArtifactInput, type CreateEntityInput, type LinkEvidenceInput, type IndexStatusResult, type IndexExplanation, type StaleRecord } from './cluster-kernel.js';
import type {
    KernelOptions,
    FindSourcesInput,
    FindSourcesResult,
    ProposeMutationInput,
    CommitMutationResult,
    CommandLifecycleEnvelope,
} from './cluster-kernel.js';
import type { ClusterKernelInterface } from './cluster-kernel-interface.js';
import { ClusterError, type ClusterErrorCode, NotFoundError } from './errors.js';

// ─── Policy denial error ───────────────────────────────────────────────────

/**
 * Raised by every policy-gated verb on {@link PolicyEnforcedKernel} when
 * the configured policy denies the caller's principal.
 *
 * The carried `decision` payload includes the matched policy id/name,
 * the failing capability, and the reason — consumers branch on
 * `decision.capability` to know WHICH capability would unlock the call.
 *
 * Recovery: either acquire the named capability (operator action — grant
 * the role/scope to the principal) or call a less-privileged sibling
 * verb that the principal IS authorized for.
 */
export class PolicyDeniedError extends ClusterError {
    public readonly code: ClusterErrorCode = 'POLICY_DENIED';
    public readonly remediationHint: string;
    public readonly decision: PolicyDecision;
    constructor(decision: PolicyDecision) {
        super(
            `Policy denied: ${decision.capability} — ${decision.reason} (policy: ${decision.matchedPolicyName})`,
        );
        this.decision = decision;
        // Per-instance remediation pulls the matched capability into the
        // hint so the AI / operator knows which capability to acquire.
        this.remediationHint =
            `Acquire the '${decision.capability}' capability for principal ` +
            `${decision.principalId} (operator action — grant a role/scope that ` +
            `includes it), or call a sibling verb that the principal IS authorized ` +
            `to invoke. Run \`db-cluster policy explain\` to see the active ruleset.`;
        this.name = 'PolicyDeniedError';
    }
}

// ─── Policy context ────────────────────────────────────────────────────────

export interface PolicyContext {
    principal: Principal;
    trustZone?: string;
}

export interface PolicyKernelOptions extends KernelOptions {
    policies: Policy[];
    trustZones?: TrustZone[];
    visibilityRules?: VisibilityRule[];
}

// ─── Policy-enforced kernel ────────────────────────────────────────────────

/**
 * Wraps ClusterKernel with policy enforcement.
 *
 * Policy sits ABOVE existing cluster law:
 * - If policy denies, the operation never reaches the kernel.
 * - If policy allows, the kernel still applies its own validation
 *   (command lifecycle, provenance, owner-store boundaries, etc.).
 * - Policy cannot weaken existing guarantees.
 *
 * KERNEL-C-009 (Wave C1-Amend) — **every wrapped verb on this class
 * can throw {@link PolicyDeniedError}** in addition to whatever the
 * delegated ClusterKernel method would have thrown. Consumers MUST
 * catch and branch on `PolicyDeniedError` separately. The carried
 * `decision.capability` names which capability would unlock the call.
 *
 * Method-level JSDoc lives on {@link ClusterKernelInterface} (verb-parity
 * contract) and on {@link ClusterKernel} (concrete prose). Per-method
 * JSDoc on this wrapper class is intentionally light — the wrapper's
 * job is to delegate after a policy gate.
 *
 * @example
 *   const kernel = new PolicyEnforcedKernel(stores, context, {
 *       policies, dataDir,
 *   });
 *   try {
 *       await kernel.commitMutation(cmd.id, actorId);
 *   } catch (err) {
 *       if (err instanceof PolicyDeniedError) {
 *           console.log('denied:', err.decision.capability);
 *       }
 *   }
 */
export class PolicyEnforcedKernel implements ClusterKernelInterface {
    private readonly kernel: ClusterKernel;
    private readonly policyOptions: PolicyEngineOptions;
    private readonly visibilityRules: VisibilityRule[];

    /**
     * Construct a policy-enforced kernel.
     *
     * KERNEL-C-009 (Wave C1-Amend) — load-bearing side-effects this
     * constructor performs:
     *
     *   1. **Builds its own ClusterKernel** internally
     *      (`new ClusterKernel(stores, policyOptions)`). The
     *      ClusterKernel constructor in turn:
     *      - If `policyOptions.dataDir` is set, instantiates
     *        {@link CommandQueue} which performs filesystem reads
     *        (loading any existing pending-commands.json) and may
     *        throw {@link CommandQueueCorruptError} or
     *        {@link CommandQueuePersistenceLostError}.
     *      - Plans the staging directory at
     *        `${dataDir}/pending-content/` (lazy mkdir on first
     *        proposeMutation call).
     *      - Plans a one-shot orphan-tmp sweep on first staging
     *        access.
     *
     *   2. **Stores the policy bundle** for use by every verb's
     *      `enforce()` call. Every wrapped method can throw
     *      {@link PolicyDeniedError} based on this bundle.
     *
     *   3. **Stores the visibility rules** for the visibility-check
     *      pass on every read verb.
     *
     * Every method on this class (apart from the pure-helper
     * {@link withNextValidActions}) can throw
     * {@link PolicyDeniedError} when the configured policy denies the
     * principal.
     *
     * @param stores - The underlying truth stores.
     * @param context - The {@link PolicyContext} for this kernel
     *                  instance (principal + trust zone).
     * @param policyOptions - {@link PolicyKernelOptions} — policies,
     *                        trust zones, visibility rules, plus the
     *                        inherited {@link KernelOptions.dataDir}.
     * @throws {CommandQueueCorruptError} - via the inner ClusterKernel
     *         constructor when an existing pending-commands.json is
     *         unreadable.
     * @throws {CommandQueuePersistenceLostError} - via the inner
     *         ClusterKernel when the marker file is present but the
     *         pending-commands file is missing.
     */
    constructor(
        stores: ClusterStores,
        private readonly context: PolicyContext,
        policyOptions: PolicyKernelOptions,
    ) {
        this.kernel = new ClusterKernel(stores, policyOptions);
        this.policyOptions = {
            policies: policyOptions.policies,
            trustZones: policyOptions.trustZones,
        };
        this.visibilityRules = policyOptions.visibilityRules ?? [];
    }

    // ─── Policy check helper ─────────────────────────────────────────

    private enforce(capability: Capability, opts?: {
        resourceUri?: string;
        ownerStore?: 'canonical' | 'artifact' | 'index' | 'ledger';
        entityKind?: string;
        commandVerb?: string;
    }): PolicyDecision {
        const decision = evaluatePolicy({
            principal: this.context.principal,
            capability,
            trustZone: this.context.trustZone ?? this.context.principal.trustZone,
            resourceUri: opts?.resourceUri,
            ownerStore: opts?.ownerStore,
            entityKind: opts?.entityKind,
            commandVerb: opts?.commandVerb,
        }, this.policyOptions);

        if (decision.decision === 'deny') {
            throw new PolicyDeniedError(decision);
        }

        return decision;
    }

    /**
     * KERNEL-004 (Wave S2-A2) — validate a caller-supplied target store
     * against the known owner-store union and return it narrowed. A value
     * outside `{canonical, artifact, index, ledger}` (e.g. a forged store
     * crossing the typed boundary from a JSON tool call) is rejected with a
     * fail-closed {@link PolicyDeniedError} carrying a synthetic decision —
     * the same `__*_deny` shape the per-resource oracle guards use. This
     * replaces the prior `targetStore as any` cast that let an unknown store
     * slip into the policy engine where a wildcard `allow` absorbed it.
     */
    private assertOwnerStore(
        store: string,
        capability: Capability,
    ): 'canonical' | 'artifact' | 'index' | 'ledger' {
        if (store === 'canonical' || store === 'artifact' || store === 'index' || store === 'ledger') {
            return store;
        }
        throw new PolicyDeniedError({
            decision: 'deny',
            matchedPolicyId: '__invalid_store_deny',
            matchedPolicyName: 'Invalid target store (fail closed)',
            capability,
            reason:
                `Unknown target store '${store}'. Valid stores are: ` +
                `canonical, artifact, index, ledger.`,
            principalId: this.context.principal.id,
            trustZone: this.context.trustZone ?? this.context.principal.trustZone,
            requiresApproval: false,
        });
    }

    #effectiveVisibilityRules(): VisibilityRule[] {
        const zoneName = this.context.trustZone ?? this.context.principal.trustZone;
        const zone = zoneName
            ? this.policyOptions.trustZones?.find((z) => z.id === zoneName)
            : undefined;
        if (zone?.visibilityRules.length) {
            return [...zone.visibilityRules, ...this.visibilityRules];
        }
        return this.visibilityRules;
    }

    #mergeRedactionRules(...lists: ReadonlyArray<ReadonlyArray<RedactionRule>>): RedactionRule[] {
        const merged: RedactionRule[] = [];
        const seen = new Set<string>();
        for (const list of lists) {
            for (const rule of list) {
                if (!seen.has(rule.id)) {
                    seen.add(rule.id);
                    merged.push(rule);
                }
            }
        }
        return merged;
    }

    #assertWriteApproval(
        decision: PolicyDecision,
        opts: { approved: boolean; verb: string; commandId?: string },
    ): void {
        if (!decision.requiresApproval || opts.approved) return;
        throw new PolicyDeniedError({
            ...decision,
            decision: 'deny',
            matchedPolicyId: '__trust_zone_approval_required',
            matchedPolicyName: `Trust zone '${decision.trustZone}' requires explicit approval`,
            reason: opts.commandId
                ? `Trust zone '${decision.trustZone}' requires explicit operator approval before executing '${opts.verb}' on command '${opts.commandId}'.`
                : `Trust zone '${decision.trustZone}' requires explicit operator approval for '${opts.verb}'; use propose → validate → approve → commit instead of direct writes.`,
        });
    }

    /**
     * AGG-B1-1b — re-render every node's `label` through the policy view and
     * unconditionally strip raw `metadata` from every graph node.
     *
     * Even when no redaction rules apply, `node.metadata` carries reflected
     * owner-truth fields (`actorId`, `name`, `filename`, `labelData`), so it
     * MUST never cross the policy-enforced trace boundary.
     */
    private rerenderLabelsWithPolicy(
        graph: ProvenanceGraph,
        policyView: ReadonlyArray<RedactionRule>,
        perNodeRules?: ReadonlyMap<string, ReadonlyArray<RedactionRule>>,
    ): ProvenanceGraph {
        const nodes = graph.nodes.map((node) => {
            const nodeRules = perNodeRules?.get(node.uri);
            const effectiveRules = nodeRules && nodeRules.length > 0
                ? this.#mergeRedactionRules(policyView, nodeRules)
                : policyView;
            const labelData = node.metadata && (node.metadata as Record<string, unknown>).labelData as LabelData | undefined;
            const label = effectiveRules.length > 0 && labelData
                ? renderProvenanceLabel(labelData, effectiveRules)
                : node.label;
            // Always strip raw structured label and auxiliary owner metadata.
            return { ...node, label, metadata: undefined };
        });
        return { ...graph, nodes };
    }

    // ─── Redaction rule collector ────────────────────────────────────

    private collectRedactionRules(decision: PolicyDecision): RedactionRule[] {
        const rules: RedactionRule[] = [];

        // From matched policy
        if (decision.redaction) {
            rules.push(decision.redaction);
        }

        // From trust zone
        const zoneName = this.context.trustZone ?? this.context.principal.trustZone;
        if (zoneName && this.policyOptions.trustZones) {
            const zone = this.policyOptions.trustZones.find((z) => z.id === zoneName);
            if (zone?.redactionRules.length) {
                rules.push(...zone.redactionRules);
            }
        }

        return rules;
    }

    /**
     * S-1 (Wave V5): redact a resolved-artifact WRAPPER, not just its `.object`.
     *
     * `ResolvedEvidence.snippet` (RETR-004) is a ≤240-char window of raw
     * artifact CONTENT that rides the wrapper, OUTSIDE `redactArtifact`'s reach
     * (which only touches the `Artifact` object). Pre-fix, the per-object and
     * bundle-level redaction maps spread `{ ...ra, object }` and carried
     * `snippet` untouched — so under a content-stripping zone the object content
     * was stripped while the snippet leaked the same content (composed-audit
     * finding S-1, I3, feature-introduced V1/RETR-004).
     *
     * Invariant: `snippet` is present IFF the caller is allowed artifact
     * content. When the matched rules carry an `artifact_content` rule
     * (strip / mask / summarize / hash) the snippet is DROPPED; otherwise it
     * survives unchanged (V1's feature must not be over-stripped). This is the
     * SINGLE definition both `retrieveBundle` redaction paths share, so a future
     * refactor of either path cannot silently re-open the leak (closes S-2).
     */
    private redactResolvedArtifact(
        ra: ResolvedEvidence<Artifact>,
        rules: RedactionRule[],
    ): ResolvedEvidence<Artifact> {
        const object = rules.length > 0 ? redactArtifact(ra.object, rules) : ra.object;
        const out: ResolvedEvidence<Artifact> = { ...ra, object };
        // Drop the content excerpt whenever the matched rules redact content —
        // same trigger that drives `redactArtifact`'s storagePath strip.
        if (rules.some((r) => r.target === 'artifact_content')) {
            delete out.snippet;
        }
        return out;
    }

    // ─── Read verbs ──────────────────────────────────────────────────

    /**
     * AGG-004 fix-up (Wave A3): mirror the inspectCommand double-enforce
     * pattern. The pre-fix code ran a single per-resource enforce and then
     * fetched — denied principals supplying real ids got `PolicyDeniedError`
     * while those supplying bogus ids got `NotFoundError`. The error-type
     * distinction was a per-resource existence oracle.
     *
     * Two-stage gate: a coarse pre-fetch enforce on `read_owner_truth`
     * with `ownerStore: 'canonical'` but NO `resourceUri`, then the fetch,
     * then refine with the resource URI for redaction. If the coarse gate
     * denies, both existent and nonexistent ids surface PolicyDeniedError
     * — no oracle. If the coarse gate allows, the fetch's NotFoundError
     * propagates: the principal has already been told they can inspect
     * entities, so existence-vs-nonexistence at that point is information
     * they're entitled to. But if the principal carries any per-resource
     * deny rules (`uriPatterns` / `kinds` / `commandVerbs`), we convert the
     * NotFoundError to a PolicyDeniedError so the oracle stays closed even
     * for the second-stage deny path.
     */
    async inspectEntity(id: string): Promise<Entity> {
        // Coarse pre-fetch gate WITHOUT resourceUri — collapses the
        // existence oracle to a single PolicyDeniedError for any denied
        // principal regardless of the entity id supplied.
        this.enforce('read_owner_truth', { ownerStore: 'canonical' });

        let entity: Entity;
        try {
            entity = await this.kernel.inspectEntity(id);
        } catch (err) {
            if (err instanceof NotFoundError && this.hasAnyPerResourceRule('read_owner_truth')) {
                // Principal has rules that condition on resource URI / kind
                // — second-stage refinement could deny existent ids while
                // nonexistent ids would surface NotFoundError. Unify both
                // to PolicyDeniedError to close that per-resource oracle.
                throw new PolicyDeniedError({
                    decision: 'deny',
                    matchedPolicyId: '__refined_deny',
                    matchedPolicyName: 'Refined deny (per-resource gate)',
                    capability: 'read_owner_truth',
                    reason: 'Per-resource policy denied access.',
                    principalId: this.context.principal.id,
                    trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                    resourceUri: `cluster://canonical/${id}`,
                    requiresApproval: false,
                });
            }
            throw err;
        }

        // Refined per-resource enforce — may carry redaction rules. If this
        // denies (per-resource rule fires) we surface PolicyDeniedError;
        // existent and nonexistent ids now both yield PolicyDeniedError, no
        // oracle remains.
        const decision = this.enforce('read_owner_truth', {
            ownerStore: 'canonical',
            resourceUri: `cluster://canonical/${id}`,
            entityKind: entity.kind,
        });
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactEntity(entity, rules) : entity;
    }

    /**
     * VERSIONS-001 — list every version of a canonical entity, PER-ELEMENT
     * redacted. The leak this guards: redact-latest-then-return-raw-history.
     * Uses the findSources loop form (per-element evaluatePolicy + redact),
     * NOT the inspectEntity single-entity form. All versions share id+kind so
     * the decision is invariant, but redaction MUST run per element. An
     * all-denied id collapses to `[]` — indistinguishable from an unknown id,
     * so no existence oracle opens.
     */
    async listEntityVersions(id: string): Promise<Entity[]> {
        // Coarse gate WITHOUT resourceUri — a principal that cannot read owner
        // truth at all gets PolicyDeniedError regardless of the id supplied.
        this.enforce('read_owner_truth', { ownerStore: 'canonical' });
        const versions = await this.kernel.listEntityVersions(id);
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const out: Entity[] = [];
        for (const version of versions) {
            const decision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone,
                ownerStore: 'canonical',
                resourceUri: `cluster://canonical/${id}`,
                entityKind: version.kind,
            }, this.policyOptions);
            if (decision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(decision);
            out.push(rules.length > 0 ? redactEntity(version, rules) : version);
        }
        if (versions.length > 0 && out.length === 0) {
            Object.defineProperty(out, '_meta', {
                value: {
                    empty_reason: 'all_filtered_by_policy' as const,
                    remediation_hint:
                        `${versions.length} entity version(s) existed but were filtered out by policy. ` +
                        `The principal lacks 'read_owner_truth' for these versions.`,
                    filteredCount: versions.length,
                },
                enumerable: false,
            });
        }
        return out;
    }

    /**
     * VERSIONS-001 — fetch one version, mirroring inspectEntity's two-stage
     * oracle-safe gate. A `null` (unknown id / no such version) under a
     * per-resource rule unifies to PolicyDeniedError so the not-found path and
     * the refined-deny path are indistinguishable.
     */
    async getEntityVersion(id: string, version: number): Promise<Entity | null> {
        this.enforce('read_owner_truth', { ownerStore: 'canonical' });
        const entity = await this.kernel.getEntityVersion(id, version);
        if (!entity) {
            if (this.hasAnyPerResourceRule('read_owner_truth')) {
                throw new PolicyDeniedError({
                    decision: 'deny',
                    matchedPolicyId: '__refined_deny',
                    matchedPolicyName: 'Refined deny (per-resource gate)',
                    capability: 'read_owner_truth',
                    reason: 'Per-resource policy denied access.',
                    principalId: this.context.principal.id,
                    trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                    resourceUri: `cluster://canonical/${id}`,
                    requiresApproval: false,
                });
            }
            return null;
        }
        const decision = this.enforce('read_owner_truth', {
            ownerStore: 'canonical',
            resourceUri: `cluster://canonical/${id}`,
            entityKind: entity.kind,
        });
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactEntity(entity, rules) : entity;
    }

    /**
     * VERSIONS-001 — list artifact versions sharing a filename, PER-ELEMENT
     * redacted (each version is a distinct artifact id → per-element evaluate,
     * findSources artifact-loop form). Denied versions are dropped.
     */
    async listArtifactVersions(filename: string): Promise<Artifact[]> {
        this.enforce('read_owner_truth', { ownerStore: 'artifact' });
        const versions = await this.kernel.listArtifactVersions(filename);
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const out: Artifact[] = [];
        for (const artifact of versions) {
            const decision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone,
                ownerStore: 'artifact',
                resourceUri: `cluster://artifact/${artifact.id}`,
            }, this.policyOptions);
            if (decision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(decision);
            out.push(rules.length > 0 ? redactArtifact(artifact, rules) : artifact);
        }
        return out;
    }

    /**
     * Returns true when the principal has any policy rule that conditions
     * its match on a per-resource axis (uriPatterns, kinds, commandVerbs).
     * Used by the double-enforce pattern to decide whether NotFoundError
     * after a coarse-allow should be unified to PolicyDeniedError — i.e.,
     * whether a verb-refined / kind-refined / uri-refined deny COULD have
     * fired had the fetch succeeded.
     *
     * Conservative: returns true whenever any deny rule for the given
     * capability targets one of these axes. The cost of converting an
     * extra NotFoundError to PolicyDeniedError is acceptable; the cost of
     * leaving a refined-deny oracle open is not.
     */
    private hasAnyPerResourceRule(capability: Capability): boolean {
        const principalIds = new Set<string>([this.context.principal.id, ...this.context.principal.roles]);
        for (const policy of this.policyOptions.policies ?? []) {
            if (policy.decision !== 'deny') continue;
            if (policy.match.capabilities && !policy.match.capabilities.includes(capability)) continue;
            const policyPrincipals = policy.match.principals;
            if (policyPrincipals && policyPrincipals.length > 0) {
                const overlap = policyPrincipals.some((p) => principalIds.has(p));
                if (!overlap) continue;
            }
            // A deny rule for this capability whose match references any
            // per-resource axis. Such a rule COULD have fired at the
            // refined enforce stage.
            const hasPerResourceAxis =
                (policy.match.uriPatterns && policy.match.uriPatterns.length > 0) ||
                (policy.match.kinds && policy.match.kinds.length > 0) ||
                (policy.match.commandVerbs && policy.match.commandVerbs.length > 0);
            if (hasPerResourceAxis) return true;
        }
        return false;
    }

    #projectIndex(record: IndexRecord, rules: RedactionRule[]): IndexRecord {
        if (!rules.length) return record;
        const projected = redactIndexRecord(record, rules);
        return { ...projected, text: '[REDACTED]', metadata: {}, embedding: undefined };
    }

    async findSources(input: FindSourcesInput): Promise<FindSourcesResult> {
        this.enforce('discover_existence', { ownerStore: 'index' });

        const result = await this.kernel.findSources(input);

        // Apply per-entity policy filtering + redaction
        const filteredEntities: Entity[] = [];
        const filteredArtifacts: Artifact[] = [];
        // Keep track of which source IDs survived owner-truth filtering so we
        // can prune indexRecords accordingly (KERNEL-003: returning records
        // for entities whose `read_owner_truth` was denied leaks restricted
        // kind/name/attributes via metadata).
        const ownerRules = new Map<string, RedactionRule[]>();
        const allowedEntityIds = new Set<string>();
        const allowedArtifactIds = new Set<string>();

        for (const entity of result.resolvedEntities) {
            const uri = `cluster://canonical/${entity.id}`;
            const canRead = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                ownerStore: 'canonical',
                resourceUri: uri,
                entityKind: entity.kind,
            }, this.policyOptions);

            if (canRead.decision === 'allow') {
                const rules = this.collectRedactionRules(canRead);
                ownerRules.set(uri, rules);
                filteredEntities.push(rules.length > 0 ? redactEntity(entity, rules) : entity);
                allowedEntityIds.add(entity.id);
            } else {
                // Denied — check visibility. If hidden, silently exclude (no leakage)
                // If visible with placeholder, could add placeholder — but for findSources we just exclude
                // to prevent existence leakage through the search surface
            }
        }

        for (const artifact of result.resolvedArtifacts) {
            const uri = `cluster://artifact/${artifact.id}`;
            const canRead = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                ownerStore: 'artifact',
                resourceUri: uri,
            }, this.policyOptions);

            if (canRead.decision === 'allow') {
                const rules = this.collectRedactionRules(canRead);
                ownerRules.set(uri, rules);
                filteredArtifacts.push(rules.length > 0 ? redactArtifact(artifact, rules) : artifact);
                allowedArtifactIds.add(artifact.id);
            }
        }

        // KERNEL-003: filter indexRecords by per-source policy. An index record
        // for a canonical entity carries the kind/name/attributes in its text
        // and metadata. If the caller cannot read the owner truth, they MUST
        // NOT see those derivatives either, even via the discovery surface.
        const filteredIndexRecords: IndexRecord[] = [];
        for (const record of result.indexRecords) {
            const sourceUri = `cluster://${record.sourceStore}/${record.sourceId}`;
            const derivativeDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_derivative',
                trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                ownerStore: 'index',
                resourceUri: sourceUri,
            }, this.policyOptions);

            if (derivativeDecision.decision !== 'allow') continue;

            if (record.sourceStore === 'canonical') {
                // Canonical-backed records mirror owner truth. Require BOTH the
                // derivative grant above AND the owner-truth grant — otherwise
                // restricted entity content leaks through index text/metadata.
                if (!allowedEntityIds.has(record.sourceId)) {
                    // Also re-check owner truth for records whose entity wasn't
                    // in resolvedEntities (resolver returned null / not surfaced).
                    const ownerDecision = evaluatePolicy({
                        principal: this.context.principal,
                        capability: 'read_owner_truth',
                        trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                        ownerStore: 'canonical',
                        resourceUri: sourceUri,
                    }, this.policyOptions);
                    if (ownerDecision.decision !== 'allow') continue;
                    ownerRules.set(sourceUri, this.collectRedactionRules(ownerDecision));
                }
            } else if (record.sourceStore === 'artifact') {
                // Symmetric guard for artifact-backed records — index text
                // exposes filename / mimeType.
                if (!allowedArtifactIds.has(record.sourceId)) {
                    const ownerDecision = evaluatePolicy({
                        principal: this.context.principal,
                        capability: 'read_owner_truth',
                        trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                        ownerStore: 'artifact',
                        resourceUri: sourceUri,
                    }, this.policyOptions);
                    if (ownerDecision.decision !== 'allow') continue;
                    ownerRules.set(sourceUri, this.collectRedactionRules(ownerDecision));
                }
            }

            // Final visibility veto — if the source is hidden by visibility
            // rules (including trust-zone visibility rules), drop the index record too.
            const vis = checkVisibility(sourceUri, record.sourceStore, this.#effectiveVisibilityRules());
            if (!vis.existenceVisible) continue;

            filteredIndexRecords.push(this.#projectIndex(record, [
                ...this.collectRedactionRules(derivativeDecision), ...(ownerRules.get(sourceUri) ?? []),
            ]));
        }

        // KERNEL-C-003 (Wave C1-Amend): if the underlying findSources
        // surfaced data but the policy-filter dropped EVERYTHING, signal
        // `all_filtered_by_policy` rather than the bare-kernel
        // `no_match`. The AI then knows it's a capability gap, not a
        // query miss. We compute the unfiltered count BEFORE the policy
        // pass — if any of the underlying result's three arrays were
        // non-empty, we had matches but lost them.
        const unfilteredCount =
            result.indexRecords.length +
            result.resolvedEntities.length +
            result.resolvedArtifacts.length;
        if (
            filteredIndexRecords.length === 0 &&
            filteredEntities.length === 0 &&
            filteredArtifacts.length === 0 &&
            unfilteredCount > 0
        ) {
            return {
                indexRecords: filteredIndexRecords,
                resolvedEntities: filteredEntities,
                resolvedArtifacts: filteredArtifacts,
                _meta: {
                    empty_reason: 'all_filtered_by_policy',
                    remediation_hint:
                        `${unfilteredCount} record(s) matched the query but were filtered ` +
                        `out by policy. The principal lacks 'read_owner_truth' or ` +
                        `'read_derivative' for the matching records. Request the ` +
                        `capability (operator action — grant the role/scope), or ` +
                        `accept the empty result.`,
                    filteredCount: unfilteredCount,
                },
            };
        }
        // If the underlying result was already empty, preserve its _meta
        // (no_data / no_match) — the bare kernel populated it.
        if (
            filteredIndexRecords.length === 0 &&
            filteredEntities.length === 0 &&
            filteredArtifacts.length === 0 &&
            result._meta
        ) {
            return {
                indexRecords: filteredIndexRecords,
                resolvedEntities: filteredEntities,
                resolvedArtifacts: filteredArtifacts,
                _meta: result._meta,
            };
        }

        return {
            indexRecords: filteredIndexRecords,
            resolvedEntities: filteredEntities,
            resolvedArtifacts: filteredArtifacts,
        };
    }

    async retrieveBundle(query: string, options?: { limit?: number; offset?: number }): Promise<EvidenceBundle> {
        // Bundle-level capability — caller must be allowed to do a retrieval
        // at all. Per-object filtering (read_owner_truth) is applied below.
        const bundleDecision = this.enforce('read_derivative', { ownerStore: 'index' });
        const bundle = await this.kernel.retrieveBundle(query, options);

        // KERNEL-004: apply per-entity / per-artifact policy filtering with
        // owner-truth scope, mirroring findSources. The previous behaviour
        // was a single blanket decision; restricted entities slipped through.
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const filteredEntities: EvidenceBundle['resolvedEntities'] = [];
        const ownerRules = new Map<string, RedactionRule[]>();
        const allowedEntityIds = new Set<string>();
        for (const re of bundle.resolvedEntities) {
            const ownerDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone,
                ownerStore: 'canonical',
                resourceUri: re.uri,
                entityKind: re.object.kind,
            }, this.policyOptions);
            if (ownerDecision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(ownerDecision);
            ownerRules.set(re.uri, rules);
            const obj = rules.length > 0 ? redactEntity(re.object, rules) : re.object;
            filteredEntities.push({ ...re, object: obj });
            allowedEntityIds.add(re.object.id);
        }

        const filteredArtifacts: EvidenceBundle['resolvedArtifacts'] = [];
        const allowedArtifactIds = new Set<string>();
        for (const ra of bundle.resolvedArtifacts) {
            const ownerDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_owner_truth',
                trustZone,
                ownerStore: 'artifact',
                resourceUri: ra.uri,
            }, this.policyOptions);
            if (ownerDecision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(ownerDecision);
            // S-1: redact the WRAPPER (object + snippet), not just the object.
            ownerRules.set(ra.uri, rules);
            filteredArtifacts.push(this.redactResolvedArtifact(ra, rules));
            allowedArtifactIds.add(ra.object.id);
        }

        // Prune indexRecords that point at sources we filtered out — same
        // rationale as KERNEL-003.
        const filteredIndexRecords = bundle.indexRecords.filter((r) => {
            if (r.sourceStore === 'canonical' && !allowedEntityIds.has(r.sourceId)) return false;
            if (r.sourceStore === 'artifact' && !allowedArtifactIds.has(r.sourceId)) return false;
            return true;
        });

        // Provenance events keyed to filtered subjects are also dropped so
        // we don't surface them via the retrieval surface. For ledger / index
        // subjects (command_approved/rejected, mutation_committed targeting
        // a derivative subject, etc.) the bare event has no obvious owner
        // mapping, so we apply a `read_derivative` gate AND strip the
        // `detail` payload (which would otherwise leak command verbs,
        // payload field shapes, and target IDs to anyone allowed to discover
        // events but not allowed to read the underlying truth). KERNEL-R004.
        const filteredProvenance: ProvenanceEvent[] = [];
        for (const e of bundle.provenanceEvents) {
            if (e.subjectStore === 'canonical') {
                if (allowedEntityIds.has(e.subjectId)) filteredProvenance.push(e);
                continue;
            }
            if (e.subjectStore === 'artifact') {
                if (allowedArtifactIds.has(e.subjectId)) filteredProvenance.push(e);
                continue;
            }
            if (e.subjectStore === 'ledger' || e.subjectStore === 'index') {
                // KERNEL-R2-008: an attacker-controlled
                // `detail.targetStore` string previously flowed through
                // a raw TypeScript cast and into matchStores. Wildcard
                // `allow read_derivative` policies (which have no
                // `stores` constraint) absorbed the unknown value, so
                // a forged event with `targetStore='malicious'` leaked
                // through. We now validate the claim against the known
                // store-type union; if the `detail` carries a
                // `targetStore` claim that isn't recognised we DROP
                // the event rather than fall back to a default-allow
                // path. An attacker forging the targetStore in
                // unrelated ledger detail can no longer reach the
                // policy gate at all.
                const ALLOWED_STORES = new Set(['canonical', 'artifact', 'index', 'ledger']);
                const rawTarget = e.detail?.targetStore;
                let targetStore: 'canonical' | 'artifact' | 'index' | 'ledger' | undefined;
                if (rawTarget === undefined) {
                    targetStore = undefined;
                } else if (typeof rawTarget === 'string' && ALLOWED_STORES.has(rawTarget)) {
                    targetStore = rawTarget as 'canonical' | 'artifact' | 'index' | 'ledger';
                } else {
                    // targetStore claim present but malformed / unknown:
                    // event is suspicious, drop it.
                    continue;
                }
                const derivativeDecision = evaluatePolicy({
                    principal: this.context.principal,
                    capability: 'read_derivative',
                    trustZone,
                    ownerStore: targetStore ?? (e.subjectStore as 'ledger' | 'index'),
                    resourceUri: `cluster://${e.subjectStore}/${e.subjectId}`,
                }, this.policyOptions);
                if (derivativeDecision.decision !== 'allow') continue;
                // No clear resolved subject for opaque ledger/index events —
                // surface the event with action+subjectId+timestamp+actor but
                // drop the leaky `detail` payload.
                filteredProvenance.push({ ...e, detail: {} });
            }
        }

        // Bundle-level redaction (apply blanket rules from the bundle
        // capability decision in addition to the per-object rules above).
        const bundleRules = this.collectRedactionRules(bundleDecision);
        const redactedEntities = bundleRules.length > 0
            ? filteredEntities.map((re) => ({ ...re, object: redactEntity(re.object, bundleRules) }))
            : filteredEntities;
        const redactedArtifacts = bundleRules.length > 0
            ? filteredArtifacts.map((ra) => this.redactResolvedArtifact(ra, bundleRules))
            : filteredArtifacts;

        return {
            ...bundle,
            resolvedEntities: redactedEntities,
            resolvedArtifacts: redactedArtifacts,
            indexRecords: filteredIndexRecords.map(record => this.#projectIndex(record, [
                ...bundleRules, ...(ownerRules.get(`cluster://${record.sourceStore}/${record.sourceId}`) ?? []),
            ])),
            provenanceEvents: filteredProvenance.map(event =>
                bundleRules.length ? redactProvenanceEvent(event, bundleRules) : event),
        };
    }

    async explainRetrieval(bundle: EvidenceBundle) {
        this.enforce('explain_retrieval');
        return this.kernel.explainRetrieval(bundle);
    }

    // ─── Provenance verbs ────────────────────────────────────────────

    async traceObject(uri: string, options?: Partial<TraceOptions>): Promise<ProvenanceGraph> {
        const decision = this.enforce('trace_provenance', { resourceUri: uri });
        const graph = await this.kernel.traceObject(uri, options);
        const rules = this.collectRedactionRules(decision);
        const effectiveVis = this.#effectiveVisibilityRules();
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const perNodeRules = new Map<string, RedactionRule[]>();

        // Apply per-node visibility (including trust-zone rules + kind scope)
        // AND per-node trace_provenance policy checks across cross-store nodes.
        let redacted = redactGraphNodes(graph, (node: ProvenanceNode) => {
            if (!node.uri) return true;
            const rawStore = node.ownerStore ?? undefined;
            const evalStore = rawStore === 'receipt' ? 'ledger' : rawStore;
            const metaKind = typeof node.metadata?.kind === 'string' ? node.metadata.kind : undefined;
            const vis = checkVisibility(node.uri, evalStore, effectiveVis, metaKind);
            if (!vis.existenceVisible) return false;
            const ownerStore =
                evalStore === 'canonical' || evalStore === 'artifact' || evalStore === 'index' || evalStore === 'ledger'
                    ? evalStore
                    : undefined;
            const nodeDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'trace_provenance',
                trustZone,
                ownerStore,
                resourceUri: node.uri,
                entityKind: metaKind,
            }, this.policyOptions);
            if (nodeDecision.decision !== 'allow') return false;
            const nodeRules = this.collectRedactionRules(nodeDecision);
            if (nodeRules.length > 0) {
                perNodeRules.set(node.uri, nodeRules);
            }
            return true;
        });

        const allActorRules = this.#mergeRedactionRules(rules, ...perNodeRules.values());
        if (allActorRules.length > 0) {
            redacted = redactProvenanceActors(redacted, allActorRules);
        }
        // Always re-render labels under policy AND strip raw node.metadata
        // even when no redaction rules apply.
        redacted = this.rerenderLabelsWithPolicy(redacted, rules, perNodeRules);

        // Sanitize warnings to not leak hidden URIs
        const { warnings, gaps } = sanitizeWarnings(redacted.warnings, redacted.gaps, effectiveVis);
        return { ...redacted, warnings, gaps };
    }

    async why(uri: string): Promise<string> {
        const graph = await this.traceObject(uri, { direction: 'backward', depth: 5,
            includeReceipts: true, includeIndex: false, includeGaps: true, includeCommands: false });
        return this.kernel.explainTrace(graph);
    }

    // ─── Command lifecycle verbs ─────────────────────────────────────

    async proposeMutation(input: ProposeMutationInput): Promise<Command> {
        // KERNEL-004 (Wave S2-A2): validate `targetStore` against the known
        // owner-store union BEFORE enforce, instead of casting it through
        // `as any`. Pre-fix a forged store string (e.g. crossing the typed
        // boundary from a JSON tool call) flowed straight into the policy
        // engine, where a wildcard `allow` (no `stores` constraint) absorbed
        // the unknown value — so a store-scoped propose policy could be
        // dodged via an unrecognised store, and the cast hid the gap from the
        // compiler. The base kernel's `validateCommand` would later reject the
        // bad store (fail closed), but propose should reject up front and the
        // gate must see a real store. We fail closed here with a typed
        // PolicyDeniedError so the value never reaches the queue.
        const ownerStore = this.assertOwnerStore(input.targetStore, 'propose_mutation');
        const decision = this.enforce('propose_mutation', {
            ownerStore,
            commandVerb: input.verb,
        });
        const command = await this.kernel.proposeMutation(input);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactCommand(command, rules) : command;
    }

    async validateMutation(commandId: string): Promise<Command> {
        const decision = this.enforce('validate_command');
        const command = await this.kernel.validateMutation(commandId);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactCommand(command, rules) : command;
    }

    async approveMutation(commandId: string, approvedBy: string, note?: string): Promise<Command> {
        const decision = this.enforce('approve_command');
        const command = await this.kernel.approveMutation(commandId, approvedBy, note);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactCommand(command, rules) : command;
    }

    async rejectMutation(commandId: string, rejectedBy: string, reason: string): Promise<Command> {
        const decision = this.enforce('reject_command');
        const command = await this.kernel.rejectMutation(commandId, rejectedBy, reason);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactCommand(command, rules) : command;
    }

    async commitMutation(commandId: string, actorId: string): Promise<CommitMutationResult> {
        let command: Command | undefined;
        try {
            command = await this.kernel.inspectCommand(commandId);
        } catch (err) {
            if (err instanceof NotFoundError) {
                // Store-blind gate: deny principals (no commit_command allow)
                // get PolicyDeniedError; allow-all principals pass and the
                // delegated commit raises CommandNotFoundError.
                this.enforce('commit_command');
                return this.kernel.commitMutation(commandId, actorId);
            }
            throw err;
        }

        const decision = this.enforce('commit_command', {
            ownerStore: command.targetStore,
            commandVerb: command.verb,
        });
        this.#assertWriteApproval(decision, {
            approved: command.status === 'approved',
            verb: command.verb,
            commandId,
        });
        const result = await this.kernel.commitMutation(commandId, actorId);
        const rules = this.collectRedactionRules(decision);
        if (rules.length === 0) return result;
        return {
            ...result,
            command: redactCommand(result.command, rules),
            receipt: redactReceipt(result.receipt, rules),
        };
    }

    async compensateMutation(
        originalCommandId: string,
        compensatedBy: string,
        reason: string,
        compensatingPayload?: Record<string, unknown>,
    ) {
        let original: Command | undefined;
        try {
            original = await this.kernel.inspectCommand(originalCommandId);
        } catch (err) {
            if (err instanceof NotFoundError) {
                this.enforce('compensate_command', { commandVerb: 'compensate' });
                return this.kernel.compensateMutation(originalCommandId, compensatedBy, reason, compensatingPayload);
            }
            throw err;
        }

        const decision = this.enforce('compensate_command', {
            ownerStore: original.targetStore,
            commandVerb: 'compensate',
        });
        // Compensating writes auto-commit a new command with no approval stage;
        // refuse when the active trust zone requires operator approval on writes.
        this.#assertWriteApproval(decision, {
            approved: false,
            verb: 'compensate',
            commandId: originalCommandId,
        });
        const result = await this.kernel.compensateMutation(originalCommandId, compensatedBy, reason, compensatingPayload);
        const rules = this.collectRedactionRules(decision);
        if (rules.length === 0) return result;
        return {
            ...result,
            compensatingCommand: redactCommand(result.compensatingCommand, rules),
            originalCommand: redactCommand(result.originalCommand, rules),
            receipt: redactReceipt(result.receipt, rules),
        };
    }

    // ─── Receipt verbs ───────────────────────────────────────────────

    async inspectCommand(commandId: string): Promise<Command> {
        // KERNEL-R006 + KERNEL-R2-001: the policy gate runs BEFORE the
        // command is fetched, otherwise a denied principal who supplies
        // a real commandId observes `PolicyDeniedError` while one who
        // supplies a bogus id observes `NotFoundError`. That error-type
        // distinction is an existence oracle: a denied caller can
        // enumerate which commandIds exist by counting which response
        // type they get.
        //
        // We enforce twice: a coarse pre-fetch gate WITHOUT commandVerb
        // (so the existence oracle collapses to a single
        // PolicyDeniedError for both cases), then — only if the coarse
        // gate allowed — fetch the command, refine with commandVerb,
        // and apply payload redaction.
        //
        // AGG-004 fix-up (Wave A3): the verb-refinement second stage
        // can still re-introduce the oracle when the principal carries
        // a verb-conditioned deny rule (kinds / uriPatterns /
        // commandVerbs). Existent ids would surface PolicyDeniedError
        // at the refined stage; nonexistent ids surface NotFoundError
        // from the fetch. If the fetch throws NotFoundError after the
        // coarse passes AND the principal has any per-resource rule
        // for read_command, we unify to PolicyDeniedError so the
        // oracle stays closed at the refined stage too.
        this.enforce('read_command', {
            resourceUri: `cluster://ledger/${commandId}`,
            ownerStore: 'ledger',
        });

        let command: Command;
        try {
            command = await this.kernel.inspectCommand(commandId);
        } catch (err) {
            if (err instanceof NotFoundError && this.hasAnyPerResourceRule('read_command')) {
                throw new PolicyDeniedError({
                    decision: 'deny',
                    matchedPolicyId: '__refined_deny',
                    matchedPolicyName: 'Refined deny (per-resource gate)',
                    capability: 'read_command',
                    reason: 'Per-resource policy denied access.',
                    principalId: this.context.principal.id,
                    trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                    resourceUri: `cluster://ledger/${commandId}`,
                    requiresApproval: false,
                });
            }
            throw err;
        }

        const decision = this.enforce('read_command', {
            resourceUri: `cluster://ledger/${commandId}`,
            ownerStore: 'ledger',
            commandVerb: command.verb,
        });
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0 ? redactCommand(command, rules) : command;
    }

    async listReceipts(filter?: { commandId?: string; since?: string; limit?: number }): Promise<Receipt[]> {
        // KERNEL-R007: prior implementation was a blanket `read_receipts`
        // gate followed by the same redaction rules applied to every
        // receipt. Two leaks resulted:
        // - Restricted receipts (those that should be filtered out
        //   entirely) were surfaced because there was no per-receipt
        //   evaluatePolicy call.
        // - `resultSummary` strings like `'Created entity: User/john@example.com'`
        //   contain entity names verbatim — a caller allowed to list
        //   receipts but not allowed to read owner truth would still see
        //   the entity name through this surface.
        //
        // Two-stage fix:
        // 1. Bundle-level `enforce('read_receipts')` — a principal that
        //    cannot read receipts at all gets the typed PolicyDeniedError
        //    instead of a silent empty list (preserves the existing API
        //    contract for callers that distinguish 'no receipts visible'
        //    from 'capability denied').
        // 2. Per-receipt scoping (mirroring findSources / retrieveBundle):
        //    each receipt gets its own evaluatePolicy call rooted at
        //    `cluster://receipt/<id>`. Receipts whose decision is `deny`
        //    are dropped (no leakage to a partially-restricted reader).
        //    Receipts whose decision is `allow` are redacted with the
        //    rules from that specific decision (which may include a
        //    `receipt_details` rule that strips the leaky resultSummary).
        this.enforce('read_receipts', { ownerStore: 'ledger' });
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const allReceipts = await this.kernel.listReceipts(filter);
        const filtered: Receipt[] = [];
        for (const receipt of allReceipts) {
            const decision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_receipts',
                trustZone,
                ownerStore: 'ledger',
                resourceUri: `cluster://receipt/${receipt.id}`,
            }, this.policyOptions);
            if (decision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(decision);
            filtered.push(rules.length > 0 ? redactReceipt(receipt, rules) : receipt);
        }
        if (allReceipts.length > 0 && filtered.length === 0) {
            Object.defineProperty(filtered, '_meta', {
                value: {
                    empty_reason: 'all_filtered_by_policy' as const,
                    remediation_hint:
                        `${allReceipts.length} receipt(s) matched but were filtered out by policy. ` +
                        `The principal lacks 'read_receipts' for these receipts.`,
                    filteredCount: allReceipts.length,
                },
                enumerable: false,
            });
        }
        return filtered;
    }

    /**
     * AI-009 — list commands, gated + redacted PER ITEM (mirrors listReceipts).
     * A single bundle gate would reintroduce KERNEL-R007: restricted commands
     * surfaced, and payloads carrying entity names leaked to a list-but-not-read
     * principal. Two-stage: (1) bundle-level enforce('read_command') so a
     * principal that cannot read commands at all gets a typed PolicyDeniedError;
     * (2) per-command evaluatePolicy rooted at cluster://ledger/<id> + verb —
     * deny drops the command, allow redacts its payload with that decision's rules.
     */
    async listCommands(status?: Command['status']): Promise<Command[]> {
        this.enforce('read_command', { ownerStore: 'ledger' });
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const all = await this.kernel.listCommands(status);
        const filtered: Command[] = [];
        for (const command of all) {
            const decision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'read_command',
                trustZone,
                ownerStore: 'ledger',
                resourceUri: `cluster://ledger/${command.id}`,
                commandVerb: command.verb,
            }, this.policyOptions);
            if (decision.decision !== 'allow') continue;
            const rules = this.collectRedactionRules(decision);
            filtered.push(rules.length > 0 ? redactCommand(command, rules) : command);
        }
        if (all.length > 0 && filtered.length === 0) {
            Object.defineProperty(filtered, '_meta', {
                value: {
                    empty_reason: 'all_filtered_by_policy' as const,
                    remediation_hint:
                        `${all.length} command(s) matched but were filtered out by policy. ` +
                        `The principal lacks 'read_command' for these commands.`,
                    filteredCount: all.length,
                },
                enumerable: false,
            });
        }
        return filtered;
    }

    // ─── Index verbs ─────────────────────────────────────────────────

    /**
     * Returns the same IndexExplanation shape ClusterKernel.explainIndex
     * returns, enforcing BOTH `explain_retrieval` on the index AND the source
     * store's own read policy + redaction rules before surfacing `sourceObject`.
     */
    async explainIndex(recordId: string): Promise<IndexExplanation> {
        const decision = this.enforce('explain_retrieval', { ownerStore: 'index' });
        const explanation = await this.kernel.explainIndex(recordId);

        const sourceUri = `cluster://${explanation.sourceStore}/${explanation.sourceId}`;
        const entityKind = explanation.sourceStore === 'canonical' && explanation.sourceObject
            ? (explanation.sourceObject as Entity).kind
            : undefined;
        // Visibility veto on the source itself (including trust-zone visibility rules + kind scope)
        const vis = checkVisibility(sourceUri, explanation.sourceStore, this.#effectiveVisibilityRules(), entityKind);
        if (!vis.existenceVisible) {
            return {
                ...explanation,
                sourceObject: null,
                sourceExists: false,
                staleCause: explanation.staleCause,
            };
        }

        let sourceObject = explanation.sourceObject;
        if (sourceObject) {
            const sourceStore = explanation.sourceStore;
            const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
            const sourceCapability: Capability | null =
                sourceStore === 'canonical' || sourceStore === 'artifact'
                    ? 'read_owner_truth'
                    : sourceStore === 'ledger'
                        ? 'trace_provenance'
                        : null;
            if (!sourceCapability) {
                sourceObject = null;
            } else {
                const sourceDecision = evaluatePolicy({
                    principal: this.context.principal,
                    capability: sourceCapability,
                    trustZone,
                    ownerStore: sourceStore as 'canonical' | 'artifact' | 'ledger',
                    resourceUri: sourceUri,
                    entityKind,
                }, this.policyOptions);
                if (sourceDecision.decision !== 'allow') {
                    // Caller lacks permission to read the underlying source object —
                    // withhold both content and existence/staleness oracle.
                    return {
                        ...explanation,
                        sourceObject: null,
                        sourceExists: false,
                        stale: false,
                    };
                } else {
                    const rules = this.#mergeRedactionRules(
                        this.collectRedactionRules(decision),
                        this.collectRedactionRules(sourceDecision),
                    );
                    if (rules.length > 0) {
                        if (sourceStore === 'canonical') {
                            sourceObject = redactEntity(sourceObject as Entity, rules);
                        } else if (sourceStore === 'artifact') {
                            sourceObject = redactArtifact(sourceObject as Artifact, rules);
                        } else if (sourceStore === 'ledger') {
                            sourceObject = redactProvenanceEvent(sourceObject as ProvenanceEvent, rules);
                        }
                    }
                }
            }
        }

        return { ...explanation, sourceObject };
    }

    async listStaleRecords(options?: import('./cluster-kernel.js').ListStaleRecordsOptions): Promise<StaleRecord[]> {
        this.enforce('explain_retrieval', { ownerStore: 'index' });
        const records = await this.kernel.listStaleRecords(options);
        const effectiveVis = this.#effectiveVisibilityRules();

        // Filter stale records to not expose hidden source URIs
        return records.filter((r) => {
            const uri = `cluster://${r.sourceStore}/${r.sourceId}`;
            const vis = checkVisibility(uri, r.sourceStore, effectiveVis);
            return vis.existenceVisible;
        });
    }

    async rebuildIndex(actorId: string) {
        const decision = this.enforce('commit_command', { commandVerb: 'reindex' });
        this.#assertWriteApproval(decision, { approved: false, verb: 'reindex' });
        return this.kernel.rebuildIndex(actorId);
    }

    /**
     * Index status — derivative, redact at the count level only.
     * Adds a wrapper so the verb-parity contract is satisfied (KERNEL-001).
     */
    async indexStatus(): Promise<IndexStatusResult> {
        this.enforce('read_derivative', { ownerStore: 'index' });
        return this.kernel.indexStatus();
    }

    // ─── Resolution verb (policed across all 5 stores) ───────────────

    async resolveObject(uri: string): Promise<ResolvedObject> {
        const parsed = parseClusterUri(uri);
        const storeGate: { capability: Capability; ownerStore: 'canonical' | 'artifact' | 'index' | 'ledger' } =
            parsed.store === 'canonical'
                ? { capability: 'read_owner_truth', ownerStore: 'canonical' }
                : parsed.store === 'artifact'
                    ? { capability: 'read_owner_truth', ownerStore: 'artifact' }
                    : parsed.store === 'index'
                        ? { capability: 'read_derivative', ownerStore: 'index' }
                        : parsed.store === 'receipt'
                            ? { capability: 'read_receipts', ownerStore: 'ledger' }
                            : { capability: 'trace_provenance', ownerStore: 'ledger' };

        // Coarse pre-fetch gate (closes existence oracle for denied callers).
        this.enforce(storeGate.capability, { ownerStore: storeGate.ownerStore });

        let resolved: ResolvedObject;
        try {
            resolved = await this.kernel.resolveObject(uri);
        } catch (err) {
            if (err instanceof ResolveError && this.hasAnyPerResourceRule(storeGate.capability)) {
                throw new PolicyDeniedError({
                    decision: 'deny',
                    matchedPolicyId: '__refined_deny',
                    matchedPolicyName: 'Refined deny (per-resource gate)',
                    capability: storeGate.capability,
                    reason: 'Per-resource policy denied access.',
                    principalId: this.context.principal.id,
                    trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                    resourceUri: uri,
                    requiresApproval: false,
                });
            }
            throw err;
        }

        const entityKind = resolved.store === 'canonical' ? resolved.object.kind : undefined;
        const decision = this.enforce(storeGate.capability, {
            ownerStore: storeGate.ownerStore,
            resourceUri: uri,
            entityKind,
        });

        // Visibility veto (trust-zone + explicit visibility rules).
        const effectiveVis = this.#effectiveVisibilityRules();
        const matchedVis = matchVisibilityRule(uri, storeGate.ownerStore, effectiveVis, entityKind);
        if (matchedVis && !matchedVis.existenceVisible) {
            if (matchedVis.emitPlaceholder) {
                throw new PolicyDeniedError({
                    decision: 'deny',
                    matchedPolicyId: '__visibility_deny',
                    matchedPolicyName: 'Hidden by visibility rule',
                    capability: storeGate.capability,
                    reason: `Visibility rule '${matchedVis.id}' hides ${uri}.`,
                    principalId: this.context.principal.id,
                    trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                    resourceUri: uri,
                    requiresApproval: false,
                });
            }
            throw new ResolveError(uri, `Object not found: ${parsed.id}`);
        }

        let rules = this.collectRedactionRules(decision);

        // Index records mirror their underlying source — require source read permission
        // and visibility too (mirrors findSources KERNEL-003).
        if (resolved.store === 'index') {
            const srcStore = resolved.object.sourceStore;
            const srcUri = `cluster://${srcStore}/${resolved.object.sourceId}`;
            const srcCap: Capability =
                srcStore === 'canonical' || srcStore === 'artifact'
                    ? 'read_owner_truth'
                    : 'trace_provenance';
            const srcDecision = this.enforce(srcCap, {
                ownerStore: srcStore,
                resourceUri: srcUri,
            });
            const srcVis = matchVisibilityRule(srcUri, srcStore, effectiveVis);
            if (srcVis && !srcVis.existenceVisible) {
                if (srcVis.emitPlaceholder) {
                    throw new PolicyDeniedError({
                        decision: 'deny',
                        matchedPolicyId: '__visibility_deny',
                        matchedPolicyName: 'Hidden by visibility rule',
                        capability: srcCap,
                        reason: `Visibility rule '${srcVis.id}' hides ${srcUri}.`,
                        principalId: this.context.principal.id,
                        trustZone: this.context.trustZone ?? this.context.principal.trustZone,
                        resourceUri: srcUri,
                        requiresApproval: false,
                    });
                }
                throw new ResolveError(uri, `Index record not found: ${parsed.id}`);
            }
            rules = this.#mergeRedactionRules(rules, this.collectRedactionRules(srcDecision));
        }

        if (rules.length === 0) return resolved;

        switch (resolved.store) {
            case 'canonical':
                return { ...resolved, object: redactEntity(resolved.object, rules) };
            case 'artifact':
                return { ...resolved, object: redactArtifact(resolved.object, rules) };
            case 'receipt':
                return { ...resolved, object: redactReceipt(resolved.object, rules) };
            case 'ledger':
                return { ...resolved, object: redactProvenanceEvent(resolved.object, rules) };
            case 'index':
                return { ...resolved, object: this.#projectIndex(resolved.object, rules) };
        }
    }

    // ─── Helper write verbs (KERNEL-001 fix) ─────────────────────────

    async ingestArtifact(input: IngestArtifactInput) {
        const decision = this.enforce('commit_command', {
            ownerStore: 'artifact',
            commandVerb: 'ingest_artifact',
        });
        this.#assertWriteApproval(decision, { approved: false, verb: 'ingest_artifact' });
        const result = await this.kernel.ingestArtifact(input);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0
            ? {
                ...result,
                artifact: redactArtifact(result.artifact, rules),
                receipt: redactReceipt(result.receipt, rules),
            }
            : result;
    }

    async createEntity(input: CreateEntityInput) {
        const decision = this.enforce('commit_command', {
            ownerStore: 'canonical',
            commandVerb: 'create_entity',
        });
        this.#assertWriteApproval(decision, { approved: false, verb: 'create_entity' });
        const result = await this.kernel.createEntity(input);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0
            ? {
                ...result,
                entity: redactEntity(result.entity, rules),
                receipt: redactReceipt(result.receipt, rules),
            }
            : result;
    }

    async linkEvidence(input: LinkEvidenceInput) {
        const decision = this.enforce('commit_command', {
            ownerStore: 'canonical',
            commandVerb: 'link_evidence',
        });
        this.#assertWriteApproval(decision, { approved: false, verb: 'link_evidence' });
        const result = await this.kernel.linkEvidence(input);
        const rules = this.collectRedactionRules(decision);
        return rules.length > 0
            ? { ...result, receipt: redactReceipt(result.receipt, rules) }
            : result;
    }

    // ─── Provenance / trace verbs (KERNEL-001 fix) ───────────────────

    async traceProvenance(subjectId: string): Promise<ProvenanceEvent[]> {
        let events: ProvenanceEvent[];
        try {
            events = await this.kernel.traceProvenance(subjectId);
        } catch (err) {
            // Enforce policy BEFORE surfacing ProvenanceMissingError so denied
            // callers cannot probe whether a subject has provenance events.
            this.enforce('trace_provenance', {
                resourceUri: `cluster://canonical/${subjectId}`,
            });
            throw err;
        }
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const effectiveVis = this.#effectiveVisibilityRules();
        const allowed: ProvenanceEvent[] = [];
        let firstDenied: PolicyDecision | undefined;

        for (const ev of events) {
            const evUri = `cluster://${ev.subjectStore}/${ev.subjectId}`;
            const evDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'trace_provenance',
                trustZone,
                ownerStore: ev.subjectStore,
                resourceUri: evUri,
            }, this.policyOptions);
            if (evDecision.decision !== 'allow') {
                firstDenied ??= evDecision;
                continue;
            }
            const matchedVis = matchVisibilityRule(evUri, ev.subjectStore, effectiveVis);
            if (matchedVis && !matchedVis.existenceVisible) {
                continue;
            }
            const evRules = this.collectRedactionRules(evDecision);
            allowed.push(evRules.length > 0 ? redactProvenanceEvent(ev, evRules) : ev);
        }

        if (allowed.length === 0 && firstDenied !== undefined) {
            throw new PolicyDeniedError(firstDenied);
        }
        return allowed;
    }

    /**
     * Multi-URI bundle trace. Same per-node policy + visibility + redaction
     * model as {@link traceObject}, applied bundle-wide.
     */
    async traceBundle(bundle: EvidenceBundle, options?: Partial<TraceOptions>): Promise<ProvenanceGraph> {
        const trustZone = this.context.trustZone ?? this.context.principal.trustZone;
        const coarseDecision = evaluatePolicy({
            principal: this.context.principal,
            capability: 'trace_provenance',
            trustZone,
        }, this.policyOptions);

        let rules: RedactionRule[];
        if (coarseDecision.decision === 'allow') {
            rules = this.collectRedactionRules(coarseDecision);
        } else {
            // Allow store-scoped trace grants/denies to proceed when at least one
            // resolved subject in the bundle is permitted; per-node filtering below
            // replaces every disallowed node with a placeholder.
            const anyAllowed =
                bundle.resolvedEntities.some((e) => evaluatePolicy({
                    principal: this.context.principal,
                    capability: 'trace_provenance',
                    trustZone,
                    ownerStore: 'canonical',
                    resourceUri: e.uri,
                    entityKind: e.object.kind,
                }, this.policyOptions).decision === 'allow')
                || bundle.resolvedArtifacts.some((a) => evaluatePolicy({
                    principal: this.context.principal,
                    capability: 'trace_provenance',
                    trustZone,
                    ownerStore: 'artifact',
                    resourceUri: a.uri,
                }, this.policyOptions).decision === 'allow');
            if (!anyAllowed) {
                throw new PolicyDeniedError(coarseDecision);
            }
            rules = [];
        }

        const graph = await this.kernel.traceBundle(bundle, options);
        const effectiveVis = this.#effectiveVisibilityRules();
        const perNodeRules = new Map<string, RedactionRule[]>();

        let redacted = redactGraphNodes(graph, (node: ProvenanceNode) => {
            if (!node.uri) return true;
            const rawStore = node.ownerStore ?? undefined;
            const evalStore = rawStore === 'receipt' ? 'ledger' : rawStore;
            const metaKind = typeof node.metadata?.kind === 'string' ? node.metadata.kind : undefined;
            const vis = checkVisibility(node.uri, evalStore, effectiveVis, metaKind);
            if (!vis.existenceVisible) return false;
            const ownerStore =
                evalStore === 'canonical' || evalStore === 'artifact' || evalStore === 'index' || evalStore === 'ledger'
                    ? evalStore
                    : undefined;
            const nodeDecision = evaluatePolicy({
                principal: this.context.principal,
                capability: 'trace_provenance',
                trustZone,
                ownerStore,
                resourceUri: node.uri,
                entityKind: metaKind,
            }, this.policyOptions);
            if (nodeDecision.decision !== 'allow') return false;
            const nodeRules = this.collectRedactionRules(nodeDecision);
            if (nodeRules.length > 0) {
                perNodeRules.set(node.uri, nodeRules);
            }
            return true;
        });

        const allActorRules = this.#mergeRedactionRules(rules, ...perNodeRules.values());
        if (allActorRules.length > 0) {
            redacted = redactProvenanceActors(redacted, allActorRules);
        }
        redacted = this.rerenderLabelsWithPolicy(redacted, rules, perNodeRules);

        const { warnings, gaps } = sanitizeWarnings(redacted.warnings, redacted.gaps, effectiveVis);
        return { ...redacted, warnings, gaps };
    }

    /**
     * String renderer for a provenance graph. The graph it's invoked with
     * has already been redacted by traceObject / traceBundle, so this is
     * a thin pass-through that still surfaces under the verb-parity
     * contract.
     */
    explainTrace(graph: ProvenanceGraph): string {
        this.enforce('trace_provenance');
        return this.kernel.explainTrace(graph);
    }

    // ─── Visibility check (exposed for callers that need it) ─────────

    checkVisibility(resourceUri: string | undefined, ownerStore: string | undefined, entityKind?: string) {
        return checkVisibility(resourceUri, ownerStore, this.#effectiveVisibilityRules(), entityKind);
    }

    /**
     * KERNEL-C-002 wrapper (Wave C1-Amend) — surface legal next-state
     * moves on a `Command` from `validTransitions(command.status)`.
     *
     * Mirrors {@link ClusterKernel.withNextValidActions}. Pure function
     * — no policy gate needed since the legal-transition table is
     * public knowledge (it's documented in CLI / SDK / MCP surfaces).
     *
     * @param command - A `Command` in any lifecycle status.
     * @returns Envelope with `command` and `nextValidActions`.
     */
    withNextValidActions(command: import('../types/command.js').Command): CommandLifecycleEnvelope {
        return this.kernel.withNextValidActions(command);
    }

    // KERNEL-R003 ≡ SURFACE-R001: the `_kernel` getter was deleted. Every
    // verb that callers need is exposed through the wrappers above (verb
    // parity is compiler-enforced via ClusterKernelInterface). If you find
    // yourself wanting to reach behind this layer, add a wrapper instead.
}
