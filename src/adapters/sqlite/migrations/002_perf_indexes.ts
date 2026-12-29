/**
 * Migration 002 — Performance indexes and latest-entity tracking columns.
 *
 * Adds:
 * - `is_latest` and `first_seq` columns on `canonical_entities`, backfilled
 *   from existing rows, plus composite B-tree indexes so `list()` and `count()`
 *   avoid correlated `MAX(version)` and `MIN(rowid)` subqueries.
 * - `idx_index_records_source_id` and `idx_index_records_store_source_id` on
 *   `index_records` so single-entity staleness checks and forward traces avoid
 *   full-table scans.
 */

import type { Database } from 'better-sqlite3';
import { CANONICAL_TABLE, INDEX_RECORDS_TABLE } from '../schema.js';

export const id = '002_perf_indexes';

export function up(db: Database): void {
    const columns = db
        .prepare<[], { name: string }>(`PRAGMA table_info(${CANONICAL_TABLE})`)
        .all()
        .map((c) => c.name);

    if (!columns.includes('is_latest')) {
        db.exec(`ALTER TABLE ${CANONICAL_TABLE} ADD COLUMN is_latest INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!columns.includes('first_seq')) {
        db.exec(`ALTER TABLE ${CANONICAL_TABLE} ADD COLUMN first_seq INTEGER NOT NULL DEFAULT 0;`);
    }

    // Backfill is_latest and first_seq for any rows created under migration 001.
    db.exec(`
        UPDATE ${CANONICAL_TABLE}
        SET is_latest = CASE
            WHEN version = (
                SELECT MAX(v.version) FROM ${CANONICAL_TABLE} v WHERE v.id = ${CANONICAL_TABLE}.id
            ) THEN 1
            ELSE 0
        END,
        first_seq = (
            SELECT MIN(v2.rowid) FROM ${CANONICAL_TABLE} v2 WHERE v2.id = ${CANONICAL_TABLE}.id
        );

        CREATE INDEX IF NOT EXISTS idx_canonical_latest_order
            ON ${CANONICAL_TABLE} (is_latest, first_seq);
        CREATE INDEX IF NOT EXISTS idx_canonical_latest_kind_order
            ON ${CANONICAL_TABLE} (is_latest, kind, first_seq);
        CREATE INDEX IF NOT EXISTS idx_index_records_source_id
            ON ${INDEX_RECORDS_TABLE} (source_id);
        CREATE INDEX IF NOT EXISTS idx_index_records_store_source_id
            ON ${INDEX_RECORDS_TABLE} (source_store, source_id);
    `);
}
