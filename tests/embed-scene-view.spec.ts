import { expect, test } from '@playwright/test';

import { parseEmbedSceneView } from '../src/embed-scene-view';

test('embed view accepts only finite camera, FOV and colour settings', () => {
    const camera = { position: [1, 2, 3], focus: [0, 0, 0] };
    expect(parseEmbedSceneView(JSON.stringify({
        version: 1,
        camera,
        fov: 42,
        background: [0.2, 0.4, 0.6],
        ortho: true,
        hdrExposure: 2.25,
        variant: 'IR 850',
        imageHd: false,
        light: { enabled: true }
    })))
    .toEqual({
        version: 1,
        camera,
        fov: 42,
        background: [0.2, 0.4, 0.6],
        ortho: true,
        hdrExposure: 2.25,
        variant: 'IR 850',
        imageHd: false
    });
    for (const value of [null, '{', 'x'.repeat(2049), '{"version":2,"fov":42}', '{"version":1,"fov":180}',
        '{"version":1,"hdrExposure":25}', '{"version":1,"variant":""}',
        '{"version":1,"camera":{"position":[0,0,0],"focus":[0,0,0]},"background":[-1,0,0]}']) {
        expect(parseEmbedSceneView(value)).toBeNull();
    }
});

test('ordinary model view applies after a sidecar and remains stable after first-frame fitting', async ({ page }) => {
    const view = { version: 1, camera: { position: [3, 2, 5], focus: [0, 0, 0] }, fov: 43, background: [0.2, 0.4, 0.6] };
    let releaseSettings: () => void;
    const settingsReady = new Promise<void>(resolve => { releaseSettings = resolve; });
    await page.route('**/*.model-viewer-settings*.json', async route => {
        await settingsReady;
        await route.fulfill({ json: {
        camera: { fov: 80, position: [20, 20, 20], focus: [1, 1, 1] },
        skybox: { background: 'Solid Color', backgroundColor: '#ff0000', exposure: 0.123 }
    } });
    });
    await page.goto(`/?webgl&embed=1&eager=1&load=static%2Ftest-assets%2FBoxTextured.glb&sceneView=${encodeURIComponent(JSON.stringify(view))}`);
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    releaseSettings!();
    await page.waitForFunction(() => (window as any).viewer.observer.get('skybox.exposure') === 0.123);
    const actual = await page.evaluate(async () => {
        const v = (window as any).viewer;
        for (let i = 0; i < 5; i++) { v.renderNextFrame(); v.app.tick(performance.now()); await new Promise(r => setTimeout(r, 16)); }
        return { view: v.getEmbedSceneView(), background: getComputedStyle(document.getElementById('canvas-wrapper')!).backgroundColor };
    });
    expect(actual.view).toEqual({ ...view, camera: {
        position: view.camera.position.map(n => expect.closeTo(n, 7)),
        focus: view.camera.focus.map(n => expect.closeTo(n, 7))
    } });
    expect(actual.background).toBe('rgb(51, 102, 153)');
});

test('embed camera accepts a finite shared source frame and rejects invalid transforms', () => {
    const camera = { position: [1, 2, 3], focus: [0, 0, 0] };
    const sourceFrame = { position: [-6300000, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
    expect(parseEmbedSceneView(JSON.stringify({ version: 1, camera, sourceFrame }))).toEqual({ version: 1, camera, sourceFrame });
    for (const frame of [ { ...sourceFrame, scale: [0, 1, 1] }, { ...sourceFrame, rotation: [0, 0, 0, 0] },
        { ...sourceFrame, position: [1e30, 0, 0] } ]) {
        expect(parseEmbedSceneView(JSON.stringify({ version: 1, camera, sourceFrame: frame }))).toEqual({ version: 1, camera });
    }
});

test('share dialog provides direct link, unified POI/tour toggle, and restores ortho/HDR on direct links', async ({ page }) => {
    const view = { version: 1, camera: { position: [2, 1.5, 4], focus: [0, 0, 0] }, ortho: true, hdrExposure: 1.5 };
    await page.goto(`/?webgl&eager=1&load=static%2Ftest-assets%2FBoxTextured.glb&sceneView=${encodeURIComponent(JSON.stringify(view))}`);
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));

    const restored = await page.evaluate(() => {
        const v = (window as any).viewer;
        return {
            ortho: v.isOrthographic(),
            hdrExposure: v.observer.get('camera.hdrExposure')
        };
    });
    expect(restored.ortho).toBe(true);
    expect(restored.hdrExposure).toBe(1.5);

    await page.locator('#view-button').click();
    await expect(page.locator('#copy-link-button')).toBeVisible();
    await expect(page.locator('#copy-embed-button')).toBeVisible();
    await expect(page.locator('.share-flag[aria-label^="Points & tour:"]')).toHaveCount(1);
    await expect(page.locator('.share-flag[aria-label^="Tour:"]')).toHaveCount(0);

    await page.evaluate(async () => {
        (window as any).viewer.observer.set('runtime.hdrSource', true);
    });
    await expect(page.locator('.share-flag[aria-label^="HDR (EV):"]')).toHaveCount(1);

    await page.getByRole('button', { name: 'Advanced' }).click();
    await expect(page.locator('.share-advanced').getByText('Save HDR & variant', { exact: true })).toBeVisible();
});

test('none embed preset also hides 2D minimap, HDR HUD, and spectral variant switcher', async ({ page }) => {
    await page.goto('/?webgl&embed=1&ui=none&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));

    await page.evaluate(() => {
        const o = (window as any).viewer.observer;
        o.set('camera.mode', '2d');
        o.set('scene.image2d', true);
        o.set('scene.imageView', JSON.stringify({ zoomPct: 200, rotation: 0, fitted: false, nx: 0.5, ny: 0.5, nw: 0.5, nh: 0.5, aspect: 1 }));
        o.set('runtime.hdrSource', true);
        o.set('scene.variants.list', JSON.stringify(['VIS @VIS', 'IR @IRR']));
    });

    await expect(page.locator('#ortho-2d-hud')).toHaveCount(0);
    await expect(page.locator('#hdr-exposure-hud')).toHaveCount(0);
    await expect(page.locator('#hdr-button')).toHaveCount(0);
    await expect(page.locator('.viewport-spectral-switcher')).toHaveCount(0);
});
