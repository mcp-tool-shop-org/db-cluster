# CLI Reference

Complete command reference for `db-cluster`.

## Cluster initialization

### `db-cluster init`

Initialize a new cluster in the current directory. Creates `.db-cluster/` with canonical, artifact, index, and ledger stores.

```bash
db-cluster init
```

## Artifact ingestion

### `db-cluster ingest <file>`

Ingest a source file into the artifact store. Creates an index record for discoverability.

```bash
db-cluster ingest ./research-paper.pdf
db-cluster ingest ./meeting-notes.md
```

The artifact store takes ownership. The file is immutable after ingestion.

## Entity management

### `db-cluster entity create`

Create a canonical entity.

```bash
db-cluster entity create --kind claim --name "LLMs need structured mutation boundaries" --attr '{"confidence":"high"}'
```

## Linking

### `db-cluster link`

Link an artifact as evidence for an entity.

```bash
db-cluster link --entity <id> --artifact <id>
```

Creates a provenance event in the ledger. Neither store's truth is mutated.

## Discovery and retrieval

### `db-cluster find <query>`

Search the cluster index.

```bash
db-cluster find "database architecture"
db-cluster find "safety claims" --limit 5
```

### `db-cluster inspect <entity-id>`

Inspect a canonical entity. Returns owner truth, not index projection.

```bash
db-cluster inspect <entity-id>
```

### `db-cluster retrieve <query>`

Retrieve a structured evidence bundle.

```bash
db-cluster retrieve "LLM safety"
db-cluster retrieve "mutation boundaries" --limit 10
```

### `db-cluster explain-retrieval <query>`

Retrieve and explain — shows what was found, missing, and confidence.

```bash
db-cluster explain-retrieval "provenance model"
```

### `db-cluster resolve <uri>`

Resolve a cluster URI to its owner-store object.

```bash
db-cluster resolve cluster://canonical/<id>
db-cluster resolve cluster://artifact/<id>
```

## Provenance

### `db-cluster trace <uri>`

Trace provenance for any cluster URI.

```bash
db-cluster trace cluster://canonical/<id>
db-cluster trace cluster://artifact/<id> --depth 5
```

### `db-cluster why <uri>`

Compact explanation of why an object exists.

```bash
db-cluster why cluster://canonical/<id>
```

### `db-cluster lineage <uri>`

Full bidirectional lineage trace.

```bash
db-cluster lineage cluster://canonical/<id>
db-cluster lineage cluster://canonical/<id> --depth 10
```

### `db-cluster trace-bundle <query>`

Retrieve a bundle and trace its full provenance graph.

```bash
db-cluster trace-bundle "database claims"
```

## Mutation lifecycle

### `db-cluster propose <command-json>`

Propose a mutation. Does NOT write to stores.

```bash
db-cluster propose '{"verb":"update_entity","targetStore":"canonical","payload":{"entityId":"...","patch":{"name":"new"}},"proposedBy":"dev"}'
```

### `db-cluster validate <command-id>`

Validate a proposed command.

```bash
db-cluster validate <command-id>
```

### `db-cluster approve <command-id>`

Approve a validated command. Pass the global `--actor <id>` flag (or `DB_CLUSTER_OPERATOR`) to set the approver identity.

```bash
db-cluster --actor operator approve <command-id> --note "Reviewed"
```

### `db-cluster reject <command-id>`

Reject a command.

```bash
db-cluster --actor operator reject <command-id> --reason "Not needed"
```

### `db-cluster commit <command-id>`

Commit a mutation. **Writes to the target store.** Emits receipt and provenance event.

```bash
db-cluster --actor operator commit <command-id>
# Single-actor auto-walk (acknowledges no separation of duties):
db-cluster commit <command-id> --self-approve --accept-soft-duty-bypass
```

### `db-cluster compensate <command-id>`

Compensate a committed command. Creates a correction without erasing. Destructive — requires interactive confirmation or `--yes` / `--force` (supports `--dry-run`).

```bash
db-cluster --actor operator compensate <command-id> --reason "Name was wrong" --yes
```

### `db-cluster inspect-command <command-id>`

Inspect full command lifecycle state.

```bash
db-cluster inspect-command <command-id>
```

### `db-cluster receipts`

List mutation receipts.

```bash
db-cluster receipts
db-cluster receipts --limit 5
```

## Index maintenance

### `db-cluster index status`

Show index record counts and staleness estimate.

```bash
db-cluster index status
```

### `db-cluster index stale`

List index records that do not match source truth.

```bash
db-cluster index stale
```

### `db-cluster index explain <record-id>`

Explain why an index record exists and whether it is stale.

```bash
db-cluster index explain <record-id>
```

### `db-cluster index rebuild`

Clear and rebuild the index from owner stores (destructive; supports `--dry-run`, `--yes`, `--force`).

```bash
db-cluster index rebuild --dry-run
db-cluster index rebuild --yes
```

## Policy

The CLI loads cluster policy configuration from `<CLUSTER_DIR>/policies.json` when present (it does **not** read the MCP-only `DB_CLUSTER_PRINCIPAL` / `DB_CLUSTER_POLICIES_FILE` environment variables).

### `db-cluster policy explain`

Explain effective policy for a principal (dry-run).

```bash
db-cluster policy explain \
  --principal agent \
  --capability read_owner_truth \
  --roles observer \
  --trust-zone ai-facing \
  --uri 'cluster://canonical/entity-id'
```

### `db-cluster policy test`

Test multiple capabilities for a principal in one run.

```bash
db-cluster policy test \
  --principal external \
  --capabilities read_owner_truth,commit_command \
  --roles observer \
  --trust-zone external \
  --store canonical
```

## Store management

Every data command opens its stores on the backend named by `DB_CLUSTER_CANONICAL_BACKEND`, which can be `local`, `postgres` or `sqlite` (unset means `local`). Postgres also needs `DB_CLUSTER_POSTGRES_URL`. Only the canonical store is selected this way; artifact, index and ledger stay local. An unknown value or a missing URL exits 78 (`INVALID_BACKEND_CONFIG`).

### `db-cluster stores verify`

Verify store backend configuration and connectivity. For Postgres it checks the connection and migrations; for SQLite, that the database opens; for local, that the cluster directory exists.

```bash
db-cluster stores verify
```

### `db-cluster stores migrate`

Run pending migrations for physical backends. Postgres applies the canonical schema. SQLite migrates whenever the database opens, so this just opens it. Local needs none.

```bash
db-cluster stores migrate
```

### `db-cluster stores list`

List configured backends: the canonical backend from `DB_CLUSTER_CANONICAL_BACKEND`, and local for the other stores.

```bash
db-cluster stores list
```

## Operations

### `db-cluster doctor`

Full cluster health assessment.

```bash
db-cluster doctor
db-cluster doctor --json
```

### `db-cluster verify`

Verify cluster invariants (data consistency).

```bash
db-cluster verify
db-cluster verify --json --sample 200
```

> **Exit codes reflect health.** `doctor` and `verify` are not pure
> reporters — they encode cluster health in the **exit code** so CI can branch
> on `$?` without parsing output. A healthy run exits `0`. A non-healthy run
> exits non-zero: a `corrupt` or `unreachable` cluster exits `70`
> (`EX_SOFTWARE`); any other non-healthy state (e.g. `degraded`, `stale`,
> `missing`) exits `1`. See [Exit Codes](#exit-codes) for the full map. Both
> commands remain read-only — they never mutate cluster state.

### `db-cluster stats`

Show cluster entity / command / receipt **counts**. Cheap aggregation — it
totals stored objects (`entities`, `commands`, `receipts`) and does **not**
maintain per-operation signal counters.

```bash
db-cluster stats
db-cluster stats --json
```

`--json` emits the counts as an object, e.g. `{ "entities": 12, "commands": 4, "receipts": 9 }`.

### `db-cluster rebuild index`

Rebuild the index from canonical + artifact truth.

```bash
db-cluster rebuild index
db-cluster rebuild index --dry-run
db-cluster rebuild index --json
```

### `db-cluster rebuild check`

Check for stale or orphan index records.

```bash
db-cluster rebuild check
db-cluster rebuild check --json
```

### `db-cluster backup`

Export cluster state to JSON. With `-o`, an existing file is not overwritten unless you pass `--force` (or `--yes`): the command stops before reading the stores and exits 73 (`BACKUP_TARGET_EXISTS`).

```bash
db-cluster backup
db-cluster backup -o ./cluster-backup.json
db-cluster backup -o ./cluster-backup.json --force
```

### `db-cluster restore <file>`

Restore cluster state from backup.

```bash
db-cluster restore ./cluster-backup.json
db-cluster restore ./cluster-backup.json --json
```

### `db-cluster migration-status`

Check Postgres schema migration state.

```bash
db-cluster migration-status
db-cluster migration-status --json
```

### `db-cluster verify-schema`

Validate physical backend schema structure.

```bash
db-cluster verify-schema
db-cluster verify-schema --json
```

## Version history & command listing (Wave V2)

### `db-cluster versions <entity-id>`

List all retained versions of a canonical entity (oldest-first). Honors `--json`.

```bash
db-cluster versions <entity-id>
db-cluster versions <entity-id> --json
```

### `db-cluster list-commands`

List commands in the queue, optionally filtered by lifecycle status. Per-item policy-gated. Honors `--json` and `--quiet`.

```bash
db-cluster list-commands
db-cluster list-commands --status proposed
db-cluster list-commands --json
```

## Shell completion

### `db-cluster completion <shell>`

Output a shell-completion script for `db-cluster`. Pipe through `source` (bash/zsh) or dot-source (pwsh) to install for the current shell.

```bash
# bash
source <(db-cluster completion bash)

# zsh
db-cluster completion zsh > "${fpath[1]}/_db-cluster"

# pwsh
db-cluster completion pwsh | Out-String | Invoke-Expression
```

Completion is generated by walking the registered command tree — adding a new subcommand auto-flows through.

## JSON output

Most operational commands support `--json` for structured output:

```bash
db-cluster doctor --json
db-cluster verify --json
db-cluster rebuild check --json
db-cluster backup
db-cluster migration-status --json
```

All JSON output is valid, parseable, and suitable for automation pipelines.

### Structured errors under `--json`

When `--json` is set, errors are **also** emitted as a structured object on
**stdout**, in addition to the human-readable message on stderr (the two are
additive — the stderr line is never suppressed). The shape is:

```json
{ "error": { "code": "POLICY_DENIED", "message": "<path-scrubbed message>", "hint": "<remediation hint or null>" } }
```

`code` is the stable typed-error code (the same one the exit code maps from),
`message` is the path-scrubbed headline, and `hint` is the remediation hint
(or `null` when the code has none). **Exit codes are unchanged** — the structured
error object is purely additive; the `0 / 1 / 65 / 70 / 73 / 77 / 78` sysexits map in
[Exit Codes](#exit-codes) is intact. A consumer can read the JSON from stdout and
still branch on `$?`.

## Exit Codes

The CLI maps every typed error to a stable POSIX exit code (`<sysexits.h>`). Operator pipelines can branch on the exit code without parsing stderr.

| Code | Exit | sysexits | Description | Example trigger |
|---|---|---|---|---|
| `POLICY_DENIED` | `77` | `EX_NOPERM` | Capability gate rejected the action | `db-cluster propose --actor low-trust-actor mutation foo` |
| `CORRUPT_STORE` | `70` | `EX_SOFTWARE` | A store file failed JSON.parse / integrity check | `db-cluster doctor` against a tampered `entities.json` |
| `COMMAND_QUEUE_CORRUPT` | `70` | `EX_SOFTWARE` | `pending-commands.json` unreadable | `db-cluster validate <id>` after manual edit |
| `COMMAND_QUEUE_PERSISTENCE_LOST` | `70` | `EX_SOFTWARE` | Marker file present but queue file deleted | `db-cluster validate <id>` after partial restore |
| `RECEIPT_FAILED` | `70` | `EX_SOFTWARE` | Store mutated but receipt write failed | `db-cluster commit <id>` when ledger is full |
| `LEDGER_CYCLE_DETECTED` | `70` | `EX_SOFTWARE` | parentEventId chain has a cycle | `db-cluster trace <uri>` over a corrupted ledger |
| `BUFFER_SIDE_CHANNEL_NOT_SUPPORTED` | `70` | `EX_SOFTWARE` | Adapter can't stage Buffer payloads | (reserved for v0.2 remote adapters) |
| `BACKUP_TARGET_EXISTS` | `73` | `EX_CANTCREAT` | The backup output file already exists | `db-cluster backup -o existing.json` without `--force` |
| `CONTENT_HASH_MISMATCH` | `65` | `EX_DATAERR` | propose-time hash mismatch on `ingest_artifact` | `db-cluster propose '{"verb":"ingest_artifact","payload":{"contentHash":"deadbeef..","content":..}}'` |
| `INVALID_CONTENT_HASH` | `65` | `EX_DATAERR` | Hash isn't 64-char lowercase hex | `db-cluster propose '{"verb":"ingest_artifact","targetStore":"artifact","payload":{"filename":"a.txt","contentHash":"bogus123","mimeType":"text/plain"}}'` |
| `STAGED_CONTENT_TAMPERED` | `65` | `EX_DATAERR` | Staging file rewritten between propose and commit | `db-cluster commit <id>` after manual staging-dir edit |
| `INVALID_CONTENT_SHAPE` | `65` | `EX_DATAERR` | `payload.content` is JSON-roundtripped Buffer | propose with `content: {type:'Buffer', data:[...]}` |
| `INVALID_ACTOR` | `65` | `EX_DATAERR` | A mutation's actor (`actorId`, `proposedBy`, `approvedBy`, `rejectedBy`, `compensatedBy`) is missing or blank | Not reachable from the CLI, which always supplies one (`--actor`, `DB_CLUSTER_OPERATOR`, the OS user); an SDK or MCP call with `approvedBy: ""` |
| `INVALID_CLUSTER_URI` | `65` | `EX_DATAERR` | URI doesn't match `cluster://<store>/<id>`, or names an unknown store | `db-cluster resolve 'not a uri'`; `trace`, `why` and `lineage` too |
| `COMMAND_VALIDATION_FAILED` | `65` | `EX_DATAERR` | A command's payload failed its verb's validation checks | `db-cluster entity create --kind note --name ""` |
| `IMPORT_CONFLICT` | `65` | `EX_DATAERR` | Restore record id matches but content differs | `db-cluster restore tampered-backup.json` |
| `INVALID_BACKUP` | `65` | `EX_DATAERR` | Backup payload is not a valid envelope (null / bare value / array / wrong `version`) | `echo null > b.json && db-cluster restore b.json` |
| `IMPORT_SNAPSHOT_NOT_SUPPORTED` | `65` | `EX_DATAERR` | A store cannot restore records under their original ids | Not reachable with the shipped adapters, which all can; `db-cluster restore <file>` into a custom adapter without `importSnapshot` |
| `INVALID_POLICY_CONFIG` | `78` | `EX_CONFIG` | Policy JSON failed validation | malformed `<CLUSTER_DIR>/policies.json` |
| `INVALID_REDACTION_RULE` | `78` | `EX_CONFIG` | Redaction rule failed schema validation | malformed `redactionRules` in `<CLUSTER_DIR>/policies.json` |
| `INVALID_ROTATE_TIMESTAMP` | `78` | `EX_CONFIG` | `LedgerStore.rotate(beforeTimestamp)` not ISO-8601 | programmatic `ledger.rotate("not-a-date")` |
| `ROTATE_BOUNDARY_IN_FUTURE` | `78` | `EX_CONFIG` | rotate boundary is in the future | programmatic `ledger.rotate("2099-01-01T00:00:00Z")` |
| `INVALID_BACKEND_CONFIG` | `78` | `EX_CONFIG` | Unknown `DB_CLUSTER_CANONICAL_BACKEND`, or `postgres` without `DB_CLUSTER_POSTGRES_URL` | `DB_CLUSTER_CANONICAL_BACKEND=mysql db-cluster stats` |
| `NOT_FOUND` | `1` | (generic) | Object missing in named store | `db-cluster inspect bogus-id` |
| `PROVENANCE_MISSING` | `1` | (generic) | Subject has no lineage events | `db-cluster trace <uri>` on a record without provenance |
| `RESOLVE_NOT_FOUND` | `1` | (generic) | URI cannot be resolved to owner truth | `db-cluster resolve cluster://canonical/bogus` |
| `COMMAND_NOT_VALIDATED` | `1` | (generic) | Cannot commit an unvalidated command | `db-cluster commit <id>` before `validate <id>` |
| `COMMAND_NOT_FOUND` | `1` | (generic) | Command id missing from queue | `db-cluster validate bogus-id` |
| `COMMAND_REJECTED` | `1` | (generic) | Cannot operate on a rejected command | `db-cluster commit <id>` on a rejected command |
| `COMMAND_ALREADY_TERMINAL` | `1` | (generic) | Command in terminal status (committed/rejected/compensated) | `db-cluster approve <id>` on a committed command |
| `INVALID_STATE_TRANSITION` | `1` | (generic) | Transition not legal for current status | `db-cluster commit <id>` directly on a proposed command |
| (anything else / unhandled) | `1` | (generic) | Generic failure — inspect stderr | crash without a typed error |

### Branching on exit codes

```bash
# Example: retry on transient, escalate on data error, surrender on permission.
db-cluster commit "$ID"
case $? in
  0) echo "committed" ;;
  65) echo "DATA INTEGRITY FAILURE — see stderr; do NOT retry"; exit 65 ;;
  70) echo "INTERNAL — restore from backup; see docs/runbooks/"; exit 70 ;;
  77) echo "PERMISSION DENIED — request capability; do NOT widen automatically"; exit 77 ;;
  78) echo "CONFIG ERROR — fix policy / args"; exit 78 ;;
  *)  echo "unhandled — investigate"; exit 1 ;;
esac
```

For the typed-error → runbook map and recovery procedures, see [`docs/runbooks/README.md`](runbooks/README.md).
