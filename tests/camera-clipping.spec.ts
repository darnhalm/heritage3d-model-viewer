import { expect, test } from '@playwright/test';

test('nearby tile surfaces remain visible inside a large scene in every navigation mode', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route('**/clipping-check/*.json', async (route) => {
        if (!route.request().url().endsWith('/tileset.json')) {
            await route.fulfill({ status: 404, body: 'no settings sidecar' });
            return;
        }
        await route.fulfill({ json: { asset: { version: '1.1' }, geometricError: 0, root: {
            boundingVolume: { box: [0, 0, 0, 1500, 0, 0, 0, 1500, 0, 0, 0, 1500] },
            geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' }
        } } });
    });
    await page.goto('/?webgl&load=clipping-check%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);

    const views = await page.evaluate(async () => {
        const v = (window as any).viewer;
        const mi = v.tileManager.getVisibleMeshInstances()[0];
        const material = mi.material;
        material.useLighting = false;
        material.emissive.set(1, 1, 1);
        material.emissiveMap = null;
        material.diffuseMap = null;
        material.update();
        const bounds = mi.aabb;
        const position = bounds.center.clone();
        position.z += bounds.halfExtents.z + 0.05;
        const results = [];
        for (const mode of ['orbit', 'fly', 'walk']) {
            v.cameraControls.mode = mode;
            v.cameraControls.reset(bounds.center.clone(), position);
            for (let i = 0; i < 12; i++) {
                v.renderNextFrame();
                v.app.tick(performance.now());
                await new Promise(resolve => setTimeout(resolve, 16));
            }
            const canvas = v.app.graphicsDevice.canvas;
            const copy = document.createElement('canvas');
            copy.width = canvas.width;
            copy.height = canvas.height;
            const ctx = copy.getContext('2d')!;
            // Capture immediately after rendering; WebGL can discard the drawing buffer later.
            v.renderNextFrame();
            v.app.tick(performance.now());
            ctx.drawImage(canvas, 0, 0);
            const pixel = Array.from(ctx.getImageData(Math.floor(copy.width / 2), Math.floor(copy.height / 2), 1, 1).data);
            results.push({ mode, near: v.camera.camera.nearClip, far: v.camera.camera.farClip,
                selected: v.tileManager.getStats().selected, pixel });
        }
        return results;
    });
    for (const view of views) {
        expect(view.near, view.mode).toBeLessThan(0.05);
        expect(view.far).toBeGreaterThan(5000);
        expect(view.selected).toBe(1);
        // The bright surface must actually render, rather than leave the grey background.
        for (const channel of view.pixel.slice(0, 3)) expect(channel, view.mode).toBeGreaterThan(200);
    }
});

test('clip fitting preserves distant depth precision and respects calibrated scene units', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const V = v.camera.getPosition().constructor;
        const bounds = v.dynamicSceneBounds;
        bounds.center.set(0, 0, 0);
        bounds.halfExtents.set(1000, 1000, 1000);
        v.cameraControls.reset(new V(), new V(0, 0, 10000));
        v.fitCameraClipPlanes();
        const distant = { near: v.camera.camera.nearClip, far: v.camera.camera.farClip };
        v.cameraControls.reset(new V(), new V(0, 0, 0.6));
        v.observer.set('measure.unitScale', 1000);
        v.fitCameraClipPlanes();
        const calibratedNear = v.camera.camera.nearClip;
        v.cameraControls.reset(new V(0, 0, 20000), new V(0, 0, 10000));
        v.fitCameraClipPlanes();
        const lookingAway = { near: v.camera.camera.nearClip, far: v.camera.camera.farClip };
        return { distant, calibratedNear, lookingAway };
    });
    expect(result.distant.near).toBeGreaterThan(6000);
    expect(result.distant.far).toBeGreaterThan(13000);
    expect(result.calibratedNear).toBeCloseTo(0.00001, 8);
    expect(result.lookingAway.near).toBeGreaterThan(0);
    expect(result.lookingAway.far).toBeGreaterThan(result.lookingAway.near);
});
