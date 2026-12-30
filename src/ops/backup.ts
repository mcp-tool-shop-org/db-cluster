/**
 * Backup & Restore — serializes/deserializes cluster state to/from portable format.
 * Preserves identity, provenance, mutation history, and policy state.
 */

import { computeIntegrityHash } from '../types/integrity.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterStores } from '../contracts/index.js';
import type { Entity } from '../types/entity.js';
import type { Artifact } from '../types/artifact.js';
import type { ProvenanceEvent } from '../types/provenance-event.js';
import type { Receipt } from '../types/receipt.js';
import type { Command } from '../types/command.js';
import { ImportSnapshotNotSupportedError, InvalidBackupError } from './errors.js';
import { assertContentMatch, BackupTargetExistsError } from '../adapters/local/errors.js';
import { buildRandomTmpPath } from '../util/tmp-paths.js';

/**
 * Extract the stable identity-bearing fields from an Artifact metadata record
 * for the Wave A4 fix-up byte-equivalence check on re-restore. Excludes
 * `storagePath` (adapter-impl-specific, varies per data dir) and `owner`
 * (already excluded by assertContentMatch but spelled out here for clarity).
 *
 * If a backup tampers with id, filename, contentHash, mimeType, sizeBytes,
 * version, or ingestedAt, that mismatch surfaces as an ImportConflictError.
 * Tampering with storagePath alone is a no-op — the field is recomputed by
 * the artifact adapter on restore from contentHash, and pre-existing local
 * storagePath values for the same id naturally differ across data dirs.
 */
function stableArtifactFields(metadata: Record<string, unknown>): Record<string, unknown> {
    return {
        id: metadata.id,
        filename: metadata.filename,
        contentHash: metadata.contentHash,
        mimeType: metadata.mimeType,
        sizeBytes: metadata.sizeBytes,
        version: metadata.version,
        ingestedAt: metadata.ingestedAt,
    };
}

export interface ArtifactSnapshot {
    metadata: Artifact;
    /** Base64-encoded artifact content. Present when backup includes content. */
    contentBase64?: string;
}

export interface ClusterBackup {
    version: 1;
    createdAt: string;
    entities: Entity[];
    /** @deprecated Use artifactSnapshots instead. Kept for backward compat. */
    artifacts: Artifact[];
    /** Full artifact snapshots with content for complete restore. */
    artifactSnapshots?: ArtifactSnapshot[];
    events: ProvenanceEvent[];
    receipts: Receipt[];
    /** Command queue state (if kernel uses persistent commands). */
    commands?: Command[];
    /**
     * Pending-content staging files (V1-A4-004). Each entry is a base64-
     * encoded file from `<dataDir>/pending-content/`. Restored by
     * `restore()` into the target cluster's pending-content directory so
     * an in-flight ingest_artifact command's staged Buffer survives a
     * full backup→restore roundtrip.
     *
     * Optional: older backups (pre-Wave-B1-Amend) do not carry this
     * field; restore() treats its absence as "no staging files."
     */
    staging?: StagingSnapshot[];
}

/**
 * One staging file from `<dataDir>/pending-content/`. `contentHash` is the
 * filename (sha256 hex); `content` is the raw bytes base64-encoded.
 */
export interface StagingSnapshot {
    contentHash: string;
    content: string;
}

export interface BackupOptions {
    /** If true, include artifact content (base64). Default: true */
    includeContent?: boolean;
    /** CommandQueue instance to include in backup. */
    commandQueue?: { list(): Command[] };
    /**
     * Cluster data directory — required to include staging files
     * (V1-A4-004). Without it the staging snapshot is omitted. Most
     * call sites pass the same path used to construct the cluster.
     */
    dataDir?: string;
    /**
     * Progress callback fired as the backup walks each store
     * (STORES-C-002). `total` is the projected count of records the backup
     * will iterate (entities + artifacts + events + receipts + staging
     * files), `current` is records walked so far. Optional.
     */
    onProgress?: (current: number, total: number, message?: string) => void;
    /**
     * Optional output path. When set, the resulting backup JSON is written
     * to this path via writeFileSync after assembly. Returns the assembled
     * ClusterBackup regardless of write outcome. Pre-Stage-C `backup()`
     * left writing to the caller (the CLI); callers may still do that. The
     * library-level path-write is here so the overwrite guard
     * (STORES-C-006) is enforced uniformly across CLI / MCP / SDK consumers.
     */
    outputPath?: string;
    /**
     * Overwrite an existing file at {@link outputPath}. When `outputPath` is
     * set and the target exists, `force: false` (the default) throws
     * {@link BackupTargetExistsError}; `force: true` overwrites.
     * Closes STORES-C-006.
     */
    force?: boolean;
}

// Keep the fast batch path, isolating a rejected record without dropping
// unrelated rows or skipping the remaining restore phases.
async function persistRecords<T extends { id: string }>(
    items: T[], outcome: { created: number; errors: string[] }, label: string,
    single: (item: T) => Promise<unknown>, batch?: (items: T[]) => Promise<unknown>,
): Promise<void> {
    if (batch) {
        try {
            await batch(items);
            return;
        } catch (error) {
            if (items.length === 1) {
                outcome.created--;
                outcome.errors.push(label + ' ' + items[0].id + ': ' + String(error));
                return;
            }
            const mid = Math.floor(items.length / 2);
            await persistRecords(items.slice(0, mid), outcome, label, single, batch);
            await persistRecords(items.slice(mid), outcome, label, single, batch);
            return;
        }
    }
    for (const item of items) {
        try {
            await single(item);
        } catch (error) {
            outcome.created--;
            outcome.errors.push(label + ' ' + item.id + ': ' + String(error));
        }
    }
}

function validateLedgerHash(item: ProvenanceEvent | Receipt): void {
    if (item.integrityHash && item.integrityHash !== computeIntegrityHash(item as unknown as Record<string, unknown>)) {
        throw new Error('Ledger integrity hash mismatch');
    }
}

export interface RestoreResult {
    entities: { created: number; skipped: number; errors: string[] };
    artifacts: { created: number; skipped: number; errors: string[] };
    events: { created: number; skipped: number; errors: string[] };
    receipts: { created: number; skipped: number; errors: string[] };
    commands?: { restored: number };
    /**
     * Staging-file restore counts (V1-A4-004). `restored` is the number of
     * staging files written into `<dataDir>/pending-content/`. `errors`
     * accumulates per-file failures (e.g., contentHash mismatch).
     */
    staging?: { restored: number; skipped: number; errors: string[] };
    /**
     * STORES-C-003: whether this was a dry-run. When `true`, no mutation
     * happened against any store — the counts reflect what WOULD happen.
     */
    dryRun: boolean;
    /**
     * STORES-C-003: per-result summary string for human-facing surfaces.
     * Captures "entities: N created, M skipped, K errored" across all
     * store kinds. CLI / dashboard / SDK surfaces render this verbatim
     * alongside the structured counts.
     */
    summary: string;
    /**
     * STORES-C-003: non-fatal warnings collected during the restore (e.g.
     * "snapshot has no staging files but dataDir was supplied"). Distinct
     * from `.entities.errors` etc. — those are per-record failures; this
     * is for whole-restore advisory messages.
     */
    warnings: string[];
}

export interface RestoreOptions {
    /** CommandQueue instance to restore commands into. */
    commandQueue?: { save(command: Command): void; list(): Command[] };
    /**
     * Cluster data directory — required to restore staging files
     * (V1-A4-004). Without it the staging snapshot is ignored. Most
     * call sites pass the same path used to construct the cluster.
     */
    dataDir?: string;
    /**
     * STORES-C-003: when true, do NOT mutate any store. Walk the backup
     * payload, project what WOULD happen against the live cluster (counts
     * + per-record errors), and return the structured RestoreResult.
     * Useful for operator preview before destructive restore.
     */
    dryRun?: boolean;
    /**
     * Progress callback fired between records as the restore walks each
     * store kind (STORES-C-002). `total` is the projected record count
     * across entities + artifacts + events + receipts + staging,
     * `current` is records walked.
     */
    onProgress?: (current: number, total: number, message?: string) => void;
}

/**
 * Export cluster state as a portable JSON backup.
 *
 * The output is an in-memory {@link ClusterBackup} object. When
 * `options.outputPath` is set, the JSON is also written to that path; the
 * write is guarded by {@link BackupTargetExistsError} unless `options.force`
 * is `true` (STORES-C-006).
 *
 * @param stores   ClusterStores bundle. Reads canonical.list +
 *                 artifact.list + artifact.getContent + ledger.listEvents +
 *                 ledger.listReceipts. Never mutates state.
 * @param options  See {@link BackupOptions}.
 * @returns        {@link ClusterBackup} — version=1 envelope including
 *                 entities, artifacts (legacy slot), artifactSnapshots
 *                 (preferred slot with content), events, receipts, and
 *                 optionally commands + staging files.
 * @throws         {@link BackupTargetExistsError} when `outputPath` is set,
 *                 the target exists, and `force` is not `true`.
 *
 * @example
 *   // Library use
 *   const data = await backup(stores);
 *   writeFileSync('snapshot.json', JSON.stringify(data));
 *
 *   // CLI-style use with overwrite guard
 *   try {
 *       await backup(stores, { outputPath: 'snapshot.json' });
 *   } catch (e) {
 *       if (e instanceof BackupTargetExistsError) {
 *           console.error(e.remediationHint);  // Suggest --force
 *       }
 *   }
 */
export async function backup(stores: ClusterStores, options?: BackupOptions): Promise<ClusterBackup> {
    // STORES-C-006: check outputPath BEFORE walking the stores so we fail
    // fast — operators retrying with --force should not pay the I/O cost.
    if (options?.outputPath) {
        if (existsSync(options.outputPath) && !options.force) {
            throw new BackupTargetExistsError(options.outputPath);
        }
    }

    const includeContent = options?.includeContent ?? true;
    const onProgress = options?.onProgress;

    const latestEntities = await stores.canonical.list({});
    const entities: Entity[] = [];
    const canonicalListVersions = (
        stores.canonical as { listVersions?: (id: string) => Promise<Entity[]> }
    ).listVersions;
    for (const latest of latestEntities) {
        if (typeof canonicalListVersions === 'function') {
            const versions = await canonicalListVersions.call(stores.canonical, latest.id);
            if (versions.length > 0) {
                const sorted = [...versions].sort((a, b) => (a.version ?? 1) - (b.version ?? 1));
                entities.push(...sorted);
                continue;
            }
        }
        entities.push(latest);
    }
    const artifacts = await stores.artifact.list({});
    const events = await stores.ledger.listEvents({});
    const receipts = await stores.ledger.listReceipts({});

    const total =
        entities.length + artifacts.length + events.length + receipts.length;
    let current = 0;
    const tick = (label?: string) => {
        try {
            onProgress?.(current, total, label);
        } catch {
            // Best-effort.
        }
    };

    // Entities are eager-listed above; tick once per entity for parity with
    // restore's per-record progress.
    for (let i = 0; i < entities.length; i++) {
        current++;
        tick(`entity ${entities[i].id}`);
    }

    const artifactSnapshots: ArtifactSnapshot[] = [];
    for (const artifact of artifacts) {
        const snapshot: ArtifactSnapshot = { metadata: artifact };
        if (includeContent) {
            const content = await stores.artifact.getContent(artifact.id);
            if (content) {
                snapshot.contentBase64 = content.toString('base64');
            }
        }
        artifactSnapshots.push(snapshot);
        current++;
        tick(`artifact ${artifact.id}`);
    }

    for (let i = 0; i < events.length; i++) {
        current++;
        tick(`event ${events[i].id}`);
    }
    for (let i = 0; i < receipts.length; i++) {
        current++;
        tick(`receipt ${receipts[i].id}`);
    }

    const commands = options?.commandQueue ? options.commandQueue.list() : undefined;

    // V1-A4-004: collect staging files from <dataDir>/pending-content/.
    // Each file's name is its sha256 hex contentHash; we keep that as the
    // entry id and base64-encode the bytes for transport. Tmp files
    // (`<hash>.<pid>-<rand>.tmp`) are NOT backed up — those are propose
    // in-flight noise that doctor's no_orphan_staging check sweeps away.
    let staging: StagingSnapshot[] | undefined;
    if (options?.dataDir) {
        const stagingDir = join(options.dataDir, 'pending-content');
        if (existsSync(stagingDir)) {
            staging = [];
            let entries: string[];
            try {
                entries = readdirSync(stagingDir);
            } catch {
                entries = [];
            }
            for (const entry of entries) {
                if (!/^[a-f0-9]{64}$/.test(entry)) continue;
                try {
                    const buf = readFileSync(join(stagingDir, entry));
                    staging.push({
                        contentHash: entry,
                        content: buf.toString('base64'),
                    });
                } catch {
                    // Best-effort: a transient read failure on one file
                    // should not fail the entire backup.
                }
            }
            if (staging.length === 0) staging = undefined;
        }
    }

    const result: ClusterBackup = {
        version: 1,
        createdAt: new Date().toISOString(),
        entities,
        artifacts,
        artifactSnapshots,
        events,
        receipts,
        commands,
        staging: staging ?? (options?.commandQueue && options.dataDir ? [] : undefined),
    };

    // STORES-C-006: optional library-level atomic write. The overwrite guard ran
    // above; write to a random sibling .tmp and rename atomically into place.
    if (options?.outputPath) {
        const tmpPath = buildRandomTmpPath(options.outputPath);
        writeFileSync(tmpPath, JSON.stringify(result, null, 2), 'utf-8');
        renameSync(tmpPath, options.outputPath);
        try {
            onProgress?.(total, total, `wrote ${options.outputPath}`);
        } catch {
            // Best-effort.
        }
    }

    return result;
}

/**
 * Restore cluster state from a backup.
 *
 * Existing records are skipped (idempotent). Per-record errors are collected
 * in {@link RestoreResult.entities}.errors / .artifacts.errors / etc. — never
 * silently swallowed (STORES-C-003). Index is rebuilt after restore unless
 * `options.dryRun` is true.
 *
 * @param stores   ClusterStores bundle. Writes via canonical.importSnapshot /
 *                 artifact.importSnapshot / ledger.importEvent /
 *                 ledger.importReceipt. Each adapter MUST implement the
 *                 import* hook (STORES-001/002/003); a missing method throws
 *                 {@link ImportSnapshotNotSupportedError}.
 * @param data     The {@link ClusterBackup} to restore. Must have
 *                 `version: 1`.
 * @param options  See {@link RestoreOptions}.
 * @returns        Structured {@link RestoreResult} with per-store counts +
 *                 per-record errors[] + summary + warnings[] + dryRun flag.
 * @throws         {@link ImportSnapshotNotSupportedError} when an adapter
 *                 lacks the required import* method. Adapter-level errors
 *                 from individual records are CAUGHT and collected into the
 *                 result's errors arrays — they do not abort the whole
 *                 restore.
 *
 * @example
 *   // Dry-run first
 *   const preview = await restore(stores, data, { dryRun: true });
 *   console.log(preview.summary);
 *
 *   // Then commit
 *   if (preview.entities.errors.length === 0) {
 *       const result = await restore(stores, data);
 *       console.log(result.summary);
 *   }
 */
export async function restore(stores: ClusterStores, data: ClusterBackup, options?: RestoreOptions): Promise<RestoreResult> {
    // Wave B2: shape-guard the envelope BEFORE touching any field. A file
    // containing the literal `null` (or any non-object JSON: a bare number,
    // string, array, boolean) parses without throwing, so it reached here and
    // `data.version` crashed with a generic `TypeError: Cannot read properties
    // of null (reading 'version')`. Reject it with the structured
    // InvalidBackupError so every surface gets an actionable, typed failure.
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        const got = data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data;
        throw new InvalidBackupError(`expected a backup object, got ${got}`);
    }
    if (data.version !== 1) {
        throw new Error(`Unsupported backup version: ${data.version}`);
    }

    const dryRun = options?.dryRun ?? false;
    const onProgress = options?.onProgress;
    const warnings: string[] = [];

    const result: RestoreResult = {
        entities: { created: 0, skipped: 0, errors: [] },
        artifacts: { created: 0, skipped: 0, errors: [] },
        events: { created: 0, skipped: 0, errors: [] },
        receipts: { created: 0, skipped: 0, errors: [] },
        dryRun,
        summary: '',
        warnings,
    };

    const total =
        data.entities.length +
        (data.artifactSnapshots?.length ?? data.artifacts.length) +
        data.events.length +
        data.receipts.length +
        (data.staging?.length ?? 0);
    let current = 0;
    const tick = (label?: string) => {
        try {
            onProgress?.(current, total, label);
        } catch {
            // Best-effort.
        }
    };

    // Restore entities — preserves original IDs (STORES-001).
    // `importSnapshot(entity)` is mandatory; falling back to `create()` would
    // assign a fresh randomUUID and break every restored entity's provenance
    // chain (the post-restore provenance events still reference the original
    // subjectId). If the adapter doesn't implement it, fail loudly.
    const canonicalImport = (stores.canonical as { importSnapshot?: (entity: Entity) => Promise<Entity> }).importSnapshot;
    if (typeof canonicalImport !== 'function') {
        throw new ImportSnapshotNotSupportedError('canonical', 'importSnapshot');
    }
    const canonicalGetVersion = (
        stores.canonical as { getVersion?: (id: string, version: number) => Promise<Entity | null> }
    ).getVersion;
    const seenEntityVersions = new Map<string, Entity>();
    const toImportEntities: Entity[] = [];
    for (const rawEntity of data.entities) {
        const version = rawEntity.version ?? 1;
        const entity: Entity = rawEntity.version === undefined ? { ...rawEntity, version } : rawEntity;
        const versionKey = `${entity.id}@${version}`;
        try {
            let existing: Entity | null = seenEntityVersions.get(versionKey) ?? null;
            if (!existing) {
                if (typeof canonicalGetVersion === 'function') {
                    existing = await canonicalGetVersion.call(stores.canonical, entity.id, version);
                } else if (await stores.canonical.exists(entity.id)) {
                    const current = await stores.canonical.get(entity.id);
                    if (current && (current.version ?? 1) === version) {
                        existing = current;
                    }
                }
            }
            if (existing) {
                const normalizedExisting =
                    existing.version === undefined ? { ...existing, version: 1 } : existing;
                assertContentMatch(
                    'canonical',
                    versionKey,
                    normalizedExisting as unknown as Record<string, unknown>,
                    entity as unknown as Record<string, unknown>,
                );
                result.entities.skipped++;
            } else {
                seenEntityVersions.set(versionKey, entity);
                if (!dryRun) {
                    toImportEntities.push(entity);
                }
                result.entities.created++;
            }
        } catch (err: unknown) {
            result.entities.errors.push(`Entity ${entity.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        current++;
        tick(`entity ${versionKey}`);
    }
    if (!dryRun && toImportEntities.length > 0) {
        const canonicalImportBatch = (
            stores.canonical as { importSnapshotBatch?: (items: Entity[]) => Promise<Entity[]> }
        ).importSnapshotBatch;
        await persistRecords(toImportEntities, result.entities, 'Entity',
            item => canonicalImport!.call(stores.canonical, item), canonicalImportBatch?.bind(stores.canonical));
    }

    // Restore artifacts (from snapshots if available, otherwise metadata-only).
    // `importSnapshot(metadata, content)` is mandatory for the same reason as
    // canonical — the silent `ingest()` fallback assigned new UUIDs and lost
    // original IDs (STORES-003). If the adapter doesn't implement it, fail
    // loudly before mutating anything.
    const snapshots: ArtifactSnapshot[] = data.artifactSnapshots ?? data.artifacts.map((a) => ({ metadata: a }));
    if (snapshots.length > 0) {
        const artifactImport = (stores.artifact as { importSnapshot?: (metadata: Artifact, content: Buffer) => Promise<Artifact> }).importSnapshot;
        if (typeof artifactImport !== 'function') {
            throw new ImportSnapshotNotSupportedError('artifact', 'importSnapshot');
        }
        for (const snapshot of snapshots) {
            try {
                const existsAlready = await stores.artifact.exists(snapshot.metadata.id);
                if (existsAlready) {
                    // STORES-B-003 / Wave A4 fix-up: same rationale as the
                    // entities arm — short-circuiting on exists() without a
                    // byte-equivalence check meant a tampered artifact metadata
                    // record with a matching id but altered filename/mimeType/
                    // contentHash was silently masked. Fetch the existing
                    // metadata and call assertContentMatch; mismatches throw
                    // ImportConflictError, captured by the surrounding catch.
                    //
                    // Compare ONLY the operator-meaningful fields. `storagePath`
                    // is an implementation-only field stamped by the local
                    // adapter — its value reflects the target data dir, which
                    // differs from the backup's source data dir even for an
                    // identical artifact. Excluding it here keeps idempotent
                    // re-restore working while still surfacing tampering of
                    // the identity-bearing fields.
                    const existing = await stores.artifact.get(snapshot.metadata.id);
                    if (existing) {
                        const existingCmp = stableArtifactFields(existing as unknown as Record<string, unknown>);
                        const incomingCmp = stableArtifactFields(snapshot.metadata as unknown as Record<string, unknown>);
                        assertContentMatch('artifact', snapshot.metadata.id, existingCmp, incomingCmp);
                    }
                    result.artifacts.skipped++;
                } else if (snapshot.contentBase64) {
                    const content = Buffer.from(snapshot.contentBase64, 'base64');
                    // Verify content integrity
                    const hash = createHash('sha256').update(content).digest('hex');
                    if (hash !== snapshot.metadata.contentHash) {
                        result.artifacts.errors.push(
                            `Artifact ${snapshot.metadata.id}: content checksum mismatch (expected ${snapshot.metadata.contentHash}, got ${hash})`,
                        );
                        continue;
                    }
                    if (!dryRun) {
                        await artifactImport.call(stores.artifact, snapshot.metadata, content);
                    }
                    result.artifacts.created++;
                } else {
                    // Metadata-only backup — cannot restore content
                    result.artifacts.errors.push(
                        `Artifact ${snapshot.metadata.id}: no content in backup (metadata-only)`,
                    );
                }
            } catch (err: unknown) {
                result.artifacts.errors.push(`Artifact ${snapshot.metadata.id}: ${err instanceof Error ? err.message : String(err)}`);
            }
            current++;
            tick(`artifact ${snapshot.metadata.id}`);
        }
    }

    // Restore provenance events — preserves original IDs + timestamps + parent
    // links (STORES-002). `append()` always assigns a fresh randomUUID, so a
    // re-run finds the original id absent and re-inserts → silent duplication.
    // `importEvent(event)` is mandatory; if missing, fail loudly.
    const ledgerImportEvent = (stores.ledger as { importEvent?: (event: ProvenanceEvent) => Promise<ProvenanceEvent> }).importEvent;
    if (data.events.length > 0 && typeof ledgerImportEvent !== 'function') {
        throw new ImportSnapshotNotSupportedError('ledger', 'importEvent');
    }
    const toImportEvents: ProvenanceEvent[] = [];
    const seenEvents = new Map<string, ProvenanceEvent>();
    for (const event of data.events) {
        try {
            const existing = seenEvents.get(event.id) ?? await stores.ledger.getEvent(event.id);
            if (existing) {
                assertContentMatch('ledger-event', event.id, existing as unknown as Record<string, unknown>, event as unknown as Record<string, unknown>);
                result.events.skipped++;
            } else {
                validateLedgerHash(event);
                seenEvents.set(event.id, event);
                if (!dryRun) {
                    toImportEvents.push(event);
                }
                result.events.created++;
            }
        } catch (err: unknown) {
            result.events.errors.push(`Event ${event.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        current++;
        tick(`event ${event.id}`);
    }
    if (!dryRun && toImportEvents.length > 0) {
        const ledgerImportEventBatch = (
            stores.ledger as { importEventBatch?: (items: ProvenanceEvent[]) => Promise<ProvenanceEvent[]> }
        ).importEventBatch;
        await persistRecords(toImportEvents, result.events, 'Event',
            item => ledgerImportEvent!.call(stores.ledger, item), ledgerImportEventBatch?.bind(stores.ledger));
    }

    // Restore receipts — same story as events: `appendReceipt()` re-numbers
    // ids, breaking idempotency. `importReceipt(receipt)` is mandatory.
    const ledgerImportReceipt = (stores.ledger as { importReceipt?: (receipt: Receipt) => Promise<Receipt> }).importReceipt;
    if (data.receipts.length > 0 && typeof ledgerImportReceipt !== 'function') {
        throw new ImportSnapshotNotSupportedError('ledger', 'importReceipt');
    }
    const toImportReceipts: Receipt[] = [];
    const seenReceipts = new Map<string, Receipt>();
    for (const receipt of data.receipts) {
        try {
            const existing = seenReceipts.get(receipt.id) ?? await stores.ledger.getReceipt(receipt.id);
            if (existing) {
                assertContentMatch('ledger-receipt', receipt.id, existing as unknown as Record<string, unknown>, receipt as unknown as Record<string, unknown>);
                result.receipts.skipped++;
            } else {
                validateLedgerHash(receipt);
                seenReceipts.set(receipt.id, receipt);
                if (!dryRun) {
                    toImportReceipts.push(receipt);
                }
                result.receipts.created++;
            }
        } catch (err: unknown) {
            result.receipts.errors.push(`Receipt ${receipt.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        current++;
        tick(`receipt ${receipt.id}`);
    }
    if (!dryRun && toImportReceipts.length > 0) {
        const ledgerImportReceiptBatch = (
            stores.ledger as { importReceiptBatch?: (items: Receipt[]) => Promise<Receipt[]> }
        ).importReceiptBatch;
        await persistRecords(toImportReceipts, result.receipts, 'Receipt',
            item => ledgerImportReceipt!.call(stores.ledger, item), ledgerImportReceiptBatch?.bind(stores.ledger));
    }

    // Rebuild index after restore (skipped on dry-run).
    if (!dryRun) {
        const { rebuildIndex } = await import('./rebuild.js');
        await rebuildIndex(stores);
    } else {
        warnings.push('dry-run: index rebuild skipped');
    }

    // Restore commands if command queue provided
    if (data.commands && options?.commandQueue) {
        if (!dryRun) {
            const cq = options.commandQueue as { save(command: Command): void; saveBatch?: (commands: Command[]) => void; list(): Command[] };
            if (typeof cq.saveBatch === 'function') {
                cq.saveBatch(data.commands);
            } else {
                for (const command of data.commands) {
                    cq.save(command);
                }
            }
        }
        result.commands = { restored: data.commands.length };
    }

    // V1-A4-004: restore staging files into <dataDir>/pending-content/.
    // Each staging entry's contentHash field must match sha256(content) — a
    // mismatch indicates tampering and the entry is rejected per-file rather
    // than aborting the whole restore. Missing `data.staging` (older backup
    // format) is a no-op — silently treated as "no staging files."
    if (options?.dataDir && Array.isArray(data.staging) && data.staging.length > 0) {
        const stagingDir = join(options.dataDir, 'pending-content');
        if (!dryRun) {
            try {
                mkdirSync(stagingDir, { recursive: true });
            } catch {
                // Defer error surfacing to the per-entry loop.
            }
        }
        const stagingResult = { restored: 0, skipped: 0, errors: [] as string[] };
        for (const entry of data.staging) {
            try {
                if (!/^[a-f0-9]{64}$/.test(entry.contentHash)) {
                    stagingResult.errors.push(
                        `Staging entry rejected: invalid contentHash shape (${entry.contentHash.slice(0, 16)}...)`,
                    );
                    continue;
                }
                const buf = Buffer.from(entry.content, 'base64');
                const actualHash = createHash('sha256').update(buf).digest('hex');
                if (actualHash !== entry.contentHash) {
                    stagingResult.errors.push(
                        `Staging entry ${entry.contentHash}: content hash mismatch (got ${actualHash})`,
                    );
                    continue;
                }
                const targetPath = join(stagingDir, entry.contentHash);
                if (existsSync(targetPath)) {
                    stagingResult.skipped++;
                    continue;
                }
                if (!dryRun) {
                    const tmpPath = buildRandomTmpPath(targetPath);
                    writeFileSync(tmpPath, buf);
                    renameSync(tmpPath, targetPath);
                }
                stagingResult.restored++;
            } catch (err: unknown) {
                stagingResult.errors.push(`Staging entry ${entry.contentHash}: ${err instanceof Error ? err.message : String(err)}`);
            }
            current++;
            tick(`staging ${entry.contentHash.slice(0, 8)}`);
        }
        result.staging = stagingResult;
    } else if (options?.dataDir && (!data.staging || data.staging.length === 0)) {
        // Advisory: dataDir supplied but backup has no staging snapshot.
        // Older backup format predates V1-A4-004; not an error, but the
        // operator may want to know.
        if (data.staging === undefined) {
            warnings.push('backup snapshot pre-dates staging support (V1-A4-004); no staging files restored');
        }
    }

    // Build the operator-facing summary string.
    const parts: string[] = [];
    parts.push(
        `entities: ${result.entities.created} created, ${result.entities.skipped} skipped, ${result.entities.errors.length} errored`,
    );
    parts.push(
        `artifacts: ${result.artifacts.created} created, ${result.artifacts.skipped} skipped, ${result.artifacts.errors.length} errored`,
    );
    parts.push(
        `events: ${result.events.created} created, ${result.events.skipped} skipped, ${result.events.errors.length} errored`,
    );
    parts.push(
        `receipts: ${result.receipts.created} created, ${result.receipts.skipped} skipped, ${result.receipts.errors.length} errored`,
    );
    if (result.staging) {
        parts.push(
            `staging: ${result.staging.restored} restored, ${result.staging.skipped} skipped, ${result.staging.errors.length} errored`,
        );
    }
    if (result.commands) {
        parts.push(`commands: ${result.commands.restored} restored`);
    }
    result.summary = (dryRun ? '[DRY RUN] ' : '') + parts.join('; ');

    return result;
}
