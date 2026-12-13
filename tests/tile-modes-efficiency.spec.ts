import { expect, test, type Page } from '@playwright/test';

const DISCRETE_LOD = 'models/3d-tiles/1.0/TilesetWithDiscreteLOD/tileset.json';
const ORTHO_2D = 'ortho-stage0/heritage-2d-1024.3tz';

const buildBoxGlb = (cx = 0, cy = 0, cz = 0) => {
    const data = Buffer.alloc(108);
    const positions = [
        cx - 1, cy - 1, cz,
        cx + 1, cy - 1, cz,
        cx + 1, cy + 1, cz,
        cx - 1, cy + 1, cz
    ];
    positions.forEach((value, i) => data.writeFloatLE(value, i * 4));
    for (let i = 0; i < 4; i++) data.writeFloatLE(1, 48 + i * 12 + 8);
    [0, 1, 2, 0, 2, 3].forEach((value, i) => data.writeUInt16LE(value, 96 + i * 2));
    const document = {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
        buffers: [{ byteLength: 108 }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 48 },
            { buffer: 0, byteOffset: 48, byteLength: 48 },
            { buffer: 0, byteOffset: 96, byteLength: 12 }
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [cx - 1, cy - 1, cz], max: [cx + 1, cy + 1, cz] },
            { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
            { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }
        ]
    };
    const json = Buffer.from(JSON.stringify(document));
    const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 32);
    json.copy(padded);
    const result = Buffer.alloc(28 + padded.length + data.length);
    result.writeUInt32LE(0x46546c67, 0);
    result.writeUInt32LE(2, 4);
    result.writeUInt32LE(result.length, 8);
    result.writeUInt32LE(padded.length, 12);
    result.writeUInt32LE(0x4e4f534a, 16);
    padded.copy(result, 20);
    result.writeUInt32LE(data.length, 20 + padded.length);
    result.writeUInt32LE(0x004e4942, 24 + padded.length);
    data.copy(result, 28 + padded.length);
    return result;
};

const pumpFrames = (page: Page, count: number) => page.evaluate(async (n) => {
    const v = (window as any).viewer;
    for (let i = 0; i < n; i++) {
        v.renderNextFrame();
        v.app.tick(performance.now());
        await new Promise(resolve => setTimeout(resolve, 16));
    }
}, count);

const resourceAvailable = async (page: Page, resourcePath: string) => {
    try {
        const res = await page.request.head(resourcePath);
        return res.ok();
    } catch {
        return false;
    }
};

test.describe.configure({ timeout: 60000 });

test('stats windows (MiniStats + tile HUD + App.stats) report accurate telemetry across 3D modes', async ({ page }) => {
    const glb = buildBoxGlb(0, 0, 0);
    await page.route('**/stats-fixture/*.json', route => route.fulfill(
        route.request().url().endsWith('/tileset.json') ? {
            json: {
                asset: { version: '1.1' },
                geometricError: 100,
                root: {
                    boundingVolume: { box: [0, 0, 0, 12, 0, 0, 0, 12, 0, 0, 0, 12] },
                    geometricError: 50,
                    refine: 'ADD',
                    children: ['a.glb', 'b.glb', 'c.glb'].map((uri, i) => ({
                        boundingVolume: { box: [(i - 1) * 4, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
                        geometricError: 0,
                        content: { uri }
                    }))
                }
            }
        } : { status: 404, body: 'no sidecar' }
    ));
    await page.route('**/stats-fixture/*.glb', route => route.fulfill({
        body: glb,
        contentType: 'model/gltf-binary'
    }));

    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&lang=en&load=stats-fixture%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.getTileStats()?.ready === 3);

    await page.evaluate(() => {
        const v = (window as any).viewer;
        // Place all three test tiles within the 8 m sphere. The initial framing
        // is outside it, where the interior traversal correctly stops at the root.
        const V = v.camera.getPosition().constructor;
        const center = v.sceneBounds.center;
        v.cameraControls.reset(center.clone(), new V(center.x, center.y, center.z + 5));
        v.observer.set('debug.stats', true);
        v.observer.set('debug.tileDebug', true);
        v.renderNextFrame();
    });
    await pumpFrames(page, 6);

    const miniStats = page.locator('#mini-stats');
    await expect(miniStats).toBeVisible();
    const hud = page.locator('#tile-debug-hud');
    await expect(hud).toBeVisible();

    const expectedOrders: Array<[string, string]> = [
        ['default', 'Coarsest first'],
        ['foveated', 'Center of view first'],
        ['cursor', 'Under the cursor first'],
        ['surface', 'Around the grab point first'],
        ['walk', 'Interior viewing']
    ];
    for (const [priority, label] of expectedOrders) {
        await page.evaluate((p) => {
            const v = (window as any).viewer;
            v.observer.set('camera.tilePriority', p);
            v.renderNextFrame();
        }, priority);
        await pumpFrames(page, 3);
        const text = await hud.textContent();
        expect(text).toContain(`Tile loading order: ${label}`);
        expect(text).toContain('ready 3');
        expect(text).toContain('failed 0');
    }

    const metrics = await page.evaluate(() => {
        const v = (window as any).viewer;
        const ts = v.getTileStats();
        const appStats = v.app.stats;
        return {
            ready: ts.ready,
            selected: ts.selected,
            failed: ts.failed,
            traversalMs: ts.traversalMs,
            nodesVisited: ts.nodesVisited,
            drawCalls: appStats.drawCalls.total,
            vramTex: appStats.vram.tex,
            vramVb: appStats.vram.vb,
            miniStatsEnabled: v.miniStats.enabled
        };
    });
    expect(metrics.ready).toBe(3);
    expect(metrics.selected).toBeGreaterThan(0);
    expect(metrics.failed).toBe(0);
    expect(metrics.traversalMs).toBeGreaterThanOrEqual(0);
    expect(metrics.nodesVisited).toBeGreaterThanOrEqual(4);
    expect(metrics.drawCalls).toBeGreaterThan(0);
    expect(metrics.vramVb).toBeGreaterThan(0);
    expect(metrics.miniStatsEnabled).toBe(true);
});

test('3D priority efficiency: foveated and cursor strictly load their target zone before peripheral tiles', async ({ browser }) => {
    const rootGlb = buildBoxGlb(0, 0, 0);
    const centerGlb = buildBoxGlb(0, 0, 0);
    const cornerGlb = buildBoxGlb(5, 0, 0);

    const runPriorityPass = async (priority: 'foveated' | 'cursor') => {
        const page = await browser.newPage();
        const requests: string[] = [];

        await page.route(`**/priority-${priority}/*.json`, route => route.fulfill(
            route.request().url().endsWith('/tileset.json') ? {
                json: {
                    asset: { version: '1.1' },
                    geometricError: 200,
                    root: {
                        boundingVolume: { box: [2.5, 0, 0, 30, 0, 0, 0, 30, 0, 0, 0, 30] },
                        geometricError: 0.25,
                        refine: 'REPLACE',
                        content: { uri: 'root.glb' },
                        children: [
                            {
                                boundingVolume: { box: [0, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5] },
                                geometricError: 0,
                                content: { uri: 'center.glb' }
                            },
                            {
                                boundingVolume: { box: [5, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5] },
                                geometricError: 0,
                                content: { uri: 'corner.glb' }
                            }
                        ]
                    }
                }
            } : { status: 404, body: 'no sidecar' }
        ));

        await page.route(`**/priority-${priority}/*.glb`, (route) => {
            const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
            requests.push(name);
            const body = name === 'corner.glb' ? cornerGlb : (name === 'center.glb' ? centerGlb : rootGlb);
            return route.fulfill({
                body,
                contentType: 'model/gltf-binary',
                headers: { 'cache-control': 'no-store' }
            });
        });

        await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
        await page.goto(`/?webgl&lang=en&load=priority-${priority}%2Ftileset.json`);
        await page.waitForFunction(() => (window as any).viewer?.tileManager?.rootTile?.state === 'ready');
        expect(requests).toEqual(['root.glb']);

        await page.evaluate((mode) => {
            const v = (window as any).viewer;
            const V = v.camera.getPosition().constructor;
            const queue = (v.tileManager as any).queue;
            v.observer.set('camera.tilePriority', mode);
            queue.maxConcurrent = 1;
            queue.setPaused(true);
            const c0 = v.tileManager.rootTile.children[0].obb.center;
            const c1 = v.tileManager.rootTile.children[1].obb.center;
            // Distance 10u: root SSE > 16px refines, while center (0) stays inside the focus cone and corner (5) stays peripheral inside frustum.
            v.cameraControls.reset(c0, new V(c0.x, c0.y, c0.z + 10));
            v.fitCameraClipPlanes();
            v.renderNextFrame();
            v.app.tick(performance.now());
            if (mode === 'cursor') {
                const cornerScreen = v.fragmentWorldToCssScreen(c1);
                const rect = v.canvas.getBoundingClientRect();
                v.canvas.dispatchEvent(new PointerEvent('pointermove', {
                    clientX: rect.left + cornerScreen.x,
                    clientY: rect.top + cornerScreen.y,
                    pointerType: 'mouse',
                    bubbles: true
                }));
            }
            // Refresh focusDirection and children's `central` flags BEFORE dispatching the paused queue.
            v.renderNextFrame();
            v.app.tick(performance.now());
            v.renderNextFrame();
            v.app.tick(performance.now());
            queue.setPaused(false);
        }, priority);

        await expect.poll(async () => {
            await pumpFrames(page, 1);
            return page.evaluate(() => {
                const v = (window as any).viewer;
                const ts = v.getTileStats();
                const kids = v.tileManager.rootTile.children.map((k: any) => ({
                    uri: k.contentUris[0]?.split('/').at(-1),
                    state: k.state,
                    central: k.central,
                    inFrustum: k.inFrustum
                }));
                if (kids.every((k: any) => k.state === 'ready')) return 'READY';
                return JSON.stringify({ ts: { ready: ts?.ready, loading: ts?.loading, queued: ts?.queued }, kids });
            });
        }, { timeout: 15000 }).toBe('READY');

        await pumpFrames(page, 2);
        const zoneFlags = await page.evaluate(() => {
            const children = (window as any).viewer.tileManager.rootTile.children;
            return children.map((c: any) => ({ uri: c.contentUris[0], central: c.central }));
        });
        await page.close();
        return { order: requests.filter(r => r !== 'root.glb'), zoneFlags };
    };

    const fovRes = await runPriorityPass('foveated');
    expect(fovRes.order.indexOf('center.glb')).toBeLessThan(fovRes.order.indexOf('corner.glb'));
    expect(fovRes.zoneFlags.find((z: any) => z.uri.includes('center.glb')).central).toBe(true);
    expect(fovRes.zoneFlags.find((z: any) => z.uri.includes('corner.glb')).central).toBe(false);

    const curRes = await runPriorityPass('cursor');
    expect(curRes.order.indexOf('corner.glb')).toBeLessThan(curRes.order.indexOf('center.glb'));
    expect(curRes.zoneFlags.find((z: any) => z.uri.includes('corner.glb')).central).toBe(true);
    expect(curRes.zoneFlags.find((z: any) => z.uri.includes('center.glb')).central).toBe(false);
});

test('2D orthophoto mode efficiency & stats (`foveated` vs `cursor` vs `default`) on real 2D tileset', async ({ page }) => {
    test.skip(!(await resourceAvailable(page, ORTHO_2D)), '2D orthophoto archive not present');

    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto(`/?webgl&lang=en&load=${encodeURIComponent(ORTHO_2D)}`);
    await page.waitForFunction(() => {
        const v = (window as any).viewer;
        const s = v?.getTileStats?.();
        return v?.orthoCanvas && s && s.ready > 0 && s.loading === 0 && s.queued === 0;
    });

    await page.evaluate(() => {
        const v = (window as any).viewer;
        v.observer.set('camera.tilePriority', 'foveated');
        v.observer.set('debug.stats', true);
        v.observer.set('debug.tileDebug', true);
        v.orthoCanvas.nativeSize();
        v.orthoCanvas.panToNormalized(0.5, 0.5);
        v.renderNextFrame();
    });
    await page.waitForFunction(() => {
        const s = (window as any).viewer?.getTileStats?.();
        return s && s.loading === 0 && s.queued === 0 && s.selected > 1;
    });

    const hudText = await page.locator('#tile-debug-hud').textContent();
    expect(hudText).toContain('Tile loading order: Center of view first');
    expect(hudText).toContain('Navigation: 2D mode');
    await expect(page.locator('#mini-stats')).toBeVisible();

    const measureZone = async (mode: 'foveated' | 'cursor' | 'default', pointerFrac?: [number, number]) => {
        await page.evaluate(({ m, ptr }) => {
            const v = (window as any).viewer;
            v.observer.set('camera.tilePriority', m);
            if (ptr) {
                const rect = v.canvas.getBoundingClientRect();
                v.canvas.dispatchEvent(new PointerEvent('pointermove', {
                    clientX: rect.left + rect.width * ptr[0],
                    clientY: rect.top + rect.height * ptr[1],
                    pointerType: 'mouse',
                    bubbles: true
                }));
            }
            v.renderNextFrame();
            v.app.tick(performance.now());
        }, { m: mode, ptr: pointerFrac ?? null });
        await pumpFrames(page, 2);

        return page.evaluate(() => {
            const v = (window as any).viewer;
            const sel = v.tileManager.prevSelection ?? [];
            const central = sel.filter((t: any) => t.central).length;
            const peripheral = sel.length - central;
            const ts = v.getTileStats();
            return {
                total: sel.length,
                central,
                peripheral,
                failed: ts.failed,
                bytes: ts.bytes,
                budget: ts.bytesBudget,
                drawCalls: v.app.stats.drawCalls.total
            };
        });
    };

    const modeFoveated = await measureZone('foveated');
    expect(modeFoveated.total).toBeGreaterThan(2);
    expect(modeFoveated.central).toBeGreaterThan(0);
    expect(modeFoveated.peripheral).toBeGreaterThan(0);
    expect(modeFoveated.failed).toBe(0);
    expect(modeFoveated.bytes).toBeLessThanOrEqual(modeFoveated.budget);
    expect(modeFoveated.drawCalls).toBeGreaterThan(0);

    const modeCursor = await measureZone('cursor', [0.82, 0.2]);
    expect(modeCursor.central).toBeGreaterThan(0);
    expect(modeCursor.peripheral).toBeGreaterThan(0);

    const modeDefault = await measureZone('default');
    expect(modeDefault.central).toBe(modeDefault.total);
    expect(modeDefault.peripheral).toBe(0);
});

test('Kronstadt 3D discrete/photogrammetry HUD + stats baseline (if local asset exists)', async ({ page }) => {
    test.skip(!(await resourceAvailable(page, DISCRETE_LOD)), 'Discrete LOD sample not present');

    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto(`/?webgl&lang=en&load=${encodeURIComponent(DISCRETE_LOD)}`);
    await page.waitForFunction(() => {
        const s = (window as any).viewer?.getTileStats?.();
        return s && s.ready > 0 && s.loading === 0 && s.queued === 0;
    });

    const stats = await page.evaluate(() => {
        const v = (window as any).viewer;
        v.observer.set('debug.stats', true);
        v.renderNextFrame();
        v.app.tick(performance.now());
        const ts = v.getTileStats();
        return {
            ready: ts.ready,
            selected: ts.selected,
            failed: ts.failed,
            traversalMs: ts.traversalMs,
            drawCalls: v.app.stats.drawCalls.total
        };
    });
    expect(stats.ready).toBeGreaterThan(0);
    expect(stats.failed).toBe(0);
    expect(stats.drawCalls).toBeGreaterThan(0);
});

test('Walk mode efficiency: smooth forward motion preloads support and ahead path without floor stalls', async ({ page }) => {
    const tileGlb = buildBoxGlb(0, 0, 0);
    let counting = false;
    const loaded: string[] = [];

    await page.route('**/walk-eff/*.json', route => route.fulfill(
        route.request().url().endsWith('/tileset.json') ? {
            json: {
                asset: { version: '1.1' },
                geometricError: 100,
                root: {
                    boundingVolume: { box: [0, 0, 0, 40, 0, 0, 0, 40, 0, 0, 0, 40] },
                    geometricError: 100,
                    children: [
                        { boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.1] }, geometricError: 0, content: { uri: 'floor.glb' } },
                        { boundingVolume: { box: [0, -6, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.1] }, geometricError: 0, content: { uri: 'ahead.glb' } },
                        { boundingVolume: { box: [40, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.1] }, geometricError: 0, content: { uri: 'distant.glb' } }
                    ]
                }
            }
        } : { status: 404, body: 'no sidecar' }
    ));
    await page.route('**/walk-eff/*.glb', route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
        if (counting) loaded.push(name);
        return route.fulfill({
            body: tileGlb,
            contentType: 'model/gltf-binary',
            headers: { 'cache-control': 'no-store' }
        });
    });

    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&lang=en&load=walk-eff%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.rootTile && !(window as any).viewer.observer.get('ui.spinner'));

    await page.evaluate(async () => {
        const v = (window as any).viewer;
        const old = v.tileManager;
        const Manager = old.constructor;
        const V = v.camera.getPosition().constructor;
        old.destroy();
        v.tileManager = null;
        const manager = new Manager({ app: v.app, camera: v.camera, parent: v.sceneContentRoot, onChange: () => v.renderNextFrame() });
        await manager.load(new URL('/walk-eff/tileset.json', location.href).href);
        v.cameraControls.reset(new V(0, 1.75, 12), new V(0, 1.75, 0));
        v.observer.set('camera.mode', 'walk');
        v.observer.set('camera.tilePriority', 'walk');
        v.tileManager = manager;
        v.renderNextFrame();
        v.app.tick(performance.now());
    });
    counting = true;

    for (let z = 0.5; z <= 4; z += 0.5) {
        await page.evaluate((posZ) => {
            const v = (window as any).viewer;
            const V = v.camera.getPosition().constructor;
            v.cameraControls.reset(new V(0, 1.75, posZ + 12), new V(0, 1.75, posZ));
            v.cameraControls.mode = 'walk';
            v.renderNextFrame();
            v.app.tick(performance.now());
        }, z);
        await page.waitForTimeout(80);
    }

    await pumpFrames(page, 6);
    const walkState = await page.evaluate(() => {
        const v = (window as any).viewer;
        const kids = v.tileManager.rootTile.children.map((c: any) => ({
            uri: c.contentUris[0]?.split('/').at(-1),
            state: c.state
        }));
        return { walk: v.getTileStats()?.walk ?? null, kids };
    });
    expect(walkState.walk).not.toBeNull();
    expect(walkState.walk.support).toBeGreaterThan(0);
    expect(walkState.walk.prefetchBytes).toBeLessThanOrEqual(walkState.walk.reserveBytes);
    expect(walkState.kids.find((k: any) => k.uri === 'floor.glb')?.state).toBe('ready');
    expect(walkState.kids.find((k: any) => k.uri === 'ahead.glb')?.state).toBe('ready');
    expect(walkState.kids.find((k: any) => k.uri === 'distant.glb')?.state).toBe('unloaded');

    // Camera navigation and tile priority are independent. Orbit drops floor
    // support, whereas leaving the interior policy releases the whole region.
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'orbit'));
    await pumpFrames(page, 3);
    const orbit = await page.evaluate(() => {
        const v = (window as any).viewer;
        return { priority: v.observer.get('camera.tilePriority'), support: v.getTileStats().walk?.support };
    });
    expect(orbit).toEqual({ priority: 'walk', support: 0 });
    await page.evaluate(() => (window as any).viewer.observer.set('camera.tilePriority', 'default'));
    await page.waitForFunction(() => (window as any).viewer.getTileStats()?.walk == null);
});
