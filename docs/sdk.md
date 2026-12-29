# SDK Reference

The `ClusterSDK` provides programmatic access to db-cluster. It wraps the kernel with a clean API surface that enforces the same laws as CLI and MCP.

## Setup

```typescript
import { ClusterSDK } from '@mcptoolshop/db-cluster/sdk';

const sdk = new ClusterSDK({ clusterDir: '.db-cluster' });
```

The SDK owns its store wiring — pass `clusterDir` and the SDK constructs the
local cluster internally. No raw `stores` parameter is exposed: the package
boundary keeps adapter construction inside the SDK.

### With policies (PolicyEnforcedKernel under the hood)

When `policies` is set, the SDK routes reads and writes through a
`PolicyEnforcedKernel` configured for the supplied `principal`. When `policies`
is omitted the SDK uses a raw `ClusterKernel` — appropriate because constructing
the SDK in-process is itself a trusted act.

> **Note (MCP surface).** This trusted in-process default does **not** apply to
> the MCP server. `db-cluster-mcp` defaults to the `ai-facing` trust zone with
> redaction ON and an enforced approval gate on writes; the privileged posture is
> opt-in only. See [`docs/mcp.md`](mcp.md). The statement above is about the
> in-process SDK constructor.

```typescript
import { ClusterSDK } from '@mcptoolshop/db-cluster/sdk';
import {
    DEFAULT_POLICIES,
    DEFAULT_TRUST_ZONES,
    DEFAULT_VISIBILITY_RULES,
} from '@mcptoolshop/db-cluster/policy';
import type { Principal } from '@mcptoolshop/db-cluster/policy';

const operator: Principal = {
    id: 'operator',
    name: 'Operator',
    roles: ['operator'],
    trustZone: 'internal',
};

const sdk = new ClusterSDK({
    clusterDir: '.db-cluster',
    policies: DEFAULT_POLICIES,
    trustZones: DEFAULT_TRUST_ZONES,
    visibilityRules: DEFAULT_VISIBILITY_RULES,
    principal: operator,
});
```

### Postgres canonical backend

Pass `backends: { canonical: 'postgres' }` and `postgresUrl` in `SDKOptions`
(or `backends: { canonical: 'sqlite' }` for SQLite). Call `await sdk.close()`
when finished to release the Postgres pool or SQLite handle.

## Methods

### Discovery

#### `findSources(query, limit?)`

Search the cluster index and resolve results to owner truth.

```typescript
const result = await sdk.findSources('database architecture');
// result.indexRecords — raw index matches
// result.resolvedEntities — canonical entities (owner truth)
// result.resolvedArtifacts — artifacts (owner truth)
```

#### `retrieveBundle(query, options?)`

Structured evidence bundle with freshness, missing context, and confidence
boundaries. The real `EvidenceBundle` shape is defined in
`src/types/evidence-bundle.ts` — `confidence` is not a single field; it is
expressed via per-claim `confidenceBoundaries`, and gaps are surfaced via
`missingContext`/`freshness`.

```typescript
const bundle = await sdk.retrieveBundle('LLM safety claims', { limit: 10 });

console.log(bundle.resolvedEntities);        // owner truth entities
console.log(bundle.resolvedArtifacts);       // owner truth artifacts
console.log(bundle.confidenceBoundaries);    // [{ claim, reason, level }] — verified | partial | unverified
console.log(bundle.missingContext);          // [{ description, store, expectedId?, impact }]
console.log(bundle.freshness.staleCount);    // stale index records in this bundle
console.log(bundle.freshness.allFresh);      // boolean — every record fresh?
```

#### `explainRetrieval(bundle)`

Explain a retrieval result.

```typescript
const explanation = await sdk.explainRetrieval(bundle);
console.log(explanation.summary);
console.log(explanation.resolvedCount);
console.log(explanation.missingCount);
console.log(explanation.allFresh);
```

### Resolution

#### `resolve(uri)`

Resolve a cluster URI to its owner-store object.

```typescript
const { store, object } = await sdk.resolve('cluster://canonical/entity-id');
// store === 'canonical'
// object is the full Entity
```

### Provenance

#### `traceObject(uri, options?)`

Get the full provenance graph for an object.

```typescript
const graph = await sdk.traceObject('cluster://canonical/entity-id');
for (const node of graph.nodes) {
    console.log(node.type, node.uri, node.ownerStore, node.label);
}
```

#### `why(uri)`

Compact explanation of why an object exists.

```typescript
const explanation = await sdk.why('cluster://canonical/entity-id');
console.log(explanation);
// "Created by developer at 2026-05-26T10:00:00Z. Updated once."
```

### Mutation lifecycle

#### `proposeMutation(input)`

Propose a mutation. Does NOT write to stores.

```typescript
const cmd = await sdk.proposeMutation({
    verb: 'update_entity',
    targetStore: 'canonical',
    payload: { entityId: '...', patch: { name: 'Updated' } },
    proposedBy: 'developer',
});
// cmd.status === 'proposed'
```

#### `validateMutation(commandId)`

Validate a proposed command.

```typescript
const validated = await sdk.validateMutation(cmd.id);
// validated.status === 'validated'
```

#### `approveMutation(commandId, approvedBy, note?)`

Approve a validated command.

```typescript
const approved = await sdk.approveMutation(cmd.id, 'operator', 'Looks good');
// approved.status === 'approved'
```

#### `rejectMutation(commandId, rejectedBy, reason)`

Reject a command. Terminal state.

```typescript
const rejected = await sdk.rejectMutation(cmd.id, 'operator', 'Not needed');
// rejected.status === 'rejected'
```

#### `commitMutation(commandId, actorId)`

Commit — this writes to the target store. Returns command + receipt.

```typescript
const { command, receipt } = await sdk.commitMutation(cmd.id, 'operator');
// command.status === 'committed'
// receipt.commandId === cmd.id
// receipt.provenanceEventId links to ledger
```

#### `compensateMutation(commandId, compensatedBy, reason)`

Correct a committed mutation without erasing it.

```typescript
const { compensatingCommand, originalCommand, receipt } =
    await sdk.compensateMutation(cmd.id, 'operator', 'Name was wrong');
```

### Command inspection

#### `inspectCommand(commandId)`

Get full command lifecycle state.

```typescript
const cmd = await sdk.inspectCommand(commandId);
console.log(cmd.status, cmd.proposedAt, cmd.committedAt);
```

#### `listReceipts(filter?)`

List mutation receipts.

```typescript
const receipts = await sdk.listReceipts({ limit: 10 });
for (const r of receipts) {
    console.log(r.commandId, r.committedAt, r.affectedIds);
}
```

### Policy

#### `policyExplain(input)`

Explain effective policy for a principal. The `Principal` shape is defined
in `src/types/policy.ts` — `{ id, name, roles, trustZone, metadata? }`.
Capabilities are not attached to the principal; they are granted via roles
and trust-zone defaults (see `docs/policy-and-redaction.md`).

```typescript
const result = sdk.policyExplain({
    principal: {
        id: 'agent',
        name: 'Agent',
        roles: ['observer'],
        trustZone: 'ai-facing',
    },
    capability: 'read_owner_truth',
    resourceUri: 'cluster://canonical/entity-id',
});
```

#### `policyTest(input)`

Test policy actions.

```typescript
const result = sdk.policyTest({
    scenario: 'external-read-vs-commit',
    principal: {
        id: 'external',
        name: 'External Caller',
        roles: ['observer'],
        trustZone: 'external',
    },
    actions: [
        { capability: 'read_owner_truth', ownerStore: 'canonical' },
        { capability: 'commit_command', ownerStore: 'canonical' },
    ],
});
// result.results[0].decision === 'allow'
// result.results[1].decision === 'deny'
```

## Version history, lineage & cursor pagination (Wave V2)

- `sdk.listEntityVersions(id)` / `sdk.getEntityVersion(id, version)` — read a canonical entity's retained version history (oldest-first) or one specific version. Owner truth, redacted **per version** under policy (VERSIONS-001).
- `sdk.listArtifactVersions(filename)` — all artifact versions sharing a filename, redacted per element (`storagePath` never escapes).
- `sdk.listCommands(status?)` — list queue commands, optionally by lifecycle status; per-item policy-gated + redacted (mirrors `listReceipts`) (AI-009).
- `sdk.traceProvenance(subjectId)` — the full ledger lineage for a subject (SDK-009: this verb was previously kernel-only and omitted from the SDK).
- `sdk.getReceipt(id)` — fetch a single receipt by id (sanitized), or `null` if absent (SDK-009).
- `sdk.findPage(query, { limit, cursor })` — paginated find returning `{ items, nextCursor }`. The cursor is **opaque** and wraps V1's numeric `offset` — one pagination idiom (SDK-002). Pass `nextCursor` back to fetch the next page; `null` means the last page.

## Ownership law

- The SDK never bypasses the kernel
- Retrieval always resolves to owner truth
- Mutations always go through the command lifecycle
- `commit` is the only method that writes to truth stores
- Every commit produces a receipt and provenance event
- Policy is enforced when using `PolicyEnforcedKernel`
