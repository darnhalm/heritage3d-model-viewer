import { expect, test, type Page } from '@playwright/test';

const plane = (z: number) => {
    const data = Buffer.alloc(108);
    const positions = [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5];
    positions.forEach((value, i) => data.writeFloatLE(value, i * 4));
    for (let i = 0; i < 4; i++) data.writeFloatLE(1, 48 + i * 12 + 4);
    [0, 2, 1, 0, 3, 2].forEach((value, i) => data.writeUInt16LE(value, 96 + i * 2));
    const document = {
        asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [0, 0, z] }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
        buffers: [{ byteLength: 108 }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 },
            { buffer: 0, byteOffset: 48, byteLength: 48 }, { buffer: 0, byteOffset: 96, byteLength: 12 }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.5, 0, -0.5], max: [0.5, 0, 0.5] },
            { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' }, { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }]
    };
    const json = Buffer.from(JSON.stringify(document));
    const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 32); json.copy(padded);
    const result = Buffer.alloc(28 + padded.length + data.length);
    result.writeUInt32LE(0x46546c67, 0); result.writeUInt32LE(2, 4); result.writeUInt32LE(result.length, 8);
    result.writeUInt32LE(padded.length, 12); result.writeUInt32LE(0x4e4f534a, 16); padded.copy(result, 20);
    result.writeUInt32LE(data.length, 20 + padded.length); result.writeUInt32LE(0x004e4942, 24 + padded.length); data.copy(result, 28 + padded.length);
    return result;
};

const setup = async (page: Page) => {
    let counting = false;
    const requests: string[] = [];
    await page.route('**/walk-fixture/*.json', route => route.fulfill(route.request().url().endsWith('/tileset.json') ? { json: {
        asset: { version: '1.1' }, geometricError: 100,
        root: { boundingVolume: { box: [0, 0, 0, 32, 0, 0, 0, 32, 0, 0, 0, 32] }, geometricError: 100,
            children: [0, 4, 20].map((z, i) => ({
                boundingVolume: { box: [0, -z, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.01] }, geometricError: 0,
                content: { uri: `${['floor', 'rear', 'far'][i]}.glb` }
            })) }
    } } : { status: 404, body: 'no sidecar' }));
    await page.route('**/walk-fixture/*.glb', route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
        if (counting) requests.push(name);
        return route.fulfill({ body: plane(name === 'rear.glb' ? 4 : name === 'far.glb' ? 20 : 0), contentType: 'model/gltf-binary' });
    });
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=walk-fixture%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.rootTile && !(window as any).viewer.observer.get('ui.spinner'));
    // Start the isolated manager looking upward before its first traversal. Startup framing
    // of a newly opened scene is deliberately outside this offscreen-loading regression.
    await page.evaluate(async () => {
        const v = (window as any).viewer, old = v.tileManager;
        const Manager = old.constructor, V = v.camera.getPosition().constructor;
        old.destroy(); v.tileManager = null;
        const manager = new Manager({ app: v.app, camera: v.camera, parent: v.sceneContentRoot, onChange: () => v.renderNextFrame() });
        await manager.load(new URL('/walk-fixture/tileset.json', location.href).href);
        v.cameraControls.reset(new V(0, 11.75, -0.001), new V(0, 1.75, 0));
        v.observer.set('camera.mode', 'orbit');
        v.tileManager = manager;
        manager.update();
        v.renderNextFrame();
    });
    counting = true;
    return requests;
};

test('interior mode builds only the 360 sphere (never loads frustum outside it), expands with radius, and releases pins on exit', async ({ page }) => {
    const requests = await setup(page);
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getWalkStreamingStats())).toBeNull();
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getVisibleMeshInstances().length)).toBe(0);
    expect(requests).toEqual([]);
    // Entering walk navigation keeps the default coarsest-first priority.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'walk'));
    await page.evaluate(() => { const v = (window as any).viewer; for (let i = 0; i < 3; i++) v.update(1 / 60); });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.tilePriority'))).toBe('default');
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getWalkStreamingStats())).toBeNull();

    // Enabling Interior viewing (`walk`) builds the full 360° sphere around the camera (even looking upward)
    // and ignores tiles outside the sphere even if they lie directly in front of the camera.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.tilePriority', 'walk'));
    await page.waitForFunction(() => {
        const m = (window as any).viewer.tileManager;
        return m.rootTile.children[0].state === 'ready' && m.rootTile.children[1].state === 'ready' && m.getWalkStreamingStats()?.support > 0;
    });
    const result = await page.evaluate(() => {
        const v = (window as any).viewer, m = v.tileManager, V = v.camera.getPosition().constructor;
        const hit = v.probeWalkSurface(new V(0, 2, 0), new V(0, -1, 0), 3);
        return { visible: m.getVisibleMeshInstances().length, collision: m.getWalkMeshInstances().length,
            rendered: m.rootTile.children[0].entity.enabled, rearRendered: m.rootTile.children[1].entity.enabled,
            floorY: hit?.point.y, height: v.cameraControls.getPosition().y,
            focusDirection: m.focusDirection,
            stats: m.getWalkStreamingStats() };
    });
    expect(requests).toContain('floor.glb'); expect(requests).toContain('rear.glb'); expect(requests).not.toContain('far.glb');
    expect(result.visible).toBeGreaterThan(0); expect(result.rendered).toBe(true); expect(result.rearRendered).toBe(true);
    expect(result.focusDirection).toBeNull();
    expect(result.collision).toBeGreaterThan(0); expect(result.floorY).toBeCloseTo(0, 5); expect(result.height).toBeCloseTo(1.75, 4);
    expect(result.stats.prefetchBytes).toBeLessThanOrEqual(result.stats.reserveBytes);

    // Point camera straight toward far.glb (z=20) while radius is 8 m: frustum must NOT load far.glb.
    await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.cameraControls.reset(new V(0, 0, 20), new V(0, 1.75, 0));
        v.cameraControls.mode = 'walk';
        v.update(1 / 60);
    });
    expect(requests).not.toContain('far.glb');
    expect(await page.evaluate(() => (window as any).viewer.tileManager.rootTile.children[2].state)).toBe('unloaded');

    // Increasing interiorRadius past 20 m brings far.glb inside the sphere and loads it.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.interiorRadius', 22));
    await page.waitForFunction(() => (window as any).viewer.tileManager.rootTile.children[2].state === 'ready');
    expect(requests).toContain('far.glb');
    await page.evaluate(() => (window as any).viewer.observer.set('camera.interiorRadius', 8));

    const floorRequests = requests.filter(name => name === 'floor.glb').length;
    await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.cameraControls.reset(new V(0, -10, 0), new V(0, 1.75, 0));
        v.cameraControls.mode = 'walk';
        v.renderNextFrame();
    });
    await page.waitForFunction(() => (window as any).viewer.tileManager.rootTile.children[0].selected);
    expect(requests.filter(name => name === 'floor.glb').length).toBe(floorRequests);
    await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.cameraControls.reset(new V(0, 11.75, -0.001), new V(0, 1.75, 0));
        v.cameraControls.mode = 'walk';
        v.tileManager.maxCachedBytes = 1;
    });
    await page.waitForFunction(() => (window as any).viewer.tileManager.getStats().bytesBudget === 1);
    expect(await page.evaluate(() => (window as any).viewer.tileManager.rootTile.children[0].state)).toBe('ready');
    // Returning to coarsest-first releases interior pins and unloads offscreen tiles under memory pressure.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.tilePriority', 'default'));
    await page.waitForFunction(() => (window as any).viewer.tileManager.getWalkStreamingStats() === null);
    await page.waitForFunction(() => (window as any).viewer.tileManager.rootTile.children[0].state === 'unloaded');
});

test('interior viewing is selectable across orbit/fly/walk, exposes sphere radius, and never sets an ahead sphere', async ({ page }) => {
    await setup(page);
    await page.evaluate(() => { (window as any).viewer.observer.set('camera.tilePriority', 'cursor'); });
    await page.locator('#info-button').click();
    const info = page.locator('.info-panel-parent:not([hidden])');
    await info.getByText('Additional', { exact: true }).click();
    const policy = info.locator('.panel-option').filter({ hasText: 'Tile loading order' });
    const choose = async (id: string) => {
        await policy.locator('.pcui-select-input-value').click();
        await policy.locator(`[id="${id}"]`).click();
    };
    await expect(info.locator('.tile-order-note')).toHaveCount(0);
    await expect(info.locator('.walk-tile-illustration')).toHaveCount(0);
    // Entering walk keeps the user's selected loading order (cursor).
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'walk'));
    await page.evaluate(() => { const v = (window as any).viewer; for (let i = 0; i < 3; i++) v.update(1 / 60); });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.tilePriority'))).toBe('cursor');
    expect(await page.evaluate(() => (window as any).viewer.tileManager.getWalkStreamingStats())).toBeNull();
    // Interior viewing (`walk`) is available in walk, fly, and orbit modes.
    await expect(policy.locator('[id="walk"]')).not.toHaveClass(/pcui-disabled/);
    await expect(policy.locator('[id="surface"]')).toHaveClass(/pcui-disabled/);
    await choose('walk');
    await expect(info.locator('.walk-tile-illustration')).toBeVisible();
    await expect(info.locator('.panel-option').filter({ hasText: 'Interior sphere radius (m)' })).toBeVisible();
    await page.waitForFunction(() => (window as any).viewer.observer.get('camera.tilePriority') === 'walk' &&
        (window as any).viewer.tileManager.getWalkStreamingStats() !== null);

    // Switching to fly and orbit keeps Interior viewing active, without underfoot walk support.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'fly'));
    await page.evaluate(() => { const v = (window as any).viewer; for (let i = 0; i < 3; i++) v.update(1 / 60); });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.tilePriority'))).toBe('walk');
    await expect(policy.locator('[id="walk"]')).not.toHaveClass(/pcui-disabled/);
    await expect(policy.locator('[id="surface"]')).toHaveClass(/pcui-disabled/);

    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'orbit'));
    await page.evaluate(() => { const v = (window as any).viewer; for (let i = 0; i < 3; i++) v.update(1 / 60); });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.tilePriority'))).toBe('walk');
    await expect(policy.locator('[id="walk"]')).not.toHaveClass(/pcui-disabled/);
    await expect(policy.locator('[id="surface"]')).not.toHaveClass(/pcui-disabled/);

    // Adjusting interior sphere radius updates the 360° sphere without creating an ahead sphere or walk support in orbit.
    await page.evaluate(() => {
        const v = (window as any).viewer;
        v.observer.set('camera.interiorRadius', 14);
        v.update(1 / 60);
    });
    const orbitInterior = await page.evaluate(() => (window as any).viewer.tileManager.getDebugWalkRegions());
    expect(orbitInterior?.region?.radius).toBe(14);
    expect(orbitInterior?.support).toBeNull();
    expect(orbitInterior?.ahead).toBeNull();

    // Selecting `surface` in orbit falls back to `foveated` in walk/fly and restores `surface` back in orbit.
    await choose('surface');
    await page.waitForFunction(() => (window as any).viewer.tileManager.getWalkStreamingStats() === null);
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'walk'));
    await page.waitForFunction(() => (window as any).viewer.observer.get('camera.tilePriority') === 'foveated');
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'orbit'));
    await page.waitForFunction(() => (window as any).viewer.observer.get('camera.tilePriority') === 'surface');

    // Recording a walk track in Interior viewing mode keeps support + 360° sphere (without ahead) for replay.
    await choose('walk');
    await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.observer.set('debug.tileRecording', true);
        v.cameraControls.reset(new V(0, 1.75, 1), new V(0, 1.75, 0));
        v.cameraControls.placeOnWalkSurface(new V(0, 0, 0));
        v.update(1 / 60);
        v.cameraControls.placeOnWalkSurface(new V(2, 0, 0));
        v.update(0.2);
        v.observer.set('debug.tileRecording', false);
    });
    await page.waitForFunction(() => (window as any).viewer.observer.get('debug.tileFreeze') === true);
    const walkDebug = await page.evaluate(() => {
        const v = (window as any).viewer;
        const regions = v.tileManager.getDebugWalkRegions();
        return {
            hasSupport: !!regions?.support && regions.support.radius > 0,
            hasRegion: !!regions?.region && regions.region.radius === 14,
            hasAhead: !!regions?.ahead,
            solidVisible: v.debugTileCameraSolid?.meshInstance?.visible ?? false
        };
    });
    expect(walkDebug.hasSupport).toBe(true);
    expect(walkDebug.hasRegion).toBe(true);
    expect(walkDebug.hasAhead).toBe(false);
    expect(walkDebug.solidVisible).toBe(true);
    await page.evaluate(() => (window as any).viewer.exitTileDebugMode());
});
