---
title: Policy & Redaction
description: Principal, Capability, Policy, TrustZone, VisibilityRule. Redaction at every read path.
sidebar:
  order: 4
---

Policy and redaction are **native** to db-cluster — not bolted on. The package is policy-enforced by default: the root factory `createSafeCluster()` hands back a `PolicyEnforcedKernel`-backed handle (raw stores only via the explicit `@mcptoolshop/db-cluster/unsafe` escape hatch), and every read path applies redaction before returning.

This page is the canonical reference. Other docs (CLI, SDK, MCP) link here rather than restate.

## The five types

| Type | Purpose |
|------|---------|
| `Principal` | Identity of the actor requesting the operation. |
| `Capability` | A verb the actor wants to perform (one of 13). |
| `Policy` | A rule binding capabilities to principals + resources, with an effect (allow / deny). |
| `TrustZone` | A named boundary with default policies + zone-level redaction rules. |
| `VisibilityRule` | What's visible vs hidden (existence visibility + metadata visibility) for a principal. |

### Principal

```ts
interface Principal {
    id: string;                 // stable identifier
    name: string;               // human-readable
    roles: string[];            // e.g. ['observer', 'proposer', 'cluster-admin']
    trustZone: string;          // bound zone id (e.g. 'internal', 'ai-facing', 'external')
    metadata?: Record<string, unknown>;
}
```

On the MCP server, principals are configured via `DB_CLUSTER_PRINCIPAL` (JSON, schema-validated, fail-closed on malformed input). On the CLI, configure `principal` inside `<CLUSTER_DIR>/policies.json`.

### Capability

One of 13 atomic capabilities (from `src/types/policy.ts`):

```
discover_existence · read_owner_truth · read_derivative · trace_provenance
read_receipts · read_command · explain_retrieval
propose_mutation · validate_command · approve_command · reject_command
commit_command · compensate_command
```

Each maps to an SDK / MCP / CLI operation. The policy engine evaluates the required capability before the operation runs.

### Policy

```ts
interface Policy {
    id: string;
    name: string;
    priority: number;           // lower number evaluated first; ties broken by id
    match: PolicyMatch;
    decision: 'allow' | 'deny';
    reason: string;
    redaction?: RedactionRule;
}

interface PolicyMatch {
    principals?: string[];      // principal IDs or role names
    trustZones?: string[];
    capabilities?: Capability[];
    stores?: ('canonical' | 'artifact' | 'index' | 'ledger' | '*')[];
    kinds?: string[];
    uriPatterns?: string[];
    commandVerbs?: string[];
}
```

Evaluation is **priority-ordered first-match** (lower `priority` first, ties broken by `id`). If no explicit policy matches, the principal's `TrustZone.defaultCapabilities` are checked before falling back to default-deny.

### TrustZone

```ts
interface TrustZone {
    id: string;
    name: string;
    defaultCapabilities: Capability[];
    defaultScope: Scope;
    approvalMode: 'auto' | 'require_approval' | 'require_approval_for_writes';
    redactionRules: RedactionRule[];
    visibilityRules: VisibilityRule[];
}
```

Default zones: `internal`, `ai-facing`, `external` (defined in `DEFAULT_TRUST_ZONES`). Custom zones can be configured in `<CLUSTER_DIR>/policies.json` (CLI) or via `DB_CLUSTER_POLICIES_FILE` (MCP).

### VisibilityRule

```ts
interface VisibilityRule {
    id: string;
    scope: Scope;
    existenceVisible: boolean;
    emitPlaceholder: boolean;
}
```

When `existenceVisible` is `false`, matching objects are excluded from read and search results so the requester cannot enumerate restricted records. When `emitPlaceholder` is `true`, provenance/summary views can emit a non-identifying placeholder.

## Redaction

`PolicyEnforcedKernel` applies redaction on every read path:

- `redactArtifact` — masks / strips / summarizes / hashes the artifact storagePath.
- `redactEntity` — masks / strips entity attributes, preserving object shape.
- `redactCommand` — strips command payloads, preserving lifecycle metadata.
- `redactReceipt` — strips receipt details, preserving audit shape.
- `redactProvenanceActors` — strips actor identities from provenance graph nodes / edges.
- `redactGraphNodes` — replaces hidden nodes with `[Access restricted]` placeholders.
- `sanitizeWarnings` — removes stale / gap warnings referencing hidden URIs.

### Allowlist redactor

The redactor is **allowlist-based**, not denylist-based. Adding a new field to an internal type does NOT silently leak — the redactor must explicitly opt-in. This was the AGG-005 fix in Wave B1-Amend.

Markers are explicit `RedactionMarker` instances, not byte-level regex mangling — `TraceBuilder` builds labels from structured metadata at render time so the dashboard can render the `[Access restricted]` placeholder accurately.

## Configuring policy

- **CLI:** place a validated policy configuration at `<CLUSTER_DIR>/policies.json` (default `.db-cluster/policies.json`). The CLI does **not** read `DB_CLUSTER_PRINCIPAL` or `DB_CLUSTER_POLICIES_FILE`.
- **MCP server (`db-cluster-mcp`):** pass `DB_CLUSTER_PRINCIPAL` (JSON `Principal`) and/or `DB_CLUSTER_POLICIES_FILE` (path-sandboxed against cwd):

```bash
DB_CLUSTER_PRINCIPAL='{"id":"agent-1","name":"Agent","roles":["observer"],"trustZone":"ai-facing"}' \
DB_CLUSTER_POLICIES_FILE=./policies.json \
npx db-cluster-mcp
```

Both surfaces structurally validate the policies JSON via `validatePolicyConfig` and fail closed on malformed input.

## Inspecting policy

```bash
npx db-cluster policy explain \
  --principal agent-1 \
  --capability read_owner_truth \
  --roles observer \
  --trust-zone ai-facing \
  --uri 'cluster://canonical/...'

npx db-cluster policy test \
  --principal agent-1 \
  --capabilities read_owner_truth,commit_command \
  --roles proposer \
  --trust-zone ai-facing \
  --store canonical
```

Both surface the effective policy decision: matched policy ID + name, allow / deny, and the rule that determined the outcome. Useful for "why is this denied?" debugging.

## Default safety

The default posture depends on the **surface**:

**In-process SDK / `createSafeCluster` (trusted callers).** Out of the box:

- `createSafeCluster` defaults to `DEFAULT_POLICIES`, `DEFAULT_TRUST_ZONES`, `DEFAULT_VISIBILITY_RULES`, and `INTERNAL_TRUSTED_PRINCIPAL` (`roles: ['cluster-admin']`, `trustZone: 'internal'`).
- `new ClusterSDK({ clusterDir })` with no `policies` / `trustZones` / `visibilityRules` runs against an unpoliced kernel (pass `policies` + explicit `principal` to enforce policy).

Production deployments **should** override the principal and supply an explicit policy set.

**MCP server (`db-cluster-mcp`).** The MCP surface does **not** fall back to the
trusted in-process default. It defaults to the **`ai-facing` trust zone with
redaction ON** — artifact content and sensitive attributes are stripped at the
boundary, `cluster_approve_mutation` and `cluster_compensate_mutation` are
refused on the AI-facing surface, and `cluster_commit_mutation` refuses to
commit until an independent operator has moved the command to `approved` status
(via the CLI or a privileged session). The privileged (`internal` /
`cluster-admin`) posture is reachable only when an operator explicitly opts in
via `DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`. See [MCP Integration](../mcp/).

## See also

- [SDK Reference](../sdk/) — `ClusterSDK` accepts `policies`, `trustZones`, `visibilityRules`, `principal` constructor options.
- [MCP Integration](../mcp/) — `cluster_policy_explain` and `cluster_policy_test` are exposed as MCP tools.
