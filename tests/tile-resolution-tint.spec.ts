import { expect, test } from '@playwright/test';

for (const backend of ['webgl', 'webgpu']) {
    test(`resolution heat on the rendered mesh matches the legend (${backend})`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
        if (backend === 'webgpu') {
            await page.goto('/');
            const available = await page.evaluate(async () => {
                const gpu = (navigator as any).gpu;
                return !!gpu && !!await gpu.requestAdapter().catch(() => null);
            });
            test.skip(!available, 'No WebGPU adapter on this machine');
        }
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route(url => url.pathname === '/heat-check/tileset.json', route => route.fulfill({ json: {
            asset: { version: '1.1' }, geometricError: 1,
            root: { boundingVolume: { sphere: [0, 0, 0, 4] }, geometricError: 1,
                content: { uri: '/static/test-assets/BoxTextured.glb' } }
        } }));
        await page.goto(`/?${backend}&load=heat-check%2Ftileset.json`);
        await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
        expect(await page.evaluate(() => (window as any).viewer.graphicsBackend)).toBe(backend);
        await page.evaluate(() => {
            const v = (window as any).viewer;
            const mesh = v.tileManager.getVisibleMeshInstances()[0];
            const material = mesh.material;
            material.useLighting = false;
            material.useSkybox = false;
            material.emissive.set(1, 1, 1);
            material.emissiveMap = null;
            material.emissiveVertexColor = false;
            material.diffuseMap = null;
            material.update();
            v.observer.set('camera.hq', false);
            v.observer.set('camera.sharpness', 0);
            v.observer.set('camera.taa', false);
            v.observer.set('camera.ssao', false);
            const box = mesh.aabb;
            const position = box.center.clone();
            position.z += box.halfExtents.z + 10;
            v.cameraControls.reset(box.center.clone(), position);
            v.cameraControls.enabled = false;
            (window as any).heatRatio = 0.25;
            v.tileManager.debugResolutionK = () => 10 * (window as any).heatRatio;
            v.observer.set('debug.tileDebugMode', 'resolution');
            v.observer.set('debug.tileLodColor', true);
            v.renderNextFrame();
        });
        const pixel = async () => {
            const png = await page.screenshot();
            return page.evaluate(async (bytes) => {
                const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
                const copy = document.createElement('canvas');
                copy.width = bitmap.width;
                copy.height = bitmap.height;
                const ctx = copy.getContext('2d')!;
                ctx.drawImage(bitmap, 0, 0);
                bitmap.close();
                const rect = (window as any).viewer.canvas.getBoundingClientRect();
                return Array.from(ctx.getImageData(Math.floor(rect.x + rect.width / 2), Math.floor(rect.y + rect.height / 2), 1, 1).data);
            }, Array.from(png));
        };
        await expect.poll(async () => { const p = await pixel(); return p[0] - p[2]; }).toBeGreaterThan(30);
        await page.evaluate(() => {
            (window as any).heatRatio = 4;
            (window as any).viewer.renderNextFrame();
        });
        await expect.poll(async () => { const p = await pixel(); return p[2] - p[0]; }).toBeGreaterThan(30);
        await page.evaluate(() => {
            (window as any).viewer.observer.set('debug.tileDebugMode', 'lod');
            (window as any).viewer.renderNextFrame();
        });
        // Original categorical LOD palette: depth zero remains red after leaving resolution heat.
        await expect.poll(async () => { const p = await pixel(); return p[0] - p[2]; }).toBeGreaterThan(30);
        expect(errors).toEqual([]);
    });
}
