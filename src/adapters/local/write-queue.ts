/** Serialize the complete read, stage, persist and publish operation per store. */
export class WriteQueue {
    private tail: Promise<void> = Promise.resolve();
    private interrupted = false;

    run<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.tail.then(() => {
            if (this.interrupted) throw new Error('Incomplete disk operation. Reopen the store before writing.');
            return operation();
        });
        // The caller receives the rejection. A subsequent operation stages
        // from the last committed state unless disk recovery is required.
        this.tail = result.then(() => {}, () => {});
        return result;
    }

    requireRecovery(): void {
        this.interrupted = true;
    }
}
