import { expect, test } from '@playwright/test';
import { serializeSpz } from 'spz-js';

import { parseSurfaceManifest } from '../src/hdr/surface';
import { levelOffset, mortonIndex } from '../src/tiles/subtree';
import { ThreeTzIndexReader } from '../src/tiles/three-tz-index';
import { unwrapB3dm } from '../src/tiles/tile-content';
import { isBlockedPropertyKey, isSafeManifestUri, parseAllowedModelUrl, safeDecodeURIComponent } from '../src/url-policy';

test('URL policy rejects dangerous schemes and malformed percent encoding safely', () => {
    expect(safeDecodeURIComponent('%ZZ')).toBe('%ZZ');
    expect(safeDecodeURIComponent('static%2FBox.glb')).toBe('static/Box.glb');

    expect(parseAllowedModelUrl('javascript:alert(1)', 'https://viewer.example/')?.href ?? null).toBeNull();
    expect(parseAllowedModelUrl('data:text/plain,abc', 'https://viewer.example/')?.href ?? null).toBeNull();
    expect(parseAllowedModelUrl('file:///etc/passwd', 'https://viewer.example/')?.href ?? null).toBeNull();
    expect(parseAllowedModelUrl('blob:https://viewer.example/123', 'https://viewer.example/', false)?.href ?? null).toBeNull();
    expect(parseAllowedModelUrl('blob:https://viewer.example/123', 'https://viewer.example/', true)?.protocol).toBe('blob:');
    expect(parseAllowedModelUrl('static/test-assets/Box.glb', 'https://viewer.example/')?.href).toBe('https://viewer.example/static/test-assets/Box.glb');

    expect(isSafeManifestUri('javascript:alert(1)')).toBe(false);
    expect(isSafeManifestUri('data:image/png;base64,AA==')).toBe(false);
    expect(isSafeManifestUri('//evil.example/a.ktx2')).toBe(false);
    expect(isSafeManifestUri('textures/a.ktx2')).toBe(true);
    expect(isBlockedPropertyKey('__proto__')).toBe(true);
    expect(isBlockedPropertyKey('constructor')).toBe(true);
    expect(isBlockedPropertyKey('prototype')).toBe(true);
    expect(isBlockedPropertyKey('fov')).toBe(false);
});

test('unwrapB3dm rejects truncated, out-of-bounds, and empty-GLB payloads', () => {
    expect(() => unwrapB3dm(new ArrayBuffer(0))).toThrow();
    expect(() => unwrapB3dm(new ArrayBuffer(12))).toThrow();

    const oob = new ArrayBuffer(32);
    const view = new DataView(oob);
    view.setUint8(0, 'b'.charCodeAt(0));
    view.setUint8(1, '3'.charCodeAt(0));
    view.setUint8(2, 'd'.charCodeAt(0));
    view.setUint8(3, 'm'.charCodeAt(0));
    view.setUint32(8, 32, true);
    view.setUint32(12, 1024, true);
    expect(() => unwrapB3dm(oob)).toThrow();
});

test('subtree Morton index and levelOffset stay exact and reject overflow', () => {
    expect(mortonIndex('OCTREE', 1, 2, 3, 10)).toBeGreaterThanOrEqual(0);
    expect(mortonIndex('OCTREE', 1024, 1024, 1024, 11)).toBeGreaterThan(0);
    expect(() => mortonIndex('OCTREE', 1, 1, 1, 18)).toThrow();
    expect(() => levelOffset('OCTREE', 50)).toThrow();
});

test('surface manifest rejects non-HTTP(S) javascript URIs', () => {
    expect(() => parseSurfaceManifest({
        version: 1,
        format: 'uastc-hdr-ktx2',
        colorSpace: 'linear-srgb',
        range: 'hdr',
        textures: [{ material: 0, uri: 'javascript:alert(1)', width: 4, height: 4 }]
    })).toThrow();
});

test('3TZ index reader rejects mismatched deflate payloads without unbounded expansion', async () => {
    const { deflateRawSync } = await import('node:zlib');
    const bomb = deflateRawSync(Buffer.alloc(1024 * 1024, 0));
    const entryName = Buffer.from('tileset.json', 'utf8');
    const localHeader = Buffer.alloc(30 + entryName.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(bomb.length, 18);
    localHeader.writeUInt32LE(16, 22);
    localHeader.writeUInt16LE(entryName.length, 26);
    entryName.copy(localHeader, 30);

    const archive = Buffer.concat([localHeader, bomb]);
    const reader = new ThreeTzIndexReader({
        size: archive.length,
        readUint8Array: async (offset: number, length: number) => new Uint8Array(archive.subarray(offset, offset + length))
    });
    const fakeEntry = {
        compressionMethod: 8,
        compressedSize: bomb.length,
        uncompressedSize: 16,
        crc: 0,
        dataOffset: localHeader.length,
        prefetchedData: new Uint8Array(0)
    };
    await expect((reader as unknown as { readEntryData: (entry: unknown) => Promise<Uint8Array> }).readEntryData(fakeEntry)).rejects.toThrow();
});

test('self-hosted Material Symbols loads locally without external Google Fonts requests', async ({ page }) => {
    const googleRequests: string[] = [];
    const localFontResponses: Array<{ url: string; status: number }> = [];

    page.on('request', (request) => {
        const url = request.url();
        if (url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')) {
            googleRequests.push(url);
        }
    });
    page.on('response', (response) => {
        const url = response.url();
        if (url.includes('/static/fonts/material-symbols-outlined.')) {
            localFontResponses.push({ url, status: response.status() });
        }
    });

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
        await document.fonts.load('24px "Material Symbols Outlined"', 'photo_camera');
        await document.fonts.ready;
    });

    expect(googleRequests).toEqual([]);
    expect(localFontResponses.some(r => r.url.includes('material-symbols-outlined.css') && r.status === 200)).toBe(true);
    // The WOFF2 can be embedded as a data URI. A separate transfer is optional.
    expect(localFontResponses.every(r => r.status === 200)).toBe(true);

    const fontLoaded = await page.evaluate(() => {
        return Array.from(document.fonts).some(font => font.family.includes('Material Symbols Outlined') && font.status === 'loaded');
    });
    expect(fontLoaded).toBe(true);
});

test('SPZ worker decodes SPZ off the main thread and rejects invalid input cleanly', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    const spzBytes = await serializeSpz({
        numPoints: 4,
        shDegree: 0,
        antialiased: false,
        positions: new Float32Array([
            0, 0, 0,
            1, 0, 0,
            0, 1, 0,
            0, 0, 1
        ]),
        scales: new Float32Array(4 * 3).fill(-2),
        rotations: new Float32Array([
            0, 0, 0, 1,
            0, 0, 0, 1,
            0, 0, 0, 1,
            0, 0, 0, 1
        ]),
        alphas: new Float32Array(4).fill(0),
        colors: new Float32Array(4 * 3).fill(0.5),
        sh: new Float32Array(0)
    });

    await page.goto('/');

    const result = await page.evaluate(async (rawInput) => {
        const worker = new Worker(new URL('spz-worker.js', document.baseURI), { type: 'module' });
        const runDecode = (id: number, payload: number[]) => new Promise<{ ok: boolean; header?: string; byteLength?: number; error?: string }>((resolve, reject) => {
            const onMessage = (event: MessageEvent<{ id: number; ply?: ArrayBuffer; error?: string }>) => {
                if (event.data.id !== id) return;
                cleanup();
                if (event.data.ply) {
                    const text = new TextDecoder().decode(new Uint8Array(event.data.ply).slice(0, 128));
                    resolve({ ok: true, header: text, byteLength: event.data.ply.byteLength });
                } else {
                    resolve({ ok: false, error: event.data.error ?? 'unknown' });
                }
            };
            const onError = (err: ErrorEvent) => {
                cleanup();
                reject(new Error(err.message || 'worker error'));
            };
            const cleanup = () => {
                worker.removeEventListener('message', onMessage);
                worker.removeEventListener('error', onError);
            };
            worker.addEventListener('message', onMessage);
            worker.addEventListener('error', onError);
            const buf = new Uint8Array(payload).buffer;
            worker.postMessage({ id, bytes: buf }, [buf]);
        });

        try {
            const valid = await runDecode(1, rawInput);
            const invalid = await runDecode(2, [0, 1, 2, 3, 4]);
            return { valid, invalid };
        } finally {
            worker.terminate();
        }
    }, Array.from(spzBytes));

    expect(pageErrors).toEqual([]);
    expect(result.valid.ok).toBe(true);
    expect(result.valid.byteLength).toBeGreaterThan(32);
    expect(result.valid.header).toContain('ply\nformat binary_little_endian 1.0');
    expect(result.valid.header).toContain('element chunk');
    expect(result.invalid.ok).toBe(false);
    expect(typeof result.invalid.error).toBe('string');
});
