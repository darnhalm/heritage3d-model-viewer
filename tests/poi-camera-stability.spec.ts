import { expect, test } from '@playwright/test';

test('POI viewpoints keep their direction, up and position after orbit control resumes', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    const results = await page.evaluate(() => {
        const v = (window as any).viewer;
        const c = v.cameraControls;
        const V = v.camera.getPosition().constructor;
        const results = [];
        for (const yaw of [-179, -120, -89, 89, 120, 179]) {
            for (const roll of [-45, 0.2, 45]) {
                const position = [5, 2, 8];
                const y = yaw * Math.PI / 180, p = 15 * Math.PI / 180;
                const direction = new V(-Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p));
                const focus = new V(position).add(direction.clone().mulScalar(4)).toArray();
                v.flyToCameraView({ position, focus, roll }, 0.5);
                v.updateCameraFlyTransition(1);
                const up = v.camera.up.clone();
                let positionError = 0, upError = 0, directionError = 0;
                for (let i = 0; i < 120; i++) {
                    c.update(1 / 60);
                    positionError = Math.max(positionError, c.getPosition().distance(new V(position)));
                    upError = Math.max(upError, v.camera.up.distance(up));
                    directionError = Math.max(directionError, v.camera.forward.distance(direction));
                }
                results.push({ yaw, roll, positionError, upError, directionError });
            }
        }
        return results;
    });
    for (const result of results) {
        expect(result.positionError, JSON.stringify(result)).toBeLessThan(1e-5);
        expect(result.upError, JSON.stringify(result)).toBeLessThan(1e-5);
        expect(result.directionError, JSON.stringify(result)).toBeLessThan(1e-5);
    }
});

test('a POI flight clears surface-orbit inertia and consumes input received while moving', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('h3d.tour.v1.seen', '1'));
    await page.goto('/?webgl&load=static%2Ftest-assets%2FBoxTextured.glb');
    await page.waitForFunction(() => (window as any).viewer?.meshInstances.length > 0 && !(window as any).viewer.observer.get('ui.spinner'));
    const result = await page.evaluate(() => {
        const v = (window as any).viewer;
        const c = v.cameraControls;
        const V = v.camera.getPosition().constructor;
        c.beginSurfaceOrbit();
        c.activateSurfaceOrbit(new V(0, 0, 0));
        c.queueSurfaceOrbit(30, 10);
        c.update(1 / 60);
        c.endSurfaceOrbit();
        const wasCoasting = c._surfaceOrbit?.phase === 'coasting';
        const originalRead = c._desktopInput.read;
        let pendingMouse = 100;
        c._desktopInput.read = () => {
            const delta = pendingMouse; pendingMouse = 0;
            return { key: new Array(256).fill(0), button: [0, 0, 0], mouse: [delta, 0], wheel: [0] };
        };
        const position = new V(5, 2, 8), focus = new V(0, 2, 0);
        try {
            v.flyToCameraView({ position: position.toArray(), focus: focus.toArray(), roll: 0.2 }, 0.5);
            v.update(0.1);
            v.update(0.1);
            v.update(0.3);
            for (let i = 0; i < 120; i++) v.update(1 / 60);
            return { wasCoasting, positionError: c.getPosition().distance(position),
                directionError: v.camera.forward.distance(focus.sub(position).normalize()), surfaceGesture: !!c._surfaceOrbit };
        } finally { c._desktopInput.read = originalRead; }
    });
    expect(result.wasCoasting).toBe(true);
    expect(result.surfaceGesture).toBe(false);
    expect(result.positionError).toBeLessThan(1e-5);
    expect(result.directionError).toBeLessThan(1e-5);
});
