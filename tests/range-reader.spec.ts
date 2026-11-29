import { expect, test } from '@playwright/test';

import { fetchRangeBytes } from '../src/tiles/range-reader';

test('range reads preserve byte order across bounded parallel requests', async () => {
    const original = globalThis.fetch;
    const source = Uint8Array.from({ length: 5 * 1024 * 1024 + 37 }, (_, i) => i % 251);
    let active = 0, peak = 0;
    const requests: [number, number][] = [];
    globalThis.fetch = async (_url, init) => {
        const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range')!)!;
        const start = Number(startText), end = Number(endText);
        requests.push([start, end]);
        active++; peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, start === 0 ? 15 : 1));
        active--;
        return new Response(source.slice(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${source.length}` } });
    };
    try {
        const result = await fetchRangeBytes('https://example.test/cloud', 0, source.length);
        expect(Buffer.from(result).equals(Buffer.from(source))).toBe(true);
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(4);
        expect(requests.every(([start, end]) => end - start < 1024 * 1024)).toBe(true);
    } finally { globalThis.fetch = original; }
});

test('range reads reject whole-file responses, incorrect offsets, truncation and unsafe sizes', async () => {
    const original = globalThis.fetch;
    try {
        for (const [status, range, size] of [[200, 'bytes 10-19/100', 10], [206, 'bytes 0-9/100', 10],
            [206, 'bytes 10-19/100', 9], [206, 'bytes 10-19/18', 10]] as const) {
            globalThis.fetch = async () => new Response(new Uint8Array(size), { status, headers: { 'content-range': range } });
            await expect(fetchRangeBytes('https://example.test/cloud', 10, 20)).rejects.toThrow();
        }
        let called = false;
        globalThis.fetch = async () => { called = true; return new Response(); };
        await expect(fetchRangeBytes('https://example.test/cloud', 0, 256 * 1024 * 1024 + 1)).rejects.toThrow();
        await expect(fetchRangeBytes('https://example.test/cloud', -1, 20)).rejects.toThrow();
        expect(called).toBe(false);
    } finally { globalThis.fetch = original; }
});

test('an aborted selection cannot start another range batch', async () => {
    const original = globalThis.fetch;
    const controller = new AbortController();
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('Must not fetch'); };
    try {
        controller.abort();
        await expect(fetchRangeBytes('https://example.test/cloud', 0, 20, controller.signal)).rejects.toThrow();
        expect(calls).toBe(0);
    } finally { globalThis.fetch = original; }
});
