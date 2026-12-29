/**
 * Round-2 regression suite covering:
 *  - Concurrent commit locking & shared staging-file refcount preservation (55337af0)
 *  - Multi-version entity backup -> restore -> verify fidelity (e11e4d2b)
 *  - Bounded diagnostics, inspector & store/SQLite perf paths (8de90ed4, 30c9e134, 6d16973c, 872ce4e6)
 *  - Manifest & CI parity guard (fd9944fd)
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalCluster } from '../src/adapters/local/index.js';
import { createCluster } from '../src/adapters/factory.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import { CommandQueue } from '../src/kernel/command-queue.js';
import { CommandAlreadyTerminalError } from '../src/kernel/errors.js';
import { backup, restore } from '../src/ops/backup.js';
import { doctor } from '../src/ops/doctor.js';
import { verify } from '../src/ops/verify.js';
import { checkCommandReceiptBijection, checkProvenanceReferencesValid } from '../src/ops/integrity-checks.js';
import { inspectEntity } from '../src/dashboard/inspector-data.js';
import { mapConcurrent } from '../src/util/concurrency.js';
import { ClusterResolver } from '../src/resolver/cluster-resolver.js';
import { checkManifest } from '../scripts/check-manifest.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(d);
    return d;
}

afterEach(() => {
    for (const d of tempDirs.splice(0)) {
        try {
            rmSync(d, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
});

// ─── 1. Concurrency & shared staging preservation (55337af0) ──────────────

describe('Round-2 concurrency & staging safety (55337af0)', () => {
    it('serializes concurrent commits of the same command so only one commits and receipts stay bijective', async () => {
        const dir = makeTempDir('r2-concurrent-commit-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });

        const cmd = await kernel.proposeMutation({
            verb: 'create_entity',
            targetStore: 'canonical',
            payload: { kind: 'note', name: 'Atomic Once', attributes: { n: 1 } },
            proposedBy: 'proposer',
        });
        await kernel.validateMutation(cmd.id);
        await kernel.approveMutation(cmd.id, 'approver');

        const outcomes = await Promise.allSettled([
            kernel.commitMutation(cmd.id, 'committer-a'),
            kernel.commitMutation(cmd.id, 'committer-b'),
            kernel.commitMutation(cmd.id, 'committer-c'),
        ]);

        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(2);
        for (const r of rejected) {
            expect(r.reason).toBeInstanceOf(CommandAlreadyTerminalError);
        }

        const receipts = await stores.ledger.listReceipts({ commandId: cmd.id });
        expect(receipts).toHaveLength(1);

        const queue = new CommandQueue(dir);
        const bijection = await checkCommandReceiptBijection(stores, queue);
        expect(bijection.status).toBe('healthy');
    });

    it('preserves shared staging file when duplicate-content ingest_artifact commands are committed or rejected', async () => {
        const dir = makeTempDir('r2-staging-refcount-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });

        const bytes = Buffer.from('identical artifact payload bytes');
        const hash = createHash('sha256').update(bytes).digest('hex');
        const stagingFile = join(dir, 'pending-content', hash);

        const cmd1 = await kernel.proposeMutation({
            verb: 'ingest_artifact',
            targetStore: 'artifact',
            payload: { filename: 'dup-1.txt', content: bytes, mimeType: 'text/plain', contentHash: hash },
            proposedBy: 'alice',
        });
        const cmd2 = await kernel.proposeMutation({
            verb: 'ingest_artifact',
            targetStore: 'artifact',
            payload: { filename: 'dup-2.txt', content: bytes, mimeType: 'text/plain', contentHash: hash },
            proposedBy: 'alice',
        });
        const cmd3 = await kernel.proposeMutation({
            verb: 'ingest_artifact',
            targetStore: 'artifact',
            payload: { filename: 'dup-3.txt', content: bytes, mimeType: 'text/plain', contentHash: hash },
            proposedBy: 'alice',
        });

        expect(existsSync(stagingFile)).toBe(true);

        // Reject cmd1 — staging file must survive for cmd2 and cmd3
        await kernel.rejectMutation(cmd1.id, 'reviewer', 'duplicate');
        expect(existsSync(stagingFile)).toBe(true);

        // Commit cmd2 — staging file must STILL survive for cmd3
        await kernel.validateMutation(cmd2.id);
        await kernel.approveMutation(cmd2.id, 'reviewer');
        await kernel.commitMutation(cmd2.id, 'committer');
        expect(existsSync(stagingFile)).toBe(true);

        // Commit cmd3 — last pending ref gone, staging file is now cleaned up
        await kernel.validateMutation(cmd3.id);
        await kernel.approveMutation(cmd3.id, 'reviewer');
        const res3 = await kernel.commitMutation(cmd3.id, 'committer');
        expect(res3.command.status).toBe('committed');
        expect(existsSync(stagingFile)).toBe(false);
    });

    it('releases command lock if a commit fails so subsequent operations on that command are not deadlocked', async () => {
        const dir = makeTempDir('r2-lock-release-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });

        const cmd = await kernel.proposeMutation({
            verb: 'create_entity',
            targetStore: 'canonical',
            payload: { kind: 'note', name: 'Retry Me', attributes: {} },
            proposedBy: 'alice',
        });
        await kernel.validateMutation(cmd.id);
        await kernel.approveMutation(cmd.id, 'reviewer');

        const createSpy = vi.spyOn(stores.canonical, 'create').mockRejectedValueOnce(new Error('transient disk hiccup'));
        await expect(kernel.commitMutation(cmd.id, 'committer')).rejects.toThrow('transient disk hiccup');
        createSpy.mockRestore();

        // Retry succeeds because the lock was released in finally
        const retry = await kernel.commitMutation(cmd.id, 'committer');
        expect(retry.command.status).toBe('committed');
    });
});

// ─── 2. Multi-version backup & restore fidelity (e11e4d2b) ────────────────

describe('Round-2 multi-version backup & restore fidelity (e11e4d2b)', () => {
    async function runRoundTrip(backend: 'local' | 'sqlite') {
        const srcDir = makeTempDir(`r2-backup-src-${backend}-`);
        const dstDir = makeTempDir(`r2-backup-dst-${backend}-`);
        const srcCluster = createCluster({ rootDir: srcDir, backends: { canonical: backend } });
        const dstCluster = createCluster({ rootDir: dstDir, backends: { canonical: backend } });

        try {
            const srcKernel = new ClusterKernel(srcCluster.stores, { dataDir: srcDir });
            const { entity } = await srcKernel.createEntity({
                kind: 'spec',
                name: 'Versioned Doc v1',
                attributes: { rev: 1 },
                actorId: 'author',
            });

            // Update to v2 and v3
            const cmd2 = await srcKernel.proposeMutation({
                verb: 'update_entity',
                targetStore: 'canonical',
                payload: { entityId: entity.id, patch: { name: 'Versioned Doc v2', attributes: { rev: 2 } } },
                proposedBy: 'author',
            });
            await srcKernel.validateMutation(cmd2.id);
            await srcKernel.commitMutation(cmd2.id, 'author');

            const cmd3 = await srcKernel.proposeMutation({
                verb: 'update_entity',
                targetStore: 'canonical',
                payload: { entityId: entity.id, patch: { name: 'Versioned Doc v3', attributes: { rev: 3 } } },
                proposedBy: 'author',
            });
            await srcKernel.validateMutation(cmd3.id);
            await srcKernel.commitMutation(cmd3.id, 'author');

            const backupFile = join(srcDir, 'snapshot.json');
            const snap = await backup(srcCluster.stores, { outputPath: backupFile, dataDir: srcDir });
            expect(existsSync(backupFile)).toBe(true);
            const entitySnapshots = snap.entities.filter((e) => e.id === entity.id);
            expect(entitySnapshots.map((e) => e.version)).toEqual([1, 2, 3]);

            // Dry-run does not mutate destination and counts all 3 versions
            const dry = await restore(dstCluster.stores, snap, { dryRun: true, dataDir: dstDir });
            expect(dry.entities.created).toBe(3);
            expect(await dstCluster.stores.canonical.listVersions(entity.id)).toEqual([]);

            // Real restore imports all 3 versions cleanly
            const res = await restore(dstCluster.stores, snap, { dataDir: dstDir });
            expect(res.entities.created).toBe(3);
            expect(res.entities.errors).toEqual([]);

            const restoredVersions = await dstCluster.stores.canonical.listVersions(entity.id);
            expect(restoredVersions.map((v) => ({ version: v.version, name: v.name }))).toEqual([
                { version: 1, name: 'Versioned Doc v1' },
                { version: 2, name: 'Versioned Doc v2' },
                { version: 3, name: 'Versioned Doc v3' },
            ]);
            expect((await dstCluster.stores.canonical.get(entity.id))?.version).toBe(3);

            // Re-restoring the same snapshot is idempotent (all 3 skipped, 0 errors)
            const again = await restore(dstCluster.stores, snap, { dataDir: dstDir });
            expect(again.entities.created).toBe(0);
            expect(again.entities.skipped).toBe(3);
            expect(again.entities.errors).toEqual([]);

            // Tampering a historical version (v1) is detected as IMPORT_CONFLICT
            const tampered = structuredClone(snap);
            const v1 = tampered.entities.find((e) => e.id === entity.id && e.version === 1)!;
            v1.name = 'TAMPERED HISTORY';
            const conflict = await restore(dstCluster.stores, tampered, { dataDir: dstDir });
            expect(conflict.entities.errors.length).toBeGreaterThan(0);

            // Verify lineage check passes on restored cluster
            const ver = await verify(dstCluster.stores);
            const lineage = ver.checks.find((c) => c.name === 'canonical_lineage_intact');
            expect(lineage?.status).toBe('healthy');
        } finally {
            srcCluster.sqliteDb?.close();
            dstCluster.sqliteDb?.close();
        }
    }

    it('preserves all entity versions across backup -> restore -> verify on Local backend', async () => {
        await runRoundTrip('local');
    });

    it('preserves all entity versions across backup -> restore -> verify on SQLite backend', async () => {
        await runRoundTrip('sqlite');
    });

    it('normalizes legacy backups missing Entity.version to version 1 on restore', async () => {
        const dstDir = makeTempDir('r2-backup-legacy-');
        const stores = createLocalCluster(dstDir);

        const legacyBackup = {
            version: 1 as const,
            createdAt: new Date().toISOString(),
            entities: [
                {
                    id: 'legacy-ent-1',
                    kind: 'note',
                    name: 'Legacy Entity',
                    attributes: { origin: 'v0' },
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                    owner: 'canonical' as const,
                },
            ],
            artifacts: [],
            events: [],
            receipts: [],
            metadata: { entityCount: 1, artifactCount: 0, eventCount: 0, receiptCount: 0 },
        };

        const res = await restore(stores, legacyBackup as unknown as Parameters<typeof restore>[1]);
        expect(res.entities.created).toBe(1);
        expect(res.entities.errors).toEqual([]);
        const loaded = await stores.canonical.getVersion('legacy-ent-1', 1);
        expect(loaded?.version).toBe(1);
        expect(loaded?.name).toBe('Legacy Entity');
    });
});

// ─── 3. Bounded diagnostics, inspector & store/SQLite perf ────────────────

describe('Round-2 bounded diagnostics, inspector & store performance', () => {
    it('inspectEntity queries staleness via targeted sourceId lookup instead of scanning full index', async () => {
        const dir = makeTempDir('r2-inspector-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });

        const { entity } = await kernel.createEntity({
            kind: 'doc',
            name: 'Target Entity',
            attributes: {},
            actorId: 'actor',
        });
        for (let i = 0; i < 15; i++) {
            await kernel.createEntity({
                kind: 'doc',
                name: `Noise Entity ${i}`,
                attributes: {},
                actorId: 'actor',
            });
        }

        const searchSpy = vi.spyOn(stores.index, 'search');
        const inspected = await inspectEntity(kernel, entity.id);
        expect(inspected.id).toBe(entity.id);
        expect(inspected.freshness).toBe('fresh');

        // Must never issue an unbounded full-index search without sourceId
        const targetedCalls = searchSpy.mock.calls.filter(
            ([q]) => q?.sourceStore === 'canonical' && q?.sourceId === entity.id,
        );
        expect(targetedCalls.length).toBe(1);
        const fullScans = searchSpy.mock.calls.filter(
            ([q]) => !q || (!q.sourceId && !q.text),
        );
        expect(fullScans).toHaveLength(0);
    });

    it('indexStatus uses store count() without materializing canonical/artifact lists or searching index', async () => {
        const dir = makeTempDir('r2-index-status-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });
        await kernel.createEntity({ kind: 'doc', name: 'One', attributes: {}, actorId: 'a' });
        await kernel.ingestArtifact({ filename: 'a.txt', content: Buffer.from('hi'), mimeType: 'text/plain', actorId: 'a' });

        const canonicalList = vi.spyOn(stores.canonical, 'list');
        const artifactList = vi.spyOn(stores.artifact, 'list');
        const indexSearch = vi.spyOn(stores.index, 'search');

        const status = await kernel.indexStatus();
        expect(status.total).toBe(2);
        expect(status.expectedTotal).toBe(2);
        expect(status.byStore.canonical).toBe(1);
        expect(status.byStore.artifact).toBe(1);
        expect(canonicalList).not.toHaveBeenCalled();
        expect(artifactList).not.toHaveBeenCalled();
        expect(indexSearch).not.toHaveBeenCalled();
    });

    it('doctor and verify reuse shared integrity context and verify runs zero per-entity index.search loops', async () => {
        const dir = makeTempDir('r2-diag-shared-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });
        for (let i = 0; i < 6; i++) {
            await kernel.createEntity({ kind: 'item', name: `Item ${i}`, attributes: {}, actorId: 'a' });
        }
        const queue = new CommandQueue(dir);

        const docReceiptsSpy = vi.spyOn(stores.ledger, 'listReceipts');
        const docHealth = await doctor(stores, { dataDir: dir, commandQueue: queue });
        expect(docHealth.status).toBe('healthy');
        expect(docReceiptsSpy).toHaveBeenCalledTimes(1);
        docReceiptsSpy.mockRestore();

        const verReceiptsSpy = vi.spyOn(stores.ledger, 'listReceipts');
        const verSearchSpy = vi.spyOn(stores.index, 'search');
        const verHealth = await verify(stores, { commandQueue: queue });
        expect(verHealth.status).toBe('healthy');
        expect(verReceiptsSpy).toHaveBeenCalledTimes(1);
        // Only one bulk index load (not 1 per entity)
        expect(verSearchSpy).toHaveBeenCalledTimes(1);
    });

    it('checkProvenanceReferencesValid probes only the event subjectStore', async () => {
        const dir = makeTempDir('r2-prov-store-');
        const stores = createLocalCluster(dir);
        const kernel = new ClusterKernel(stores, { dataDir: dir });
        await kernel.createEntity({ kind: 'note', name: 'Only Canonical', attributes: {}, actorId: 'a' });

        const artifactExists = vi.spyOn(stores.artifact, 'exists');
        const res = await checkProvenanceReferencesValid(stores);
        expect(res.status).toBe('healthy');
        expect(artifactExists).not.toHaveBeenCalled();
    });

    it('SQLite migration 002 indexes canonical_entities(is_latest) and index_records(source_id) with full query parity', async () => {
        const dir = makeTempDir('r2-sqlite-perf-');
        const cluster = createCluster({ rootDir: dir, backends: { canonical: 'sqlite', artifact: 'sqlite', index: 'sqlite', ledger: 'sqlite' } });
        try {
            const db = cluster.sqliteDb!;
            const { canonical, index, ledger } = cluster.stores;

            // Create and update entities including Unicode names
            const e1 = await canonical.create({ kind: 'doc', name: 'Alpha Spec', attributes: { tag: 'x' } });
            await canonical.update(e1.id, { name: 'Alpha Spec v2' });
            await canonical.create({ kind: 'doc', name: 'Café Résumé', attributes: { tag: 'u' } });
            expect(await canonical.count!()).toBe(2);

            const listed = await canonical.list({ kind: 'doc', nameContains: 'alpha' });
            expect(listed).toHaveLength(1);
            expect(listed[0].name).toBe('Alpha Spec v2');

            const unicodeListed = await canonical.list({ nameContains: 'café' });
            expect(unicodeListed).toHaveLength(1);
            expect(unicodeListed[0].name).toBe('Café Résumé');

            // Verify EXPLAIN QUERY PLAN for canonical list uses index / no correlated subquery
            const canonicalPlan = db.connection
                .prepare(`EXPLAIN QUERY PLAN SELECT * FROM canonical_entities WHERE is_latest = 1 AND kind = ? ORDER BY first_seq ASC`)
                .all('doc') as Array<{ detail: string }>;
            const canonicalPlanText = canonicalPlan.map((r) => r.detail).join('\n');
            expect(canonicalPlanText).not.toContain('CORRELATED SCALAR SUBQUERY');
            expect(canonicalPlanText).toMatch(/idx_canonical_latest_kind_seq|USING INDEX/i);

            // Batch index + scalar metadata pushdown + offset/limit + count(filter)
            const batch = await index.indexBatch!([
                { sourceId: 's-1', sourceStore: 'canonical', text: 'Alpha one', metadata: { kind: 'doc', rank: 1, active: true } },
                { sourceId: 's-2', sourceStore: 'canonical', text: 'Alpha two', metadata: { kind: 'doc', rank: 2, active: true } },
                { sourceId: 's-3', sourceStore: 'artifact', text: 'Beta three', metadata: { kind: 'file', rank: 3, active: false } },
            ]);
            expect(batch).toHaveLength(3);
            expect(await index.count({ sourceStore: 'canonical' })).toBe(2);
            expect(await index.count({ sourceId: 's-2' })).toBe(1);

            const byMeta = await index.search({
                sourceStore: 'canonical',
                metadata: { kind: 'doc', active: true },
                limit: 1,
                offset: 1,
            });
            expect(byMeta).toHaveLength(1);
            expect(byMeta[0].sourceId).toBe('s-2');

            const indexPlan = db.connection
                .prepare(`EXPLAIN QUERY PLAN SELECT * FROM index_records WHERE source_store = ? AND source_id = ?`)
                .all('canonical', 's-2') as Array<{ detail: string }>;
            const indexPlanText = indexPlan.map((r) => r.detail).join('\n');
            expect(indexPlanText).toMatch(/idx_index_records_store_source_id|idx_index_records_source_id/i);

            // Ledger offset pagination
            await ledger.append({ action: 'a1', actorId: 'u', subjectId: 'sub-1', subjectStore: 'canonical', detail: {} });
            await ledger.append({ action: 'a2', actorId: 'u', subjectId: 'sub-1', subjectStore: 'canonical', detail: {} });
            await ledger.append({ action: 'a3', actorId: 'u', subjectId: 'sub-1', subjectStore: 'canonical', detail: {} });
            const page2 = await ledger.listEvents({ subjectId: 'sub-1', offset: 1, limit: 1 });
            expect(page2).toHaveLength(1);
            expect(page2[0].action).toBe('a2');
        } finally {
            cluster.sqliteDb?.close();
        }
    });

    it('CommandQueue saveBatch persists atomically and stat-cache invalidates on external change', () => {
        const dir = makeTempDir('r2-queue-cache-');
        const q1 = new CommandQueue(dir);
        const now = new Date().toISOString();
        const mk = (id: string) => ({
            id,
            verb: 'create_entity' as const,
            targetStore: 'canonical' as const,
            payload: { kind: 'k', name: id, attributes: {} },
            proposedBy: 'u',
            proposedAt: now,
            status: 'proposed' as const,
        });
        q1.saveBatch([mk('c-1'), mk('c-2')]);
        expect(q1.list().map((c) => c.id)).toEqual(['c-1', 'c-2']);

        // Second queue instance mutates the file externally; q1 reloads via stat check
        const q2 = new CommandQueue(dir);
        q2.save(mk('c-3'));
        expect(q1.list().map((c) => c.id)).toEqual(['c-1', 'c-2', 'c-3']);
    });

    it('mapConcurrent respects concurrency bound, preserves order, and throws first error by input index', async () => {
        let active = 0;
        let maxActive = 0;
        const out = await mapConcurrent([1, 2, 3, 4, 5, 6], 2, async (x) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 5));
            active--;
            return x * 10;
        });
        expect(out).toEqual([10, 20, 30, 40, 50, 60]);
        expect(maxActive).toBeLessThanOrEqual(2);

        // First-error-by-index: index 1 rejects slower than index 2, but index 1's error must win
        await expect(
            mapConcurrent([0, 1, 2], 3, async (x) => {
                if (x === 2) {
                    await new Promise((r) => setTimeout(r, 1));
                    throw new Error('err-index-2');
                }
                if (x === 1) {
                    await new Promise((r) => setTimeout(r, 20));
                    throw new Error('err-index-1');
                }
                return x;
            }),
        ).rejects.toThrow('err-index-1');
    });

    it('ClusterResolver.resolveAll preserves input order and throws the first missing URI error deterministically', async () => {
        const dir = makeTempDir('r2-resolver-');
        const stores = createLocalCluster(dir);
        const e1 = await stores.canonical.create({ kind: 'k', name: 'First', attributes: {} });
        const e2 = await stores.canonical.create({ kind: 'k', name: 'Second', attributes: {} });
        const resolver = new ClusterResolver(stores);

        const resolved = await resolver.resolveAll([
            `cluster://canonical/${e2.id}`,
            `cluster://canonical/${e1.id}`,
        ]);
        expect(resolved.map((r) => (r.object as { id: string }).id)).toEqual([e2.id, e1.id]);

        await expect(
            resolver.resolveAll([
                `cluster://canonical/${e1.id}`,
                'cluster://canonical/missing-first',
                'cluster://canonical/missing-second',
            ]),
        ).rejects.toThrow('missing-first');
    });
});

// ─── 4. Manifest & CI parity gate (fd9944fd) ──────────────────────────────

describe('Round-2 manifest & CI parity gate (fd9944fd)', () => {
    it('passes on the live repository root', () => {
        const res = checkManifest();
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);
    });

    it('catches @types/* in runtime dependencies, undeclared imports, loose engines.node, and missing release Node in CI matrix', () => {
        const root = makeTempDir('r2-manifest-bad-');
        mkdirSync(join(root, 'src'), { recursive: true });
        mkdirSync(join(root, '.github', 'workflows'), { recursive: true });

        writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({
                name: 'bad-pkg',
                engines: { node: '>=18.0.0' },
                dependencies: {
                    '@types/node': '^22.0.0',
                    commander: '^15.0.0',
                },
            }),
        );
        writeFileSync(
            join(root, 'package-lock.json'),
            JSON.stringify({
                packages: {
                    'node_modules/commander': { engines: { node: '>=22.12.0' } },
                },
            }),
        );
        writeFileSync(
            join(root, 'src', 'app.ts'),
            "import ghost from 'undeclared-runtime-pkg';\nexport const x = ghost;\n",
        );
        writeFileSync(
            join(root, '.github', 'workflows', 'ci.yml'),
            'strategy:\n  matrix:\n    node: [20, 24]\n',
        );
        writeFileSync(
            join(root, '.github', 'workflows', 'release.yml'),
            "uses: actions/setup-node@v4\nwith:\n  node-version: '22'\n",
        );

        const res = checkManifest(root);
        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.includes('@types/node'))).toBe(true);
        expect(res.errors.some((e) => e.includes('undeclared-runtime-pkg'))).toBe(true);
        expect(res.errors.some((e) => e.includes('engines.node'))).toBe(true);
        expect(res.errors.some((e) => e.includes('Node 22'))).toBe(true);
    });
});
