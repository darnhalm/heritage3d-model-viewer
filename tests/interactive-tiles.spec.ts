import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { TileRequestQueue } from '../src/tiles/tile-request-queue';

const tile = (error: number, used = 1): any => ({ error, depth: 1, central: false, inFrustum: true, distance: 10, lastUsedFrame: used });

test('a bounded queue keeps the best current candidates and preserves mandatory walking support', () => {
    const queue = new TileRequestQueue(1);
    queue.setPaused(true); queue.setFrame(1);
    const stale = tile(100, 0), far = tile(1), near = tile(10), support = { ...tile(0), walkPriority: 'support' };
    for (const value of [stale, far, near]) queue.push({ tile: value, run: async () => {} });
    expect(queue.accepts(tile(0), 3)).toBe(false);
    expect(queue.accepts(support, 3)).toBe(true);
    queue.push({ tile: support, run: async () => {} });
    expect(queue.trim(3).map(entry => entry.tile)).toEqual([stale]);
    const selected: any[] = [];
    queue.remove((value) => { selected.push(value); return false; });
    expect(selected).toEqual([support, near, far]);
});

test('interactive octrees hold refinement during camera motion, resume after settling and bound background work', async ({ page }) => {
    const glb = await readFile('static/test-assets/BoxTextured.glb');
    await page.route('**/interactive-fixture/tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 100,
        root: { boundingVolume: { box: [0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4] }, geometricError: 100,
            content: { uri: 'root.glb' } }
    } }));
    await page.route('**/interactive-fixture/root.glb', route => route.fulfill({ body: glb, contentType: 'model/gltf-binary' }));
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=interactive-fixture%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getStats().ready > 0);
    await page.evaluate(async (data) => {
        const v = (window as any).viewer, old = v.tileManager, Manager = old.constructor;
        const bytes = Uint8Array.from(data);
        const provider = {
            resolve: (uri: string, base: string) => new URL(uri, base).href,
            fetch: async (url: string) => {
                if (url.endsWith('tileset.json')) return Response.json({ asset: { version: '1.1' }, geometricError: 100,
                    root: { boundingVolume: { box: [0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4] }, geometricError: 100, refine: 'ADD',
                        content: { uri: 'nodes/{level}-{x}-{y}-{z}.glb' }, implicitTiling: { subdivisionScheme: 'OCTREE', subtreeLevels: 1,
                            availableLevels: 6, subtrees: { uri: 'subtrees/{level}-{x}-{y}-{z}.subtree' } } } });
                if (url.endsWith('.subtree')) {
                    const level = Number(/subtrees\/(\d+)-/.exec(url)![1]);
                    const json = new TextEncoder().encode(JSON.stringify({ tileAvailability: { constant: 1 }, contentAvailability: [{ constant: 1 }], childSubtreeAvailability: { constant: level < 5 ? 1 : 0 } }));
                    const length = Math.ceil(json.length / 8) * 8;
                    const buffer = new ArrayBuffer(24 + length), view = new DataView(buffer), result = new Uint8Array(buffer);
                    result.set([0x73, 0x75, 0x62, 0x74]); view.setUint32(4, 1, true); view.setUint32(8, length, true);
                    result.fill(32, 24); result.set(json, 24);
                    return new Response(buffer);

                }
                await new Promise(resolve => setTimeout(resolve, 35));
                return new Response(bytes, { headers: { 'content-type': 'model/gltf-binary' } });
            }
        };
        const manager = new Manager({ app: v.app, camera: v.camera, parent: v.sceneContentRoot, onChange: () => v.renderNextFrame(),
            resourceProvider: provider, maxConcurrent: 2, maxPendingRequests: 12, interactiveLoading: { settleMs: 220,
                hierarchyBudgetMs: 3, queueHighWater: 12, queueLowWater: 4, starvationMs: 1500, starvationRequests: 2 } });
        manager.root.enabled = false;
        await manager.load('https://fixture.test/tileset.json');
        await manager.prepareReplacement(new AbortController().signal);
        const before = manager.rootTile.children.length;
        for (let i = 0; i < 4; i++) manager.update();
        if (manager.rootTile.children.length !== before) throw new Error('Hidden replacement grew its tree');
        old.destroy(); v.tileManager = manager; manager.root.enabled = true;
        v.cameraControls.enabled = false; v.camera.setPosition(0, 3, 6); v.camera.lookAt(0, 0, 0); v.renderNextFrame();
    }, [...glb]);
    await page.waitForFunction(() => (window as any).viewer.tileManager.getStats().ready >= 4);
    const samples = await page.evaluate(async () => {
        const v = (window as any).viewer, frames = [];
        for (let i = 0; i < 36; i++) {
            v.camera.setPosition(i * 0.05, 3, 6); v.camera.lookAt(0, 0, 0); v.renderNextFrame();
            await new Promise(requestAnimationFrame);
            frames.push({ ...v.tileManager.getStats() });
        }
        return frames;
    });
    expect(samples.filter(s => s.refinement === 'hold').length).toBeGreaterThan(24);
    expect(Math.max(...samples.map(s => s.contentPending))).toBeLessThanOrEqual(12);
    expect(Math.max(...samples.map(s => s.hierarchyRunning))).toBeLessThanOrEqual(2);
    const atStop = samples.at(-1)!.ready;
    await page.waitForFunction(count => {
        const stats = (window as any).viewer.tileManager.getStats();
        return stats.refinement === 'full' && stats.ready > count;
    }, atStop);
});

test('interactive hierarchy expands coarse coverage before deep corners and prioritizes the view within a level', async ({ page }) => {
    const glb = await readFile('static/test-assets/BoxTextured.glb');
    await page.route('**/priority-fixture/tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { sphere: [0, 0, 0, 2] }, geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' } }
    } }));
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=priority-fixture%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getStats().ready > 0);
    const order = await page.evaluate(async (data) => {
        const v = (window as any).viewer, old = v.tileManager, Manager = old.constructor;
        const starts: string[] = [], bytes = Uint8Array.from(data);
        const provider = {
            resolve: (uri: string, base: string) => new URL(uri, base).href,
            fetch: async (url: string) => {
                if (url.endsWith('tileset.json')) return Response.json({ asset: { version: '1.1' }, geometricError: 100,
                    root: { boundingVolume: { box: [0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8] }, geometricError: 100, refine: 'ADD',
                        content: { uri: 'nodes/{level}-{x}-{y}-{z}.glb' }, implicitTiling: { subdivisionScheme: 'OCTREE', subtreeLevels: 1,
                            availableLevels: 4, subtrees: { uri: 'subtrees/{level}-{x}-{y}-{z}.subtree' } } } });
                if (url.endsWith('.subtree')) {
                    starts.push(new URL(url).pathname);
                    const level = Number(/subtrees\/(\d+)-/.exec(url)![1]);
                    await new Promise(resolve => setTimeout(resolve, 50));
                    const json = new TextEncoder().encode(JSON.stringify({ tileAvailability: { constant: 1 }, contentAvailability: [{ constant: 1 }], childSubtreeAvailability: { constant: level < 3 ? 1 : 0 } }));
                    const length = Math.ceil(json.length / 8) * 8;
                    const buffer = new ArrayBuffer(24 + length), view = new DataView(buffer), result = new Uint8Array(buffer);
                    result.set([0x73, 0x75, 0x62, 0x74]); view.setUint32(4, 1, true); view.setUint32(8, length, true);
                    result.fill(32, 24); result.set(json, 24);
                    return new Response(buffer);
                }
                return new Response(bytes, { headers: { 'content-type': 'model/gltf-binary' } });
            }
        };
        const manager = new Manager({ app: v.app, camera: v.camera, parent: v.sceneContentRoot, onChange: () => v.renderNextFrame(),
            resourceProvider: provider, maxConcurrent: 1, maxPendingRequests: 12, interactiveLoading: { settleMs: 220,
                hierarchyBudgetMs: 3, queueHighWater: 12, queueLowWater: 4 } });
        manager.root.enabled = false;
        await manager.load('https://priority.test/tileset.json');
        await manager.prepareReplacement(new AbortController().signal);
        starts.length = 0;
        old.destroy(); v.tileManager = manager; manager.root.enabled = true;
        v.cameraControls.enabled = false; v.camera.camera.farClip = 200;
        v.camera.setPosition(20, 20, 20); v.camera.lookAt(4, 4, 4);
        manager.focusDirection = v.camera.forward.clone();
        manager.update();
        for (let i = 0; i < 120 && starts.length < 4; i++) await new Promise(requestAnimationFrame);
        return starts.slice(0, 4);
    }, [...glb]);
    expect(order[0]).toBe('/subtrees/1-1-0-1.subtree');
    expect(order).toHaveLength(4);
    expect(order.every(path => path.startsWith('/subtrees/1-'))).toBe(true);
});
