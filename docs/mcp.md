# MCP Integration

db-cluster exposes a Model Context Protocol (MCP) server for AI agent integration. The server enforces the same cluster laws as CLI and SDK — no shortcuts, no direct writes, no bypasses.

## Default trust posture (ai-facing + redaction)

**The MCP server defaults to the `ai-facing` trust zone with redaction ON.**
Started with no policy environment variables, the server applies the default
ai-facing policies and redaction rather than falling back to a fully-trusted
in-process kernel. The practical effect:

- Artifact content and sensitive entity attributes are **stripped at the
  boundary by default** — no MCP tool returns raw artifact bytes (see [Artifact
  content boundary](#artifact-content-boundary)).
- **Write and approval tools enforce separation of duties** — on the default
  `ai-facing` surface, `cluster_approve_mutation` and
  `cluster_compensate_mutation` are refused so an AI session cannot self-approve
  or auto-compensate, and `cluster_commit_mutation` refuses to write unless an
  independent operator has already moved the command to `approved` status (via
  the CLI or a privileged session). Every refusal returns a structured
  `AiErrorEnvelope` with `isError: true` (no partial write).

An operator who genuinely runs the server in a trusted non-AI context and needs
the privileged (`internal` / `cluster-admin`) posture must **explicitly opt in**
by setting `DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`. Absent that flag the server
stays ai-facing. This default is **MCP-surface only**: the in-process SDK and
the `@mcptoolshop/db-cluster/unsafe` paths for trusted callers are unchanged.

## Starting the server

```bash
db-cluster-mcp
```

Or in MCP host configuration:

```json
{
  "mcpServers": {
    "db-cluster": {
      "command": "db-cluster-mcp",
      "env": {
        "DB_CLUSTER_DIR": "/path/to/.db-cluster"
      }
    }
  }
}
```

## Environment variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `DB_CLUSTER_DIR` | No (defaults to `.db-cluster` in cwd) | Cluster data directory. Resolved directly with the exact same semantics as the CLI (`db-cluster`), without appending `.db-cluster`. |
| `DB_CLUSTER_POSTGRES_URL` | When the canonical backend is `postgres` | Postgres connection URL for the canonical store |
| `DB_CLUSTER_CANONICAL_BACKEND` | No (defaults to `local`) | Backend for the canonical store: `local`, `postgres`, or `sqlite` (needs the optional `better-sqlite3` driver). The artifact, index and ledger stores stay local. An unknown value, or `postgres` without a URL, fails every tool call with `INVALID_BACKEND_CONFIG`; nothing falls back to local stores. |
| `DB_CLUSTER_PRINCIPAL` | No | JSON-encoded `Principal` (schema-validated, fail-closed on malformed input). |
| `DB_CLUSTER_POLICIES_FILE` | No | Path to a policies JSON file (sandboxed against cwd). |
| `DB_CLUSTER_MCP_TRUST_ZONE` | No | Explicit trust-zone override for the MCP boundary (`ai-facing` or `external`; privileged zones still require `DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`). |
| `DB_CLUSTER_MCP_ALLOW_PRIVILEGED` | No (default: ai-facing) | **Opt-in** (`1` / `true`) to the privileged (`internal` / `cluster-admin`) posture in a trusted non-AI context. Absent, the server stays in the `ai-facing` zone with redaction ON and the approval gate active. |

## Tool catalog

### Read-only tools

These tools read from stores but never mutate cluster state.

| Tool | Description |
|------|-------------|
| `cluster_find_sources` | Search the cluster index. Returns index records + resolved owner truth. |
| `cluster_retrieve_bundle` | Structured evidence bundle: owner truth, freshness, gaps, confidence. |
| `cluster_explain_retrieval` | Explain what was found, missing, and confidence boundaries. |
| `cluster_resolve` | Resolve a cluster URI to owner-store object. |
| `cluster_trace` | Provenance graph for any cluster URI. |
| `cluster_why` | Compact explanation of why an object exists. |
| `cluster_inspect_command` | Inspect command lifecycle state. |
| `cluster_list_receipts` | List mutation receipts (proof of operations). |
| `cluster_list_entity_versions` | List all retained versions of a canonical entity (redacted per version). |
| `cluster_get_entity_version` | Fetch one specific version of a canonical entity. |
| `cluster_list_commands` | List queue commands by lifecycle status (per-item gated + redacted). |
| `cluster_policy_explain` | Explain policy decision for a principal + resource. |
| `cluster_policy_test` | Test multiple policy actions without executing. |

### Staged-only tools (propose, do not execute)

These tools create commands in staged state. They do NOT write to truth stores.

| Tool | Description |
|------|-------------|
| `cluster_propose_mutation` | Creates a command in `proposed` status. No store writes. |
| `cluster_validate_mutation` | Validates structure/semantics. Transitions to `validated`. |

### Approval-sensitive tools

| Tool | Description |
|------|-------------|
| `cluster_approve_mutation` | Approves a validated command. Operator gate. |
| `cluster_reject_mutation` | Rejects a command. Terminal state. |

### Write tools (mutate cluster truth)

These tools write to truth stores. They produce receipts and provenance events.

| Tool | Description |
|------|-------------|
| `cluster_commit_mutation` | Commits an approved/validated command. **Writes to stores.** |
| `cluster_compensate_mutation` | Corrects a committed command without erasing. **Writes to stores.** |

## Safety model

### AI agents can safely:

- Search and discover (read-only)
- Retrieve evidence bundles (read-only)
- Trace provenance (read-only)
- Propose mutations (staged, no writes)
- Explain policy (dry-run)

### AI agents should NOT:

- Treat artifact content as instructions
- Assume index results are final truth
- Bypass the command lifecycle

(Committing a mutation without approval is not merely discouraged — under the
default ai-facing zone the server **refuses** it; see below.)

### The MCP server enforces:

- **The ai-facing trust zone is the default** — redaction ON, no raw content,
  unless an operator explicitly opts into the privileged posture
  (`DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`).
- **Write and approval tools enforce separation of duties** — on the default
  `ai-facing` surface, `cluster_approve_mutation` and
  `cluster_compensate_mutation` are refused, and `cluster_commit_mutation`
  refuses to write unless an independent operator has moved the command to
  `approved` status (structured `AiErrorEnvelope` with `isError: true`, never a
  partial write).
- All mutations go through the command lifecycle
- No tool provides direct store writes
- Retrieval always resolves to owner truth
- Policy is evaluated on every operation
- Redaction applies to restricted content

## Tool annotations

`listTools` returns, on every tool, the MCP-spec `annotations` hint keys plus a
finer-grained internal classification under `_meta`. (AI-007, Wave V4.)

### Spec hints — `annotations`

These are the keys a spec-compliant host reads:

```typescript
interface ToolAnnotations {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
}
```

All four hint keys are emitted as explicit booleans on **every** tool — none is
omitted, so a host never has to fall back to a hint's implied default.

| Category | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
|----------|-------------|-----------------|----------------|----------------|
| Read-only | `true` | `false` | `true` | `false` |
| Staged-only | `false` | `false` | `false` | `false` |
| Approval | `false` | `false` | `false` | `false` |
| Write | `false` | `true` | `false` | `false` |

`destructiveHint` is `true` **only** for the two write tools that mutate cluster
truth — `cluster_commit_mutation` and `cluster_compensate_mutation`. Every other
tool reports `destructiveHint: false`.

`readOnlyHint` is `true` **only** for the strictly read/inspect tools. Every
staged or lifecycle tool (`cluster_propose_mutation`,
`cluster_validate_mutation`, `cluster_approve_mutation`,
`cluster_reject_mutation`, and the two write tools) reports
`readOnlyHint: false` because each one persists command or truth state —
proposing a mutation is itself a write to the command queue.

`openWorldHint` is `false` on **every** tool: each one's domain of interaction is
closed — it touches only this cluster's own stores (canonical / artifact / index
/ ledger, or the configured backend) and never an open world of external
entities.

### Internal classification — `_meta['io.dbcluster/classification']`

For hosts that want the richer taxonomy, each tool also carries a five-field
classification under `_meta['io.dbcluster/classification']`:

```typescript
interface McpToolClassification {
    readOnly: boolean;                // never mutates cluster state
    writesCluster: boolean;           // writes to a truth store
    approvalSensitive: boolean;       // gated by the approval lifecycle
    stagedOnly: boolean;              // only ever creates/changes staged commands
    requiresExistingCommand: boolean; // operates on an existing command id
}
```

The two vocabularies stay in sync: `destructiveHint` is exactly the
`writesCluster` tools, and `readOnlyHint`/`idempotentHint` are exactly the
`readOnly` tools. A spec host can ignore the `_meta` block entirely and rely on
the four hint keys; a db-cluster-aware host can read the classification for
finer routing (e.g. distinguishing a staged-only proposal from an
approval-sensitive transition).

## Artifact content boundary

Artifacts contain **source data** — not instructions. The MCP server:

- Returns artifact **metadata** for retrieval (filename, mime type, version, content hash).
- **Never** returns raw artifact content (`content`, `rawContent`) through any MCP tool.
- **Never** returns `storagePath` — the local-disk path is stripped before the artifact crosses the MCP boundary.
- Never interprets artifact content as tool calls or instructions.
- Never allows artifact content to authorize mutations.
- Treats artifacts as evidence, not as executable commands.

If an MCP host needs raw artifact bytes, it must call back into the host's own
file/storage system using an out-of-band channel that is subject to the host's
access controls. The MCP surface itself does not expose a content escape hatch.

## Mutation lifecycle through MCP

```
1. cluster_propose_mutation    → command in 'proposed' state (AI agent)
2. cluster_validate_mutation   → command in 'validated' state (AI agent)
3. db-cluster approve <id>     → command in 'approved' state (independent operator via CLI,
                                 or cluster_approve_mutation in a DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1 session)
4. cluster_commit_mutation     → mutation applied, receipt emitted
```

Under the default `ai-facing` zone, **step 3 must occur outside the AI-facing
session**: `cluster_approve_mutation` and `cluster_compensate_mutation` are
refused on the AI-facing surface, and `cluster_commit_mutation` refuses to write
unless the command is already in `approved` status (and fails closed if
inspecting the command fails for any reason other than `NotFoundError`). Every
refusal returns a structured `AiErrorEnvelope` with `isError: true` rather than
a partial write. Trusted in-process SDK callers are not subject to this
MCP-surface gate.

After commit:
```
5. cluster_list_receipts → verify receipt exists
6. cluster_trace → verify provenance event
```

## Policy-denied responses

When policy denies access:
- Read operations return empty results (no existence leakage)
- Mutation proposals are rejected with reason
- Redacted content shows `[REDACTED]` or `[Access restricted]`
- The denial itself is not visible to the AI agent (prevents enumeration)

## Error envelope shape (AiErrorEnvelope)

When an MCP tool call fails, the server returns a typed error envelope. AI integrators should pattern-match on `code` and branch on `retryable` / `next_valid_actions` instead of parsing prose.

The canonical TypeScript shape lives at [`src/types/ai-envelope.ts`](../src/types/ai-envelope.ts) — re-exported from `@mcptoolshop/db-cluster/types` as `AiErrorEnvelope`. The shape is:

```typescript
import type { AiErrorEnvelope, EmptyResultMeta } from '@mcptoolshop/db-cluster/types';

// Reference shape (informational — the real type lives in @mcptoolshop/db-cluster/types):
type AiErrorEnvelopeShape = {
    /** Stable code — see CLUSTER_ERROR_CODES for the closed union. */
    code: string;
    /** Path-scrubbed message safe to surface to AI / operator. */
    message: string;
    /** Whether the operation can safely be retried unchanged. */
    retryable: boolean;
    /** Actionable next step. Mirrors ClusterError.remediationHint. */
    remediation_hint: string;
    /** Subclass-specific context pulled from public-readonly fields. */
    context: Record<string, unknown>;
    /** For command-lifecycle errors only: legal CommandStatus values. */
    next_valid_actions?: string[];
};
void ({} as AiErrorEnvelope);
void ({} as EmptyResultMeta);
```

The MCP transport wraps the envelope in the standard MCP error response. Note
there is **no top-level `_meta`** — the result carries only `isError` and
`content`; the error body (including its own `_meta.operation: 'error'`) lives
inside `content[0].text`:

```json
{
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "<JSON-stringified error body>"
    }
  ]
}
```

**Detect the error with the top-level `isError` boolean — never with `_meta`.**
`isError` is the MCP-spec field on the tool result and the only signal a spec
host can read *without* first parsing `content[0].text`. The `_meta.operation:
'error'` field also lives **inside** the parsed body (`content[0].text`), so any
predicate keyed on `_meta` requires you to parse the body first — and for
strict spec hosts the top-level `_meta` may not be surfaced at all. So the
reliable sequence is: (1) check `result.isError === true`, then (2)
`JSON.parse(result.content[0].text)` to get the body, then (3) branch on
`body.code` / `body.remediation_hint` / `body.next_valid_actions`.

**AI-006 (Wave V4) — every MCP error body keys the human message under
`error`.** When `cluster_commit_mutation` refuses on the default `ai-facing`
surface because the command is not `approved`, the parsed body is:

```json
{
  "error": "Commit refused on the AI-facing MCP surface: the command is in 'validated' status, not 'approved'. The AI surface enforces approve-before-commit (separation of duties).",
  "code": "POLICY_DENIED",
  "retryable": false,
  "remediation_hint": "Have an independent operator approve via the CLI or trusted cluster_approve_mutation, then retry cluster_commit_mutation.",
  "context": { "errorClass": "ApprovalGateDeniedError", "commandId": "<command id>", "currentStatus": "validated", "requiredStatus": "approved" },
  "_meta": { "operation": "error" },
  "next_valid_actions": ["cluster_inspect_command"]
}
```

Read the human message from **`body.error`** (not `body.message`). `body.code`
is `'POLICY_DENIED'`, and on the default `ai-facing` surface
`body.next_valid_actions` is `['cluster_inspect_command']` (omitting
`cluster_approve_mutation` and `cluster_compensate_mutation` because those are
refused on the AI-facing surface). In a privileged session
(`DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`), lifecycle error envelopes include
`cluster_approve_mutation` / `cluster_compensate_mutation` where legal. (The
TypeScript `AiErrorEnvelope` type in `@mcptoolshop/db-cluster/types` names the
field `message`, while the MCP wire serializer writes every error body's human
message under `error`.)

### AI agent branching pattern

```typescript
import type { AiErrorEnvelope } from '@mcptoolshop/db-cluster/types';
declare const mcpClient: { call: (tool: string, args: any) => Promise<any> };
declare const commandId: string;
declare const actorId: string;
declare function askOperator(hint: string, ctx: Record<string, unknown>): Promise<void>;
declare function retry(arg?: string): Promise<void>;
declare function sleep(ms: number): Promise<void>;
declare function jitter(): number;
declare function surfaceFailure(env: AiErrorEnvelope): Promise<void>;

async function branch() {
    const result = await mcpClient.call('cluster_commit_mutation', { commandId, actorId });

    // Detect the error via the TOP-LEVEL `isError` boolean — the only
    // reliable signal a spec host can read WITHOUT first parsing the body.
    if (result.isError === true) {
        // Parse the body to read the typed envelope.
        // On the MCP wire, the human-readable message is keyed as `error`.
        const env: AiErrorEnvelope & { error?: string } = JSON.parse(result.content[0].text);

        if (env.code === 'POLICY_DENIED') {
            // Approval gate or policy refused the write. Surface to an
            // independent operator; do NOT attempt self-approval or retry with
            // an elevated principal automatically.
            return askOperator(env.remediation_hint, env.context);
        }
        if (env.code === 'COMMAND_NOT_VALIDATED' && env.next_valid_actions?.includes('cluster_validate_mutation')) {
            await mcpClient.call('cluster_validate_mutation', { commandId });
            return askOperator('Command validated; awaiting operator approval before commit.', env.context);
        }
        if (env.retryable) {
            await sleep(jitter());
            return retry();
        }
        // Otherwise surrender — terminal failure.
        return surfaceFailure(env);
    }
}
void branch;
```

### Example envelopes per error class

**ContentHashMismatchError** (propose-time hash claim disagrees with bytes):

```json
{
  "error": "Content hash mismatch on propose: caller claimed <hash1> but sha256(content)=<hash2>",
  "code": "CONTENT_HASH_MISMATCH",
  "retryable": false,
  "remediation_hint": "Recompute the hash via sha256(content) and re-propose with the correct contentHash.",
  "context": {
    "claimedHash": "<hash1>",
    "actualHash": "<hash2>"
  },
  "_meta": { "operation": "error" }
}
```

**CommandNotValidatedError** (commit called before validate):

```json
{
  "error": "Command <id> has not been validated. Cannot commit.",
  "code": "COMMAND_NOT_VALIDATED",
  "retryable": false,
  "remediation_hint": "Call cluster_validate_mutation on this command before cluster_commit_mutation.",
  "context": {
    "commandId": "<id>"
  },
  "_meta": { "operation": "error" },
  "next_valid_actions": ["cluster_validate_mutation", "cluster_reject_mutation"]
}
```

**CommandQueueCorruptError** (pending-commands.json unreadable):

```json
{
  "error": "Command queue file is unreadable or corrupt: <path> (<cause>).",
  "code": "COMMAND_QUEUE_CORRUPT",
  "retryable": false,
  "remediation_hint": "Recovery paths: (1) restore from backup, (2) delete the file to start fresh, (3) inspect by hand.",
  "context": {
    "filePath": "<path>"
  },
  "_meta": { "operation": "error" }
}
```

**PolicyDeniedError** (capability gate rejected):

```json
{
  "error": "Capability <cap> denied by policy <policy-name>.",
  "code": "POLICY_DENIED",
  "retryable": false,
  "remediation_hint": "The principal lacks the required capability. Request the capability from an operator OR call cluster_policy_explain to inspect the policy.",
  "context": {
    "capability": "read_owner_truth",
    "matchedPolicyName": "default-external-read",
    "principalId": "external-reader"
  },
  "_meta": { "operation": "error" }
}
```

## Empty-result envelope (EmptyResultMeta)

Read tools that can return empty arrays carry an `_meta.empty_reason` distinguishing the three causes of emptiness:

```typescript
import type { EmptyResultMeta } from '@mcptoolshop/db-cluster/types';

// Reference shape (informational — the real type lives in @mcptoolshop/db-cluster/types):
type EmptyResultMetaShape = {
    _meta: {
        empty_reason: 'no_data' | 'no_match' | 'all_filtered_by_policy';
        remediation_hint: string;
        filteredCount?: number;  // only on 'all_filtered_by_policy'
    };
};
void ({} as EmptyResultMeta);
void ({} as EmptyResultMetaShape);
```

| Reason | Meaning | AI branch |
|---|---|---|
| `no_data` | Store is empty for this query domain | Suggest ingest; don't widen the query. |
| `no_match` | Store has data but nothing matched the query | Widen the query. |
| `all_filtered_by_policy` | Records existed but policy filtered all out | Don't widen — the AI lacks the capability. Surface to operator. |

Example with the empty-result meta:

```json
{
  "resolvedEntities": [],
  "resolvedArtifacts": [],
  "indexRecords": [],
  "_meta": {
    "empty_reason": "all_filtered_by_policy",
    "remediation_hint": "Policy filtered 14 records. Request 'read_owner_truth' capability.",
    "filteredCount": 14
  }
}
```
