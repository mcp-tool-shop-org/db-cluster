# Policy and Redaction

db-cluster enforces trust boundaries natively. Policy is not bolted on — it is evaluated on every operation through the `PolicyEnforcedKernel`.

## Principals

Every actor in the system is a `Principal`:

```typescript
interface Principal {
    id: string;
    name: string;
    roles: string[];
    trustZone: string;
    metadata?: Record<string, unknown>;
}

type Capability =
    | 'discover_existence'    // can see that an object exists in search/index
    | 'read_owner_truth'      // can read the full object from its owner store
    | 'read_derivative'       // can read index/derivative records
    | 'trace_provenance'      // can walk provenance graph
    | 'propose_mutation'      // can propose a command (writes nothing)
    | 'validate_command'      // can trigger validation on a proposed command
    | 'approve_command'       // can approve a validated command
    | 'reject_command'        // can reject a command
    | 'commit_command'        // can commit a validated/approved command (writes truth)
    | 'compensate_command'    // can compensate a committed command
    | 'read_receipts'         // can read mutation receipts
    | 'read_command'          // can inspect command lifecycle state
    | 'explain_retrieval';    // can see retrieval explanation / stale warnings
```

Capabilities are granted via `roles`. Roles are defined separately (each role
bundles a `capabilities: Capability[]` plus a `scope`), so principals carry
named roles rather than raw capability lists.

## Trust zones

Trust zones define security boundaries:

| Zone | Purpose |
|------|---------|
| `internal` | Trusted operators — read-only default capabilities across all stores, `auto` approval mode |
| `ai-facing` | AI agents (MCP/SDK default) — discovery/derivative defaults, `require_approval_for_writes`, strips `artifact_content` |
| `external` | Untrusted consumers — index-only discovery, `require_approval`, strips `artifact_content`, masks `provenance_actors`, hides `ledger` |

**MCP-surface default.** The MCP server (`db-cluster-mcp`) defaults to the
**`ai-facing` trust zone with redaction ON** — artifact content and sensitive
attributes are stripped at the boundary, `cluster_approve_mutation` and
`cluster_compensate_mutation` are refused on the AI-facing surface, and
`cluster_commit_mutation` refuses to commit until an independent operator has
moved the command to `approved` status (via the CLI or a privileged session).
The privileged (`internal` / `cluster-admin`) posture is reachable only when an
operator explicitly opts in via `DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1` (see
[MCP Integration](mcp.md)). This default applies to the MCP surface only —
in-process SDK callers supply their own `principal` + policies.

## Policies

Policies are first-match, deny-wins:

```typescript
interface Policy {
    id: string;
    name: string;
    priority: number;
    match: PolicyMatch;
    decision: 'allow' | 'deny';
    reason: string;
    redaction?: RedactionRule;
}

interface PolicyMatch {
    principals?: string[];
    trustZones?: string[];
    capabilities?: Capability[];
    stores?: string[];
    kinds?: string[];
    uriPatterns?: string[];
    commandVerbs?: string[];
}
```

Lower `priority` numbers are evaluated first (ascending order; ties broken by policy `id`). The first matching rule wins; if no rule matches, zone `defaultCapabilities` are checked before falling back to default-deny.

## Redaction

When policy allows access but with restrictions, redaction strips sensitive data while preserving object shape:

```typescript
interface RedactionRule {
    id: string;
    target: RedactionTarget;
    behavior: 'strip' | 'mask' | 'summarize' | 'hash';
    reason: string;
}
```

| Behavior | Effect |
|----------|--------|
| `strip` | Remove field entirely |
| `mask` | Replace value with `[REDACTED]` |
| `summarize` | Replace with summary text |
| `hash` | Replace with SHA-256 hash |

### What gets redacted

- **Entity attributes** (`entity_attributes`) — sensitive fields masked/stripped
- **Entity names** (`entity_name`) — gates the `name` component of entity-type
  provenance node labels. When this rule applies, the rendered label becomes
  `<kind>: [REDACTED]` instead of `<kind>: <name>`. Re-rendered at the
  PolicyEnforcedKernel boundary via `renderProvenanceLabel(metadata.labelData,
  policyView)` — the bare ClusterKernel surface always renders the literal
  name (see [Label rendering boundary](#label-rendering-boundary) below).
- **Artifact content/paths** (`artifact_content`) — storage locations hidden
- **Artifact filenames** (`artifact_filename`) — gates the `filename`
  component of artifact-type provenance node labels. Rendered label becomes
  `[REDACTED] v<version>` instead of `<filename> v<version>`. Same re-render
  boundary as `entity_name`.
- **Command payloads** (`command_payload`) — mutation details stripped
- **Receipt details** (`receipt_details`) — specific changes masked
- **Provenance actors** (`provenance_actors`) — identity hidden in traces
- **Index source URIs** (`index_source_uri`) — original source path hidden
  in index records
- **Graph nodes** — restricted nodes replaced with `[Access restricted]`
  placeholders (via visibility rules)

### Label rendering boundary

Provenance graph node labels (`ProvenanceNode.label: string`) carry the
literal identifier when produced by the bare `ClusterKernel`. The
`PolicyEnforcedKernel.traceObject` / `traceBundle` re-render every node
via `renderProvenanceLabel(metadata.labelData, policyView)` so the
`entity_name` and `artifact_filename` targets actually gate the rendered
string. Holding a bare-kernel graph is a trusted-internal operation;
surfacing it to an AI-facing trust zone without going through the
PolicyEnforcedKernel is a doctrine violation.

## Visibility rules

Some objects are invisible to certain principals:

```typescript
interface VisibilityRule {
    id: string;
    scope: Scope;
    existenceVisible: boolean;
    emitPlaceholder: boolean;
}
```

When `existenceVisible: false`, matching objects are excluded from read/search results to prevent existence leakage; when `emitPlaceholder: true`, traces/summaries can emit a non-identifying placeholder.

## CLI

```bash
# Explain what policy decides for a principal
db-cluster policy explain \
  --principal agent \
  --capability read_owner_truth \
  --roles observer \
  --trust-zone ai-facing \
  --uri 'cluster://canonical/entity-id'

# Test multiple capabilities in a single scenario
db-cluster policy test \
  --principal agent \
  --capabilities read_owner_truth,commit_command \
  --roles proposer \
  --trust-zone ai-facing \
  --store canonical
```

## SDK

```typescript
const explanation = sdk.policyExplain({
    principal: { id: 'agent', name: 'Agent', roles: ['observer'], trustZone: 'ai-facing' },
    capability: 'read_owner_truth',
    resourceUri: 'cluster://canonical/entity-id',
});

const test = sdk.policyTest({
    scenario: 'external-read-vs-commit',
    principal: { id: 'external', name: 'External', roles: ['observer'], trustZone: 'external' },
    actions: [
        { capability: 'read_owner_truth', ownerStore: 'canonical' },
        { capability: 'commit_command', ownerStore: 'canonical' },
    ],
});
// test.results[0].decision === 'allow'
// test.results[1].decision === 'deny'
```

## MCP

```json
{"tool": "cluster_policy_explain", "arguments": {"principal": {"id": "agent", "name": "Agent", "roles": ["observer"], "trustZone": "ai-facing"}, "capability": "read_owner_truth", "resourceUri": "cluster://canonical/..."}}
```

```json
{"tool": "cluster_policy_test", "arguments": {"scenario": "proposer-check", "principal": {"id": "agent", "name": "Agent", "roles": ["proposer"], "trustZone": "ai-facing"}, "actions": [{"capability": "read_owner_truth", "ownerStore": "canonical"}]}}
```

## Enforcement layers

| Layer | What it does |
|-------|-------------|
| PolicyEnforcedKernel | Wraps every kernel operation with policy check |
| Visibility filtering | Excludes invisible objects from results |
| Redaction | Strips sensitive fields from allowed results |
| Command verb restriction | Blocks unauthorized mutation verbs |
| Trust zone scoping | Limits operations by zone |

## Ownership law

- Policy is evaluated on **every** kernel operation — reads and writes
- Redaction preserves object shape but removes sensitive content
- Denied objects are invisible, not "access denied" in results
- Policy does not change store truth — it controls what consumers see
- The ledger records policy decisions as part of provenance
- Restricted provenance traces show `[Access restricted]` placeholders

## What this is NOT

- Not RBAC bolted onto a database
- Not row-level security
- Not an ACL file
- Policy is structural and deterministic — no LLM-based access decisions
- Redaction is content-aware, not field-level permissions only
