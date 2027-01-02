/**
 * Shared ledger tamper-evidence helpers for all LedgerStore adapters
 * (LocalLedgerStore, SqliteLedgerStore).
 *
 * ALL stamping and verification routes through {@link computeIntegrityHash}
 * (`src/types/integrity.ts`) so local NDJSON and SQLite ledgers produce
 * byte-identical hashes and never drift on tamper-evidence semantics.
 */

import type { ProvenanceEvent } from '../types/provenance-event.js';
import type { Receipt } from '../types/receipt.js';
import { computeIntegrityHash } from '../types/integrity.js';
import { LedgerIntegrityError } from './local/errors.js';

/**
 * Stamp `prevHash` (omitted when `undefined` for genesis records) and
 * `integrityHash` on a pre-stamp {@link ProvenanceEvent}.
 */
export function stampEventIntegrity(
    event: Omit<ProvenanceEvent, 'integrityHash' | 'prevHash'>,
    prevHash: string | undefined,
): ProvenanceEvent {
    const assembled: ProvenanceEvent = {
        ...event,
        ...(prevHash !== undefined ? { prevHash } : {}),
        integrityHash: '',
    };
    assembled.integrityHash = computeIntegrityHash(
        assembled as unknown as Record<string, unknown>,
    );
    return assembled;
}

/**
 * Stamp `prevHash` (omitted when `undefined` for genesis records) and
 * `integrityHash` on a pre-stamp {@link Receipt}.
 */
export function stampReceiptIntegrity(
    receipt: Omit<Receipt, 'integrityHash' | 'prevHash'>,
    prevHash: string | undefined,
): Receipt {
    const assembled: Receipt = {
        ...receipt,
        ...(prevHash !== undefined ? { prevHash } : {}),
        integrityHash: '',
    };
    assembled.integrityHash = computeIntegrityHash(
        assembled as unknown as Record<string, unknown>,
    );
    return assembled;
}

/**
 * Recompute the integrity hash on a stored {@link ProvenanceEvent} and throw
 * {@link LedgerIntegrityError} if it does not match the stored value.
 */
export function verifyEventIntegrity(event: ProvenanceEvent): void {
    const recomputed = computeIntegrityHash(
        event as unknown as Record<string, unknown>,
    );
    if (recomputed !== event.integrityHash) {
        throw new LedgerIntegrityError(
            'event',
            event.id,
            String(event.integrityHash),
            recomputed,
        );
    }
}

/**
 * Recompute the integrity hash on a stored {@link Receipt} and throw
 * {@link LedgerIntegrityError} if it does not match the stored value.
 */
export function verifyReceiptIntegrity(receipt: Receipt): void {
    const recomputed = computeIntegrityHash(
        receipt as unknown as Record<string, unknown>,
    );
    if (recomputed !== receipt.integrityHash) {
        throw new LedgerIntegrityError(
            'receipt',
            receipt.id,
            String(receipt.integrityHash),
            recomputed,
        );
    }
}

/**
 * Restore-path integrity reconciliation for an imported {@link ProvenanceEvent}:
 *  - `integrityHash` present -> verify it (throws {@link LedgerIntegrityError} on mismatch).
 *  - `integrityHash` absent (legacy pre-Wave-S2-A1 backup) -> compute and stamp it.
 */
export function reconcileImportedEventIntegrity(event: ProvenanceEvent): void {
    const hasHash =
        typeof event.integrityHash === 'string' && event.integrityHash.length > 0;
    if (hasHash) {
        verifyEventIntegrity(event);
        return;
    }
    event.integrityHash = computeIntegrityHash(
        event as unknown as Record<string, unknown>,
    );
}

/**
 * Restore-path integrity reconciliation for an imported {@link Receipt}:
 *  - `integrityHash` present -> verify it (throws {@link LedgerIntegrityError} on mismatch).
 *  - `integrityHash` absent (legacy pre-Wave-S2-A1 backup) -> compute and stamp it.
 */
export function reconcileImportedReceiptIntegrity(receipt: Receipt): void {
    const hasHash =
        typeof receipt.integrityHash === 'string' && receipt.integrityHash.length > 0;
    if (hasHash) {
        verifyReceiptIntegrity(receipt);
        return;
    }
    receipt.integrityHash = computeIntegrityHash(
        receipt as unknown as Record<string, unknown>,
    );
}
