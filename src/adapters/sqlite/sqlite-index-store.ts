import { randomUUID } from 'node:crypto';
import type { IndexRecord } from '../../types/index-record.js';
import type { IndexStore, IndexQuery } from '../../contracts/index-store.js';
import { SqliteDb } from './sqlite-db.js';
import { INDEX_RECORDS_TABLE } from './schema.js';

const ASCII_RE = /^[\x00-\x7F]*$/;
const SAFE_JSON_KEY_RE = /^[A-Za-z0-9_]+$/;
const VALID_SOURCE_STORES = new Set<IndexRecord['sourceStore']>(['canonical', 'artifact', 'ledger']);

interface IndexRecordRow {
    id: unknown;
    source_id: unknown;
    source_store: unknown;
    text: unknown;
    metadata: unknown;
    embedding: unknown;
    indexed_at: unknown;
}

interface CountRow {
    n: number;
}

function validateIndexRecordRow(row: IndexRecordRow): IndexRecord {
    if (
        typeof row.id !== 'string' ||
        typeof row.source_id !== 'string' ||
        typeof row.source_store !== 'string' ||
        !VALID_SOURCE_STORES.has(row.source_store as IndexRecord['sourceStore']) ||
        typeof row.text !== 'string' ||
        typeof row.indexed_at !== 'string'
    ) {
        throw new Error('Corrupt index_records row returned from SQLite');
    }
    const metadataRaw = typeof row.metadata === 'string' ? row.metadata : '{}';
    const record: IndexRecord = {
        id: row.id,
        sourceId: row.source_id,
        sourceStore: row.source_store as IndexRecord['sourceStore'],
        text: row.text,
        metadata: JSON.parse(metadataRaw) as Record<string, unknown>,
        indexedAt: row.indexed_at,
        owner: 'index',
    };
    if (typeof row.embedding === 'string') {
        record.embedding = JSON.parse(row.embedding) as number[];
    }
    return record;
}

/**
 * SQLite index store — derivative discoverability index, drop-in substitutable
 * for {@link import('../local/local-index-store.js').LocalIndexStore}.
 */
export class SqliteIndexStore implements IndexStore {
    constructor(private readonly db: SqliteDb) {}

    async search(query: IndexQuery): Promise<IndexRecord[]> {
        const where: string[] = [];
        const params: unknown[] = [];
        if (query.sourceStore) {
            where.push('source_store = ?');
            params.push(query.sourceStore);
        }
        if (query.sourceId) {
            where.push('source_id = ?');
            params.push(query.sourceId);
        }
        if (query.text) {
            const text = query.text.toLowerCase();
            if (ASCII_RE.test(text)) {
                where.push('(INSTR(LOWER(text), ?) > 0 OR INSTR(LOWER(metadata), ?) > 0)');
            } else {
                where.push('(cluster_contains(text, ?) OR cluster_contains(metadata, ?))');
            }
            params.push(text, text);
        }

        const jsMetaFilters: Array<[string, unknown]> = [];
        if (query.metadata) {
            for (const [key, value] of Object.entries(query.metadata)) {
                if (!SAFE_JSON_KEY_RE.test(key)) {
                    jsMetaFilters.push([key, value]);
                    continue;
                }
                const jsonPath = `$.${key}`;
                if (typeof value === 'string') {
                    where.push(`json_type(metadata, ?) = 'text' AND json_extract(metadata, ?) = ?`);
                    params.push(jsonPath, jsonPath, value);
                } else if (typeof value === 'number' && Number.isFinite(value)) {
                    where.push(`json_type(metadata, ?) IN ('integer', 'real') AND json_extract(metadata, ?) = ?`);
                    params.push(jsonPath, jsonPath, value);
                } else if (typeof value === 'boolean') {
                    where.push(`json_type(metadata, ?) = ?`);
                    params.push(jsonPath, value ? 'true' : 'false');
                } else if (value === null) {
                    where.push(`json_type(metadata, ?) = 'null'`);
                    params.push(jsonPath);
                } else {
                    jsMetaFilters.push([key, value]);
                }
            }
        }

        const offset = Math.max(0, query.offset ?? 0);
        const paged = jsMetaFilters.length === 0 &&
            Number.isSafeInteger(offset) &&
            Number.isSafeInteger(query.limit ?? 0) &&
            (query.limit ?? 0) >= 0;
        let sql = `SELECT id, source_id, source_store, text, metadata, embedding, indexed_at FROM ${INDEX_RECORDS_TABLE}`;
        if (where.length) sql += ' WHERE ' + where.join(' AND ');
        sql += ' ORDER BY seq ASC';
        if (paged) {
            sql += ' LIMIT ? OFFSET ?';
            params.push(query.limit || -1, offset);
        }
        const rows = this.db.connection.prepare<unknown[], IndexRecordRow>(sql).all(...params);
        const decoded = rows.map(validateIndexRecordRow);
        const matches = jsMetaFilters.length
            ? decoded.filter((rec) => jsMetaFilters.every(([k, v]) => rec.metadata[k] === v))
            : decoded;
        return paged
            ? matches
            : matches.slice(offset, query.limit ? offset + query.limit : undefined);
    }

    async get(id: string): Promise<IndexRecord | null> {
        const row = this.db.connection
            .prepare<[string], IndexRecordRow>(
                `SELECT id, source_id, source_store, text, metadata, embedding, indexed_at FROM ${INDEX_RECORDS_TABLE} WHERE id = ?`,
            )
            .get(id);
        return row ? validateIndexRecordRow(row) : null;
    }

    async index(
        record: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>,
    ): Promise<IndexRecord> {
        const full: IndexRecord = {
            id: randomUUID(),
            ...record,
            indexedAt: new Date().toISOString(),
            owner: 'index',
        };
        this.insertRecord(full);
        return full;
    }

    async indexBatch(
        records: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>[],
    ): Promise<IndexRecord[]> {
        if (records.length === 0) return [];
        const now = new Date().toISOString();
        const created: IndexRecord[] = [];
        this.db.transaction(() => {
            for (const r of records) {
                const full: IndexRecord = {
                    id: randomUUID(),
                    ...r,
                    indexedAt: now,
                    owner: 'index',
                };
                this.insertRecord(full);
                created.push(full);
            }
        });
        return created;
    }

    async remove(id: string): Promise<void> {
        this.db.connection.prepare(`DELETE FROM ${INDEX_RECORDS_TABLE} WHERE id = ?`).run(id);
    }

    async clear(): Promise<void> {
        this.db.connection.prepare(`DELETE FROM ${INDEX_RECORDS_TABLE}`).run();
    }

    async count(filter?: Pick<IndexQuery, 'sourceStore' | 'sourceId'>): Promise<number> {
        const where: string[] = [];
        const params: unknown[] = [];
        if (filter?.sourceStore) {
            where.push('source_store = ?');
            params.push(filter.sourceStore);
        }
        if (filter?.sourceId) {
            where.push('source_id = ?');
            params.push(filter.sourceId);
        }
        const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
        const row = this.db.connection
            .prepare<unknown[], CountRow>(`SELECT COUNT(*) AS n FROM ${INDEX_RECORDS_TABLE}${whereSql}`)
            .get(...params);
        return row?.n ?? 0;
    }

    async replaceAll(
        records: Omit<IndexRecord, 'id' | 'indexedAt' | 'owner'>[],
    ): Promise<void> {
        const now = new Date().toISOString();
        this.db.transaction(() => {
            this.db.connection.prepare(`DELETE FROM ${INDEX_RECORDS_TABLE}`).run();
            for (const r of records) {
                const full: IndexRecord = {
                    id: randomUUID(),
                    ...r,
                    indexedAt: now,
                    owner: 'index',
                };
                this.insertRecord(full);
            }
        });
    }

    private insertRecord(record: IndexRecord): void {
        this.db.connection
            .prepare(
                `INSERT INTO ${INDEX_RECORDS_TABLE} ` +
                    `(id, source_id, source_store, text, metadata, embedding, indexed_at, owner) ` +
                    `VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                record.id,
                record.sourceId,
                record.sourceStore,
                record.text,
                JSON.stringify(record.metadata),
                record.embedding !== undefined ? JSON.stringify(record.embedding) : null,
                record.indexedAt,
                record.owner,
            );
    }
}
