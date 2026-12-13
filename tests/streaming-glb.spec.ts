import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import { boundedStream, readBounded } from '../src/loaders/bounded-response';
import { readModel } from '../src/loaders/glb-source';

const first = 96 * 1024;
const last = 1024 * 1024;
const etag = '"revision-1"';
const url = 'https://models.example/model.glb';
const signal = new AbortController().signal;

// The container reader only needs the layout. Image payloads deliberately use
// a simple byte pattern so we can verify exact offsets without a GPU decoder.
const fixture = (shared = false) => {
    const json = Buffer.from(JSON.stringify({
        asset: { version: '2.0' },
        buffers: [{ byteLength: first + last }],
        bufferViews: [{ buffer: 0, byteLength: first }, { buffer: 0, byteOffset: first, byteLength: last }],
        accessors: shared ? [{ bufferView: 1 }] : [],
        images: [0, 1].map(bufferView => ({ bufferView, mimeType: 'image/ktx2' })),
        textures: [{ source: 0 }, { source: 1 }],
        materials: [0, 1].map(index => ({ pbrMetallicRoughness: { baseColorTexture: { index } } })),
        extensions: { KHR_materials_variants: { variants: [{ name: 'IR' }] } },
        meshes: [{ primitives: [{
            material: 0,
            extensions: { KHR_materials_variants: { mappings: [{ material: 1, variants: [0] }] } }
        }] }]
    }));
    const bin = 28 + Math.ceil(json.length / 4) * 4;
    const bytes = Buffer.alloc(bin + first + last, 32);
    [0x46546c67, 2, bytes.length, bin - 28, 0x4e4f534a].forEach((value, i) => bytes.writeUInt32LE(value, i * 4));
    json.copy(bytes, 20);
    bytes.writeUInt32LE(first + last, bin - 8);
    bytes.writeUInt32LE(0x004e4942, bin - 4);
    bytes.fill(77, bin + first);
    return bytes;
};

const read = (bytes: Buffer, headers: Record<string, string> = {}) => {
    const response = new Response(bytes, {
        headers: { 'Content-Length': String(bytes.length), 'Accept-Ranges': 'bytes', ETag: etag, ...headers }
    });
    Object.defineProperty(response, 'url', { value: url });
    return readModel(response, signal, bytes.length);
};

test('a variant requests its exact range and rejects stale or malformed responses', async () => {
    const original = fixture();
    const start = original.length - last;
    const { contents, deferred } = await read(original);
    expect(contents.byteLength).toBe(start);
    expect(new DataView(contents).getUint32(8, true)).toBe(start);
    expect(original.readUInt32LE(8)).toBe(original.length);
    expect(deferred?.hasView({ byteOffset: 0 })).toBe(false);
    expect(deferred?.hasView({ byteOffset: first })).toBe(true);
    const range = `bytes ${start}-${original.length - 1}/${original.length}`;
    const originalFetch = globalThis.fetch;
    try {
        let revision = etag;
        let contentRange = range;
        globalThis.fetch = async (input, options) => {
            expect(input).toBe(url);
            expect(options?.signal).toBe(signal);
            expect(new Headers(options?.headers).get('range')).toBe(`bytes=${start}-${original.length - 1}`);
            return new Response(original.subarray(start), {
                status: 206, headers: { ETag: revision, 'Content-Range': contentRange }
            });
        };
        const image = await deferred!.read(1);
        expect(Buffer.from(image).equals(original.subarray(start))).toBe(true);
        revision = '"revision-2"';
        await expect(deferred!.read(1)).rejects.toThrow('GLB changed');
        revision = etag;
        contentRange = 'bytes 0-1/2';
        await expect(deferred!.read(1)).rejects.toThrow('range unavailable');
        globalThis.fetch = async () => new Response(original, { headers: { ETag: etag } });
        expect(Buffer.from(await deferred!.read(1)).equals(original.subarray(start))).toBe(true);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('a weak validator, unsupported range, encoding or shared view preserves the complete GLB', async () => {
    for (const [input, headers] of [
        [fixture(), { ETag: 'W/"revision-1"' }],
        [fixture(), { 'Accept-Ranges': 'none' }],
        [fixture(), { 'Content-Encoding': 'gzip' }],
        [fixture(true), {}]
    ] as const) {
        const { contents, deferred } = await read(input, headers);
        expect(deferred).toBeUndefined();
        expect(Buffer.from(contents).equals(input)).toBe(true);
    }
});

test('limits stop the stream with or without a declared size', async () => {
    for (const declared of [true, false]) {
        let cancelled = false;
        const response = new Response(new ReadableStream({
            pull(controller) { controller.enqueue(new Uint8Array(7)); },
            cancel() { cancelled = true; }
        }), { headers: declared ? { 'Content-Length': '14' } : {} });
        await expect(readBounded(response, 10)).rejects.toThrow('size limit');
        expect(cancelled).toBe(true);
    }
});

test('a delayed settings response cannot affect a replacement scene', async ({ page }) => {
    const model = readFileSync('static/test-assets/BoxTextured.glb');
    let finish: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const aSettings = '**/A.model-viewer-settings.json';
    const requested = page.waitForRequest(aSettings);
    await page.route(/\/[AB]\.glb$/, route => route.fulfill({ body: model, contentType: 'model/gltf-binary' }));
    await page.route('**/*.model-viewer-settings.json', async (route) => {
        const old = route.request().url().endsWith('/A.model-viewer-settings.json');
        if (old) await gate;
        await route.fulfill({ json: { modelViewerSettingsVersion: 1, camera: { fov: old ? 87 : 48 } } });
    });
    try {
        await page.goto('/?webgl&load=A.glb');
        await requested;
        await page.waitForFunction(() => (window as any).viewer?.observer.get('scene.loadTime'));
        const cancelled = page.waitForEvent('requestfailed', request => request.url().endsWith('/A.model-viewer-settings.json'));
        await page.evaluate(() => {
            (window as any).viewer.loadFiles([{ url: new URL('B.glb', location.href).href, filename: 'B.glb' }], true);
        });
        await page.waitForFunction(() => (window as any).viewer.observer.get('camera.fov') === 48);
        finish!();
        await cancelled;
        const state = await page.evaluate(() => {
            const { observer } = (window as any).viewer;
            return [observer.get('scene.filenames'), observer.get('camera.fov'), observer.get('ui.error')];
        });
        expect(state).toEqual([['B.glb'], 48, null]);
    } finally {
        finish!();
    }
});

test('the PLY stream passes data incrementally and stops on a size overrun', async () => {
    const response = new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(Uint8Array.of(1, 2));
            controller.enqueue(Uint8Array.of(3, 4));
            controller.close();
        }
    }));
    const stream = await boundedStream(response, 3);
    const reader = stream.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2));
    await expect(reader.read()).rejects.toThrow('size limit');
});

test('the viewer renders a Gaussian PLY through the streaming parser', async ({ page }) => {
    const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2',
        'rot_0', 'rot_1', 'rot_2', 'rot_3'];
    const header = ['ply', 'format binary_little_endian 1.0', 'element vertex 3',
        ...props.map(name => `property float ${name}`), 'end_header', ''].join('\n');
    const points = new Float32Array([-1, 0, 1].flatMap(x => [x, x * x, 0, 1, 0, 0, 3, -2, -2, -2, 1, 0, 0, 0]));
    const body = Buffer.concat([Buffer.from(header), Buffer.from(points.buffer)]);
    await page.route('**/points.ply', route => route.fulfill({ body, contentType: 'application/octet-stream' }));
    await page.goto('/?webgl&load=points.ply');
    await page.waitForFunction(() => {
        const observer = (window as any).viewer?.observer;
        return observer?.get('ui.error') || (observer?.get('scene.hasGsplat') && !observer.get('ui.spinner'));
    });
    const state = await page.evaluate(() => {
        const { observer } = (window as any).viewer;
        return [observer.get('scene.filenames'), observer.get('scene.hasGsplat'), observer.get('ui.error')];
    });
    expect(state).toEqual([['points.ply'], true, null]);
});

test('an explicitly supplied settings file is read once for background and scene', async ({ page }) => {
    const methods: string[] = [];
    await page.route('**/supplied.json', (route) => {
        methods.push(route.request().method());
        return route.fulfill({ json: {
            modelViewerSettingsVersion: 1,
            camera: { fov: 53 },
            skybox: { background: 'Solid Color', backgroundColor: '#202122' }
        } });
    });
    await page.goto('/?webgl');
    await page.waitForFunction(() => !!(window as any).viewer?.observer);
    await page.evaluate(() => {
        const url = (path: string) => new URL(path, location.href).href;
        (window as any).viewer.loadFiles([
            { url: url('static/test-assets/BoxTextured.glb'), filename: 'BoxTextured.glb' },
            { url: url('supplied.json'), filename: 'BoxTextured.model-viewer-settings(21).json' }
        ], true);
    });
    await page.waitForFunction(() => (window as any).viewer.observer.get('camera.fov') === 53);
    expect(methods).toEqual(['GET']);
});
