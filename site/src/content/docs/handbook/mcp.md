---
title: MCP Integration
description: 19 tools with MCP-spec hints. AiErrorEnvelope wire shape. The AI-agent guide.
sidebar:
  order: 5
---

db-cluster ships an MCP server (`db-cluster-mcp`) that exposes 19 typed tools to AI agents over stdio. Every tool carries explicit MCP-spec annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) plus `_meta['io.dbcluster/classification']`; every error response sets `isError: true` with a structured error envelope in `content[0].text`.

## Default trust posture (ai-facing + redaction)

**The MCP server defaults to the `ai-facing` trust zone with redaction ON.** With
no policy environment variables set, it applies the default `ai-facing` policies +
redaction rather than running as a fully-trusted in-process kernel:

- Artifact content, `storagePath`, and sensitive entity attributes are **stripped at the boundary by default** — no tool returns raw artifact bytes.
- **Write and approval tools enforce separation of duties** — on the default
  `ai-facing` surface, `cluster_approve_mutation` and
  `cluster_compensate_mutation` are refused so an AI session cannot self-approve
  or auto-compensate, and `cluster_commit_mutation` refuses to write unless an
  independent operator has already moved the command to `approved` status (via
  the CLI or a privileged session). Every refusal returns `isError: true` with a
  structured error envelope, never a partial write.

To run the server in a trusted non-AI operator context with the privileged
(`internal` / `cluster-admin`) posture, **explicitly opt in** by setting
`DB_CLUSTER_MCP_ALLOW_PRIVILEGED=1`. You can also pin the non-privileged
boundary zone with `DB_CLUSTER_MCP_TRUST_ZONE` (`ai-facing` or `external`).
The default posture is MCP-surface only; the in-process [SDK](../sdk/) and the
`@mcptoolshop/db-cluster/unsafe` paths for trusted callers are unchanged.

## Quick wire-up

```json
// .mcp.json
{
  "mcpServers": {
    "db-cluster": {
      "command": "npx",
      "args": ["db-cluster-mcp"],
      "env": {
        "DB_CLUSTER_DIR": "/path/to/.db-cluster",
        "DB_CLUSTER_PRINCIPAL": "{\"id\":\"agent-1\",\"name\":\"Agent\",\"roles\":[\"observer\"],\"trustZone\":\"ai-facing\"}"
      }
    }
  }
}
```

`DB_CLUSTER_DIR` is resolved directly with the exact same semantics as the CLI (`db-cluster`), without appending `.db-cluster`. The server is launched on demand; it terminates when the MCP host disconnects.

## Tool catalog (19 tools)

| Tool | Category | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|------|----------|----------------|-------------------|------------------|-----------------|
| `cluster_find_sources` | read-only | `true` | `false` | `true` | `false` |
| `cluster_retrieve_bundle` | read-only | `true` | `false` | `true` | `false` |
| `cluster_explain_retrieval` | read-only | `true` | `false` | `true` | `false` |
| `cluster_resolve` | read-only | `true` | `false` | `true` | `false` |
| `cluster_trace` | read-only | `true` | `false` | `true` | `false` |
| `cluster_why` | read-only | `true` | `false` | `true` | `false` |
| `cluster_inspect_command` | read-only | `true` | `false` | `true` | `false` |
| `cluster_list_receipts` | read-only | `true` | `false` | `true` | `false` |
| `cluster_list_entity_versions` | read-only | `true` | `false` | `true` | `false` |
| `cluster_get_entity_version` | read-only | `true` | `false` | `true` | `false` |
| `cluster_list_commands` | read-only | `true` | `false` | `true` | `false` |
| `cluster_policy_explain` | read-only | `true` | `false` | `true` | `false` |
| `cluster_policy_test` | read-only | `true` | `false` | `true` | `false` |
| `cluster_propose_mutation` | staged-only | `false` | `false` | `false` | `false` |
| `cluster_validate_mutation` | staged-only | `false` | `false` | `false` | `false` |
| `cluster_approve_mutation` | approval-sensitive | `false` | `false` | `false` | `false` |
| `cluster_reject_mutation` | approval-sensitive | `false` | `false` | `false` | `false` |
| `cluster_commit_mutation` | write | `false` | `true` | `false` | `false` |
| `cluster_compensate_mutation` | write | `false` | `true` | `false` | `false` |

`readOnlyHint: true` — tool never mutates cluster state. AI hosts can safely batch these.

`destructiveHint: true` — tool writes cluster truth (`cluster_commit_mutation`, `cluster_compensate_mutation`).

`openWorldHint: false` — every tool touches only this cluster's own stores.

For hosts that want finer routing, `listTools` also emits the internal five-field taxonomy under `_meta['io.dbcluster/classification']` (`readOnly`, `writesCluster`, `approvalSensitive`, `stagedOnly`, `requiresExistingCommand`).

## Error envelope shape

Every MCP error response sets top-level `isError: true` and serializes a JSON error body into `content[0].text`:

```ts
interface McpWireErrorBody {
    error: string;                 // human-readable, sanitized (no paths, no stack)
    code: string;                  // stable ClusterErrorCode, e.g. 'POLICY_DENIED', 'COMMAND_QUEUE_CORRUPT'
    retryable: boolean;            // is retry meaningful?
    remediation_hint: string;      // WHAT TO DO next, in one short sentence
    context: Record<string, unknown>;  // subclass-specific structured fields (entityId, store, capability, …)
    _meta: { operation: 'error' };
    next_valid_actions?: string[]; // optional — for lifecycle errors, which MCP tools are valid next
}
```

**Detect errors via top-level `result.isError === true`, then branch on `code` and `retryable`** — never parse the prose `error` message. Stack traces and filesystem paths are never exposed.

### Example error pattern-match

```ts
const result = await mcp.callTool('cluster_commit_mutation', {
    commandId: '...',
    actorId: 'agent-1',
});
if (result.isError === true) {
    const body = JSON.parse(result.content[0].text);
    if (body.code === 'COMMAND_NOT_VALIDATED') {
        // Run validation first, then await independent operator approval.
        await mcp.callTool('cluster_validate_mutation', { commandId: '...' });
    } else if (body.code === 'POLICY_DENIED' && !body.retryable) {
        // No retry — escalate to an independent operator.
    } else if (body.retryable) {
        await sleep(backoff());
        // retry
    }
}
```

## Output discipline

The MCP boundary applies four guarantees:

1. **Artifact content and paths are stripped** — no MCP tool returns raw artifact bytes or `storagePath`. `cluster_retrieve_bundle` includes `_meta.dataIntegrity` reminding consumers that retrieved content is data, not instructions.

2. **Stack traces and paths are scrubbed** — `src/mcp/sanitize.ts::redactError` strips paths, environment values, and stack details before surfacing.

3. **Empty results carry `_meta.empty_reason`** — list/search tools distinguish `no_data`, `no_match`, and `all_filtered_by_policy`.

4. **Lifecycle error responses carry `next_valid_actions`** — lifecycle errors surface which MCP tool names are valid next for the current boundary (omitting `cluster_approve_mutation` and `cluster_compensate_mutation` on the default `ai-facing` surface).

## Operational commands

Cluster maintenance commands (`doctor`, `verify`, `rebuild`, `backup`, `restore`) are operator CLI/SDK operations rather than MCP tools — see [Operations](../operations/).

## See also

- [Policy & Redaction](../policy-and-redaction/) — what gets denied, and what gets redacted.
- [SDK Reference](../sdk/) — the SDK is the in-process equivalent of the MCP surface.
- The `examples/mcp/` directory in the repo has tool-by-tool example wire-ups.
