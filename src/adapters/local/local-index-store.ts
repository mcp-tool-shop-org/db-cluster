import { WriteQueue } from './write-queue.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { writeFile, rename } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import type { IndexRecord } from '../../types/index-record.js';
import type { IndexStore, IndexQuery } from '../../contracts/index-store.js';
import { CorruptStoreError } from './errors.js';
import { buildRandomTmpPath, cleanupOrphanTmpFiles } from './tmp-cleanup.js';

interface CachedSearchText {
    textLower: string;
    metaLower: string;
}

/**
 * Local index store — file-backed derivative index.
 * Proves: derivative records, clear/rebuild-ready behavior.
 * This store can be blown away and rebuilt from canonical + artifact + ledger stores.
 *
 * Writes are atomic via tmp + rename. Reads fail loudly with CorruptStoreError
 * on malformed JSON — the index is derivative so the recovery is always
 * "delete the file and rebuild," but we still refuse to start with a half-loaded map.
 */
export class LocalIndexStore implements IndexStore {
    private readonly filePath: string;
    private records: Map<string, IndexRecord>;
    private searchCache: Map<string, CachedSearchText> = new Map();
    private readonly writes = new WriteQueue();

    constructor(dataDir: string) {
        mkdirSync(dataDir, { recursive: true });
        this.filePath = join(dataDir, 'index-records.json');
        // STORES-B-001: sweep orphan random-suffix tmp files before load.
        cleanupOrphanTmpFiles(dirname(this.filePath), basename(this.filePath));
        this.records = this.load();
        this.rebuildSearchCache();
    }

    private cacheEntryFor(record: IndexRecord): CachedSearchText {
        return {
            textLower: record.text.toLowerCase(),
            metaLower: JSON.stringify(record.metadata).toLowerCase(),
        };
    }

    private rebuildSearchCache(): void {
        this.searchCache.clear();
        for (const [id, record] of this.records) {
            this.searchCache.set(id, this.cacheEntryFor(record));
        }
    }

    async search(query: IndexQuery): Promise<IndexRecord[]> {
        const textQuery = query.text ? query.text.toLowerCase() : undefined;
        const metaEntries = query.metadata ? Object.entries(query.metadata) : undefined;
        const offset = Math.max(0, query.offset ?? 0);
        const limit = query.limit;

        const results: IndexRecord[] = [];
        let matched = 0;

        for (const record of this.records.values()) {
            if (query.sourceStore && record.sourceStore !== query.sourceStore) {
                continue;
            }
            if (query.sourceId && record.sourceId !== query.sourceId) {
                continue;
            }
            if (textQuery) {
                let cached = this.searchCache.get(record.id);
                if (!cached) {
                    cached = this.cacheEntryFor(record);
                    this.searchCache.set(record.id, cached);
                }
                if (!cached.textLower.includes(textQuery) && !cached.metaLower.includes(textQuery)) {
                    continue;
                }
            }
            if (metaEntries) {
                let metaOk = true;
                for (const [key, value] of metaEntries) {
                    if (record.metadata[key] !== value) {
                        metaOk = false;
                        break;
                    }
                }
                if (!metaOk) continue;
            }

            if (matched >= offset) {
                results.push(record);
                if (limit && results.length >= limit) {
                    break;
                }
            }
            matched++;
        }

        return results;
    }

    async get(id: string): Promise<IndexRecord | null> {
        return this.records.get(id) ?? null;
    }

    async index(
        record: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>,
    ): Promise<IndexRecord> {
        return (await this.indexBatch([record]))[0];
    }

    async indexBatch(
        records: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>[],
    ): Promise<IndexRecord[]> {
        return this.writes.run(async () => {
            if (records.length === 0) return [];
            const now = new Date().toISOString();
            const next = new Map(this.records);
            const nextCache = new Map(this.searchCache);
            const created: IndexRecord[] = [];
            for (const r of records) {
                const full: IndexRecord = {
                    id: randomUUID(),
                    ...r,
                    indexedAt: now,
                    owner: 'index',
                };
                next.set(full.id, full);
                nextCache.set(full.id, this.cacheEntryFor(full));
                created.push(full);
            }
            await this.persist(next, nextCache);
            return created;
        });
    }

    async remove(id: string): Promise<void> {
        return this.writes.run(async () => {
            const next = new Map(this.records);
            const nextCache = new Map(this.searchCache);
            next.delete(id);
            nextCache.delete(id);
            await this.persist(next, nextCache);
        });
    }

    async clear(): Promise<void> {
        return this.writes.run(async () => {
            await this.persist(new Map(), new Map());
        });
    }

    async count(filter?: Pick<IndexQuery, 'sourceStore' | 'sourceId'>): Promise<number> {
        if (!filter || (!filter.sourceStore && !filter.sourceId)) {
            return this.records.size;
        }
        let n = 0;
        for (const record of this.records.values()) {
            if (filter.sourceStore && record.sourceStore !== filter.sourceStore) continue;
            if (filter.sourceId && record.sourceId !== filter.sourceId) continue;
            n++;
        }
        return n;
    }

    /**
     * Atomically replace the entire record set. Used by rebuildIndex to swap
     * a freshly-built index over the live one without an empty window between
     * clear() and the first index() call (STORES-008).
     */
    async replaceAll(records: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>[]): Promise<void> {
        return this.writes.run(async () => {
            const next = new Map<string, IndexRecord>();
            const nextCache = new Map<string, CachedSearchText>();
            const now = new Date().toISOString();
            for (const r of records) {
                const full: IndexRecord = {
                    id: randomUUID(),
                    ...r,
                    indexedAt: now,
                    owner: 'index',
                };
                next.set(full.id, full);
                nextCache.set(full.id, this.cacheEntryFor(full));
            }
            await this.persist(next, nextCache);
        });
    }

    private load(): Map<string, IndexRecord> {
        if (!existsSync(this.filePath)) {
            return new Map();
        }
        let raw: string;
        try {
            raw = readFileSync(this.filePath, 'utf-8');
        } catch (err) {
            throw new CorruptStoreError(this.filePath, err);
        }
        try {
            const arr: IndexRecord[] = JSON.parse(raw);
            if (!Array.isArray(arr)) {
                throw new Error(`expected JSON array, got ${typeof arr}`);
            }
            return new Map(arr.map((r) => [r.id, r]));
        } catch (err) {
            throw new CorruptStoreError(this.filePath, err);
        }
    }

    private persist(next: Map<string, IndexRecord>, cache: Map<string, CachedSearchText>): Promise<void> {
        const payload = JSON.stringify(Array.from(next.values()), null, 2);
        const tmpPath = buildRandomTmpPath(this.filePath);
        return writeFile(tmpPath, payload)
            .then(() => rename(tmpPath, this.filePath))
            .then(() => {
                this.records = next;
                this.searchCache = cache;
            });
    }
}
