# db-cluster: how it works

Mapped at 2027-01-02 from commit bf2babe by Atlas 1.28.0.

## What this is

9 parts, mostly TypeScript (298 files), JavaScript (22), Astro (3), CSS (3) and HTML (1). Work enters through 10 doors; the busiest is CI, which reaches 6 parts. It publishes to npm and a container image. It deploys a site to GitHub Pages. People run db-cluster and db-cluster-mcp. People import @mcptoolshop/db-cluster.

## What changed since 2026-12-30 (279af33)

- CI now also runs test/stitch-wf-db-cluster-health.test.ts.
- Release now also runs test/stitch-wf-db-cluster-health.test.ts.
- dashboard/ClusterTruthInspector.jsx is now also read by test/stitch-wf-db-cluster-health.test.ts.
- dashboard/index.html is now also read by test/stitch-wf-db-cluster-health.test.ts.
- site/src/components/Search.astro is now read by test/stitch-wf-db-cluster-health.test.ts.
- And 1 more new writer or reader of a place.
- 1 file added and 11 changed content, across 5 parts.

## What comes in

1. **CI.** On a pull request; on a push to main except when only LICENSE changes; or by hand. Runs scripts/check-manifest.mjs, scripts/doc-drift.mjs, scripts/merge-child-coverage.mjs and 169 more; builds src/; checks examples/. On a pull request, it also runs src/cli.ts; packs LICENSE, README.md, docs/ and 3 more into an image.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs test/actor-required-regression.test.ts, test/adapters.test.ts, test/backend-env-surfaces.test.ts and 166 more; builds src/; checks examples/.
3. **Smoke Install.** On a pull request touching 1 path; when a tag matching `v*` is pushed; or by hand. Runs scripts/smoke-install.mjs; builds src/.
4. **Docker Publish.** When a tag matching `v*` is pushed; or by hand. Runs src/cli.ts; builds src/; packs LICENSE, README.md, docs/ and 3 more into an image.
5. **Release Gate.** On a push to main except when only **/*.md, .gitignore or LICENSE change; when a tag matching `v*` is pushed; or by hand. Runs scripts/check-manifest.mjs, scripts/completeness-checks.mjs, scripts/doc-drift.mjs and 3 more; builds src/.
6. **Deploy site to GitHub Pages.** On a pull request to main touching 2 paths; on a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
7. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`29 5 * * 6`), Saturday at 05:29 UTC; or by hand. Runs no file this map can see.
8. **@mcptoolshop/db-cluster** (the package people import). Loads src/index.ts, src/mcp/index.ts, src/policy/index.ts and 3 more.
9. **db-cluster** (a command people run). Runs src/cli.ts.
10. **db-cluster-mcp** (a command people run). Runs src/mcp/server.ts.

## What happens through CI

1. The workflow runs scripts/check-manifest.mjs, scripts/doc-drift.mjs and scripts/merge-child-coverage.mjs in scripts and 169 files in test; it builds src/ in src; it checks examples/ in examples.
2. On a pull request, it also runs src/cli.ts; packs LICENSE, README.md, docs/ and 3 more into an image.
3. That reaches dashboard (1 file).
4. It writes to .doc-drift-extract/ and examples/dogfood-project-memory/.db-cluster, which are not tracked.
5. It uploads coverage to Codecov.

## Who reads the results

CI writes only to .doc-drift-extract/ and examples/dogfood-project-memory/.db-cluster, which are not tracked.

## The other doors

**Release** runs test/actor-required-regression.test.ts, test/adapters.test.ts, test/backend-env-surfaces.test.ts and 166 more, builds src/, checks examples/, reaches dashboard and scripts, writes to examples/dogfood-project-memory/.db-cluster, which is not tracked, publishes to npm, and creates a GitHub release.

**Smoke Install** runs scripts/smoke-install.mjs and builds src/.

**Docker Publish** runs src/cli.ts, builds src/, packs LICENSE, README.md, docs/ and 3 more into an image, writes to examples/dogfood-project-memory/.db-cluster, which is not tracked, and publishes a container image.

**Release Gate** runs scripts/check-manifest.mjs, scripts/completeness-checks.mjs, scripts/doc-drift.mjs and 3 more, builds src/, and writes to .doc-drift-extract/, .release-gate-output/ and examples/dogfood-project-memory/.db-cluster, which are not tracked.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site on a push to main or by hand.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/db-cluster** (the package people import) loads src/index.ts, src/mcp/index.ts, src/policy/index.ts and 3 more, and writes to examples/dogfood-project-memory/.db-cluster, which is not tracked.

**db-cluster** (a command people run) runs src/cli.ts and writes to examples/dogfood-project-memory/.db-cluster, which is not tracked.

**db-cluster-mcp** (a command people run) runs src/mcp/server.ts and writes to examples/dogfood-project-memory/.db-cluster, which is not tracked.

## What breaks what

- **src** is imported by 3 parts (dashboard, examples, scripts), and by 1 more only from tests, is run as a child process by 1 part (scripts), and sits on the path of 8 doors.
- **scripts** is imported by 1 part (the repository root), and by 1 more only from tests; it sits on the path of 4 doors.
- **dashboard** is imported only from tests, by 1 part (test), and sits on the path of 2 doors.
- **examples** is imported by no other part and sits on the path of 2 doors.
- **the repository root** is imported by no other part and sits on the path of 2 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

- **src/cli.ts** and **test/wave-c1-tests-exit-codes.test.ts** changed together in 5 of 7 commits, and the test part imports the src part.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **examples** is imported by no test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, docs/, the repository root and site/; 5 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/index.ts → src/types/evidence-bundle.ts → src/types/entity.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 1 import could not be resolved: `test/wave-a3-surface-regression.test.ts` imports a path built at run time.
- 5 writes and 18 reads use paths built at run time and are not named here.
- 6 writes go to places this repository does not track, so they are not listed as generated.
- 54 writes and 136 reads go to a path their caller passes, not to this repository.
- 6 writes and 3 reads go to a temporary directory, not to this repository.
- 2 reads go to the directory the command is run in, not to this repository.
- 1 write goes to a temporary directory or a path its caller passes, not to this repository.
- 2 commands are built at run time and not followed, all of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
