import { expect, test } from '@playwright/test';

test('POI descriptions wait for arrival, survive pause/resume and ignore superseded flights', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    await page.evaluate(() => (window as any).viewer.observer.set('ui.panel', false));
    await expect(page.locator('#panel-left')).not.toHaveClass(/expanded/);
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const V = v.camera.getPosition().constructor;
        const step = v.updateCameraFlyTransition.bind(v);
        v.updateCameraFlyTransition = () => {};
        const card = document.querySelector('.poi-hover-label') as HTMLElement;
        const show = () => {
            v.poiController.updateOverlay(() => new V(200, 200, 1));
            return { visible: getComputedStyle(card).display !== 'none', title: card.querySelector('.poi-hover-label-title')!.textContent };
        };
        v.observer.set('poi.list', JSON.stringify([
            { id: 'a', number: 1, title: 'First point', description: 'First description', duration: 1,
                position: [0, 0, 0], normal: [0, 1, 0], camera: { position: [3, 2, 5], focus: [0, 0, 0] } },
            { id: 'b', number: 2, title: 'Second point', description: 'Second description', duration: 1,
                position: [0, 0, 0], normal: [0, 1, 0], camera: { position: [5, 2, 3], focus: [0, 0, 0] } },
            { id: 'c', number: 3, title: 'Information only', position: [0, 0, 0], normal: [0, 1, 0] }
        ]));
        try {
            v.focusPoi('a');
            const selected = v.observer.get('poi.activeId');
            const start = show();
            step(0.4);
            const during = show();
            v.pauseCameraFly();
            const paused = show();
            v.resumeCameraFly();
            step(1);
            const arrived = show();
            v.focusPoi('a');
            const staleArrival = v.cameraFlyTransition.onComplete;
            v.focusPoi('b');
            v.focusPoi('a');
            staleArrival();
            const switched = show();
            v.focusPoi('b');
            step(1);
            const secondArrival = show();
            v.focusPoi('a');
            v.cancelCameraFly();
            const cancelled = show();
            v.focusPoi('c');
            const noCamera = show();
            v.clearFocusedPoi();
            show();
            document.querySelector('.poi-marker[aria-label="POI 3"]')!.dispatchEvent(new MouseEvent('mouseenter'));
            const hovered = show();
            v.setPoiObserverMode(true);
            v.focusPoi('a');
            const observerStart = show();
            v.updatePoiObserverTransition(2);
            const observerArrival = show();
            v.setPoiObserverMode(false);
            return { selected, start, during, paused, arrived, switched, secondArrival, cancelled, noCamera, hovered, observerStart, observerArrival };
        } finally { v.updateCameraFlyTransition = step; }
    });
    expect(result.selected).toBe('a');
    for (const state of [result.start, result.during, result.paused, result.switched, result.cancelled, result.observerStart]) expect(state.visible).toBe(false);
    expect(result.arrived).toEqual({ visible: true, title: 'First point' });
    expect(result.secondArrival).toEqual({ visible: true, title: 'Second point' });
    expect(result.noCamera).toEqual({ visible: true, title: 'Information only' });
    expect(result.hovered).toEqual({ visible: true, title: 'Information only' });
    expect(result.observerArrival).toEqual({ visible: true, title: 'First point' });
});

test.describe('mobile POI cards', () => {
    test.use({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });

    test('names open and close descriptions and each next point starts collapsed', async ({ page }) => {
        await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
        await page.waitForFunction(() => (window as any).viewer?.meshInstances.length && !(window as any).viewer.observer.get('ui.spinner'));
        await page.evaluate(() => {
            const v = (window as any).viewer;
            v.observer.set('ui.panel', false);
            v.observer.set('poi.list', JSON.stringify(['A', 'B', 'C'].map((id, i) => ({
                id, number: i + 1, title: 'Point ' + id, description: i === 2 ? '' : 'Long description. '.repeat(100),
                position: [0, 0, 0], normal: [0, 1, 0]
            }))));
            v.focusPoi('A');
        });
        // Draw the overlay explicitly, like the arrival tests above. A headless on-demand
        // canvas can go idle between touch events.
        const draw = () => page.evaluate(() => {
            const v = (window as any).viewer;
            v.poiController.updateOverlay((point: any) => v.camera.camera.worldToScreen(point));
        });
        await draw();
        const title = page.locator('.poi-hover-label-title');
        const toggle = page.locator('.poi-description-toggle');
        const body = page.locator('.poi-hover-label-description');
        await expect(title).toHaveText('Point A');
        await expect(body).toBeHidden();
        await title.tap();
        await draw();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(body).toBeVisible();
        const box = await page.locator('.poi-hover-label').boundingBox();
        expect(box!.height).toBeLessThan(350);
        await title.tap();
        await draw();
        await expect(body).toBeHidden();
        await title.tap();
        await draw();
        await page.evaluate(() => (window as any).viewer.focusPoi('B'));
        await draw();
        await expect(title).toHaveText('Point B');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(body).toBeHidden();
        await page.evaluate(() => (window as any).viewer.focusPoi('C'));
        await draw();
        await expect(title).toHaveText('Point C');
        await expect(toggle).toBeHidden();
    });
});
