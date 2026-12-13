import { expect, test, type Page } from '@playwright/test';

type Scene = {
    layout: 'pair' | 'behind' | 'empty' | 'external';
    slots?: number;
    holdRear?: boolean;
    failRear?: boolean;
    lowMemory?: boolean;
};

// Use the actual manager and GLB parser. Control camera ticks and the order in
// which requests complete independently of the viewer's initial framing.
const setup = async (page: Page, scene: Scene) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.route('**/seed/*.json', route => route.fulfill(route.request().url().endsWith('/tileset.json') ? {
        json: { asset: { version: '1.1' }, geometricError: 0, root: {
            boundingVolume: { sphere: [0, 0, 0, 10] }, geometricError: 0, content: { uri: '/static/test-assets/BoxTextured.glb' }
        } }
    } : { status: 404, body: 'no settings' }));
    await page.goto('/?webgl&load=seed%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.rootTile && !(window as any).viewer.observer.get('ui.spinner'));

    await page.evaluate(async ({ layout, slots, holdRear, failRear, lowMemory }) => {
        const v = (window as any).viewer;
        const Manager = v.tileManager.constructor;
        v.tileManager.destroy();
        v.tileManager = null;
        const source = await (await fetch('/static/test-assets/BoxTextured.glb')).arrayBuffer();
        const box = (z: number, half = 0.5) => ({ box: [0, 0, z, half, 0, 0, 0, half, 0, 0, 0, half] });
        const child = (uri: string, z: number) => ({ geometricError: 0, boundingVolume: box(z), content: { uri } });
        const children = {
            pair: [child('front.glb', -4), child('rear.glb', 4)],
            behind: Array.from({ length: 16 }, (_, i) => child(`rear${i}.glb`, 4 + i * 0.2)),
            empty: [{ geometricError: 0, boundingVolume: box(-4) }],
            external: [child('rear.json', 4)]
        }[layout];
        const root = {
            geometricError: 100, boundingVolume: box(0, 32), refine: 'REPLACE', children,
            ...((layout === 'pair' || layout === 'empty') && { content: { uri: 'parent.glb' } })
        };
        const starts: string[] = [];
        const aborted: string[] = [];
        let release: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const provider = {
            resolve: (url: string, base: string) => new URL(url, base).href,
            fetch: async (url: string, options?: { signal?: AbortSignal }) => {
                const name = url.split('/').pop()!;
                if (name === 'tileset.json') return Response.json({ asset: { version: '1.1' }, geometricError: 100, root });
                starts.push(name);
                if (name.startsWith('rear')) {
                    options?.signal?.addEventListener('abort', () => aborted.push(name), { once: true });
                    // Return a late result even when the signal has been aborted.
                    if (holdRear) await gate;
                    if (failRear) return new Response(null, { status: 503 });
                }
                if (name.endsWith('.json')) return Response.json({
                    asset: { version: '1.1' }, geometricError: 0, root: child('nested.glb', 4)
                });
                return new Response(source);
            }
        };
        const manager = new Manager({
            app: v.app, camera: v.camera, parent: v.app.root, onChange: () => {},
            resourceProvider: provider, maxConcurrent: slots,
            maxCachedBytes: lowMemory ? source.byteLength * 2 : undefined,
            sourceFrame: { position: [0, 0, 0], scale: [1, 1, 1], rotation: [0, 0, 0, 1] }
        });
        await manager.load(new URL('/fixture/tileset.json', location.href).href);
        (window as any).fixture = { manager, starts, aborted, release: release! };
    }, scene);
};

const tick = (page: Page, radius: number | null = 8, yaw = 0) => page.evaluate(({ radius, yaw }) => {
    const { viewer: v, fixture: f } = window as any;
    v.camera.setPosition(0, 0, 0);
    v.camera.setEulerAngles(0, yaw, 0);
    f.manager.update(radius === null ? undefined : {
        metersPerSceneUnit: 1, eyeHeight: 1.75, deltaTime: 0.2, regionRadiusMeters: radius, includeSupport: false
    });
    const stats = f.manager.getStats();
    return {
        started: f.starts as string[], aborted: f.aborted as string[], queued: stats.queued, ready: stats.ready,
        bytes: stats.bytes, budget: stats.bytesBudget, prefetch: stats.walk?.prefetchBytes,
        selected: f.manager.prevSelection.map((t: any) => t.contentUris[0].split('/').pop()) as string[],
        external: !!f.manager.rootTile.children[0].externalRoot
    };
}, { radius, yaw });

const release = (page: Page) => page.evaluate(() => (window as any).fixture.release());
const idle = (page: Page) => page.waitForFunction(() => {
    const queue = (window as any).fixture.manager.queue;
    return !queue.pending && !queue.running;
});

test('delayed rear detail never blocks the front of a REPLACE group, even with one slot', async ({ page }) => {
    await setup(page, { layout: 'pair', slots: 1, holdRear: true });
    await tick(page);
    await page.waitForFunction(() => (window as any).fixture.starts.includes('rear.glb'));
    const front = await tick(page);
    expect(front.started.at(-1)).toBe('rear.glb');
    expect(front.selected).toEqual(['front.glb']);
    expect((await tick(page, 8, 180)).selected).toEqual(['parent.glb']);
    await release(page);
    await idle(page);
    const back = await tick(page, 8, 180);
    expect(back.aborted).toEqual([]);
    expect(back.selected).toContain('rear.glb');
    expect(back.selected).not.toContain('parent.glb');
    expect(back.started).toHaveLength(3);
});

test('a failed rear tile only requires fallback when the camera turns toward it', async ({ page }) => {
    await setup(page, { layout: 'pair', failRear: true });
    await tick(page);
    await idle(page);
    expect((await tick(page)).selected).toEqual(['front.glb']);
    expect((await tick(page, 8, 180)).selected).toEqual(['parent.glb']);
});

test('shrinking the sphere drops queued tiles and discards the late response', async ({ page }) => {
    await setup(page, { layout: 'behind', holdRear: true });
    expect((await tick(page)).queued).toBeGreaterThan(0);
    expect((await tick(page, 2)).queued).toBe(0);
    await release(page);
    await idle(page);
    const state = await tick(page, 2);
    expect(state.started).toHaveLength(1);
    expect(state.aborted).toEqual(state.started);
    expect(state.ready).toBe(0);
    expect(state.bytes).toBe(0);
});

test('exiting interior mode cancels external JSON and ignores a late subtree', async ({ page }) => {
    await setup(page, { layout: 'external', holdRear: true });
    expect((await tick(page)).started).toEqual(['rear.json']);
    await tick(page, null);
    await release(page);
    await idle(page);
    const state = await tick(page, null);
    expect(state.external).toBe(false);
    expect(state.aborted).toEqual(['rear.json']);
    expect(state.ready).toBe(0);
});

test('offscreen work respects the memory reserve and releases tiles under pressure', async ({ page }) => {
    await setup(page, { layout: 'behind', lowMemory: true });
    expect((await tick(page)).started).toEqual([]);
    await page.evaluate(() => { (window as any).fixture.manager.maxCachedBytes = 64 * 1024 * 1024; });
    await tick(page);
    await idle(page);
    const normal = await tick(page);
    expect(normal.prefetch).toBeGreaterThan(0);
    expect(normal.prefetch).toBeLessThanOrEqual(normal.budget * 0.15);
    await page.evaluate(() => { (window as any).fixture.manager.maxCachedBytes = 1; });
    const limited = await tick(page);
    expect(limited.bytes).toBeLessThanOrEqual(limited.budget);
    expect(limited.selected).toEqual([]);
});

test('an empty child inside the sphere keeps its nearest ready REPLACE parent', async ({ page }) => {
    await setup(page, { layout: 'empty' });
    await tick(page, null);
    await idle(page);
    expect((await tick(page)).selected).toEqual(['parent.glb']);
    expect((await tick(page, 2)).selected).toEqual([]);
});
