/**
 * SqliteCanonicalStore — SQLite-backed implementation of the CanonicalStore
 * contract. Behaviorally IDENTICAL to LocalCanonicalStore and
 * PostgresCanonicalStore: the kernel cannot tell them apart.
 *
 * Wave V3 (SQLite store, agent A1). Append-a-version semantics (PROV-002),
 * mirroring the local + postgres stores exactly:
 *  - One entity `id` owns MANY immutable rows, one per `version` (≥1). The
 *    composite PRIMARY KEY is `(id, version)` (A3's schema). The latest version
 *    is the highest.
 *  - `create()` INSERTs version 1, stamping id/version/owner/timestamps last so
 *    a caller-supplied value (via a raw cast) cannot win.
 *  - `update(id, patch)` reads the latest version, merges `patch` on top, and
 *    INSERTs a NEW row at `MAX(version)+1` inside ONE transaction so a
 *    concurrent writer cannot collide on the same version. Prior rows are
 *    RETAINED — nothing is mutated or deleted in place.
 *  - `get(id)` returns the LATEST version; `list()` the latest of each id.
 *  - `listVersions()` / `getVersion()` reach the full history.
 *  - `importSnapshot()` preserves the incoming `version` and matches LOCAL's
 *    conflict semantics (assertContentMatch → ImportConflictError on a tampered
 *    re-import), the stronger behavior, rather than Postgres's ON CONFLICT DO
 *    NOTHING first-write-wins.
 *
 * SQL SAFETY: every query is parameterized with `?` placeholders. The ONLY
 * interpolated tokens are the compile-time `CANONICAL_TABLE` constant from A3's
 * schema — never an entity id/name/kind/attributes value.
 */

import { randomUUID } from 'node:crypto';
import type { Entity } from '../../types/entity.js';
import type { CanonicalStore, EntityFilter } from '../../contracts/canonical-store.js';
import { assertContentMatch } from '../local/errors.js';
import { SqliteDb } from './sqlite-db.js';
import { CANONICAL_TABLE } from './schema.js';

/** Column list shared by every SELECT so the row shape rowToEntity consumes
 *  stays in one place. Mirrors the Postgres COLUMNS constant. */
const COLUMNS = 'id, version, kind, name, attributes, owner, created_at, updated_at';

const ASCII_RE = /^[\x00-\x7F]*$/;

/** The shape of a raw canonical_entities row as better-sqlite3 returns it. */
interface CanonicalRow {
    id: string;
    version: number;
    kind: string;
    name: string;
    attributes: string;
    owner: string;
    created_at: string;
    updated_at: string;
}

interface CanonicalRowWithSeq extends CanonicalRow {
    first_seq: number;
}

export class SqliteCanonicalStore implements CanonicalStore {
    constructor(private readonly db: SqliteDb) {}

    async get(id: string): Promise<Entity | null> {
        // Latest version of this id.
        const row = this.db.connection
            .prepare<[string], CanonicalRow>(
                `SELECT ${COLUMNS} FROM ${CANONICAL_TABLE} WHERE id = ? ORDER BY version DESC LIMIT 1`,
            )
            .get(id);
        return row ? this.rowToEntity(row) : null;
    }

    async list(filter?: EntityFilter): Promise<Entity[]> {
        // Query indexed latest-entity rows ordered by first_seq (original
        // insertion order of version 1), avoiding correlated MAX(version) and
        // MIN(rowid) subqueries. ASCII nameContains uses native SQL INSTR/LOWER;
        // non-ASCII queries fall back to cluster_contains for Unicode parity.
        const params: unknown[] = [];
        const conditions: string[] = ['is_latest = 1'];
        if (filter?.kind) {
            conditions.push('kind = ?');
            params.push(filter.kind);
        }
        if (filter?.nameContains) {
            const lower = filter.nameContains.toLowerCase();
            if (ASCII_RE.test(lower)) {
                conditions.push('INSTR(LOWER(name), ?) > 0');
            } else {
                conditions.push('cluster_contains(name, ?)');
            }
            params.push(lower);
        }
        let sql = `SELECT ${COLUMNS} FROM ${CANONICAL_TABLE} WHERE ${conditions.join(' AND ')} ORDER BY first_seq ASC`;
        const limit = filter?.limit;
        const paged = limit && limit > 0 && Number.isSafeInteger(limit);
        if (paged) {
            sql += ' LIMIT ?';
            params.push(limit);
        }
        const rows = this.db.connection.prepare<unknown[], CanonicalRow>(sql).all(...params);
        return (limit && !paged ? rows.slice(0, limit) : rows).map((row) => this.rowToEntity(row));
    }

    async exists(id: string): Promise<boolean> {
        const row = this.db.connection
            .prepare<[string], { one: number }>(
                `SELECT 1 AS one FROM ${CANONICAL_TABLE} WHERE id = ? LIMIT 1`,
            )
            .get(id);
        return row !== undefined;
    }

    async count(): Promise<number> {
        const row = this.db.connection
            .prepare<[], { n: number }>(
                `SELECT COUNT(*) AS n FROM ${CANONICAL_TABLE} WHERE is_latest = 1`,
            )
            .get();
        return row?.n ?? 0;
    }

    async create(
        input: Omit<Entity, 'id' | 'version' | 'createdAt' | 'updatedAt' | 'owner'>,
    ): Promise<Entity> {
        const now = new Date().toISOString();
        const entity: Entity = {
            ...input,
            id: randomUUID(),
            version: 1,
            createdAt: now,
            updatedAt: now,
            owner: 'canonical',
        };
        const conn = this.db.connection;
        const insert = conn.prepare(
            `INSERT INTO ${CANONICAL_TABLE} (id, version, kind, name, attributes, owner, created_at, updated_at, is_latest, first_seq) ` +
                `VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
        );
        const setSeq = conn.prepare(
            `UPDATE ${CANONICAL_TABLE} SET first_seq = rowid WHERE rowid = ?`,
        );
        this.db.transaction(() => {
            const info = insert.run(
                entity.id,
                entity.version,
                entity.kind,
                entity.name,
                JSON.stringify(entity.attributes),
                entity.owner,
                entity.createdAt,
                entity.updatedAt,
            );
            setSeq.run(info.lastInsertRowid);
        });
        return entity;
    }

    async update(
        id: string,
        patch: Partial<Pick<Entity, 'name' | 'attributes'>>,
    ): Promise<Entity> {
        const conn = this.db.connection;
        const selectLatest = conn.prepare<[string], CanonicalRowWithSeq>(
            `SELECT ${COLUMNS}, first_seq FROM ${CANONICAL_TABLE} WHERE id = ? ORDER BY version DESC LIMIT 1`,
        );
        const clearLatest = conn.prepare(
            `UPDATE ${CANONICAL_TABLE} SET is_latest = 0 WHERE id = ? AND is_latest = 1`,
        );
        const insert = conn.prepare(
            `INSERT INTO ${CANONICAL_TABLE} (id, version, kind, name, attributes, owner, created_at, updated_at, is_latest, first_seq) ` +
                `VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        );

        return this.db.transaction(() => {
            const row = selectLatest.get(id);
            if (!row) {
                throw new Error(`Entity not found: ${id}`);
            }
            const current = this.rowToEntity(row);
            const next: Entity = {
                ...current,
                ...patch,
                version: current.version + 1,
                updatedAt: new Date().toISOString(),
            };
            clearLatest.run(id);
            insert.run(
                next.id,
                next.version,
                next.kind,
                next.name,
                JSON.stringify(next.attributes),
                next.owner,
                next.createdAt,
                next.updatedAt,
                row.first_seq,
            );
            return next;
        });
    }

    async listVersions(id: string): Promise<Entity[]> {
        const rows = this.db.connection
            .prepare<[string], CanonicalRow>(
                `SELECT ${COLUMNS} FROM ${CANONICAL_TABLE} WHERE id = ? ORDER BY version ASC`,
            )
            .all(id);
        return rows.map((row) => this.rowToEntity(row));
    }

    async getVersion(id: string, version: number): Promise<Entity | null> {
        const row = this.db.connection
            .prepare<[string, number], CanonicalRow>(
                `SELECT ${COLUMNS} FROM ${CANONICAL_TABLE} WHERE id = ? AND version = ?`,
            )
            .get(id, version);
        return row ? this.rowToEntity(row) : null;
    }

    /**
     * Import a full entity snapshot preserving the original id, version,
     * createdAt, updatedAt (owner is store-stamped to 'canonical').
     *
     * Matches LOCAL's conflict semantics (NOT Postgres's first-write-wins): the
     * incoming `version` is preserved (default 1 if absent); if a row with the
     * same `(id, version)` already exists, assertContentMatch is called — it
     * throws ImportConflictError when the content differs (excluding `owner`)
     * and the existing row is returned on a true match. Otherwise the new
     * (id, version) row is INSERTed.
     */
    async importSnapshot(entity: Entity): Promise<Entity> {
        return this.db.transaction(() => this.importSnapshotInTx(entity));
    }

    async importSnapshotBatch(entities: readonly Entity[]): Promise<Entity[]> {
        if (entities.length === 0) return [];
        return this.db.transaction(() => entities.map((e) => this.importSnapshotInTx(e)));
    }

    private importSnapshotInTx(entity: Entity): Entity {
        const incomingVersion =
            typeof entity.version === 'number' && Number.isFinite(entity.version)
                ? entity.version
                : 1;
        const snapshot: Entity = {
            ...entity,
            version: incomingVersion,
            owner: 'canonical',
        };

        const conn = this.db.connection;
        const existingRow = conn
            .prepare<[string, number], CanonicalRow>(
                `SELECT ${COLUMNS} FROM ${CANONICAL_TABLE} WHERE id = ? AND version = ?`,
            )
            .get(entity.id, incomingVersion);

        if (existingRow) {
            const existing = this.rowToEntity(existingRow);
            assertContentMatch(
                'canonical',
                `${entity.id}@${incomingVersion}`,
                existing as unknown as Record<string, unknown>,
                this.normalizeForCompare(snapshot) as unknown as Record<string, unknown>,
            );
            return existing;
        }

        const meta = conn
            .prepare<[string], { max_ver: number | null; first_seq: number | null }>(
                `SELECT MAX(version) AS max_ver, MIN(first_seq) AS first_seq FROM ${CANONICAL_TABLE} WHERE id = ?`,
            )
            .get(snapshot.id);

        const isNewLatest = meta?.max_ver === null || meta?.max_ver === undefined || incomingVersion > meta.max_ver;
        if (isNewLatest && meta?.max_ver !== null && meta?.max_ver !== undefined) {
            conn.prepare(
                `UPDATE ${CANONICAL_TABLE} SET is_latest = 0 WHERE id = ? AND is_latest = 1`,
            ).run(snapshot.id);
        }

        const info = conn
            .prepare(
                `INSERT INTO ${CANONICAL_TABLE} (id, version, kind, name, attributes, owner, created_at, updated_at, is_latest, first_seq) ` +
                    `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                snapshot.id,
                snapshot.version,
                snapshot.kind,
                snapshot.name,
                JSON.stringify(snapshot.attributes),
                snapshot.owner,
                snapshot.createdAt,
                snapshot.updatedAt,
                isNewLatest ? 1 : 0,
                meta?.first_seq ?? 0,
            );

        if (meta?.first_seq === null || meta?.first_seq === undefined || meta.first_seq === 0) {
            conn.prepare(
                `UPDATE ${CANONICAL_TABLE} SET first_seq = ? WHERE id = ?`,
            ).run(info.lastInsertRowid, snapshot.id);
        }
        return snapshot;
    }

    /**
     * Re-emit an Entity with the SAME field order rowToEntity produces, so the
     * assertContentMatch JSON.stringify comparison (which is key-order
     * sensitive) compares the incoming snapshot against the stored row on equal
     * footing. (`attributes` is normalized through a JSON round-trip too so two
     * structurally-equal attribute objects with different in-memory key order
     * still match — the stored side always arrives JSON-parsed.)
     */
    private normalizeForCompare(entity: Entity): Entity {
        return {
            id: entity.id,
            kind: entity.kind,
            name: entity.name,
            attributes: JSON.parse(JSON.stringify(entity.attributes)) as Record<string, unknown>,
            version: Number(entity.version),
            owner: 'canonical',
            createdAt: entity.createdAt,
            updatedAt: entity.updatedAt,
        };
    }

    /**
     * Map a raw canonical_entities row to an Entity. `attributes` is parsed from
     * JSON TEXT; `version` is coerced to a JS number; `owner` is pinned to the
     * literal 'canonical'; timestamps are already ISO strings (stored as TEXT —
     * no Date round-trip needed, unlike the Postgres adapter).
     */
    private rowToEntity(row: CanonicalRow): Entity {
        return {
            id: row.id,
            kind: row.kind,
            name: row.name,
            attributes: JSON.parse(row.attributes) as Record<string, unknown>,
            version: Number(row.version),
            owner: 'canonical',
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        };
    }
}
