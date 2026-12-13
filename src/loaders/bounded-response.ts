/* eslint-disable no-await-in-loop -- Read streams sequentially, with backpressure. */
type ReadOptions = {
    progress?: (received: number, total: number) => void;
    // Called once when the prefix is buffered. An eligible GLB can end before the HTTP body.
    prefixBytes?: number;
    prefixEnd?: (prefix: Uint8Array) => number | undefined;
};

export class ResourceSizeError extends Error {
    constructor(readonly bytes: number, limit: number) {
        super(`Resource exceeds size limit (${limit} bytes).`);
    }
}

const checkSize = async (response: Response, limit: number) => {
    const declared = Number(response.headers.get('content-length') || 0);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > limit) {
        await response.body?.cancel().catch(() => {});
        throw new ResourceSizeError(declared, limit);
    }
    return declared;
};

// PlyParser consumes a Response incrementally. Keep that path streaming and let a
// size error propagate upstream, cancelling fetch without buffering the whole file.
export const boundedStream = async (response: Response, limit: number): Promise<Response> => {
    await checkSize(response, limit);
    if (!response.body) throw new Error('Empty response body.');
    let received = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > limit) throw new ResourceSizeError(received, limit);
            controller.enqueue(chunk);
        }
    }));
    return new Response(body, { headers: response.headers });
};

// Stop the transport before passing oversized data to a decoder, even without Content-Length.
export const readBounded = async (response: Response, limit: number, options: ReadOptions = {}): Promise<ArrayBuffer> => {
    const declared = await checkSize(response, limit);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty response body.');
    const expected = response.headers.has('content-encoding') ? 0 : declared;
    const prefixSize = Math.min(expected, options.prefixBytes ?? 0);
    let prefix: Uint8Array | null = prefixSize ? new Uint8Array(prefixSize) : null;
    let end: number | undefined;
    // Avoid a large allocation solely on the basis of an untrusted Content-Length.
    let data = prefix ?? new Uint8Array(Math.min(expected, 1024 * 1024));
    let received = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (prefix && received + value.length >= prefixSize) {
                prefix.set(value.subarray(0, prefixSize - received), received);
                end = options.prefixEnd?.(prefix);
                prefix = null;
            }
            const take = end === undefined ? value.length : Math.min(value.length, end - received);
            const next = received + take;
            if (next > limit) throw new ResourceSizeError(next, limit);
            if (next > data.length) {
                // Cross-origin responses can hide Content-Encoding, so the decoded
                // length may exceed the advertised wire length. Keep growing geometrically.
                const target = end ?? (expected >= next ? expected : limit);
                const grown = new Uint8Array(Math.max(next, Math.min(target, Math.max(65536, data.length * 2))));
                grown.set(data);
                data = grown;
            }
            data.set(value.subarray(0, take), received);
            received = next;
            options.progress?.(received, end ?? expected);
            if (end !== undefined && received === end) break;
        }
        if (end !== undefined && received !== end) throw new Error('Incomplete GLB prefix.');
        return received === data.length ? data.buffer as ArrayBuffer : data.slice(0, received).buffer;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
};

export const readJsonBounded = async (response: Response, limit: number) => {
    const bytes = await readBounded(response, limit);
    return JSON.parse(new TextDecoder().decode(bytes));
};
