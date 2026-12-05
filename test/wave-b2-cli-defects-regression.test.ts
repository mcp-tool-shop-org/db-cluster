/**
 * Wave B2 — CLI defect fixes, UNIT level.
 *
 * Three operator-surface defects, proven here at the library/unit boundary
 * (the matching CLI subprocess assertions — exact exit codes — live in
 * test/wave-c1-tests-exit-codes.test.ts and test/coverage-cli-ops.test.ts):
 *
 *  (a) verify-schema / migration-status — a connection/query failure or an
 *      invalid schema surfaces as a structured `valid:false` / `migrated:false`
 *      result (the ops helpers never throw). The CLI maps that non-OK result to
 *      a non-zero exit; here we pin the result shape the CLI branches on, and
 *      that the happy path reports success.
 *
 *  (b) restore — a payload of `null` (or any non-object JSON) is rejected with
 *      the structured InvalidBackupError instead of crashing with a generic
 *      `TypeError: Cannot read properties of null (reading 'version')`.
 *
 *  (c) propose / validate — an unknown verb is rejected UP-FRONT (at propose
 *      time and at validate time) via the typed CommandValidationFailedError,
 *      rather than being accepted and only failing at commit time.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createLocalCluster } from '../src/adapters/local/index.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import type { ClusterStores } from '../src/contracts/index.js';
import type { ClusterBackup } from '../src/ops/backup.js';
import { restore } from '../src/ops/backup.js';
import { InvalidBackupError } from '../src/ops/errors.js';
import { verifySchema, checkMigrationStatus } from '../src/ops/migrations.js';
import type { MigrationPool } from '../src/ops/migrations.js';
import {
    validateCommand,
    proposeCommand,
    isKnownVerb,
    KNOWN_VERBS,
    CommandValidationFailedError,
} from '../src/kernel/commands.js';
import type { Command, CommandVerb } from '../src/types/command.js';

const ACTOR = 'operator';

describe('Wave B2 — CLI defect fixes (unit)', () => {
    let dir: string;
    let stores: ClusterStores;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'wave-b2-unit-'));
        stores = createLocalCluster(join(dir, 'cluster'));
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    // ─── (a) verify-schema / migration-status result shapes ────────────────

    describe('(a) verifySchema / checkMigrationStatus surface failure as a structured non-OK result', () => {
        /** A pool whose query() always rejects — stands in for an unreachable DB. */
        const failingPool: MigrationPool = {
            query: async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:1');
            },
        };

        it('verifySchema returns { valid: false } (never throws) on a query failure', async () => {
            const result = await verifySchema(failingPool);
            expect(result.valid).toBe(false);
            expect(result.issues.length).toBeGreaterThan(0);
            expect(result.issues[0]).toContain('Schema verification failed');
        });

        it('verifySchema returns { valid: true } when all expected columns are present (happy path)', async () => {
            const okPool: MigrationPool = {
                query: async () => ({
                    rows: [
                        { column_name: 'id', data_type: 'text' },
                        { column_name: 'kind', data_type: 'text' },
                        { column_name: 'name', data_type: 'text' },
                        { column_name: 'attributes', data_type: 'jsonb' },
                        { column_name: 'created_at', data_type: 'timestamptz' },
                        { column_name: 'updated_at', data_type: 'timestamptz' },
                    ],
                }),
            };
            const result = await verifySchema(okPool);
            expect(result).toEqual({ valid: true, issues: [] });
        });

        it('checkMigrationStatus returns { migrated: false } (never throws) on a query failure', async () => {
            const status = await checkMigrationStatus(failingPool);
            expect(status.migrated).toBe(false);
            expect(status.tables).toEqual([]);
            expect(status.message).toContain('Failed to check migration status');
        });
    });

    // ─── (b) restore null / non-object guard ───────────────────────────────

    describe('(b) restore rejects a malformed backup envelope with InvalidBackupError (not a TypeError)', () => {
        it('rejects a literal null payload', async () => {
            await expect(restore(stores, null as unknown as ClusterBackup)).rejects.toBeInstanceOf(
                InvalidBackupError,
            );
            await expect(restore(stores, null as unknown as ClusterBackup)).rejects.toThrow(
                /expected a backup object, got null/,
            );
        });

        it('does NOT throw the pre-fix generic TypeError for a null payload', async () => {
            let caught: unknown;
            try {
                await restore(stores, null as unknown as ClusterBackup);
            } catch (e) {
                caught = e;
            }
            expect(caught).toBeInstanceOf(InvalidBackupError);
            expect((caught as Error).message).not.toContain('Cannot read properties of null');
            // The structured error carries the §2b contract fields.
            expect((caught as InvalidBackupError).code).toBe('INVALID_BACKUP');
            expect((caught as InvalidBackupError).retryable).toBe(false);
            expect((caught as InvalidBackupError).remediationHint).toBeTruthy();
        });

        it('rejects other non-object JSON (array, number, string, boolean)', async () => {
            for (const bad of [[], 42, 'a string', true] as unknown[]) {
                await expect(restore(stores, bad as unknown as ClusterBackup)).rejects.toBeInstanceOf(
                    InvalidBackupError,
                );
            }
        });

        it('a well-formed empty backup (version 1) still restores cleanly — the guard does not over-reject', async () => {
            const empty: ClusterBackup = {
                version: 1,
                createdAt: new Date().toISOString(),
                entities: [],
                artifacts: [],
                events: [],
                receipts: [],
            };
            const result = await restore(stores, empty);
            expect(result.entities.created).toBe(0);
            expect(result.entities.errors).toEqual([]);
        });
    });

    // ─── (c) unknown-verb early rejection ──────────────────────────────────

    describe('(c) unknown verbs are rejected early at propose + validate', () => {
        it('isKnownVerb / KNOWN_VERBS match the CommandVerb union', () => {
            expect(isKnownVerb('create_entity')).toBe(true);
            expect(isKnownVerb('ingest_artifact')).toBe(true);
            expect(isKnownVerb('frobnicate_entity')).toBe(false);
            expect(isKnownVerb('')).toBe(false);
            expect(isKnownVerb(undefined)).toBe(false);
            expect(KNOWN_VERBS.size).toBe(7);
        });

        it('validateCommand rejects an unknown verb with CommandValidationFailedError (verb_known check)', () => {
            const cmd = proposeCommand(
                'frobnicate_entity' as unknown as CommandVerb,
                'canonical',
                {},
                ACTOR,
            );
            let caught: unknown;
            try {
                validateCommand(cmd);
            } catch (e) {
                caught = e;
            }
            expect(caught).toBeInstanceOf(CommandValidationFailedError);
            expect((caught as Error).message).toContain('Unknown verb: frobnicate_entity');
        });

        it('kernel.proposeMutation rejects an unknown verb up-front and persists nothing', async () => {
            const kernel = new ClusterKernel(stores, { dataDir: join(dir, 'cluster') });
            await expect(
                kernel.proposeMutation({
                    verb: 'frobnicate_entity' as unknown as CommandVerb,
                    targetStore: 'canonical',
                    payload: {},
                    proposedBy: ACTOR,
                }),
            ).rejects.toBeInstanceOf(CommandValidationFailedError);

            // Nothing queued — the rejected propose never reached the queue.
            const pending = await kernel.listCommands();
            expect(
                pending.find((c: Command) => c.verb === ('frobnicate_entity' as CommandVerb)),
            ).toBeUndefined();
        });

        it('kernel.validateMutation rejects a proposed-then-unknown verb (defense in depth) without reaching commit', async () => {
            // A known verb proposes fine; mutate the queued command's verb on
            // disk-equivalent by injecting via the queue to simulate a verb that
            // became unknown, then validate — it must reject at validate, not
            // defer to commit.
            const kernel = new ClusterKernel(stores, { dataDir: join(dir, 'cluster') });
            const cmd = await kernel.proposeMutation({
                verb: 'create_entity',
                targetStore: 'canonical',
                payload: { kind: 'note', name: 'ok' },
                proposedBy: ACTOR,
            });
            // Re-save the command with an unknown verb through the kernel's own
            // queue so validateMutation sees it as 'proposed'.
            (kernel as unknown as { saveCommand(c: Command): void }).saveCommand({
                ...cmd,
                verb: 'teleport_entity' as unknown as CommandVerb,
            });
            await expect(kernel.validateMutation(cmd.id)).rejects.toThrow(/Unknown verb: teleport_entity/);
            const after = await kernel.inspectCommand(cmd.id);
            expect(after.status).toBe('rejected');
        });

        it('a valid command still validates with the verb_known check present and passing', async () => {
            const kernel = new ClusterKernel(stores, { dataDir: join(dir, 'cluster') });
            const cmd = await kernel.proposeMutation({
                verb: 'create_entity',
                targetStore: 'canonical',
                payload: { kind: 'note', name: 'good' },
                proposedBy: ACTOR,
            });
            const validated = await kernel.validateMutation(cmd.id);
            expect(validated.status).toBe('validated');
            const names = validated.validation!.checks.map((c) => c.name);
            expect(names).toContain('verb_known');
            expect(validated.validation!.checks.every((c) => c.passed)).toBe(true);
        });
    });
});
