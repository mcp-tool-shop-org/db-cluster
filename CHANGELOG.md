# Changelog

All notable user-facing changes to db-cluster. This project follows [semantic versioning](https://semver.org).

## 3.1.2 - 2026-12-29

### Fixed
- **CLI backup/restore cluster verification, ledger migration & rotation recovery (`#87`, `#88`):** Fixed cluster verification across CLI backup/restore, preserved legacy JSON arrays during local ledger append/migration, hardened batch restore atomicity so memory and disk stay consistent on failure, and enforced safe write ordering and rotation recovery (`98.25%` changed-line coverage; WS05 verified `0 P0 / 0 P1`).

## 3.1.1 - 2026-12-29

### Security & Reliability
- **Atomic concurrency, backup/restore & MCP approval/redaction hardening (`#85`):** Hardened concurrent commit receipt handling and staged file cleanup, preserved entity versions across backup/restore and Postgres updates, hardened SQLite lifecycle and FTS5 sync guards, and strengthened MCP approval and redaction boundaries (`2,708` tests passing).

### Performance, CI & Accessibility
- **SQLite query performance & ESLint v9 / docs drift gates (`#85`):** Optimized SQLite paths, added ESLint v9 enforcement, verified doc-drift and manifest checks, and upgraded `site/` to `@mcptoolshop/site-theme@^2.4.2` with Dashboard and Starlight WCAG 2.2 AA accessibility fixes.

## 3.1.0 - 2026-12-29

### Security & Compatibility Notes
- **Explicit opt-in for privileged/custom zones & independent AI approval (`#83`):** Hardened `src/mcp/server.ts` so custom/privileged trust zones require explicit operator opt-in and AI sessions cannot self-approve mutations without independent operator approval.
- **Unprivileged container runtime & compiled local dashboard CSS (`#82`):** Switched `Dockerfile` to run as the non-root `node` user with writable workspace permissions (operators mounting host volumes should ensure ownership/permissions allow writes by `node`) and replaced the remote Tailwind CDN script in `dashboard/index.html` with compiled local `dashboard/dashboard.css`.
- **Canonical staging keys & policy redaction guards (`#83`):** Enforced canonical SHA-256 staging keys and regular-file checks in `src/kernel/cluster-kernel.ts`, and closed policy-redaction bypasses across provenance `why`, index projections, evidence events, and trace references (`src/kernel/policy-enforced-kernel.ts`, `src/policy/redactor.ts`).
- **Dependency hygiene (`#82`):** Cleared root and `site/` lockfile advisories (`0` npm audit vulnerabilities in both trees).

### Performance
- **Paged SQLite queries, indexed local ledger & batched trace links (`#82`, `#83`):** Filtered and paginated SQLite index/canonical queries before decoding wide payloads, added in-memory ID indexing with rotation refresh to `LocalLedgerStore`, and eliminated repeated ledger scans, linear edge walks, and unnecessary binary reads in `trace-builder.ts` and `retrieval-planner.ts`.

### Accessibility
- **Dashboard & Starlight docs WCAG 2.2 AA (`#82`):** Added skip link, full keyboard navigation (graph, toggles, Escape/focus return), programmatic form labels and validation feedback, ARIA landmarks/states/live copy status, >= 24px targets, dark/light AA contrast (`7.68:1` handbook), and 320px reflow across all 9 Astro pages and the interactive dashboard.

## 3.0.3 - 2026-12-08

- chore(security): OpenSSF Scorecard and Best Practices hardening (Wave 25) (#78, #79, #80) — added OpenSSF Scorecard workflow, pinned GitHub Actions to commit SHAs with least-privilege permissions, hardened `Dockerfile` (`--no-install-recommends`, non-root user), updated `SECURITY.md` and `CONTRIBUTING.md`, and added OpenSSF Best Practices badge.
- fix(security): reject prototype-pollution own-keys (`__proto__`, `constructor`, `prototype`) in `validatePolicyConfig` and reject whitespace/control characters in `formatClusterUri`, backed by property-based fuzz tests (`test/wave25-fuzz-hardening.test.ts`) (#79).
- ci: configure Dependabot ecosystems (`/`, `/site`, `docker`, `github-actions`), tighten workflow `persist-credentials: false`, and update `release.yml` to Node 24 with draft-then-publish immutable release flow (#79).

## 3.0.2

- fix(mcp): complete all 4 explicit ToolAnnotations hints across all 17 tools (#76)
- docs: add M8ven Live Score badge to README (#75)
- deps/ci: clear dev lockfile advisories (#73, #74), non-zero CLI error exits (#72), Pin Atlas 1.28.0 (#70)

## 3.0.1

- fix(deps): resolve critical and high npm audit advisories (cross-spawn, proxy-addr, mcp-sdk) (#66)
- fix(deps): resolve all 8 npm audit vulnerabilities in site/ (lockfile-only) (#67)

## 3.0.0

### Breaking changes

- **Node.js 22.12 or later is required.** `engines.node` is now `>=22.12` (was `>=20`). Node 20 reached end-of-life on 2026-04-30, and the dependencies had already moved past it: the CLI's `commander` 15 requires Node 22.12, and the optional SQLite driver `better-sqlite3` 13 requires Node 22. CI tests Node 22 and 24 on Linux and Windows.

- **A malformed cluster URI exits 65, not 1.** `resolve`, `trace`, `why` and `lineage` report a URI that is malformed or names an unknown store as `INVALID_CLUSTER_URI`: exit 65 (`EX_DATAERR`) with a `→ try:` hint. It used to fall through to a generic exit 1 with no hint, although the MCP server already reported the code. `resolve` on a well-formed URI that names nothing still exits 1, now with `RESOLVE_NOT_FOUND`'s hint. `ClusterUriError` and `ResolveError` carry `code`, `remediationHint` and `retryable` like the other typed errors; the MCP envelopes are unchanged.

- **`db-cluster backup` refuses an existing output file with exit 73, not 1.** Without `--force` or `--yes`, `backup -o <file>` now stops with `BACKUP_TARGET_EXISTS` (exit 73, `EX_CANTCREAT`) and its hint, before reading the stores. It used to walk every store first, then exit 1. The package API's `backup(stores, { outputPath })` already worked this way; the CLI now uses it. The docs also stop naming a `--force-overwrite` flag, which never existed, and stop listing `backup` among the commands gated behind `--yes` plus a TTY prompt; `--force` alone overwrites.

### Fixes

- **Kernel mutations require an actor.** `createEntity`, `ingestArtifact`, `linkEvidence`, `proposeMutation`, `approveMutation`, `rejectMutation`, `commitMutation`, `compensateMutation` and `rebuildIndex` now reject a missing or blank actor with the typed `INVALID_ACTOR` error (CLI exit 65) before touching any store. Previously the local backend recorded provenance with no actor, and the SQLite backend failed only after the write, leaving an orphaned mutation. The CLI always supplies an actor; SDK and MCP callers that omitted one, or sent an empty string, now get the error.

- **The CLI and MCP server honor `DB_CLUSTER_CANONICAL_BACKEND`.** Both surfaces used to build local stores unconditionally, so a documented Postgres configuration was silently served from local JSON. Every CLI data command and the MCP server now open the canonical store on the configured backend: `local` (the default), `postgres` with `DB_CLUSTER_POSTGRES_URL`, or `sqlite`, which is new on these surfaces. An unknown value, or `postgres` without a URL, fails closed with `INVALID_BACKEND_CONFIG` (CLI exit 78) instead of falling back to local stores. `createCluster` applies the same check to every store's backend name. With `postgres` selected, MCP tool calls now connect to that Postgres host; the README and SECURITY.md trust model say so.

- **One-call mutators validate before they write.** `createEntity` stored the entity and its index record before checking its input, so `db-cluster entity create --kind note --name ""` exited 65 (`COMMAND_VALIDATION_FAILED`) with the entity already stored and no command, receipt or provenance recording it. It now applies the proposal path's checks first and writes nothing on a refusal. `ingestArtifact` now checks its input the same way. A missing filename is refused with `COMMAND_VALIDATION_FAILED`: the local backend used to store the artifact anyway, and SQLite leaked a raw `NOT NULL` error. Missing or JSON-roundtripped content gets `INVALID_CONTENT_SHAPE` where a raw `TypeError` escaped before. `compensateMutation` validates before it sweeps a leftover staging file.

- **Every exit-code table matches the CLI.** `docs/cli.md` gave `PROVENANCE_MISSING` as exit 70 (the CLI exits 1), `LEDGER_CYCLE_DETECTED` as 65 (70) and `BUFFER_SIDE_CHANNEL_NOT_SUPPORTED` as 1 (70), and the runbooks repeated two of those. The table `--help-exit-codes` prints, the runbooks and the site handbook also left out up to ten codes, including 73 (`BACKUP_TARGET_EXISTS`). A test now checks all five tables against the CLI's exit-code map.

- **The dashboard inspector shows an object's real provenance.** Inspecting an entity, artifact or index record traced the dashboard's `cluster://<store>/<type>/<id>` identity URI, which the trace builder does not resolve, so every inspection showed a single "[MISSING] … not found" node. It now traces the canonical `cluster://<store>/<id>`; the dashboard's own URIs are unchanged.

- **A torn ledger tail no longer makes the ledger unopenable.** After an interrupted write, `LocalLedgerStore` dropped the torn last line in memory but left it on disk, so the recovery event, or the next receipt, landed after it, and the following start failed with `CORRUPT_STORE`. The affected events or receipts file is now rewritten atomically from the records that loaded before the recovery is recorded. The unreadable fragment is not kept; the `ledger_tail_corruption_recovered` event records how many lines were discarded and from which file.

- **The repo-knowledge dashboard snapshot script runs on Linux and macOS.** Its entry-point check built `file:///${path}`, which has four slashes on POSIX and never matched, so the script did nothing there. It now uses `pathToFileURL`.

### Notes

- **`npm ci` can drop the SQLite driver.** `better-sqlite3` 13 ships prebuilt binaries inside its npm package, but `npm ci` still attempts a `node-gyp` build of it. Where that build cannot run (no C++ toolchain, or a Visual Studio release the bundled node-gyp does not recognize), npm removes the optional package, binary and all. A plain `npm install` is unaffected. If selecting the SQLite backend fails with `SQLITE_DRIVER_UNAVAILABLE` after an `npm ci`, either give the machine a C++ toolchain or install with `npm ci --ignore-scripts` when nothing else in the project needs its install scripts. db-cluster's own CI does the latter.

## 2.0.1

Documentation-only release — no code, API, or behavior changes from 2.0.0.

- **Refreshed the README front door.** The landing copy now leads with the problem db-cluster exists to solve — traditional databases assume a careful, deterministic caller, and AI agents are neither — and maps it to what db-cluster does differently. Translations refreshed across all 7 languages.

## 2.0.0

The first major release since 1.0.0. db-cluster gains ranked retrieval, entity and artifact version history, an opt-in embedded SQLite backend, and a round of contract-honesty and security hardening. Several public contracts changed — see **Breaking changes** and **Migration**.

### New

- **Ranked full-text retrieval.** Retrieval ranks results by BM25 relevance instead of returning candidates in arbitrary order. Evidence bundles carry a per-result relevance `score` and a short content `snippet`, and `find` / `retrieve` support `offset` pagination. Ranking is lexical full-text — db-cluster does not do vector/embedding similarity search, by design.
- **Entity and artifact version history.** Canonical entities and artifacts retain their full version history. The SDK, MCP, and CLI expose policy-enforced reads of prior versions (`listVersions` / `getVersion`), subject-scoped lineage and single-receipt lookups, opaque-cursor pagination, and a `list-commands` view of the mutation queue.
- **Opt-in SQLite backend.** A new embedded SQLite backend implements all four stores (canonical, artifact, index, ledger) in a single WAL-mode database file — real concurrency without running a Postgres server. Purely additive: local stays the default, and the native driver (`better-sqlite3`, an optional dependency) is loaded only if you select SQLite. A ledger written on one backend verifies on the other.
- **MCP and CLI ergonomics.** MCP tools carry spec-standard `readOnlyHint` / `destructiveHint` annotations. A new `db-cluster stats` command prints entity / command / receipt counts. Under `--json`, CLI errors also emit a structured `{ error: { code, message, hint } }` object on stdout.

### Breaking changes

- **The package root exports only `createSafeCluster()`.** The raw store factories (`createCluster`, `createClusterFromEnv`, `createLocalCluster`) are no longer exported from the package root — they are reachable only via the explicit `@mcptoolshop/db-cluster/unsafe` subpath. The root hands back a policy-enforced handle (a `PolicyEnforcedKernel` plus the read-only ops) with no raw store mutators.
- **The MCP server defaults to redaction on.** Started with no policy configured, the server now applies the `ai-facing` trust zone — artifact content and sensitive attributes are stripped at the boundary, and write tools (`cluster_commit_mutation`, `cluster_compensate_mutation`) refuse to write until the command is `approved`. The privileged posture requires the explicit `DB_CLUSTER_MCP_ALLOW_PRIVILEGED` opt-in. In-process SDK callers are unaffected.
- **MCP approval-gate refusals are error results.** A refused write returns `isError: true` (with the `POLICY_DENIED` envelope JSON-stringified in `content[0].text`) instead of a success-shaped object. Detect failures via the top-level `isError` flag, not via `_meta`.
- **MCP tool annotations changed shape.** Spec hint keys (`readOnlyHint`, `destructiveHint`, `idempotentHint`) are under `annotations`; the internal classification moved under `_meta['io.dbcluster/classification']`.
- **`doctor` / `verify` exit non-zero on an unhealthy cluster** — `70` for `corrupt`/`unreachable`, `1` for any other non-healthy state, `0` for healthy. Scripts that assumed these commands always exit `0` must treat a non-zero exit as a health signal.
- **Paginated reads return an opaque `{ items, nextCursor }` shape.**

### Security

- **Policy-enforced by default** on both the package root and the MCP surface (see Breaking changes).
- **Integrity on read.** Artifact `getContent` re-hashes the stored bytes and rejects tampered content; the ledger carries a tamper-**evident** `integrityHash` + `prevHash` chain that detects corruption, reordering, and edits. The chain is unkeyed — tamper-evident, not tamper-proof against an adversary who holds the package; a keyed / externally-anchored upgrade is tracked.
- **Redaction at every read path**, including the content snippets returned by retrieval.
- **Postgres SSL claim corrected.** db-cluster does not configure TLS for the Postgres connection — enforce it via your connection string (`sslmode=require`), a TLS-terminating proxy, or a private network.
- A full I1–I7 trust-invariant matrix, re-audited across the composed 2.0.0 surface, is in [`SECURITY.md`](SECURITY.md).

### Migration

- **`import { createLocalCluster } from '@mcptoolshop/db-cluster'` no longer resolves.** Use `createSafeCluster(...)` from the root, or import the raw factories from `@mcptoolshop/db-cluster/unsafe`. The `/sdk`, `/mcp`, `/policy`, and `/types` subpaths are unchanged.
- **MCP integrators:** detect a failed tool call via top-level `isError === true`, then `JSON.parse(result.content[0].text)` and branch on `body.code`; drive writes through `cluster_approve_mutation` before `cluster_commit_mutation`.
- **Operators / CI:** branch on the exit code of `doctor` / `verify` (`0` healthy, `70` corrupt/unreachable, `1` other non-healthy).
- **Postgres operators:** apply migration `002_add_entity_version` before relying on entity versioning — existing rows backfill to version 1, no data loss.
- **SQLite adopters:** `npm install better-sqlite3` and set the relevant `backends.*` entries to `'sqlite'`; a fresh database is created and migrated on first open.

## 1.0.0

First published release.

- **On npm and Docker** — `npm install @mcptoolshop/db-cluster`; multi-arch image at `ghcr.io/mcp-tool-shop-org/db-cluster`.
- **The federated truth model** — canonical / artifact / index / ledger stores with a routing kernel; typed errors with remediation hints and structured CLI exit codes; AI error envelopes at every MCP and SDK boundary; content-addressable mutation receipts and a provenance graph; policy and redaction; operator tooling (`doctor` / `verify` / `backup` / `restore`).
- **Docs and brand** — a landing page, an 8-page Starlight handbook with search, README translations in seven languages, and a brand logo.

---

The detailed per-version development history (build phases and internal review passes) lives in the git commit history and the `swarm-*` reports in the repository, rather than on this public changelog.
