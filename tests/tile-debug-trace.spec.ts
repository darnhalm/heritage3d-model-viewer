import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { lodColorRgb } from '../src/lod-palette';
import { resolutionColorRgb } from '../src/resolution-palette';
import { debugResourceName, TileDebugTrace } from '../src/tiles/tile-debug-trace';

test('resolution heat is warm for finer detail and cold for coarse detail while LOD colors stay categorical', () => {
    const fine = resolutionColorRgb(0.25), coarse = resolutionColorRgb(4);
    expect(fine[0]).toBeGreaterThan(fine[2]);
    expect(coarse[2]).toBeGreaterThan(coarse[0]);
    expect(resolutionColorRgb(1)).toEqual([0.93, 0.93, 0.93]);
    expect(lodColorRgb(0)).toEqual([1, 0, 0]);
    expect(lodColorRgb(1)).toEqual([0, 1, 0]);
    expect(lodColorRgb(8)).toEqual(lodColorRgb(0));
});

test('diagnostic collection is bounded, strips temporary credentials and stops mutating after Stop', () => {
    expect(debugResourceName('https://user:secret@models.test/model.glb?X-Amz-Signature=secret#token')).toBe('https://models.test/model.glb');
    expect(debugResourceName('data:model/gltf-binary;base64,secret')).toBe('data:[local]');
    const trace = new TileDebugTrace(performance.now(), 2);
    const tile = (id: number, parent: any = null): any => ({ id, parent, depth: id, refine: 'ADD', geometricError: 1,
        contentUris: ['https://models.test/a.glb?token=secret'], transform: { data: [1, 0, 0, 0] }, obb: null });
    trace.register(tile(3, tile(2, tile(1))));
    for (let i = 0; i < 30; i++) { trace.event('content-start'); trace.frame(); }
    trace.stop();
    const stopped = JSON.stringify(trace.snapshot());
    trace.event('content-ready'); trace.frame(); trace.register(tile(4));
    expect(JSON.stringify(trace.snapshot())).toBe(stopped);
    expect(trace.snapshot().tiles).toHaveLength(2);
    expect(trace.snapshot().events).toHaveLength(10);
    expect(trace.snapshot().frames).toHaveLength(2);
    expect(trace.snapshot().dropped.tiles).toBeGreaterThan(0);
    expect(trace.snapshot().dropped.events).toBeGreaterThan(0);
    expect(stopped).not.toContain('secret');
});

test('recording exports synchronized camera, mode, request and selection data without collecting in normal viewing', async ({ page }) => {
    let release: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route(url => url.pathname === '/trace/tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 100,
        root: { boundingVolume: { sphere: [0, 0, 0, 4] }, geometricError: 100, refine: 'ADD',
            content: { uri: '/static/test-assets/BoxTextured.glb' }, children: [
                { boundingVolume: { sphere: [0, 0, 0, 2] }, geometricError: 0, content: { uri: 'late.glb' } }
            ] }
    } }));
    await page.route('**/trace/late.glb', async route => { await pending; await route.fulfill({ path: 'static/test-assets/BoxTextured.glb', contentType: 'model/gltf-binary' }); });
    await page.goto('/?webgl&lang=en&load=trace%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getDiagnosticRecording())).toBeNull();
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    await page.evaluate(() => (window as any).viewer.observer.set('camera.tilePriority', 'default'));
    await page.getByRole('button', { name: 'Start recording', exact: true }).click();
    try {
        release!();
        await page.waitForFunction(() => (window as any).viewer.tileManager.getStats().ready === 2);
        await page.waitForTimeout(150);
        await page.evaluate(() => {
            const v = (window as any).viewer;
            v.observer.set('camera.mode', 'fly');
            v.observer.set('camera.tilePriority', 'walk');
        });
        await expect(page.locator('#tile-debug-hud')).toContainText('Interior viewing');
        await page.waitForTimeout(150);
        await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
        await expect(page.locator('#tile-debug-export')).toBeVisible();
        await expect(page.locator('#tile-debug-export')).toHaveText('');
        await expect(page.locator('#tile-debug-export .measure-export-icon')).toHaveCount(1);
        const exportBox = (await page.locator('#tile-debug-export').boundingBox())!;
        const timelineBox = (await page.locator('#timeline-panel').boundingBox())!;
        expect(exportBox.width).toBe(24);
        expect(exportBox.x + exportBox.width).toBeLessThanOrEqual(timelineBox.x + timelineBox.width);
        expect(exportBox.x).toBeGreaterThan(timelineBox.x + timelineBox.width - 40);
        await page.screenshot({ path: '/private/tmp/h3d-json-export-corner.png' });
        await page.evaluate(() => {
            const v = (window as any).viewer;
            v.observer.set('camera.tilePriority', 'foveated');
            v.observer.set('debug.tileReplay', 0);
        });
        await expect(page.locator('#tile-debug-hud')).toContainText('Coarsest first');
        await page.evaluate(() => (window as any).viewer.observer.set('debug.tileReplay', -1));
        await expect(page.locator('#tile-debug-hud')).toContainText('Interior viewing');
        const download = page.waitForEvent('download');
        await page.locator('#tile-debug-export').click();
        const file = await download;
        const data = JSON.parse(await readFile((await file.path())!, 'utf8'));
        expect(file.suggestedFilename()).toMatch(/^h3d-tile-debug-.*\.json$/);
        expect(data.format).toBe('h3d-tile-debug'); expect(data.timeUnit).toBe('ms');
        expect(data.durationMs).toBeGreaterThan(200);
        expect(data.contexts[0].loadingOrder).toBe('default');
        expect(data.contexts.at(-1).loadingOrder).toBe('walk');
        expect(data.contexts.at(-1).navigationMode).toBe('fly');
        expect(data.events.some((event: any) => event.type === 'baseline-ready')).toBe(true);
        expect(data.events.some((event: any) => event.type === 'content-ready')).toBe(true);
        expect(data.cameras.length).toBeGreaterThan(2);
        expect(data.frames.length).toBeGreaterThan(2);
        expect(data.samples.length).toBeGreaterThan(1);
        expect(data.selections.length).toBeGreaterThan(1);
        const ids = new Set(data.tiles.map((tile: any) => tile.id));
        expect(data.selections.every((slice: any) => slice.tileIds.every((id: number) => ids.has(id)))).toBe(true);
        expect(data.cameras.every((camera: any) => camera.tMs >= 0 && camera.tMs <= data.durationMs && camera.world.length === 16)).toBe(true);
        const stopped = await page.evaluate(() => JSON.stringify((window as any).viewer.tileManager.getDiagnosticRecording()));
        await page.waitForTimeout(150);
        expect(await page.evaluate(() => JSON.stringify((window as any).viewer.tileManager.getDiagnosticRecording()))).toBe(stopped);
    } finally { release!(); }
});
