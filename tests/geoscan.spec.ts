import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';

import { budget } from './budget';

const source = 'https://cloud.geoscan.ru/shared/projects/6ac432f9-21a7-4331-985b-0bf8af76df90';
const dataset = 'c081caf3-fe23-455e-8e38-e2df8ab97018';
const second = '74efa18d-a853-4099-a2a6-c5c76f6b58ed';
let archive: Uint8Array;

test.beforeAll(async () => {
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, dataDescriptor: false });
    await writer.add('tileset.json', new TextReader(JSON.stringify({
        asset: { version: '1.1' }, geometricError: 0,
        root: {
            boundingVolume: { box: [1000, 1000, 1000, 1024, 0, 0, 0, 1024, 0, 0, 0, 1024] },
            geometricError: 0,
            content: { uri: 'tile.glb', boundingVolume: { box: [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2] } }
        }
    })));
    await writer.add('tile.glb', new Uint8ArrayReader(await readFile(path.resolve('static/test-assets/BoxTextured.glb'))));
    await writer.add('padding.bin', new Uint8ArrayReader(new Uint8Array(512 * 1024)), { level: 0 });
    // A large legacy index forces a >1 MiB random-access read before the ZIP fallback.
    // The proxy must still receive only bounded requests, including during index parsing.
    await writer.add('@3dtilesIndex1@', new Uint8ArrayReader(new Uint8Array(24 * 60000)), { level: 0 });
    archive = await writer.close();
});

const mockGeoscan = async (page: Page, multiple = false, error?: string, transientFailures = 0, tourPoints: unknown[] = []) => {
    const ranges: string[] = [];
    const failedRanges: string[] = [];
    const requestedDatasets: string[] = [];
    let active = 0;
    let peak = 0;
    await page.route('**/api/geoscan?*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.searchParams.get('source')).toContain(source);
        if (url.searchParams.get('action') === 'resolve') {
            if (error) { await route.fulfill({ status: 403, json: { error } }); return; }
            await route.fulfill({ json: { name: 'Kizhi', source, datasets: [
                { id: dataset, name: 'Kizhi' }, ...(multiple ? [{ id: second, name: 'Church interior' }] : [])
            ] } });
            return;
        }
        if (url.searchParams.get('action') === 'tour') {
            await route.fulfill({ json: { points: tourPoints } });
            return;
        }
        requestedDatasets.push(url.searchParams.get('dataset'));
        const range = req.headers().range;
        expect(range).toBeTruthy();
        if (transientFailures-- > 0) {
            failedRanges.push(range);
            await route.fulfill({ status: 503, json: { error: 'archive_unavailable' } });
            return;
        }
        ranges.push(range);
        const suffix = /^bytes=-(\d+)$/.exec(range);
        const explicit = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = suffix ? Math.max(0, archive.length - Number(suffix[1])) : Number(explicit![1]);
        const end = suffix ? archive.length - 1 : Math.min(Number(explicit![2]), archive.length - 1);
        expect(end - start + 1).toBeLessThanOrEqual(1024 * 1024);
        const body = Buffer.from(archive.subarray(start, end + 1));
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 35));
        await route.fulfill({ status: 206, body, headers: {
            'content-type': 'application/octet-stream', 'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${archive.length}`, 'content-length': String(body.length), etag: 'fixture-1'
        } });
        active--;
    });
    return { ranges, failedRanges, requestedDatasets, peak: () => peak };
};

const waitForTile = async (page: Page) => {
    await page.waitForFunction(() => (window as any).viewer?.getTileStats()?.ready > 0, { timeout: 30000 });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
};

test('opens a public Geoscan project through bounded archive ranges and retains a stable share URL', async ({ page }) => {
    test.setTimeout(budget(120000));
    const { ranges, peak } = await mockGeoscan(page);
    const upstream: string[] = [];
    page.on('request', req => { if (req.url().startsWith('https://cloud.geoscan.ru/')) upstream.push(req.url()); });
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await waitForTile(page);
    const urls = await page.evaluate(() => (window as any).viewer.observer.get('scene.urls'));
    expect(new URL(urls[0]).searchParams.get('dataset')).toBe(dataset);
    expect(urls[0]).not.toContain('X-Amz');
    expect(ranges[0]).toBe('bytes=-65557');
    expect(upstream).toEqual([]);
    expect(peak()).toBeGreaterThan(1);
    expect(peak()).toBeLessThanOrEqual(4);
    const bounds = await page.evaluate(() => {
        const manager = (window as any).viewer.tileManager;
        return { frame: manager.bounds.halfExtents.toArray(), traversal: manager.rootTile.obb.halfAxes[0].length() };
    });
    bounds.frame.forEach((value: number) => expect(value).toBeCloseTo(2, 4));
    expect(bounds.traversal).toBeGreaterThan(1000);
});

test('URL input offers a dataset choice and opens the selected model', async ({ page }) => {
    test.setTimeout(budget(120000));
    const { requestedDatasets } = await mockGeoscan(page, true);
    await page.goto('/?webgl&lang=ru');
    const input = page.locator('#glb-url-input input');
    await input.fill(source);
    await input.press('End');
    await page.locator('#glb-url-button').click();
    const picker = page.locator('.geoscan-model-picker');
    await expect(picker).toBeVisible();
    await picker.locator('select').selectOption(second);
    await picker.getByRole('button', { name: 'Открыть модель', exact: true }).click();
    await waitForTile(page);
    expect(requestedDatasets.every(value => value === second)).toBe(true);
    expect(await page.evaluate(() => (window as any).viewer.observer.get('scene.filenames'))).toEqual(['Church interior.3tz']);
});

test('temporary archive failures retry the same range and recover without reloading the scene', async ({ page }) => {
    const { failedRanges, ranges } = await mockGeoscan(page, false, undefined, 2);
    await page.goto(`/?webgl&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    expect(failedRanges).toEqual(['bytes=-65557', 'bytes=-65557']);
    expect(ranges[0]).toBe('bytes=-65557');
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
    expect(await page.evaluate(() => (window as any).viewer.getTileStats().failed)).toBe(0);
});

test('switching models cancels an archive retry backoff', async ({ page }) => {
    const { failedRanges } = await mockGeoscan(page, false, undefined, 10);
    await page.goto(`/?webgl&load=${encodeURIComponent(source)}`);
    await expect.poll(() => failedRanges.length).toBe(1);
    await page.evaluate(() => (window as any).viewer.loadFiles([{
        url: new URL('/static/test-assets/BoxTextured.glb', location.href).href,
        filename: 'BoxTextured.glb'
    }], true));
    await page.waitForFunction(() => (window as any).viewer.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    await page.waitForTimeout(1100);
    expect(failedRanges).toHaveLength(1);
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
});

test('Geoscan uses baked colours by default and can restore the authored lighting', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await mockGeoscan(page);
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    await expect(page.locator('.tileset-lighting-control')).toHaveCount(0);
    const lighting = page.getByRole('combobox', { name: 'Освещение модели', exact: true });
    await expect(lighting).toHaveValue('unlit');
    await lighting.selectOption('lit');
    await expect.poll(() => page.evaluate(() => (window as any).viewer.tileManager.getVisibleMeshInstances()[0].material.useLighting)).toBe(true);
    await lighting.selectOption('unlit');
    await expect.poll(() => page.evaluate(() => (window as any).viewer.tileManager.getVisibleMeshInstances()[0].material.useLighting)).toBe(false);
    await expect(page.locator('.materials-layer-item-final-render')).toHaveClass(/is-unlit/);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const material = v.tileManager.getVisibleMeshInstances()[0].material;
        const automatic = { lit: material.useLighting, texture: !!material.emissiveMap, diffuse: !!material.diffuseMap };
        v.observer.set('camera.tilesetLighting', 'source');
        const sourceLit = material.useLighting;
        const texture = material.diffuseMap;
        material.diffuse.set(0.3, 0.6, 0.9);
        material.diffuseMapUv = 1;
        material.diffuseMapTiling.set(2, 3);
        material.diffuseMapOffset.set(0.1, 0.2);
        material.diffuseMapRotation = 20;
        material.opacity = 0.7;
        material.emissive.set(0.1, 0.2, 0.3);
        material.emissiveIntensity = 0.4;
        v.observer.set('camera.tilesetLighting', 'unlit');
        const baked = {
            lit: material.useLighting, sameTexture: material.emissiveMap === texture,
            colour: [material.emissive.r, material.emissive.g, material.emissive.b],
            uv: material.emissiveMapUv, tiling: material.emissiveMapTiling.toArray(),
            offset: material.emissiveMapOffset.toArray(), rotation: material.emissiveMapRotation, opacity: material.opacity
        };
        v.observer.set('camera.tilesetLighting', 'source');
        const restored = {
            lit: material.useLighting, sameTexture: material.diffuseMap === texture,
            colour: [material.diffuse.r, material.diffuse.g, material.diffuse.b],
            emission: [material.emissive.r, material.emissive.g, material.emissive.b],
            intensity: material.emissiveIntensity, opacity: material.opacity
        };
        // The box fixture has only TEXCOORD_0; inspect UV_1 synchronously without rendering it.
        material.diffuseMapUv = 0;
        v.observer.set('camera.tilesetLighting', 'auto');
        return { automatic, sourceLit, baked, restored, autoLit: material.useLighting, flag: v.observer.get('scene.tilesetLit') };
    });
    expect(result.automatic).toEqual({ lit: false, texture: true, diffuse: false });
    expect(result.sourceLit).toBe(true);
    expect(result.baked).toEqual({ lit: false, sameTexture: true, colour: [0.3, 0.6, 0.9], uv: 1, tiling: [2, 3], offset: [0.1, 0.2], rotation: 20, opacity: 0.7 });
    expect(result.restored).toEqual({ lit: true, sameTexture: true, colour: [0.3, 0.6, 0.9], emission: [0.1, 0.2, 0.3], intensity: 0.4, opacity: 0.7 });
    expect(result.autoLit).toBe(false);
    expect(result.flag).toBe(false);
});

test('embed generator captures camera, FOV and background and replays them after Geoscan load', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await mockGeoscan(page);
    await page.goto(`/?webgl&lang=en&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    const expected = await page.evaluate(() => {
        const v = (window as any).viewer;
        const V = v.camera.getPosition().constructor;
        v.cameraControls.reset(new V(1, 2, 3), new V(5, 6, 9));
        v.observer.set('camera.fov', 43);
        v.observer.set('skybox.background', 'Solid Color');
        v.observer.set('skybox.backgroundColor', { r: 0.2, g: 0.4, b: 0.6 });
        return v.getEmbedSceneView();
    });
    await page.locator('#view-button').click();
    await page.getByRole('button', { name: 'Advanced' }).click();
    await expect(page.getByText('Save current view', { exact: true })).toBeVisible();
    await expect(page.getByText('Save field of view (FOV)', { exact: true })).toBeVisible();
    await expect(page.getByText('Save background color', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show embed code' }).click();
    const code = await page.locator('#embed-code-wrapper textarea').inputValue();
    const src = /src="([^"]+)"/.exec(code)![1];
    const url = new URL(src);
    const expectedView = { ...expected, camera: {
        position: expected.camera.position.map((n: number) => expect.closeTo(n, 7)),
        focus: expected.camera.focus.map((n: number) => expect.closeTo(n, 7))
    } };
    expect(JSON.parse(url.searchParams.get('sceneView')!)).toEqual(expectedView);
    expect(new URL(url.searchParams.get('load')!).searchParams.get('dataset')).toBe(dataset);
    const toggles = page.locator('.share-advanced .panel-option').filter({ hasText: /^Save / });
    const fields = ['camera', 'fov', 'background'];
    await expect(toggles).toHaveCount(3);
    for (const [i, toggle] of (await toggles.all()).entries()) {
        await toggle.locator('.panel-value-boolean').click();
        const currentSrc = /src="([^"]+)"/.exec(await page.locator('#embed-code-wrapper textarea').inputValue())![1];
        const current = JSON.parse(new URL(currentSrc).searchParams.get('sceneView') ?? '{}');
        for (const [j, field] of fields.entries()) {
            if (j <= i) expect(current[field]).toBeUndefined();
            else expect(current[field]).toBeDefined();
        }
    }
    expect(await page.locator('#embed-code-wrapper textarea').inputValue()).not.toContain('sceneView=');
    url.searchParams.set('webgl', '');
    url.searchParams.set('eager', '1');
    await page.evaluate(() => localStorage.clear());
    await page.context().clearCookies();
    await page.goto(url.href);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        return { view: v.getEmbedSceneView(), unlit: v.observer.get('scene.tilesetLit'), background: v.observer.get('skybox.background') };
    });
    expect(result.view).toEqual(expectedView);
    expect(result.background).toBe('Solid Color');
    expect(result.unlit).toBe(false);
});

test('closed access produces a localized error and stops the loading indicator', async ({ page }) => {
    test.setTimeout(budget(90000));
    await mockGeoscan(page, false, 'access_denied');
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => !!(window as any).viewer?.observer.get('ui.error'));
    const state = await page.evaluate(() => ({
        error: (window as any).viewer.observer.get('ui.error'), spinner: (window as any).viewer.observer.get('ui.spinner')
    }));
    expect(state.error).toContain('доступ к проекту закрыт');
    expect(state.spinner).toBe(false);
});

test('switching scenes dismisses a pending dataset choice without loading the old archive', async ({ page }) => {
    test.setTimeout(budget(90000));
    const { requestedDatasets } = await mockGeoscan(page, true);
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await expect(page.locator('.geoscan-model-picker')).toBeVisible();
    await page.evaluate(() => (window as any).viewer.loadFiles([{ url: new URL('static/test-assets/BoxTextured.glb', location.href).href, filename: 'BoxTextured.glb' }], true));
    await expect(page.locator('.geoscan-model-picker')).toHaveCount(0);
    await page.waitForFunction(() => (window as any).viewer.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    expect(requestedDatasets).toEqual([]);
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
});

test('opens a public project inside our player iframe on another origin', async ({ page }) => {
    test.setTimeout(budget(90000));
    await mockGeoscan(page, false, undefined, 0, [{ id: 'iframe:one', coordinates: [0, 0, 0], color: '#e0a642', title: 'Embedded tour' }]);
    const url = new URL(String(test.info().project.use.baseURL ?? 'http://127.0.0.1:4173/'));
    url.searchParams.set('load', source);
    url.searchParams.set('embed', '1');
    url.searchParams.set('autoplay', '1');
    url.searchParams.set('webgl', '');
    url.searchParams.set('poi', '1');
    url.searchParams.set('tour', '1');
    // Use a real loopback parent on another port. A route.fulfill-only parent has no
    // remote address and Chrome treats its iframe as public → local network access.
    const parent = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<iframe name="geoscan-embed" src="${url.href.replaceAll('&', '&amp;')}" width="1000" height="700"></iframe>`);
    });
    await new Promise<void>(resolve => parent.listen(0, '127.0.0.1', resolve));
    try {
        await page.goto(`http://127.0.0.1:${(parent.address() as AddressInfo).port}/`);
        const frame = page.frame({ name: 'geoscan-embed' })!;
        await frame.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0, null, { timeout: 30000 });
        const state = await frame.evaluate(() => ({
            enabled: (window as any).viewer.observer.get('ui.embed.enabled'),
            urls: (window as any).viewer.observer.get('scene.urls'),
            error: (window as any).viewer.observer.get('ui.error')
        }));
        await frame.waitForFunction(() => JSON.parse((window as any).viewer.observer.get('poi.list')).length === 1);
        expect(state.enabled).toBe(true);
        expect(state.error).toBeFalsy();
        expect(state.urls[0]).toContain(source);
        expect(state.urls[0]).not.toContain('X-Amz');
    } finally {
        parent.closeAllConnections();
        await new Promise<void>(resolve => parent.close(() => resolve()));
    }
});

test('Geoscan tours populate coloured POIs and animate the saved camera including roll', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await mockGeoscan(page, false, undefined, 0, [{
        id: 'layer:first', title: 'Interior', description: '<img src=x onerror=alert(1)>', color: '#e0a642', visible: true,
        coordinates: [0, 0, 0], holdTime: 5,
        camera: { position: [6378147, 5, 0], direction: [-1, 0, 0], up: [0, Math.sqrt(0.5), Math.sqrt(0.5)] }
    }]);
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => JSON.parse((window as any).viewer?.observer.get('poi.list') ?? '[]').length === 1);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const [p] = JSON.parse(v.observer.get('poi.list'));
        v.focusPoi(p.id);
        v.updateCameraFlyTransition(6);
        const V = v.camera.getPosition().constructor;
        const expectedUp = v.tileManager.getSourceToWorldTransform().transformVector(new V(0, Math.sqrt(0.5), Math.sqrt(0.5))).normalize();
        const direction = new V(p.camera.focus).sub(new V(p.camera.position)).normalize();
        return { p, upError: v.camera.up.distance(expectedUp), directionError: v.camera.forward.distance(direction),
            position: v.cameraControls.getPosition().toArray(), roll: v.cameraControls.getRoll(), settings: v.settingsService.getSettingsData().poi.list };
    });
    expect(result.upError).toBeLessThan(1e-5);
    expect(result.directionError).toBeLessThan(1e-5);
    expect(result.p.title).toBe('Interior');
    expect(result.p.color).toBe('#e0a642');
    expect(result.p.description).toBe('<img src=x onerror=alert(1)>');
    expect(result.p.holdTime).toBe(5);
    expect(result.position).toEqual(result.p.camera.position.map((n: number) => expect.closeTo(n, 5)));
    expect(result.roll).toBeCloseTo(result.p.camera.roll, 6);
    expect(result.settings[0].camera.roll).toBeCloseTo(result.p.camera.roll, 6);
    await page.waitForFunction(() => !!document.querySelector('.poi-marker'));
    await expect(page.locator('.poi-marker')).toHaveCSS('background-color', 'rgb(224, 166, 66)');
    await expect(page.locator('.poi-overlay img')).toHaveCount(0);
});

test('a missing optional Geoscan tour leaves the model usable', async ({ page }) => {
    await mockGeoscan(page);
    await page.route('**/api/geoscan?*action=tour*', route => route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } }));
    await page.goto(`/?webgl&lang=ru&load=${encodeURIComponent(source)}`);
    await waitForTile(page);
    await expect.poll(() => page.evaluate(() => (window as any).viewer.observer.get('ui.warnings'))).toContain('Не удалось загрузить тур Geoscan.');
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
});

test('a delayed Geoscan tour cannot add old points after switching scenes', async ({ page }) => {
    await mockGeoscan(page);
    let release: () => void;
    let requested = false;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/geoscan?*action=tour*', async route => {
        requested = true;
        await responseReady;
        await route.fulfill({ json: { points: [{ id: 'old:point', coordinates: [0, 0, 0] }] } }).catch(() => {});
    });
    await page.goto(`/?webgl&load=${encodeURIComponent(source)}`);
    await expect.poll(() => requested).toBe(true);
    await page.evaluate(() => (window as any).viewer.loadFiles([{
        url: new URL('/static/test-assets/BoxTextured.glb', location.href).href, filename: 'BoxTextured.glb'
    }], true));
    release!();
    await page.waitForFunction(() => (window as any).viewer.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    expect(await page.evaluate(() => JSON.parse((window as any).viewer.observer.get('poi.list')))).toEqual([]);
    expect(await page.evaluate(() => (window as any).viewer.observer.get('ui.error'))).toBeFalsy();
});

test('Geoscan Lit exposes a working neutral Light Material and restores its textures', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await mockGeoscan(page);
    await page.goto(`/?webgl&lang=en&load=${encodeURIComponent(source)}`);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    await page.locator('.final-render-lighting').selectOption('lit');
    await page.evaluate(() => { const v = (window as any).viewer; v._clayOriginal = v.tileManager.getVisibleMeshInstances()[0].material; });
    await page.getByRole('button', { name: 'Light Material', exact: true }).click();
    const neutral = await page.evaluate(() => {
        const v = (window as any).viewer, m = v.tileManager.getVisibleMeshInstances()[0].material;
        return { changed: m !== v._clayOriginal, lit: m.useLighting, texture: m.diffuseMap, color: [m.diffuse.r, m.diffuse.g, m.diffuse.b] };
    });
    expect(neutral).toEqual({ changed: true, lit: true, texture: null, color: [0.82, 0.82, 0.82] });
    await page.getByRole('button', { name: 'Final Render', exact: true }).click();
    expect(await page.evaluate(() => { const v = (window as any).viewer;
        return v.tileManager.getVisibleMeshInstances()[0].material === v._clayOriginal && !!v._clayOriginal.diffuseMap; })).toBe(true);
    await page.locator('.final-render-lighting').selectOption('unlit');
    await expect(page.getByRole('button', { name: 'Light Material', exact: true })).toHaveCount(0);
});
