import { expect, test } from '@playwright/test';

test('nearby tile surfaces remain visible inside a large scene in orbit and fly modes', async ({ page }) => {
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
        v.cameraControls.enabled = false;
        for (const mode of ['orbit', 'fly']) {
            v.cameraControls.reset(bounds.center.clone(), position);
            v.cameraControls.mode = mode;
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

test('tile clip fitting follows nearby geometry inside the site bounds without triangle probes', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route(url => url.pathname === '/precision-check/tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0, root: {
            boundingVolume: { box: [0, 0, 0, 1500, 0, 0, 0, 1500, 0, 0, 0, 1500] },
            geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' }
        }
    } }));
    await page.goto('/?webgl&load=precision-check%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getVisibleMeshInstances().length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const mi = v.tileManager.getVisibleMeshInstances()[0];
        const bounds = mi.aabb;
        const center = bounds.center.clone();
        const position = center.clone();
        v.cameraControls.enabled = false;
        const probe = (gap: number, mode: string) => {
            position.copy(center);
            position.z += bounds.halfExtents.z + gap;
            v.cameraControls.reset(center, position);
            v.cameraControls.mode = mode;
            v.fitCameraClipPlanes();
            return v.camera.camera.nearClip;
        };
        const distant = probe(2, 'orbit');
        const approaching = probe(0.2, 'fly');
        const walking = probe(0.05, 'walk');
        const close = probe(0.05, 'orbit');
        const veryClose = probe(0.005, 'orbit');
        v.observer.set('camera.fov', 150);
        const wideFov = probe(0.05, 'orbit');
        v.observer.set('camera.fov', 40);
        v.observer.set('measure.unitScale', 1000);
        const calibrated = probe(0.00005, 'orbit');
        const calibratedWalking = probe(0.00005, 'walk');
        v.observer.set('measure.unitScale', 1);
        const geometryWasRead = v.meshGeometryCache.has(mi.mesh);
        // A newly selected slice must invalidate the cached list before the next fit.
        v.handleTileChange();
        const invalidated = v.tileClipMeshCache === null;
        const retreated = probe(2, 'orbit');
        v.camera.camera.projection = 1;
        v.fitCameraClipPlanes();
        const orthographic = v.camera.camera.nearClip;
        return { distant, approaching, walking, close, veryClose, wideFov, calibrated, calibratedWalking, retreated, orthographic, invalidated, geometryWasRead };
    });
    expect(result.distant).toBeGreaterThan(0.1);
    expect(result.approaching).toBeLessThan(0.2);
    expect(result.approaching).toBeGreaterThan(result.close);
    expect(result.close).toBeLessThan(0.05);
    expect(result.walking).toBeCloseTo(0.25, 6);
    expect(result.walking).toBeGreaterThan(result.close);
    expect(result.veryClose).toBeLessThan(0.005);
    expect(result.wideFov).toBeLessThan(result.close);
    expect(result.calibrated).toBeLessThan(0.00005);
    expect(result.calibratedWalking).toBeCloseTo(0.00025, 8);
    expect(result.retreated).toBeCloseTo(result.distant, 6);
    expect(result.orthographic).toBeCloseTo(0.01, 6);
    expect(result.invalidated).toBe(true);
    expect(result.geometryWasRead).toBe(false);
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

test('enclosing tile bounds refine within a shared frame budget and retain nearby floor geometry', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const mi = v.meshInstances[0];
        const mesh = new mi.mesh.constructor(v.app.graphicsDevice);
        mesh.setPositions([-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5, -5, 4, 5, -5, 4, -5]);
        const indices = [];
        for (let i = 0; i < 400; i++) indices.push(0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5);
        mesh.setIndices(indices);
        mesh.update();
        mi.mesh = mesh;
        const V = v.camera.getPosition().constructor;
        const world = mi.node.getWorldTransform();
        const point = world.transformPoint(new V(0, 1.75, 0));
        const helper = new v.tileClipBounds.constructor();
        const cache = new WeakMap();
        const first = helper.distanceSquared(mi, point, 100, cache);
        const remaining = helper.trianglesLeft;
        const sameFrame = helper.distanceSquared(mi, point, 100, cache);
        const sameRemaining = helper.trianglesLeft;
        helper.distanceSquared(mi, point, 101, cache);
        helper.distanceSquared(mi, point, 102, cache);
        const complete = helper.distanceSquared(mi, point, 103, cache);
        const closePoint = world.transformPoint(new V(0, 0.005, 0));
        const veryClose = helper.distanceSquared(mi, closePoint, 104, cache);
        helper.pending = true;
        helper.beginFrame(105);
        const idleCleared = !helper.pending;
        // A shear/nonuniform transform must never turn a safe lower bound into an
        // overestimate of the actual camera-to-floor distance.
        mi.node.setLocalScale(2, 0.5, 3);
        const scaledWorld = mi.node.getWorldTransform();
        const scaledPoint = scaledWorld.transformPoint(new V(0, 1.75, 0));
        const scaledFloor = scaledWorld.transformPoint(new V(0, 0, 0));
        const scaled = helper.distanceSquared(mi, scaledPoint, 106, cache);
        const oversized = helper.distanceSquared({ mesh: {
            primitive: [{ type: 4, base: 0, count: 3, indexed: true }],
            vertexBuffer: { getNumVertices: () => 6 },
            indexBuffer: [{ numIndices: 1000000 }],
            getVertexStream: () => { throw new Error('camera fitting copied an oversized source buffer'); }
        } }, point, 107, cache);
        mi.node.setLocalScale(0, 0, 0);
        const singular = helper.distanceSquared(mi, point, 108, cache);
        return { first, remaining, sameFrame, sameRemaining, complete, veryClose, idleCleared, scaled, oversized, singular,
            floorSquared: scaledPoint.distance(scaledFloor) ** 2 };
    });
    expect(result.first).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.sameFrame).toBe(0);
    expect(result.sameRemaining).toBe(0);
    expect(result.complete).toBeGreaterThan(0.1);
    expect(result.complete).toBeLessThanOrEqual(1.75 ** 2);
    expect(result.veryClose).toBeLessThanOrEqual(0.005 ** 2);
    expect(result.idleCleared).toBe(true);
    expect(result.scaled).toBeGreaterThan(0);
    expect(result.scaled).toBeLessThanOrEqual(result.floorSquared);
    expect(result.oversized).toBe(0);
    expect(result.singular).toBe(0);
});
