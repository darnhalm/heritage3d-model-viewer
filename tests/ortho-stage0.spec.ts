import { expect, test } from '@playwright/test';

// Requires generated archives and the Range-capable server/dev.mjs.
test.skip(!process.env.ORTHO_STAGE0, 'Run the local 2D fixture experiment explicitly');
for (const mobile of [false, true]) {
    for (const size of [512, 1024]) {
        test(`heritage-2d ${size} ${mobile ? 'mobile' : 'desktop'}`, async ({ browser }, testInfo) => {
            const page = await browser.newPage({
                viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
                deviceScaleFactor: mobile ? 2 : 1, hasTouch: mobile, isMobile: mobile
            });
            const errors: string[] = [];
            const ranges: number[] = [];
            page.on('pageerror', e => errors.push(e.message));
            page.on('console', m => { if (m.type() === 'error') console.log(m.text().slice(0, 220)); });
            page.on('response', r => {
                if (!new URL(r.url()).pathname.endsWith('.3tz')) return;
                if (r.status() === 206) ranges.push(Number(r.headers()['content-length']));
                else if (r.request().method() === 'GET') errors.push('Non-range GET ' + r.status());
            });
            await page.addInitScript(() => {
                localStorage.setItem('h3d.tour.v1.seen', '1');
                const watch = () => {
                    const v = (window as any).viewer;
                    if (!v?.tileManager?.getStats().selected) return requestAnimationFrame(watch);
                    (window as any).preview = {
                        ms: Math.round(performance.now()),
                        ranges: performance.getEntriesByType('resource')
                        .filter(e => new URL(e.name).pathname.endsWith('.3tz'))
                        .map(e => (e as PerformanceResourceTiming).encodedBodySize)
                    };
                };
                requestAnimationFrame(watch);
            });
            const base = process.env.ORTHO_STAGE0;
            await page.goto(`${base}/?webgl&load=ortho-stage0%2Fheritage-2d-${size}.3tz`);
            const state = () => page.evaluate(() => {
                const v = (window as any).viewer;
                const s = v?.tileManager?.getStats();
                return { error: v?.observer.get('ui.error'), mode: v?.cameraControls.mode,
                    ready: s?.ready, selected: s?.selected, failed: s?.failed, bytes: s?.bytes,
                    budget: s?.bytesBudget, depth: s?.maxSelectedDepth, pending: s?.loading + s?.queued,
                    height: v?.camera.camera.orthoHeight, distance: v?.camera.getPosition().z,
                    viewport: v?.renderResolution(), time: Math.round(performance.now()) };
            });
            await expect.poll(async () => {
                const s = await state();
                return s.error || s.selected > 0 || errors.join();
            }).toBe(true);
            await page.waitForFunction(() => (window as any).preview);
            console.log('Preview', await page.evaluate(() => (window as any).preview));
            await expect.poll(async () => (await state()).depth).toBeGreaterThan(0);
            await expect.poll(async () => (await state()).pending).toBe(0);
            const start = await state();
            expect(start.mode).toBe('2d');
            expect(start.failed).toBe(0);
            expect(ranges.length).toBeGreaterThan(0);
            expect(start.viewport.height).toBe(mobile ? 1688 : 800);
            await page.screenshot({ path: testInfo.outputPath('fit.png') });
            for (const id of ['info', 'hd', 'fragment', 'fit-screen', 'fullscreen',
                ...(mobile ? [] : ['measurement', 'view', 'camera-mode'])]) {
                await expect(page.locator(`#${id}-button`)).toBeVisible();
            }
            await page.locator('#hd-button').click();
            await expect.poll(async () => (await state()).viewport.height).toBeLessThan(start.viewport.height);
            await page.locator('#fragment-button').click();
            await expect.poll(() => page.evaluate(() => (window as any).viewer.observer.get('fragment.selecting'))).toBe(true);
            await page.locator('#fragment-button').click();
            await page.evaluate(() => (window as any).viewer.resetFragmentView());
            if (!mobile) {
                await page.locator('#camera-mode-button').click();
                await expect.poll(async () => (await state()).mode).toBe('orbit');
                await page.locator('#camera-mode-button').click();
                await expect.poll(async () => (await state()).mode).toBe('fly');
                await page.locator('#camera-mode-button').click();
                await expect.poll(() => page.evaluate(() => (window as any).viewer.observer.get('ui.walkPlacement'))).toBe(true);
                await page.locator('#camera-mode-button').click();
                await expect.poll(async () => (await state()).mode).toBe('2d');
            }
            await page.evaluate(() => (window as any).viewer.showNativeImage());
            await expect.poll(async () => (await state()).mode).toBe('2d');
            await expect.poll(async () => (await state()).viewport.height).toBe(start.viewport.height);
            await expect.poll(async () => (await state()).depth).toBe(4);
            await expect.poll(async () => (await state()).pending).toBe(0);
            const native = await state();
            expect(native.height).toBeCloseTo(native.viewport.height * 0.00005, 6);
            expect(native.bytes).toBeLessThan(native.budget);
            const pick = () => page.evaluate(() => {
                const v = (window as any).viewer;
                return v.measurementController.pickSurfacePoint(v.canvas.clientWidth * 0.6, v.canvas.clientHeight * 0.45).toArray();
            });
            const before = await pick();
            await page.screenshot({ path: testInfo.outputPath('native.png') });
            const viewport = page.viewportSize()!;
            await page.mouse.move(viewport.width * 0.6, Math.round(viewport.height * 0.45));
            await page.mouse.wheel(0, -350);
            await expect.poll(async () => (await state()).height).toBeLessThan(native.height);
            const zoom = await state();
            expect(zoom.distance).toBeCloseTo(start.distance, 6);
            const after = await pick();
            after.forEach((x: number, i: number) => expect(x).toBeCloseTo(before[i], 4));
            await page.mouse.down();
            await page.mouse.move(viewport.width * 0.4, viewport.height * 0.45, { steps: 5 });
            await page.mouse.up();
            expect((await pick())[0]).toBeGreaterThan(after[0]);
            await page.locator('#fit-screen-button').click();
            expect((await state()).height).toBeCloseTo(start.height, 6);
            await page.locator('#ortho-zoom-button').click();
            await expect.poll(async () => (await state()).height).toBeCloseTo(native.height, 6);
            if (!mobile) await expect(page.locator('#ortho-minimap')).toBeVisible();
            await page.locator('#ortho-rotate-cw').click();
            await expect.poll(() => page.evaluate(() => (window as any).viewer.orthoCanvas.rotation)).toBe(90);
            await page.locator('#ortho-rotate-reset').click();
            await expect.poll(() => page.evaluate(() => (window as any).viewer.orthoCanvas.rotation)).toBe(0);
            await page.locator('#ortho-filter-button').click();
            await expect.poll(() => page.evaluate(() => (window as any).viewer.observer.get('scene.imageFilter'))).toBe('nearest');
            await page.locator('#ortho-filter-button').click();
            await page.locator('#ortho-filter-button').click();
            await expect.poll(() => page.evaluate(() => (window as any).viewer.observer.get('scene.imageFilter'))).toBe('auto');
            await page.locator('#fit-screen-button').click();
            if (!mobile && size === 512) {
                await page.evaluate(() => {
                    const file = 'static/test-assets/BoxTextured.glb';
                    (window as any).viewer.loadFiles([{ url: file, filename: file }], true);
                });
                await page.waitForFunction(() => (window as any).viewer.meshInstances.length > 0);
                expect(await page.evaluate(() => {
                    const v = (window as any).viewer;
                    return [v.cameraControls.mode, v.isOrthographic(), !!v.picker.planePick,
                        !!v.app.scene.layers.getLayerByName('Heritage 2D')];
                })).toEqual(['orbit', false, false, false]);
            }
            console.log('Native', native, 'all ranges', ranges.length, 'bytes', ranges.reduce((a, b) => a + b, 0));
            expect(errors).toEqual([]);
            await page.close();
        });
    }
}
