import { expect, test } from '@playwright/test';

test('surface autofocus follows axial depth, calibration, retreat and visibility', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.cameraControls.enabled = false;
        v.cameraControls.reset(new V(0, 0, -1), new V());
        const focus = new v.surfaceFocus.constructor(), camera = v.camera.camera;
        camera.horizontalFov = true;
        camera.fov = 60;
        const bounds = new v.dynamicSceneBounds.constructor(new V(), new V(50, 50, 50));
        const settle = (scale: number, limit = 1) => {
            for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, scale, true, bounds, limit);
            return focus.strength;
        };
        focus.setPoint(new V(0.02, 0, -0.2), new V(0, 0, 1));
        focus.update(camera, 1 / 60, 1, true, bounds);
        const first = focus.strength;
        const close = { strength: settle(1), distance: focus.distance, range: focus.range };
        v.cameraControls.reset(new V(0, 0, -1), new V(0, 0, 0.8));
        focus.update(camera, 1 / 60, 1, true, bounds);
        const retreat = { strength: focus.strength, distance: focus.distance };
        v.cameraControls.reset(new V(0, 0, -1), new V());
        focus.setPoint(new V(0, 0, -3), new V(0, 0, 12));
        const far = settle(1);
        const extended = settle(1, 5);
        focus.clear();
        focus.setPoint(new V(0, 0, 0.2), new V(0, 0, 2));
        const behind = settle(1);
        focus.setPoint(new V(0.2, 0, -0.1), new V(0, 0, 2));
        const offscreen = settle(1);
        focus.setPoint(new V(0, 0, -0.0002), new V(0, 0, 0.001));
        const calibrated = { strength: settle(1000), distance: focus.distance };
        focus.update(camera, 1 / 60, 1000, false, bounds);
        return { first, close, retreat, far, extended, behind, offscreen, calibrated, disabled: settle(1000) };
    });
    expect(result.first).toBeGreaterThan(0);
    expect(result.first).toBeLessThan(1);
    expect(result.close.strength).toBe(1);
    expect(result.close.distance).toBeCloseTo(0.2, 6);
    expect(result.close.range).toBeCloseTo(0.12, 6);
    expect(result.retreat.distance).toBeCloseTo(1, 6);
    expect(result.retreat.strength).toBe(0);
    expect(result.far).toBe(0);
    expect(result.extended).toBe(0);
    expect(result.behind).toBe(0);
    expect(result.offscreen).toBe(0);
    expect(result.calibrated.strength).toBe(1);
    expect(result.calibrated.distance).toBeCloseTo(0.0002, 7);
    expect(result.disabled).toBe(0);
});

test('a full model and moderate crops stay sharp at any scale, even within the physical distance limit', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const results = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        const camera = v.camera.camera;
        camera.fov = 40;
        const samples = [];
        for (const size of [0.001, 0.05, 1, 1000]) {
            for (const horizontal of [true, false]) {
                camera.horizontalFov = horizontal;
                const box = new v.dynamicSceneBounds.constructor(new V(), new V(size / 2, 0, 0));
                for (const unitScale of [0.01 / size, 1 / size]) {
                    const focus = new v.surfaceFocus.constructor();
                    focus.setPoint(new V(), new V(0, 0, 3 * size));
                    const strengths = [];
                    for (const ratio of [3, 1, 0.4, 0.15, 0.06, 0.035, 1]) {
                        v.cameraControls.reset(new V(), new V(0, 0, ratio * size));
                        for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, unitScale, true, box);
                        strengths.push(focus.strength);
                    }
                    samples.push(strengths);
                }
            }
        }
        return samples;
    });
    for (const strengths of results) {
        [0, 0, 0, 0, 0.5, 1, 0].forEach((expected, i) => expect(strengths[i]).toBeCloseTo(expected, 3));
    }
});

test('a distant overview stays sharp inside kilometre bounds, even after zooming past 4x', async ({ page }) => {
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0);
    const results = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        const camera = v.camera.camera, focus = new v.surfaceFocus.constructor();
        const bounds = new v.dynamicSceneBounds.constructor(new V(), new V(500, 0, 0));
        const sample = (distance: number, scale: number | null = 1, limit = 5) => {
            v.cameraControls.reset(new V(), new V(0, 0, distance));
            for (let i = 0; i < 90; i++) focus.update(camera, 1 / 60, scale, true, bounds, limit);
            return focus.strength;
        };
        camera.horizontalFov = true;
        camera.fov = 5;
        focus.setPoint(new V(), new V(0, 0, 500));
        const overview = [80, 35, 2, 0.61, 0.6].map(d => sample(d));
        const unknown = sample(0.1, null);
        const calibrated = [sample(60, 0.01), sample(15, 0.01)];
        const lowerLimit = sample(0.2, 1, 0.15);
        const fading = sample(0.42);
        camera.fov = 120;
        const wide = sample(0.2);
        camera.fov = 40;
        const close = sample(0.15);
        const boundary = sample(0.6);
        focus.clear();
        focus.setPoint(new V(), new V(0, 0, 0.6));
        const firstZoom = sample(0.3);
        focus.setPoint(new V(), v.camera.getPosition());
        const partial = sample(0.2);
        focus.setPoint(new V(0.01, 0, 0), v.camera.getPosition());
        const orbit = sample(0.14);
        focus.setPoint(new V(0, 0, 0.12), v.camera.getPosition());
        const newSurface = sample(0.14);
        focus.setPoint(null, v.camera.getPosition());
        const lost = sample(0.13);
        return { overview, unknown, calibrated, lowerLimit, fading, wide, close, boundary, firstZoom, partial, orbit, newSurface, lost };
    });
    expect(results.fading).toBeCloseTo(0.5, 3);
    expect(results.partial).toBeCloseTo(0.5, 2);
    expect(results).toMatchObject({
        overview: [0, 0, 0, 0, 0], unknown: 0, calibrated: [0, 1], lowerLimit: 0, wide: 0,
        close: 1, boundary: 0, firstZoom: 0, orbit: 1, newSurface: 0, lost: 0
    });
});

test('a kilometre-wide glTF surface without manual calibration stays sharp until macro range', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&camera.dofDistance=5&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.observer.get('measure.knownDistance') === 1.25);
    const initial = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.observer.set('measure.calibrated', false);
        v.observer.set('camera.fov', 40);
        v.observer.set('camera.autoDof', true);
        v.entities[0].setLocalScale(1000, 1000, 1000);
        v.calcSceneBounds(v.sceneBounds);
        v.calcSceneBounds(v.dynamicSceneBounds);
        v.dirtyBounds = true;
        v.cameraControls.reset(new V(), new V(0, 0, 1000));
        v.cameraControls.enabled = false;
        v.fitCameraClipPlanes();
        v.renderNextFrame();
        return v.observer.get('camera.dofDistance');
    });
    expect(initial).toBe(0.6);
    await page.waitForFunction(() => (window as any).viewer.dynamicSceneBounds.halfExtents.x > 499);
    const hitDepth = await page.evaluate(() => {
        const v = (window as any).viewer;
        const hit = v.measurementController.pickSurfacePoint(v.canvas.clientWidth / 2, v.canvas.clientHeight / 2);
        v.recordSurfaceNavigationEvent('zoom', hit);
        return hit.z;
    });
    expect(hitDepth).toBeCloseTo(500);
    const move = async (distance: number) => {
        await page.evaluate(({ distance, hitDepth }) => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.cameraControls.reset(new V(0, 0, hitDepth), new V(0, 0, hitDepth + distance));
            v.renderNextFrame();
        }, { distance, hitDepth });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.surfaceFocus.distance)).toBeCloseTo(distance, 3);
    };
    const strength = () => page.evaluate(() => (window as any).viewer.surfaceFocus.strength);
    for (const distance of [35, 2, 0.6]) {
        await move(distance);
        expect(await strength()).toBe(0);
    }
    await move(0.15);
    await expect.poll(strength).toBeGreaterThan(0.9);
    await move(35);
    expect(await strength()).toBe(0);
});

test('wheel zoom keeps the near face of a small calibrated model and flight releases its focus', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => {
        const v = (window as any).viewer;
        return v?.observer.get('measure.knownDistance') === 1.25 && !v.observer.get('ui.spinner');
    });
    const center = await page.evaluate(() => {
        const v = (window as any).viewer, V = v.camera.getPosition().constructor;
        v.observer.set('camera.fov', 40);
        v.observer.set('camera.pointerDevice', 'mouse');
        v.observer.set('camera.hq', false);
        v.observer.set('camera.autoDof', true);
        v.cameraControls.reset(new V(), new V(0, 0, 2.5));
        v.fitCameraClipPlanes();
        v.renderNextFrame();
        const r = v.canvas.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    const strength = () => page.evaluate(() => (window as any).viewer.surfaceFocus.strength);
    // Move by three pixels between steps so the wheel has to pick the surface again.
    for (let i = 0; i < 7; i++) {
        await page.mouse.move(center.x + 3 * (i % 2), center.y);
        const before = await page.evaluate(() => (window as any).viewer.camera.getPosition().z);
        await page.mouse.wheel(0, -5000);
        await page.waitForFunction(z => (window as any).viewer.camera.getPosition().z < z, before);
        if (i < 5) expect(await strength()).toBe(0);
    }
    await expect.poll(strength).toBeGreaterThan(0.9);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        return { gap: v.camera.getPosition().z - 0.5, depth: v.surfaceFocus.distance, near: v.camera.camera.nearClip };
    });
    expect(result.gap).toBeGreaterThan(0);
    expect(result.depth).toBeCloseTo(result.gap, 5);
    expect(result.near).toBeLessThan(result.gap);
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'fly'));
    await expect.poll(strength).toBe(0);
    await page.evaluate(() => (window as any).viewer.observer.set('camera.mode', 'orbit'));
    await page.waitForFunction(() => (window as any).viewer.cameraControls.mode === 'orbit');
    expect(await strength()).toBe(0);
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
    for (const mode of ['fly', 'walk', 'orbit']) {
        await page.evaluate(next => (window as any).viewer.observer.set('camera.mode', next), mode);
        await expect(page.locator('#settings-panel').getByText('Close-up blur', { exact: true })).toHaveCount(mode === 'orbit' ? 1 : 0);
    }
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
            entity.setLocalScale(0.03, 0.03, 0.03);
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
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 0.18));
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
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 3));
            v.recordSurfaceNavigationEvent('zoom', new V(0, 0, 0.015));
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 0.18));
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
            o.set('fragment.size', [0.03, 0.03, 0.03]);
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
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 3));
            v.renderNextFrame();
        });
        await expect.poll(() => page.evaluate(() => (window as any).viewer.postProcessingFrame === null)).toBe(true);
        await page.evaluate(() => {
            const v = (window as any).viewer, V = v.camera.getPosition().constructor;
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 3));
            v.recordSurfaceNavigationEvent('zoom', new V(0, 0, 0.015));
            v.cameraControls.reset(new V(0, 0, 0.015), new V(0, 0, 0.18));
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
    expect(await values()).toEqual([false, 0.4, 0.6]);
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
    expect(await values()).toEqual([false, 0.4, 0.6]);
});
