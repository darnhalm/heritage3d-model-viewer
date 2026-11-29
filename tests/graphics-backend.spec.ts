import { expect, test } from '@playwright/test';

import { resolveRequestedBackend, withoutBackendOverride } from '../src/graphics-backend';

test('explicit backend diagnostics remain reproducible and manual changes clear both overrides', () => {
    expect(resolveRequestedBackend(new URL('https://viewer.test/?webgl'))).toBe('webgl');
    expect(resolveRequestedBackend(new URL('https://viewer.test/?webgpu'))).toBe('webgpu');
    const url = new URL('https://viewer.test/?webgl&webgpu&load=https%3A%2F%2Fexample.com%2Ftileset.json%3Fx%3D1&lang=ru&embed=1#scene');
    const clean = withoutBackendOverride(url);
    expect(clean.searchParams.has('webgl')).toBe(false);
    expect(clean.searchParams.has('webgpu')).toBe(false);
    expect(clean.searchParams.get('load')).toBe('https://example.com/tileset.json?x=1');
    expect(clean.searchParams.get('embed')).toBe('1');
    expect(clean.hash).toBe('#scene');
    expect(url.searchParams.has('webgl')).toBe(true);
});

test('manual WebGPU selection overrides a forced WebGL URL and persists across normal opens', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&lang=en&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => !!(window as any).viewer);
    const adapter = await page.evaluate(async () => !!await navigator.gpu?.requestAdapter());
    test.skip(!adapter, 'No WebGPU adapter is available on this browser.');
    await page.locator('#panel-toggle').click();
    const control = page.locator('.panel-option').filter({ hasText: /^WebGPU \/ WebGL 2$/ }).locator('.panel-value-boolean');
    await control.click();
    await page.waitForURL(url => !url.searchParams.has('webgl') && !url.searchParams.has('webgpu'));
    await page.waitForFunction(() => (window as any).viewer?.graphicsBackend === 'webgpu');
    expect(await page.evaluate(() => localStorage.getItem('mv:graphics-backend'))).toBe('webgpu');
    expect(new URL(page.url()).searchParams.get('load')).toBe('static/test-assets/BoxTextured.glb');
    await page.goto('/?lang=en&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.graphicsBackend === 'webgpu');
    expect(await page.evaluate(() => (window as any).viewer.observer.get('runtime.requestedBackend'))).toBe('webgpu');
});
