# Contributing to db-cluster

Thank you for your interest in contributing to `@mcptoolshop/db-cluster`.

## Development Setup

Prerequisites:
- Node.js `>=22.12` (tested on Node 22 and Node 24 in CI)
- `npm`

Install dependencies, build, lint, and run the verification suite:

```bash
npm ci --ignore-scripts
npm rebuild @ast-grep/cli
npm run build
npm run lint
npm test
npm run completeness
```

Note the required run order: `npm run build` must run before `npm run lint` because `lint:examples` resolves package self-references (`@mcptoolshop/db-cluster`, `@mcptoolshop/db-cluster/sdk`, `@mcptoolshop/db-cluster/policy`) through `dist/`.

To run the full pre-release gate (build, tests, `npm pack`, fresh-install smoke check, docs drift, completeness gates, doc-drift typechecks, and JSDoc checks):

```bash
npm run release-gate
```

## Engineering Standards

- **Trust boundaries and typed errors:** Public surfaces route through `createSafeCluster()` / `PolicyEnforcedKernel` (`@mcptoolshop/db-cluster/unsafe` is the explicit escape hatch). Errors extend `ClusterError` with actionable `remediationHint` metadata and never leak filesystem paths or stack traces to AI/MCP/CLI consumers.
- **Completeness and SQL safety:** All 14 `ast-grep` rules (`R1`–`R14`) and the SQLite parameterized-SQL scanner (`npm run completeness`) must report zero effective matches.
- **Structural map:** When adding, removing, or moving files or imports, run `npx @dogfood-lab/atlas@1.28.0 map` on a clean tree (before `dist/` is built) and verify `npx @dogfood-lab/atlas@1.28.0 check`.
- **Tests required:** Include unit, integration, or property-based (`fast-check`) tests covering new behavior, edge cases, and failure modes.
- **No secrets or unredacted paths:** Never commit credentials, tokens, or unredacted local paths, and preserve redaction invariants across every read path.

## Pull Request Process

1. Open an issue or discuss substantial architectural changes before implementing them.
2. Create a focused branch from `main` with clear, atomic commits.
3. Ensure `npm run build`, `npm run lint`, `npm test`, and `npm run completeness` pass cleanly.
4. Submit a pull request describing the change, invariants preserved, and verification performed.

## Security Issues

Do **not** open a public issue for security vulnerabilities. Please report them privately via a [GitHub Security Advisory](https://github.com/mcp-tool-shop-org/db-cluster/security/advisories/new) or as described in [SECURITY.md](SECURITY.md).
