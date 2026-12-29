/**
 * Bounded-concurrency async map helper.
 * Preserves input element order, caps in-flight work to `concurrency`,
 * and throws the error from the lowest failing input index deterministically.
 */
export async function mapConcurrent<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) return [];
    const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    let firstErrorIndex = Number.POSITIVE_INFINITY;
    let firstError: unknown;

    async function worker(): Promise<void> {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length || index >= firstErrorIndex) return;
            try {
                results[index] = await fn(items[index], index);
            } catch (err) {
                if (index < firstErrorIndex) {
                    firstErrorIndex = index;
                    firstError = err;
                }
            }
        }
    }

    const workers: Promise<void>[] = [];
    for (let i = 0; i < limit; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    if (firstErrorIndex < Number.POSITIVE_INFINITY) {
        throw firstError;
    }
    return results;
}
