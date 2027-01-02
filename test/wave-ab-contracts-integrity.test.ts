import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
    stampEventIntegrity,
    stampReceiptIntegrity,
    verifyEventIntegrity,
    verifyReceiptIntegrity,
    reconcileImportedEventIntegrity,
    reconcileImportedReceiptIntegrity,
} from '../src/adapters/ledger-integrity.js';
import { LedgerIntegrityError } from '../src/adapters/local/errors.js';
import { isContentIntegrityError } from '../src/indexing/content-indexer.js';
import { createLocalCluster } from '../src/adapters/local/index.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import { backup, restore } from '../src/ops/backup.js';
import type { ProvenanceEvent } from '../src/types/provenance-event.js';
import type { Receipt } from '../src/types/receipt.js';
import type { Command } from '../src/types/command.js';

const ROOT = resolve(import.meta.dirname, '..');

describe('Wave AB — shared ledger integrity helpers (f06dcb68)', () => {
    const baseEvent = {
        id: 'evt-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        action: 'entity_created' as const,
        actorId: 'actor-1',
        subjectId: 'ent-1',
        subjectStore: 'canonical' as const,
        owner: 'ledger' as const,
        detail: { kind: 'doc' },
    };

    const baseReceipt = {
        id: 'rcpt-1',
        commandId: 'cmd-1',
        committedAt: '2026-01-01T00:00:00.000Z',
        resultSummary: 'Created entity',
        affectedIds: ['ent-1'],
        provenanceEventId: 'evt-1',
    };

    it('stamps genesis and chained events identically and verifies them', () => {
        const genesis = stampEventIntegrity(baseEvent, undefined);
        expect(genesis.integrityHash).toMatch(/^[a-f0-9]{64}$/);
        expect('prevHash' in genesis).toBe(false);
        expect(() => verifyEventIntegrity(genesis)).not.toThrow();

        const second = stampEventIntegrity({ ...baseEvent, id: 'evt-2' }, genesis.integrityHash);
        expect(second.prevHash).toBe(genesis.integrityHash);
        expect(second.integrityHash).toMatch(/^[a-f0-9]{64}$/);
        expect(() => verifyEventIntegrity(second)).not.toThrow();

        const tampered: ProvenanceEvent = { ...second, actorId: 'tampered-actor' };
        expect(() => verifyEventIntegrity(tampered)).toThrow(LedgerIntegrityError);
    });

    it('stamps genesis and chained receipts identically and verifies them', () => {
        const genesis = stampReceiptIntegrity(baseReceipt, undefined);
        expect(genesis.integrityHash).toMatch(/^[a-f0-9]{64}$/);
        expect('prevHash' in genesis).toBe(false);
        expect(() => verifyReceiptIntegrity(genesis)).not.toThrow();

        const second = stampReceiptIntegrity({ ...baseReceipt, id: 'rcpt-2' }, genesis.integrityHash);
        expect(second.prevHash).toBe(genesis.integrityHash);
        expect(second.integrityHash).toMatch(/^[a-f0-9]{64}$/);
        expect(() => verifyReceiptIntegrity(second)).not.toThrow();

        const tampered: Receipt = { ...second, resultSummary: 'tampered' };
        expect(() => verifyReceiptIntegrity(tampered)).toThrow(LedgerIntegrityError);
    });

    it('reconciles imported events and receipts (valid, legacy unhashed, and tampered)', () => {
        const validEvent = stampEventIntegrity(baseEvent, undefined);
        expect(() => reconcileImportedEventIntegrity({ ...validEvent })).not.toThrow();

        const legacyEvent: ProvenanceEvent = { ...baseEvent, integrityHash: '' };
        reconcileImportedEventIntegrity(legacyEvent);
        expect(legacyEvent.integrityHash).toBe(validEvent.integrityHash);

        const tamperedEvent: ProvenanceEvent = { ...validEvent, actorId: 'evil' };
        expect(() => reconcileImportedEventIntegrity(tamperedEvent)).toThrow(LedgerIntegrityError);

        const validReceipt = stampReceiptIntegrity(baseReceipt, undefined);
        expect(() => reconcileImportedReceiptIntegrity({ ...validReceipt })).not.toThrow();

        const legacyReceipt: Receipt = { ...baseReceipt, integrityHash: '' };
        reconcileImportedReceiptIntegrity(legacyReceipt);
        expect(legacyReceipt.integrityHash).toBe(validReceipt.integrityHash);

        const tamperedReceipt: Receipt = { ...validReceipt, resultSummary: 'evil' };
        expect(() => reconcileImportedReceiptIntegrity(tamperedReceipt)).toThrow(LedgerIntegrityError);
    });
});

describe('Wave AB — typed restore batch contracts & dead-code cleanup (f06dcb68, 36f37cf8)', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it('isContentIntegrityError detects name/code integrity failures and rejects others', () => {
        expect(isContentIntegrityError(null)).toBe(false);
        expect(isContentIntegrityError('boom')).toBe(false);
        expect(isContentIntegrityError(new Error('generic'))).toBe(false);

        const byName = Object.assign(new Error('tampered'), { name: 'ContentReadIntegrityError' });
        expect(isContentIntegrityError(byName)).toBe(true);

        const byCode = Object.assign(new Error('bad hash'), { code: 'INVALID_CONTENT_HASH' });
        expect(isContentIntegrityError(byCode)).toBe(true);
    });

    it('restore uses typed optional commandQueue.saveBatch when provided', async () => {
        const srcDir = mkdtempSync(join(tmpdir(), 'db-cluster-wab-src-'));
        const dstDir = mkdtempSync(join(tmpdir(), 'db-cluster-wab-dst-'));
        tempDirs.push(srcDir, dstDir);

        const srcStores = createLocalCluster(srcDir);
        const kernel = new ClusterKernel(srcStores, { dataDir: srcDir });
        await kernel.createEntity({
            kind: 'note',
            name: 'batch-check',
            attributes: { ok: true },
            actorId: 'operator',
        });

        const fakeCmd: Command = {
            id: 'cmd-wab-1',
            verb: 'create_entity',
            targetStore: 'canonical',
            payload: { kind: 'note', name: 'batch-check', attributes: {} },
            proposedAt: '2026-01-01T00:00:00.000Z',
            proposedBy: 'operator',
            status: 'proposed',
        };
        const snap = await backup(srcStores, {
            commandQueue: { list: () => [fakeCmd] },
        });

        const savedBatches: Command[][] = [];
        const dstStores = createLocalCluster(dstDir);
        const res = await restore(dstStores, snap, {
            commandQueue: {
                save: () => {
                    throw new Error('expected saveBatch to be used');
                },
                saveBatch: (cmds) => {
                    savedBatches.push(cmds);
                },
                list: () => [],
            },
        });

        expect(res.entities.errors).toHaveLength(0);
        expect(res.events.errors).toHaveLength(0);
        expect(res.receipts.errors).toHaveLength(0);
        expect(savedBatches).toEqual([[fakeCmd]]);
    });

    it('dead ops modules and unused internal barrels are removed from src/', () => {
        const removed = [
            'src/ops/provenance-check.ts',
            'src/ops/receipt-check.ts',
            'src/provenance/index.ts',
            'src/retrieval/index.ts',
        ];
        for (const rel of removed) {
            expect(existsSync(join(ROOT, rel))).toBe(false);
        }
    });
});
