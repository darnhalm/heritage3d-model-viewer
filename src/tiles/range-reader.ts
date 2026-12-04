/**
 * Read a seekable resource without ever asking the proxy for more than 1 MiB.
 * @param url - Seekable HTTP resource.
 * @param begin - First byte, inclusive.
 * @param end - Last byte, exclusive.
 * @param signal - Cancels outstanding reads.
 * @param fetcher - Optional fetch implementation with custom retries.
 * @returns The requested bytes in source order.
 */
export async function fetchRangeBytes(
    url: string,
    begin: number,
    end: number,
    signal?: AbortSignal,
    fetcher: typeof fetch = fetch
): Promise<Uint8Array<ArrayBuffer>> {
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end < begin || end - begin > 256 * 1024 * 1024) {
        throw new Error('Invalid resource byte range.');
    }
    const bytes = new Uint8Array(end - begin);
    const windowSize = 1024 * 1024;
    for (let base = begin; base < end; base += windowSize * 4) {
        signal?.throwIfAborted();
        // eslint-disable-next-line no-await-in-loop -- bounded batches preserve visible request capacity
        await Promise.all(Array.from({ length: Math.min(4, Math.ceil((end - base) / windowSize)) }, async (_, i) => {
            const start = base + i * windowSize, stop = Math.min(start + windowSize, end);
            const response = await fetcher(url, { headers: { Range: `bytes=${start}-${stop - 1}` }, signal, credentials: 'omit' });
            if (response.status !== 206) throw new Error(`Range resource HTTP ${response.status}`);
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
            if (!range || Number(range[1]) !== start || Number(range[2]) !== stop - 1 ||
                !Number.isSafeInteger(Number(range[3])) || Number(range[3]) < stop) throw new Error('Unexpected resource byte range.');
            const body = new Uint8Array(await response.arrayBuffer());
            if (body.length !== stop - start) throw new Error('Incomplete resource byte range.');
            bytes.set(body, start - begin);
        }));
    }
    return bytes;
}
