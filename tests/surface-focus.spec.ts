import { expect, test } from '@playwright/test';

test('surface autofocus follows axial depth and calibration, eases out and releases invisible targets', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.cameraControls.enabled = false;
        v.cameraControls.reset(new V(0, 0, -1), new V());
        const focus = new v.surfaceFocus.constructor(), camera = v.camera.camera;
        const bounds = new v.dynamicSceneBounds.constructor(new V(), new V(10, 10, 10));
        focus.setPoint(new V(0.02, 0, -0.2));
        focus.update(camera, 1 / 60, 1, true, bounds);
        const first = focus.strength;
        for (let i = 0; i < 60; i++) focus.update(camera, 1 / 60, 1, true, bounds);
        const close = { strength: focus.strength, distance: focus.distance, range: focus.range };
        focus.setPoint(new V(0, 0, -3));
        for (let i = 0; i < 60; i++) focus.update(camera, 1 / 60, 1, true, bounds);
        const far = focus.active;
        for (let i = 0; i < 60; i++) focus.update(camera, 1 / 60, 1, true, bounds, 5);
        const extended = focus.strength;
        focus.clear();
        focus.setPoint(new V(0, 0, 0.2));
        focus.update(camera, 1 / 60, 1, true, bounds);
        const behind = focus.active;
        focus.setPoint(new V(10, 0, -0.2));
        focus.update(camera, 1 / 60, 1, true, bounds);
        const offscreen = focus.active;
        focus.setPoint(new V(0, 0, -0.0002));
        for (let i = 0; i < 60; i++) focus.update(camera, 1 / 60, 1000, true, bounds);
        const calibrated = { strength: focus.strength, distance: focus.distance, range: focus.range };
        focus.update(camera, 1 / 60, 1000, false, bounds);
        return { first, close, far, extended, behind, offscreen, calibrated, disabled: focus.active };
    });
    expect(result.first).toBeGreaterThan(0);
    expect(result.first).toBeLessThan(1);
    expect(result.close.strength).toBe(1);
    expect(result.close.distance).toBeCloseTo(0.2, 6);
    expect(result.far).toBe(false);
    expect(result.extended).toBeGreaterThan(0.5);
    expect(result.behind).toBe(false);
    expect(result.offscreen).toBe(false);
    expect(result.calibrated.strength).toBe(1);
    expect(result.calibrated.distance).toBeCloseTo(0.0002, 7);
    expect(result.disabled).toBe(false);
});

test('a small subject stays sharp until a detail spans more than twice the fitted view', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        const camera = v.camera.camera, focus = new v.surfaceFocus.constructor();
        const box = new v.dynamicSceneBounds.constructor();
        const strengths = [];
        // A flat 5 cm subject, framed once by width and once by height.
        for (const horizontal of [true, false]) {
            camera.horizontalFov = horizontal;
            camera.fov = 60;
            box.halfExtents.set(horizontal ? 0.025 : 0.001, horizontal ? 0.001 : 0.025, 0);
            const fitDistance = 0.025 / Math.tan(Math.PI / 6);
            for (const magnification of [1, 1.9, 2.5, 3.1, 1]) {
                v.cameraControls.reset(new V(), new V(0, 0, fitDistance / magnification));
                focus.setPoint(new V());
                for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, 1, true, box);
                strengths.push(focus.strength);
            }
        }
        return strengths;
    });
    const expected = [0, 0, 0.5, 1, 0, 0, 0, 0.5, 1, 0];
    result.forEach((strength, index) => expect(strength).toBeCloseTo(expected[index], 3));
});

test('uncalibrated scans use the same close-up transition at different model scales', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const results = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        const camera = v.camera.camera;
        camera.fov = 90;
        camera.horizontalFov = false;
        const sample = (size: number, distance: number, unitScale: number | null) => {
            const focus = new v.surfaceFocus.constructor();
            const bounds = new v.dynamicSceneBounds.constructor(new V(), new V(size / 8, size, 0));
            v.cameraControls.reset(new V(), new V(0, 0, distance));
            focus.setPoint(new V());
            for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, unitScale, true, bounds);
            return focus.strength;
        };
        return [0.001, 1, 1000].map(size => [
            sample(size, size, null), sample(size, size / 2.5, null), sample(size, size / 4, null),
            sample(size, size / 4, 1)
        ]);
    });
    for (const [whole, partial, close] of results) {
        expect(whole).toBe(0);
        expect(partial).toBeCloseTo(0.5, 3);
        expect(close).toBe(1);
    }
    expect(results[2][3]).toBe(0);
});

test('uncalibrated blur requires camera proximity and a compact visible fragment', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        const camera = v.camera.camera;
        v.cameraControls.enabled = false;
        camera.fov = 60;
        camera.horizontalFov = false;
        const sample = (centerZ: number, halfZ: number, halfXY: number) => {
            const focus = new v.surfaceFocus.constructor();
            const bounds = new v.dynamicSceneBounds.constructor(new V(0, 0, centerZ), new V(halfXY, halfXY, halfZ));
            v.cameraControls.reset(new V(0, 0, -1), new V());
            focus.setPoint(new V(0, 0, centerZ - halfZ));
            for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, null, true, bounds);
            return focus.strength;
        };
        return {
            far: sample(-2, 0.8, 1.4),
            compact: sample(-0.8, 0.02, 1.4)
        };
    });
    expect(result.far).toBe(0);
    expect(result.compact).toBeGreaterThan(0.5);
});

test('the distance control follows scene calibration, including a calibrated scale of one', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&lang=en&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.observer.get('measure.knownDistance') === 1.25);
    await page.locator('#panel-toggle').click();
    const distance = page.locator('#settings-panel').getByText('Activation distance (m)', { exact: true });
    expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.autoDof'))).toBe(false);
    await expect(distance).toBeHidden();
    await page.evaluate(() => (window as any).viewer.observer.set('camera.autoDof', true));
    await expect(distance).toBeVisible();
    await page.evaluate(() => {
        const v = (window as any).viewer;
        v.applyViewerSettings({ measure: { unitScale: 1, knownDistance: 0 } });
    });
    await expect(distance).toBeHidden();
    const saved = await page.evaluate(() => {
        const v = (window as any).viewer;
        v.observer.set('measure.unit', 'm');
        v.observer.set('measure.lastDistance', 1);
        v.observer.set('measure.knownDistance', 1);
        v.recalculateSceneSize();
        return v.settingsService.getSettingsData().measure;
    });
    expect(saved).toMatchObject({ unitScale: 1, calibrated: true });
    await expect(distance).toBeVisible();
    await page.evaluate(() => (window as any).viewer.settingsService.resetViewerSettingsToDefaults());
    await expect(distance).toBeHidden();
    await page.evaluate(measure => (window as any).viewer.applyViewerSettings({ measure }), saved);
    await expect(distance).toBeHidden();
    await page.evaluate(() => (window as any).viewer.observer.set('camera.autoDof', true));
    await expect(distance).toBeVisible();
});

for (const backend of ['webgl', 'webgpu']) {
    test(`close surface stays sharp while the background blurs; walking and retreat release the effect (${backend})`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
        if (backend === 'webgpu') {
            await page.goto('/');
            const available = await page.evaluate(async () => !!(navigator as any).gpu && !!await (navigator as any).gpu.requestAdapter().catch(() => null));
            test.skip(!available, 'No WebGPU adapter on this machine');
        }
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`/?${backend}&load=static%2Ftest-assets%2FBoxTextured.glb`);
        // The BoxTextured sidecar can finish after the spinner hides and reset the scene's
        // exposure and unit scale between screenshots. Wait for its calibration first.
        await page.waitForFunction(() => {
            const v = (window as any).viewer;
            return v?.meshInstances.length > 0 && !v.observer.get('ui.spinner') && v.observer.get('measure.knownDistance') === 1.25;
        });
        await page.evaluate(() => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.observer.set('camera.autoDof', true);
            const entity = v.entities[0];
            const sourceMaterial = v.meshInstances[0].material;
            const back = entity.clone();
            entity.setLocalScale(0.1, 0.1, 0.1);
            back.setLocalScale(8, 8, 8);
            back.setLocalPosition(0, 0, -6);
            const checker = document.createElement('canvas');
            checker.width = checker.height = 1024;
            const ctx = checker.getContext('2d')!;
            const image = ctx.createImageData(1024, 1024);
            for (let y = 0; y < 1024; y++) for (let x = 0; x < 1024; x++) {
                const i = (y * 1024 + x) * 4, c = (x + y) % 2 ? 255 : 0;
                image.data[i] = image.data[i + 1] = image.data[i + 2] = c;
                image.data[i + 3] = 255;
            }
            ctx.putImageData(image, 0, 0);
            const texture = new sourceMaterial.diffuseMap.constructor(v.app.graphicsDevice, {
                width: 1024, height: 1024, mipmaps: false, minFilter: 0, magFilter: 0
            });
            texture.setSource(checker);
            const material = sourceMaterial.clone();
            material.useLighting = false;
            material.useSkybox = false;
            material.emissive.set(1, 1, 1);
            material.emissiveMap = texture;
            material.diffuseMap = null;
            material.update();
            const backMeshes = back.findComponents('render').flatMap((r: any) => r.meshInstances);
            backMeshes.forEach((mi: any) => { mi.material = material; });
            v.sceneContentRoot.addChild(back);
            v.entities.push(back);
            v.meshInstances.push(...backMeshes);
            v.dirtyBounds = true;
            v.observer.set('shadowCatcher.enabled', false);
            v.observer.set('camera.hq', false);
            v.observer.set('camera.fov', 40);
            v.observer.set('measure.unitScale', 1);
            v.observer.set('skybox.exposure', 0);
            v.observer.set('debug.grid', false);
            const frontMaterial = sourceMaterial.clone();
            frontMaterial.useLighting = false;
            frontMaterial.emissive.set(1, 1, 1);
            frontMaterial.emissiveMap = sourceMaterial.diffuseMap;
            frontMaterial.diffuseMap = null;
            frontMaterial.update();
            v.meshInstances[0].material = frontMaterial;
            v.observer.set('camera.sharpness', 0);
            v.observer.set('camera.dofStrength', 1);
            v.cameraControls.reset(new V(0, 0, 0.05), new V(0, 0, 0.6));
            v.cameraControls.enabled = false;
            v.renderNextFrame();
        });
        const image = async () => {
            const png = await page.screenshot();
            return page.evaluate(async bytes => {
                const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
                const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height;
                const ctx = c.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
                const p = ctx.getImageData(40, 180, 150, 250).data;
                let sum = 0, squared = 0;
                for (let i = 0; i < p.length; i += 4) { sum += p[i]; squared += p[i] ** 2; }
                const n = p.length / 4, mean = sum / n;
                return { contrast: Math.sqrt(squared / n - mean * mean),
                    foreground: Array.from(ctx.getImageData(c.width / 2 - 45, c.height / 2 - 45, 90, 90).data) };
            }, Array.from(png));
        };
        await page.waitForTimeout(200);
        const before = await image();
        expect(await page.evaluate(() => (window as any).viewer.postProcessingFrame)).toBeNull();
        expect(await page.evaluate(() => (window as any).viewer.observer.get('camera.autoDof'))).toBe(true);
        await page.evaluate(() => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.recordSurfaceNavigationEvent('zoom', new V(0, 0, 0.05));
            v.renderNextFrame();
        });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.surfaceFocus.strength)).toBeGreaterThan(0.6);
        const blurred = await image();
        expect(blurred.contrast).toBeLessThan(before.contrast * 0.85);
        let error = 0;
        for (let i = 0; i < before.foreground.length; i++) error += (before.foreground[i] - blurred.foreground[i]) ** 2;
        expect(Math.sqrt(error / before.foreground.length)).toBeLessThan(12);
        expect(await page.evaluate(() => (window as any).viewer.postProcessingFrame.dof.nearBlur)).toBe(false);
        // The large backdrop is part of the scene, but not of the selected foreground subject.
        await page.evaluate(() => {
            const v = (window as any).viewer;
            v.observer.set('scene.selectedNode.path', v.meshInstances[0].node.path);
        });
        const focusActive = () => page.evaluate(() => (window as any).viewer.surfaceFocus.active);
        await expect.poll(focusActive).toBe(false);
        await page.evaluate(() => (window as any).viewer.observer.set('scene.selectedNode.path', ''));
        await expect.poll(focusActive).toBe(true);
        await page.evaluate(() => {
            const o = (window as any).viewer.observer;
            o.set('fragment.size', [0.1, 0.1, 0.1]);
            o.set('fragment.center', [0, 0, 0]);
            o.set('fragment.initialized', true);
            o.set('fragment.enabled', true);
        });
        await expect.poll(focusActive).toBe(false);
        await page.evaluate(() => (window as any).viewer.observer.set('fragment.invert', true));
        await expect.poll(focusActive).toBe(true);
        await page.evaluate(() => {
            const o = (window as any).viewer.observer;
            o.set('fragment.invert', false);
            o.set('fragment.enabled', false);
        });
        const cover = await page.evaluate(async () => {
            const png = await (window as any).viewer.captureCoverImage();
            return png ? { size: png.length, signature: Array.from(png.slice(0, 8)) } : null;
        });
        expect(cover?.size).toBeGreaterThan(100);
        expect(cover?.signature).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        await expect.poll(() => page.evaluate(() => (window as any).viewer.postProcessingFrame?.dof.enabled)).toBe(true);
        await page.evaluate(() => (window as any).viewer.observer.set('camera.taa', true));
        await expect.poll(() => page.evaluate(() => {
            const frame = (window as any).viewer.postProcessingFrame;
            return frame?.dof.enabled && frame?.taa.enabled;
        })).toBe(true);
        await page.evaluate(() => (window as any).viewer.observer.set('camera.taa', false));
        await page.evaluate(() => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.cameraControls.reset(new V(0, 0, 0.05), new V(0, 0, 3));
            v.renderNextFrame();
        });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.postProcessingFrame === null)).toBe(true);
        await page.evaluate(() => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.cameraControls.reset(new V(0, 0, 0.05), new V(0, 0, 0.6));
            v.recordSurfaceNavigationEvent('zoom', new V(0, 0, 0.05));
            v.renderNextFrame();
        });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.surfaceFocus.active)).toBe(true);
        await page.evaluate(() => { (window as any).viewer.cameraControls.mode = 'walk'; (window as any).viewer.renderNextFrame(); });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.postProcessingFrame === null && !(window as any).viewer.surfaceFocus.active)).toBe(true);
        expect(errors).toEqual([]);
    });
}

test('close-up settings survive scene settings, model reset and reload', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('h3d.tour.v1.seen', '1');
        if (!localStorage.getItem('model-viewer-uistate')) {
            localStorage.setItem('model-viewer-uistate', JSON.stringify({
                camera: { autoDof: false, dofStrength: 0.4, dofDistance: 2.5 }
            }));
        }
    });
    const load = async () => {
        await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
        await page.waitForFunction(() => (window as any).viewer?.meshInstances.length && !(window as any).viewer.observer.get('ui.spinner'));
    };
    await load();
    await page.locator('#panel-toggle').click();
    const settings = page.locator('#settings-panel');
    await expect(settings.getByText('Activation distance (m)', { exact: true })).toBeHidden();
    await expect(page.locator('#postprocessing-panel').getByText('Close-up blur')).toHaveCount(0);
    const values = () => page.evaluate(() => ['autoDof', 'dofStrength', 'dofDistance'].map(key =>
        (window as any).viewer.observer.get('camera.' + key)));
    expect(await values()).toEqual([false, 0.4, 2.5]);
    await settings.locator('.panel-option').filter({ hasText: 'Close-up blur' }).locator('.panel-value-boolean').click();
    await expect(settings.getByText('Activation distance (m)', { exact: true })).toBeVisible();
    await settings.locator('.panel-option').filter({ hasText: 'Close-up blur' }).locator('.panel-value-boolean').click();
    await expect(settings.getByText('Activation distance (m)', { exact: true })).toBeHidden();
    const stored = await page.evaluate(() => {
        const v = (window as any).viewer;
        v.settingsService.applyViewerSettings({ camera: { autoDof: true, dofStrength: 1, dofDistance: 0.5 } });
        return v.settingsService.getSettingsData().camera;
    });
    for (const key of ['autoDof', 'dofStrength', 'dofDistance']) expect(stored).not.toHaveProperty(key);
    await load();
    expect(await values()).toEqual([false, 0.4, 2.5]);
});
