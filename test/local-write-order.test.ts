import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalCluster, LocalCanonicalStore, LocalLedgerStore } from '../src/adapters/local/index.js';

const dirs: string[] = [];
function root() {
    const dir = mkdtempSync(join(tmpdir(), 'local-order-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const event = { action: 'create', subjectId: 'one', subjectStore: 'canonical' as const, actorId: 'actor', detail: {} };
const receipt = { commandId: 'cmd', resultSummary: 'ok', affectedIds: [], provenanceEventId: 'one' };
const entity = { kind: 'doc', name: 'name', attributes: {} };
const record = { sourceId: 'one', sourceStore: 'canonical' as const, text: 'old', metadata: {} };
const artifact = { filename: 'a', mimeType: 'text/plain', content: Buffer.from('a') };

it('publishes no failed write and lets later writes start from committed state', async () => {
    const dir = root();
    const stores = createLocalCluster(dir);
    for (const [file, write] of [
        ['canonical/entities.json', () => stores.canonical.create(entity)],
        ['artifact/artifacts.json', () => stores.artifact.ingest(artifact)],
        ['index/index-records.json', () => stores.index.index(record)],
        ['ledger/events.json', () => stores.ledger.append(event)],
        ['ledger/receipts.json', () => stores.ledger.appendReceipt(receipt)],
    ] as const) {
        const target = join(dir, file);
        mkdirSync(target);
        await expect(write()).rejects.toThrow();
        rmdirSync(target);
    }
    expect(await stores.canonical.count()).toBe(0);
    expect(await stores.artifact.count()).toBe(0);
    expect(await stores.index.search({})).toEqual([]);
    expect(await stores.ledger.listEvents()).toEqual([]);
    expect(await stores.ledger.listReceipts()).toEqual([]);
    await stores.canonical.create(entity);
    expect((await stores.artifact.ingest(artifact)).version).toBe(1);
    await stores.index.index(record);
    expect((await stores.ledger.append(event)).prevHash).toBeUndefined();
    expect((await stores.ledger.appendReceipt(receipt)).prevHash).toBeUndefined();
    const reopened = createLocalCluster(dir);
    expect(await reopened.canonical.count()).toBe(1);
    expect(await reopened.artifact.count()).toBe(1);
    expect(await reopened.index.search({})).toHaveLength(1);
    expect(await reopened.ledger.listEvents()).toHaveLength(1);
    expect(await reopened.ledger.listReceipts()).toHaveLength(1);
});

it('serializes snapshot staging, updates and version assignment', async () => {
    const dir = root();
    const store = new LocalCanonicalStore(dir);
    const first = await store.create(entity);
    const results = await Promise.all([
        store.importSnapshotBatch([{ ...first, version: 2 }]),
        store.update(first.id, { name: 'third' }),
        store.importSnapshotBatch([{ ...first, version: 4 }]),
    ]);
    expect(results[1].version).toBe(3);
    for (const s of [store, new LocalCanonicalStore(dir)]) {
        expect((await s.listVersions(first.id)).map(e => e.version).sort()).toEqual([1, 2, 3, 4]);
        expect((await s.getVersion(first.id, 3))?.name).toBe('third');
    }
    const { artifact: blobs } = createLocalCluster(root());
    expect((await Promise.all([blobs.ingest(artifact), blobs.ingest(artifact)])).map(a => a.version)).toEqual([1, 2]);
});

it('keeps pending appends ordered across rotation without duplicate rows', async () => {
    const dir = root();
    const store = new LocalLedgerStore(dir);
    await store.importEvent({ ...event, id: 'old', owner: 'ledger', timestamp: '2001-01-01T00:00:00Z' });
    const [a, b, rotated, c] = await Promise.all([
        store.append(event), store.append(event), store.rotate('2002-01-01T00:00:00Z'), store.append(event),
    ]);
    expect(rotated.retained).toBe(2);
    expect(b.prevHash).toBe(a.integrityHash);
    expect(c.prevHash).toBe(b.integrityHash);
    expect((await new LocalLedgerStore(dir).listEvents()).map(e => e.id)).toEqual([a.id, b.id, c.id]);
});

it('keeps the recovery marker and fences writes if the second active rename fails', async () => {
    const dir = root();
    const store = new LocalLedgerStore(dir);
    const timestamp = '2001-01-01T00:00:00Z';
    await store.importEvent({ ...event, id: 'old', owner: 'ledger', timestamp });
    await store.importReceipt({ ...receipt, id: 'old-r', committedAt: timestamp });
    const kept = await store.append(event);
    const target = join(dir, 'receipts.json');
    const marker = join(dir, 'rotate.inprogress');
    renameSync(target, target + '.saved');
    mkdirSync(target);
    await expect(store.rotate('2002-01-01T00:00:00Z')).rejects.toThrow();
    rmdirSync(target);
    renameSync(target + '.saved', target);
    expect(existsSync(marker)).toBe(true);
    expect(await store.getEvent('old')).toBeFalsy();
    await expect(store.append(event)).rejects.toThrow(/reopen/i);
    const recovered = new LocalLedgerStore(dir);
    expect(existsSync(marker)).toBe(false);
    expect(await recovered.listReceipts()).toEqual([]);
    expect((await recovered.listEvents()).map(e => e.id)).toEqual([kept.id]);
    expect((await recovered.append(event)).prevHash).toBe(kept.integrityHash);
});
