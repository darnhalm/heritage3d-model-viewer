import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

test('Light Material covers current and late tiles, restores originals and releases unloaded copies', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    const glb = await readFile('static/test-assets/BoxTextured.glb');
    const box = [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2];
    await page.route('**/clay-test/tileset.json', route => route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 10000,
        root: { boundingVolume: { box }, geometricError: 10000, refine: 'ADD', content: { uri: 'root.glb' }, children: [
            { boundingVolume: { box }, geometricError: 0, content: { uri: 'late.glb' } }
        ] }
    } }));
    await page.route('**/clay-test/root.glb', route => route.fulfill({ body: glb }));
    let release: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/clay-test/late.glb', async route => { await ready; await route.fulfill({ body: glb }); });
    await page.goto('/?webgl&lang=en&load=clay-test%2Ftileset.json');
    await page.waitForFunction(() => (window as any).viewer?.tileManager?.getLoadedMeshInstances().length > 0);
    await page.evaluate(() => { const v = (window as any).viewer; v._originalClayTest = v.tileManager.getLoadedMeshInstances()[0].material; });
    await page.locator('#panel-toggle').click();
    await page.locator('.left-panel-tab-materials').click();
    await page.getByRole('button', { name: 'Light Material', exact: true }).click();
    const read = () => page.evaluate(() => {
        const v = (window as any).viewer;
        return v.tileManager.getLoadedMeshInstances().map((mi: any) => ({
            lit: mi.material.useLighting, texture: !!mi.material.diffuseMap, normal: !!mi.material.normalMap,
            color: [mi.material.diffuse.r, mi.material.diffuse.g, mi.material.diffuse.b], name: mi.material.name
        }));
    });
    expect(await read()).toEqual([expect.objectContaining({ lit: true, texture: false, normal: false, color: [0.82, 0.82, 0.82] })]);
    release!();
    await page.waitForFunction(() => (window as any).viewer.tileManager.getLoadedMeshInstances().length >= 2);
    for (const material of await read()) {
        expect(material).toMatchObject({ lit: true, texture: false, normal: false, color: [0.82, 0.82, 0.82] });
    }
    // Unloading a streamed mesh releases its neutral copy before the source asset is destroyed.
    const released = await page.evaluate(() => {
        const manager = (window as any).viewer.tileManager;
        const child = manager.rootTile.children[0];
        manager.unloadTile(child);
        return { originals: manager.clayMaterials.originals.size, copies: manager.clayMaterials.copies.size };
    });
    expect(released).toEqual({ originals: 1, copies: 1 });
    await page.getByRole('button', { name: 'Final Render', exact: true }).click();
    expect(await page.evaluate(() => {
        const v = (window as any).viewer;
        return v.tileManager.getLoadedMeshInstances()[0].material === v._originalClayTest && v.tileManager.clayMaterials.originals.size === 0;
    })).toBe(true);
    for (const material of await read()) expect(material.texture).toBe(true);
});
