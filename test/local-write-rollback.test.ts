import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalCluster } from '../src/adapters/local/index.js';

it('retains versions and searchable records after failed update, remove, clear and replace', async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'local-rollback-'));
    ctx.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { canonical, index } = createLocalCluster(dir);
    const original = await canonical.create({ kind: 'doc', name: 'old', attributes: {} });
    const row = await index.index({ text: 'old', sourceId: original.id, sourceStore: 'canonical', metadata: {} });
    const files = [join(dir, 'canonical', 'entities.json'), join(dir, 'index', 'index-records.json')];
    for (const file of files) {
        renameSync(file, file + '.saved');
        mkdirSync(file);
    }
    await expect(canonical.update(original.id, { name: 'unsaved' })).rejects.toThrow();
    await expect(index.remove(row.id)).rejects.toThrow();
    await expect(index.clear()).rejects.toThrow();
    await expect(index.replaceAll([{ ...row, text: 'unsaved' }])).rejects.toThrow();
    for (const file of files) {
        rmdirSync(file);
        renameSync(file + '.saved', file);
    }
    for (const store of [{ canonical, index }, createLocalCluster(dir)]) {
        expect(await store.canonical.get(original.id)).toEqual(original);
        expect(await store.index.search({ text: 'old' })).toEqual([row]);
        expect(await store.index.search({ text: 'unsaved' })).toEqual([]);
    }
    expect((await canonical.update(original.id, { name: 'saved' })).version).toBe(2);
    await index.remove(row.id);
    expect(await createLocalCluster(dir).index.search({})).toEqual([]);
});
