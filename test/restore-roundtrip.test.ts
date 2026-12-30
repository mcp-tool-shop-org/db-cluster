import { verify } from '../src/ops/verify.js';
import { doctor } from '../src/ops/doctor.js';
import { afterEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createLocalCluster, LocalLedgerStore, LocalCanonicalStore } from '../src/adapters/local/index.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import { CommandQueue } from '../src/kernel/command-queue.js';
import { backup, restore } from '../src/ops/backup.js';

const roots: string[] = [];
function root() {
    const path = mkdtempSync(join(tmpdir(), 'cluster-roundtrip-'));
    roots.push(path);
    return path;
}
afterEach(() => {
    for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function run(dir: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [resolve('dist/cli.js'), ...args], {
        cwd: dir, env: { ...process.env, DB_CLUSTER_DIR: dir }, encoding: 'utf8', timeout: 15000,
    });
    return result;
}
async function seed() {
    const dir = root();
    const stores = createLocalCluster(dir);
    const kernel = new ClusterKernel(stores, { dataDir: dir });
    for (const name of ['first', 'second']) {
        await kernel.createEntity({ kind: 'spec', name, attributes: {}, actorId: 'writer' });
    }
    const data = await backup(stores, { commandQueue: new CommandQueue(dir), dataDir: dir });
    expect(data.events.length).toBeGreaterThan(1);
    return { dir, kernel, data };
}
it('round trips committed commands, pending bytes and CLI verification', async () => {
    const { dir, kernel } = await seed();
    const content = Buffer.from('staged fixture');
    const contentHash = createHash('sha256').update(content).digest('hex');
    await kernel.proposeMutation({ verb: 'ingest_artifact', targetStore: 'artifact',
        payload: { filename: 'note.txt', content, contentHash, mimeType: 'text/plain' }, proposedBy: 'writer' });
    const target = root();
    const file = join(dir, 'copy.json');
    expect(run(dir, 'backup', '-o', file).status).toBe(0);
    const copy = JSON.parse(readFileSync(file, 'utf8'));
    expect(copy.commands).toHaveLength(3);
    expect(copy.staging).toHaveLength(1);
    const restored = run(target, 'restore', file, '--yes', '--json');
    expect(restored.status, restored.stderr).toBe(0);
    expect(new CommandQueue(target).list()).toHaveLength(3);
    expect(readFileSync(join(target, 'pending-content', contentHash))).toEqual(content);
    for (const cmd of ['verify', 'doctor']) {
        const result = run(target, cmd, '--json');
        expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    console.log('PROOF CLI 3 commands, staged bytes identical, verify and doctor 0');
}, 30000);
it('previews invalid records and restores valid siblings and later phases', async () => {
    const { data } = await seed();
    data.events[0].actorId = 'modified';
    data.receipts[0].integrityHash = 'invalid';
    const dir = root();
    const file = join(dir, 'copy.json');
    writeFileSync(file, JSON.stringify(data));
    const preview = run(dir, 'restore', file, '--dry-run', '--json');
    expect(preview.status).not.toBe(0);
    expect(JSON.parse(preview.stdout).events.errors).toHaveLength(1);
    expect(existsSync(join(dir, 'auto-snapshots'))).toBe(false);
    expect(new CommandQueue(dir).list()).toHaveLength(0);
    const result = await restore(createLocalCluster(dir), data, { commandQueue: new CommandQueue(dir), dataDir: dir });
    expect(result.events.errors).toHaveLength(1);
    expect(result.receipts.errors).toHaveLength(1);
    expect(result.events.created).toBe(data.events.length - 1);
    expect(result.commands?.restored).toBe(2);
    const reopened = createLocalCluster(dir);
    expect(await reopened.ledger.getReceipt(data.receipts[1].id)).toBeTruthy();
    console.log('PROOF rejected event and receipt, restored valid sibling and two commands');
});
it('migrates legacy arrays on the first event and receipt append', async () => {
    const { dir, data } = await seed();
    const path = join(dir, 'ledger');
    for (const kind of ['events', 'receipts'] as const) {
        writeFileSync(join(path, kind + '.json'), JSON.stringify(data[kind], null, 2));
    }
    const kernel = new ClusterKernel(createLocalCluster(dir), { dataDir: dir });
    await kernel.createEntity({ kind: 'spec', name: 'third', attributes: {}, actorId: 'writer' });
    const reopened = new LocalLedgerStore(path);
    expect(await reopened.getEvent(data.events[0].id)).toBeTruthy();
    expect(await reopened.getReceipt(data.receipts[0].id)).toBeTruthy();
    for (const kind of ['events', 'receipts'] as const) {
        const lines = readFileSync(join(path, kind + '.json'), 'utf8').trim().split('\n');
        expect(lines.map(l => JSON.parse(l)).length).toBeGreaterThan(data[kind].length);
    }
    console.log('PROOF legacy arrays reopened as NDJSON after append');
});
it('keeps failed local batches invisible before and after reopening', async () => {
    const { data } = await seed();
    const dir = root();
    const canonical = new LocalCanonicalStore(join(dir, 'canonical'));
    const ledger = new LocalLedgerStore(join(dir, 'ledger'));
    const entity = data.entities[0];
    await expect(canonical.importSnapshotBatch([entity, { ...entity, name: 'other' }])).rejects.toThrow();
    await expect(ledger.importEventBatch([data.events[0], { ...data.events[1], integrityHash: 'invalid' }])).rejects.toThrow();
    await expect(ledger.importReceiptBatch([data.receipts[0], { ...data.receipts[1], integrityHash: 'invalid' }])).rejects.toThrow();
    for (const stores of [{ canonical, ledger }, createLocalCluster(dir)]) {
        expect(await stores.canonical.exists(entity.id)).toBe(false);
        expect(await stores.ledger.getEvent(data.events[0].id)).toBeFalsy();
        expect(await stores.ledger.getReceipt(data.receipts[0].id)).toBeFalsy();
    }
    console.log('PROOF failed entity, event and receipt batches invisible in memory and on disk');
});


it('bounds ledger and index reads across page boundaries without skipping late rows', async () => {
    const { dir, data, kernel } = await seed();
    const ledger = new LocalLedgerStore(join(dir, 'ledger'));
    const events = Array.from({ length: 300 }, (_, i) => ({
        ...data.events[0], id: 'sample-' + i, integrityHash: undefined, prevHash: undefined,
    }));
    await ledger.importEventBatch(events);
    const stores = createLocalCluster(dir);
    const reads = vi.spyOn(stores.ledger, 'listEvents');
    const search = vi.spyOn(stores.index, 'search');
    for (const result of [await doctor(stores), await verify(stores, { sampleLimit: 1 })]) {
        expect(result.checks.find(c => c.name === 'ledger_integrity_chain')?.status).toBe('corrupt');
    }
    expect(reads.mock.calls.every(([filter]) => (filter?.limit ?? Infinity) <= 256)).toBe(true);
    expect(reads.mock.calls.some(([filter]) => filter?.offset === 256)).toBe(true);
    expect(search.mock.calls.every(([query]) => (query?.limit ?? Infinity) <= 256)).toBe(true);
    await kernel.listStaleRecords();
    const ops = new ClusterKernel(stores, { dataDir: dir });
    await ops.listStaleRecords();
    expect(search.mock.calls.at(-1)?.[0]?.limit).toBeLessThanOrEqual(256);
    console.log('PROOF doctor + verify 302 events paged, invalid chain still detected');
});
it('isolates a failed adapter row and keeps the rest of the batch', async () => {
    const { data } = await seed();
    const stores = createLocalCluster(root());
    const canonical = stores.canonical as LocalCanonicalStore;
    const write = canonical.importSnapshotBatch.bind(canonical);
    vi.spyOn(canonical, 'importSnapshotBatch').mockImplementation(async rows => {
        if (rows.some(row => row.id === data.entities[0].id)) throw new Error('row rejected');
        return write(rows);
    });
    const result = await restore(stores, data);
    expect(result.entities.created).toBe(1);
    expect(result.entities.errors[0]).toContain('row rejected');
    expect(await canonical.exists(data.entities[1].id)).toBe(true);
    expect(result.receipts.created).toBe(2);
});
