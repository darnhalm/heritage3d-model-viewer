import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { hdrFixture } from '../scripts/hdr-fixtures.cjs';

test('Final Render switches Lit and Unlit for a regular model while preserving its base texture', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&lang=en&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    const select = page.locator('.final-render-lighting');
    await expect(select).toHaveValue('lit');
    await expect(select.locator('option')).toHaveText(['Lit', 'Unlit']);
    await page.evaluate(() => { const v = (window as any).viewer; v._originalBaseTexture = v.meshInstances[0].material.diffuseMap; });
    await select.selectOption('unlit');
    const unlit = await page.evaluate(() => { const v = (window as any).viewer, m = v.meshInstances[0].material;
        return { lit: m.useLighting, same: m.emissiveMap === v._originalBaseTexture, mode: v.observer.get('camera.tilesetLighting') }; });
    expect(unlit).toEqual({ lit: false, same: true, mode: 'unlit' });
    await expect(page.locator('.materials-layer-item-final-render')).toHaveClass(/is-unlit/);
    await select.selectOption('lit');
    const lit = await page.evaluate(() => { const v = (window as any).viewer, m = v.meshInstances[0].material;
        return { lit: m.useLighting, same: m.diffuseMap === v._originalBaseTexture, mode: v.observer.get('camera.tilesetLighting') }; });
    expect(lit).toEqual({ lit: true, same: true, mode: 'lit' });
});

test('an authored Unlit source starts Unlit and can be explicitly rendered Lit', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    const bytes = await readFile('static/test-assets/BoxTextured.glb');
    const jsonLength = bytes.readUInt32LE(12);
    const gltf = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString());
    const binary = bytes.subarray(20 + jsonLength + 8);
    gltf.buffers[0].uri = `data:application/octet-stream;base64,${binary.toString('base64')}`;
    gltf.extensionsUsed = [...(gltf.extensionsUsed ?? []), 'KHR_materials_unlit'];
    for (const m of gltf.materials) m.extensions = { ...m.extensions, KHR_materials_unlit: {} };
    await page.route('**/authored-unlit.gltf', route => route.fulfill({ json: gltf }));
    await page.goto('/?webgl&lang=en&load=authored-unlit.gltf');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    const select = page.locator('.final-render-lighting');
    await expect(select).toHaveValue('unlit');
    await page.evaluate(() => { const v = (window as any).viewer; v._originalBaseTexture = v.meshInstances[0].material.emissiveMap; });
    await select.selectOption('lit');
    await expect(select).toHaveValue('lit');
    const result = await page.evaluate(() => { const v = (window as any).viewer, m = v.meshInstances[0].material;
        return { lit: m.useLighting, same: m.diffuseMap === v._originalBaseTexture, emission: m.emissiveMap }; });
    expect(result).toEqual({ lit: true, same: true, emission: null });
    await select.selectOption('unlit');
    expect(await page.evaluate(() => { const v = (window as any).viewer, m = v.meshInstances[0].material;
        return !m.useLighting && m.emissiveMap === v._originalBaseTexture; })).toBe(true);
});

test('Lit and Unlit keep HDR replacements on the GPU with their original texture data', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    const fixture = hdrFixture();
    await page.route('**/hdr-model.glb', route => route.fulfill({ body: fixture.model }));
    await page.route('**/test.surface.json', route => route.fulfill({ json: fixture.manifest }));
    await page.route('**/texture.bin', route => route.fulfill({ body: fixture.texture }));
    await page.goto('/?webgl&load=hdr-model.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    const result = await page.evaluate(async () => {
        const v = (window as any).viewer;
        await v.loadHdrSurface(new URL('test.surface.json', location.href).href);
        const m = v.meshInstances[0].material;
        const texture = m.emissiveMap;
        const bytes = v.hdrSurface.bytes;
        v.observer.set('camera.tilesetLighting', 'lit');
        const lit = m.useLighting && m.diffuseMap === texture && !v.observer.get('scene.unlit');
        v.observer.set('camera.tilesetLighting', 'unlit');
        const unlit = !m.useLighting && m.emissiveMap === texture && v.observer.get('scene.unlit');
        const sameSurface = v.hdrSurface.bytes === bytes && v.observer.get('runtime.hdrSource');
        v.clearHdrSurface();
        const restored = !v.meshInstances[0].material.useLighting && !!v.meshInstances[0].material.emissiveMap;
        return { lit, unlit, sameSurface, restored };
    });
    expect(result).toEqual({ lit: true, unlit: true, sameSurface: true, restored: true });
});
