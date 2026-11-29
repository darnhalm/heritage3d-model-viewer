import { expect, test } from '@playwright/test';

import { parseEmbedSceneView } from '../src/embed-scene-view';

test('embed view accepts only finite camera, FOV and colour settings', () => {
    const camera = { position: [1, 2, 3], focus: [0, 0, 0] };
    expect(parseEmbedSceneView(JSON.stringify({ version: 1, camera, fov: 42, background: [0.2, 0.4, 0.6], light: { enabled: true } })))
    .toEqual({ version: 1, camera, fov: 42, background: [0.2, 0.4, 0.6] });
    for (const value of [null, '{', 'x'.repeat(2049), '{"version":2,"fov":42}', '{"version":1,"fov":180}',
        '{"version":1,"camera":{"position":[0,0,0],"focus":[0,0,0]},"background":[-1,0,0]}']) {
        expect(parseEmbedSceneView(value)).toBeNull();
    }
});

test('ordinary model view applies after a sidecar and remains stable after first-frame fitting', async ({ page }) => {
    const view = { version: 1, camera: { position: [3, 2, 5], focus: [0, 0, 0] }, fov: 43, background: [0.2, 0.4, 0.6] };
    let releaseSettings: () => void;
    const settingsReady = new Promise<void>(resolve => { releaseSettings = resolve; });
    await page.route('**/*.model-viewer-settings*.json', async route => {
        await settingsReady;
        await route.fulfill({ json: {
        camera: { fov: 80, position: [20, 20, 20], focus: [1, 1, 1] },
        skybox: { background: 'Solid Color', backgroundColor: '#ff0000', exposure: 0.123 }
    } });
    });
    await page.goto(`/?webgl&embed=1&eager=1&load=static%2Ftest-assets%2FBoxTextured.glb&sceneView=${encodeURIComponent(JSON.stringify(view))}`);
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    releaseSettings!();
    await page.waitForFunction(() => (window as any).viewer.observer.get('skybox.exposure') === 0.123);
    const actual = await page.evaluate(async () => {
        const v = (window as any).viewer;
        for (let i = 0; i < 5; i++) { v.renderNextFrame(); v.app.tick(performance.now()); await new Promise(r => setTimeout(r, 16)); }
        return { view: v.getEmbedSceneView(), background: getComputedStyle(document.getElementById('canvas-wrapper')!).backgroundColor };
    });
    expect(actual.view).toEqual({ ...view, camera: {
        position: view.camera.position.map(n => expect.closeTo(n, 7)),
        focus: view.camera.focus.map(n => expect.closeTo(n, 7))
    } });
    expect(actual.background).toBe('rgb(51, 102, 153)');
});

test('embed camera accepts a finite shared source frame and rejects invalid transforms', () => {
    const camera = { position: [1, 2, 3], focus: [0, 0, 0] };
    const sourceFrame = { position: [-6300000, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
    expect(parseEmbedSceneView(JSON.stringify({ version: 1, camera, sourceFrame }))).toEqual({ version: 1, camera, sourceFrame });
    for (const frame of [ { ...sourceFrame, scale: [0, 1, 1] }, { ...sourceFrame, rotation: [0, 0, 0, 0] },
        { ...sourceFrame, position: [1e30, 0, 0] } ]) {
        expect(parseEmbedSceneView(JSON.stringify({ version: 1, camera, sourceFrame: frame }))).toEqual({ version: 1, camera });
    }
});
