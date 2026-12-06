import { expect, test } from '@playwright/test';

import { parseRepresentations } from '../src/representations';

const catalog = {
    modelViewerSettingsVersion: 1,
    camera: { fov: 48 },
    representations: [
        { id: 'first', label: 'Photogrammetry', url: 'first-tileset.json', sceneTransform: { position: [0, 0, 0] } },
        { id: 'second', label: 'Survey', url: 'second-tileset.json', sceneTransform: { position: [2, 3, 4] } }
    ]
};

test('catalog validation resolves relative models, rejects unsafe links and duplicate IDs', () => {
    const result = parseRepresentations({ representations: [
        ...catalog.representations,
        { id: 'first', label: 'Duplicate', url: 'duplicate.3tz' },
        { id: 'bad', label: 'Script', url: 'javascript:alert(1)' },
        { id: 'bad-scale', label: 'Collapsed', url: 'a.3tz', sceneTransform: { scale: [0, 1, 1] } }
    ] }, 'https://example.com/project/catalog.json');
    expect(result).toHaveLength(2);
    expect(result[0].url).toBe('https://example.com/project/first-tileset.json');
    expect(result[1].sceneTransform).toEqual({ position: [2, 3, 4], rotation: [0, 0, 0], scale: [1, 1, 1], pivotOffset: [0, 0, 0] });
});

test('manifest models preserve their alignment and camera and remain available in embeds', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route(url => url.pathname === '/project/catalog.json', route => route.fulfill({ json: catalog }));
    await page.route('**/project/nested.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { box: [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2] }, geometricError: 0,
            content: { uri: '/static/test-assets/BoxTextured.glb' } }
    } }));
    await page.route('**/project/*-tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { box: [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2] }, geometricError: 0,
            content: { uri: route.request().url().includes('second-') ? 'nested.json' : '/static/test-assets/BoxTextured.glb' } }
    } }));
    await page.goto('/?webgl&lang=en&manifest=/project/catalog.json&representation=first');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    const view = await page.evaluate(() => (window as any).viewer.getEmbedSceneView());
    await expect(page.locator('.viewport-representation-lod-strip')).toBeVisible();
    await expect.poll(() => page.locator('.viewport-representation-lod-segment').count()).toBeGreaterThan(0);
    expect((await page.locator('.viewport-representation-lod-strip').boundingBox())!.height).toBe(12);
    await expect(page.locator('.viewport-representation-lod-label').first()).toHaveText(/^\d+$/);
    await page.locator('#panel-toggle').click();
    const panel = page.locator('#representations-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.representation-order-label')).toHaveText(['1. Photogrammetry', '2. Survey']);
    await page.evaluate(() => { (window as any).reorderManager = (window as any).viewer.tileManager; });
    const rows = panel.locator('.representation-order-row[data-representation-id]');
    const dragModel = async (sourceId: string, targetId: string, after = false) => {
        const handle = panel.locator(`[data-representation-id="${sourceId}"] .representation-order-handle`);
        const grip = (await handle.boundingBox())!;
        const target = (await panel.locator(`[data-representation-id="${targetId}"]`).boundingBox())!;
        await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2, target.y + (after ? target.height - 1 : 1), { steps: 8 });
        await expect(panel.locator('.representation-order-placeholder')).toHaveCount(1);
        await expect(panel.locator('.representation-order-ghost')).toHaveCount(1);
        expect((await panel.locator('.representation-order-placeholder').boundingBox())!.height).toBe(24);
        await page.mouse.up();
        await expect(panel.locator('.representation-order-ghost')).toHaveCount(0);
    };
    for (let i = 0; i < 2; i++) {
        await dragModel('second', 'first');
        await expect(rows.locator('.representation-order-label')).toHaveText(['1. Survey', '2. Photogrammetry']);
        expect(await page.evaluate(() => (window as any).viewer.settingsService.getSettingsData().representations.map((entry: any) => entry.id))).toEqual(['second', 'first']);
        await dragModel('second', 'first', true);
        await expect(rows.locator('.representation-order-label')).toHaveText(['1. Photogrammetry', '2. Survey']);
    }
    const handle = panel.locator('[data-representation-id="second"] .representation-order-handle');
    await handle.press('Alt+ArrowUp');
    await expect(rows.locator('.representation-order-label')).toHaveText(['1. Survey', '2. Photogrammetry']);
    await handle.press('Alt+ArrowDown');
    await expect(rows.locator('.representation-order-label')).toHaveText(['1. Photogrammetry', '2. Survey']);
    const grip = (await handle.boundingBox())!;
    const target = (await panel.locator('[data-representation-id="first"]').boundingBox())!;
    await page.mouse.move(grip.x + 8, grip.y + 10); await page.mouse.down();
    await page.mouse.move(grip.x + 8, target.y + 1, { steps: 8 });
    await expect(panel.locator('.representation-order-ghost')).toHaveCount(1);
    await page.keyboard.press('Escape'); await page.mouse.up();
    await expect(panel.locator('.representation-order-ghost')).toHaveCount(0);
    await expect(rows.locator('.representation-order-label')).toHaveText(['1. Photogrammetry', '2. Survey']);
    for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBe(24);
    expect(await page.evaluate(() => (window as any).viewer.tileManager === (window as any).reorderManager)).toBe(true);
    await panel.locator('.pcui-select-input-value').click();
    await panel.locator('[id="second"]').click();
    await page.waitForFunction(() => (window as any).viewer.observer.get('scene.representations.selected') === 'second');
    await page.locator('.left-panel-tab-alignment').click();
    const alignment = page.locator('#alignment-panel');
    await expect(alignment.locator('.pcui-select-input-value')).toHaveText('Survey');
    await alignment.locator('.pcui-select-input-value').click();
    await alignment.locator('[id="first"]').click();
    await page.waitForFunction(() => (window as any).viewer.observer.get('scene.representations.selected') === 'first');
    await alignment.locator('.pcui-select-input-value').click();
    await alignment.locator('[id="second"]').click();
    await page.waitForFunction(() => (window as any).viewer.observer.get('scene.representations.selected') === 'second');
    await page.locator('.left-panel-tab-scene').click();
    await page.screenshot({ path: '/private/tmp/h3d-models-left-panel.png' });
    await page.locator('#panel-toggle').click();
    expect(await page.evaluate(() => {
        const v = (window as any).viewer;
        return { selected: v.observer.get('scene.representations.selected'), transform: v.sceneTransform.position, view: v.getEmbedSceneView() };
    })).toEqual({ selected: 'second', transform: [2, 3, 4], view });
    const exported = await page.evaluate(() => (window as any).viewer.settingsService.getSettingsData().representations);
    expect(exported.map((entry: any) => entry.id)).toEqual(['first', 'second']);
    expect(exported[1].sceneTransform.position).toEqual([2, 3, 4]);
    await page.locator('#view-button').click();
    await page.getByRole('button', { name: 'Advanced' }).click();
    await expect(page.locator('.share-advanced').getByText('Project models', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show embed code' }).click();
    const code = await page.locator('#embed-code-wrapper textarea').inputValue();
    const embed = new URL(/src="([^"]+)"/.exec(code)![1]);
    expect(embed.searchParams.get('manifest')).toMatch(/\/project\/catalog.json$/);
    expect(embed.searchParams.get('representation')).toBe('second');
    expect(embed.searchParams.has('load')).toBe(false);
    embed.searchParams.set('webgl', '');
    embed.searchParams.set('eager', '1');
    await page.goto(embed.href);
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    expect(await page.evaluate(() => (window as any).viewer.getEmbedSceneView())).toEqual(view);
    await expect(page.locator('.viewport-representation-switcher')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const selector = await page.locator('.viewport-representation-switcher').boundingBox();
    expect(selector!.x).toBeGreaterThanOrEqual(40);
    expect(selector!.x + selector!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: '/private/tmp/h3d-project-models-mobile.png' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: '/private/tmp/h3d-project-models-desktop.png' });
    await page.evaluate(() => (window as any).viewer.observer.set('ui.embed.models', false));
    await expect(page.locator('.viewport-representation-switcher')).toHaveCount(0);
});


test('a cancelled overview cannot replace the active model when its last branch arrives late', async ({ page }) => {
    let release: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let requested = false;
    await page.route(url => url.pathname === '/project/catalog.json', route => route.fulfill({ json: catalog }));
    await page.route('**/project/*-tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { box: [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2] }, geometricError: 0,
            ...(route.request().url().includes('second-') ? { children: [
                { boundingVolume: { sphere: [0, 0, 0, 1] }, geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' } },
                { boundingVolume: { sphere: [0, 0, 0, 1] }, geometricError: 0, content: { uri: 'late.glb' } }
            ] } : { content: { uri: '/static/test-assets/BoxTextured.glb' } }) }
    } }));
    await page.route('**/project/late.glb', async route => {
        requested = true;
        await pending;
        await route.fulfill({ path: 'static/test-assets/BoxTextured.glb', contentType: 'model/gltf-binary' });
    });
    await page.goto('/?webgl&manifest=/project/catalog.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    await page.evaluate(() => {
        const v = (window as any).viewer;
        (window as any).beforeSwitch = v.tileManager;
        void v.switchRepresentation('second');
    });
    try {
        await expect.poll(() => requested).toBe(true);
        await expect(page.locator('.viewport-representation-loader')).toBeVisible();
        expect(await page.locator('.viewport-representation-loader').evaluate(element => getComputedStyle(element).animationName)).toBe('viewport-representation-spin');
        expect(await page.evaluate(() => {
            const v = (window as any).viewer;
            return { old: v.tileManager === (window as any).beforeSwitch, selected: v.observer.get('scene.representations.selected'),
                ready: v.representationCandidate.getStats().ready };
        })).toEqual({ old: true, selected: 'first', ready: expect.any(Number) });
        await page.evaluate(() => (window as any).viewer.switchRepresentation('first'));
    } finally { release!(); }
    await page.waitForFunction(() => (window as any).viewer.representationCandidate === null);
    await expect(page.locator('.viewport-representation-loader')).toHaveCount(0);
    await page.evaluate(() => (window as any).viewer.switchRepresentation('second'));
    await page.waitForFunction(() => (window as any).viewer.observer.get('scene.representations.selected') === 'second');
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getLoadedMeshInstances().length)).toBe(2);
    expect(await page.evaluate(() => (window as any).viewer.observer.get('scene.representations.error'))).toBe('');
    await expect(page.locator('.viewport-representation-loader')).toHaveCount(0);
});

test('the tile illustration only runs while its disclosure is visible and model options stay stable', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('h3d.tour.v1.seen', '1');
        (window as any).tileIllustrationDraws = 0;
        const draw = CanvasRenderingContext2D.prototype.fillRect;
        CanvasRenderingContext2D.prototype.fillRect = function (...args) {
            if (this.canvas.classList.contains('tile-order-illustration')) (window as any).tileIllustrationDraws++;
            return draw.apply(this, args);
        };
    });
    await page.route(url => url.pathname === '/project/catalog.json', route => route.fulfill({ json: catalog }));
    await page.route('**/project/*-tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { sphere: [0, 0, 0, 2] }, geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' } }
    } }));
    await page.goto('/?webgl&lang=en&manifest=/project/catalog.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    const info = page.locator('.info-panel');
    await page.evaluate(() => (window as any).viewer.observer.set('camera.tilePriority', 'cursor'));
    await expect(info.locator('.tile-order-illustration')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).tileIllustrationDraws)).toBe(0);
    await page.evaluate(() => (window as any).viewer.observer.set('ui.active', 'info'));
    await expect(info.locator('.tile-order-illustration')).toHaveCount(0);
    await info.getByText('Additional', { exact: true }).click();
    await expect(info.locator('.tile-order-illustration')).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).tileIllustrationDraws)).toBeGreaterThan(0);
    await page.evaluate(() => (window as any).viewer.observer.set('ui.active', null));
    await expect(info.locator('.tile-order-illustration')).toHaveCount(0);
    const stopped = await page.evaluate(() => (window as any).tileIllustrationDraws);
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => (window as any).tileIllustrationDraws)).toBe(stopped);
    await page.evaluate(() => (window as any).viewer.observer.set('ui.active', 'info'));
    await expect(info.locator('.tile-order-illustration')).toBeVisible();
    await info.getByRole('button', { name: 'Information', exact: true }).click();
    await expect(info.locator('.tile-order-illustration')).toHaveCount(0);
    await info.getByRole('button', { name: 'Controls', exact: true }).click();
    await expect(info.locator('.tile-order-illustration')).toBeVisible();
    await info.getByText('Additional', { exact: true }).click();
    await expect(info.locator('.tile-order-illustration')).toHaveCount(0);
    // Status updates must not rebuild the model dropdown's options while the user is choosing.
    await expect(page.locator('.viewport-representation-select [id="second"]')).toHaveCount(1);
    await page.evaluate(() => {
        const options = document.querySelector('.viewport-representation-select [id="second"]');
        (window as any).modelOption = options;
        (window as any).viewer.observer.set('scene.tilesetStats', '{"loading":1,"queued":0,"failed":0,"depthCounts":[1]}');
    });
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => (window as any).modelOption === document.querySelector('.viewport-representation-select [id="second"]'))).toBe(true);
});

test('LOD strip collapses on click and persists preference in a cookie', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route(url => url.pathname === '/project/catalog.json', route => route.fulfill({ json: catalog }));
    await page.route('**/project/*-tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { sphere: [0, 0, 0, 2] }, geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' } }
    } }));
    await page.goto('/?webgl&lang=en&manifest=/project/catalog.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);

    const strip = page.locator('.viewport-representation-lod-strip');
    await expect(strip).toBeVisible();
    await expect.poll(async () => (await strip.boundingBox())!.height).toBe(12);
    await expect(page.locator('.viewport-representation-lod-label').first()).toHaveText(/^\d+$/);

    await strip.click();
    await expect.poll(async () => (await strip.boundingBox())!.height).toBe(3);
    await expect(page.locator('.viewport-representation-lod-label')).toHaveCount(0);
    expect(await page.evaluate(() => document.cookie)).toContain('h3d_lod_strip=compact');

    await page.reload();
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    await expect.poll(async () => (await strip.boundingBox())!.height).toBe(3);
    await expect(page.locator('.viewport-representation-lod-label')).toHaveCount(0);

    await strip.click();
    await expect.poll(async () => (await strip.boundingBox())!.height).toBe(12);
    await expect(page.locator('.viewport-representation-lod-label').first()).toHaveText(/^\d+$/);
    expect(await page.evaluate(() => document.cookie)).toContain('h3d_lod_strip=expanded');
});
