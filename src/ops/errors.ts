/**
 * Errors specific to the ops layer (backup / restore / rebuild / verify).
 *
 * All subclasses follow the §2b adapter-error contract:
 *  - `readonly code: string` — stable identifier MCP/CLI surfaces map to.
 *  - `readonly remediationHint: string` — operator-facing one-line next-step
 *    string. Surfaces are free to render this verbatim alongside `message`.
 *  - `readonly retryable: boolean` — does retrying the same operation
 *    without operator intervention have a chance of success?
 */

/**
 * Raised when a store adapter does not implement the import* hook required
 * for a backup-preserving restore (STORES-001/002/003).
 *
 * `restore()` used to silently fall back to `ingest()` / `create()` /
 * `append()` when an import hook was missing — that lost original IDs,
 * shredded provenance chains, and produced non-idempotent restores. The new
 * contract is: every adapter MUST implement the relevant import hook, or
 * restore fails loudly.
 */
export class ImportSnapshotNotSupportedError extends Error {
    public readonly code = 'IMPORT_SNAPSHOT_NOT_SUPPORTED';
    public readonly retryable = false;
    public readonly remediationHint: string;
    constructor(
        public readonly storeKind: 'canonical' | 'artifact' | 'ledger',
        public readonly missingMethod: string,
    ) {
        const hint =
            `Implement ${missingMethod} on the ${storeKind} adapter (see ` +
            `src/adapters/local/${storeKind}-store.ts for the reference implementation). ` +
            `restore() requires the import* hook to preserve original IDs.`;
        super(
            `${storeKind} store does not support ${missingMethod}. ` +
                `Cannot restore with original IDs preserved. The adapter must ` +
                `implement ${missingMethod} to be restore-safe (see STORES-001/002/003). ` +
                `Recovery: ${hint}`,
        );
        this.name = 'ImportSnapshotNotSupportedError';
        this.remediationHint = hint;
    }
}

/**
 * Raised when a backup payload handed to `restore()` is not a well-formed
 * backup envelope (Wave B2).
 *
 * `restore()` used to read `data.version` (and later `data.entities`,
 * `data.events`, …) off whatever `JSON.parse` returned. A file containing the
 * literal token `null` — or any non-object JSON (a bare number, string, array,
 * boolean) — parses WITHOUT throwing, so the value sailed past the JSON-parse
 * guard and `restore()` crashed with a generic
 * `TypeError: Cannot read properties of null (reading 'version')`. That is an
 * unstructured, un-actionable failure: no `code`, no remediation, and (via the
 * CLI) it even took an auto-snapshot before dying.
 *
 * The new contract: `restore()` validates the envelope shape up-front and
 * throws THIS typed error (code `INVALID_BACKUP`) when `data` is null /
 * non-object / missing the `version: 1` discriminant, so every surface
 * (CLI exit code, MCP envelope, SDK caller) gets a structured, actionable
 * rejection instead of a raw TypeError.
 */
export class InvalidBackupError extends Error {
    public readonly code = 'INVALID_BACKUP';
    public readonly retryable = false;
    public readonly remediationHint: string;
    constructor(public readonly reason: string) {
        const hint =
            'Supply a backup file produced by `db-cluster backup` (a JSON object ' +
            'with a `version: 1` field plus entities, artifacts, events and receipts arrays). ' +
            'A file containing `null`, a bare value, or an array is not a valid backup envelope.';
        super(`Invalid backup: ${reason}. Recovery: ${hint}`);
        this.name = 'InvalidBackupError';
        this.remediationHint = hint;
    }
}
