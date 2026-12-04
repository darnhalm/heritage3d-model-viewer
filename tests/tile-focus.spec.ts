import { expect, test } from '@playwright/test';

import { isCentralInView, normalizeProjectedDepth } from '../src/tiles/tile-focus';

const ORTHO = 1;
const PERSP = 0;

test('orthographic tile focus honors default, foveated and cursor modes uniformly', () => {
    const camPos = { x: 0, y: 0, z: 10 };
    const right = { x: 1, y: 0, z: 0 };
    const up = { x: 0, y: 1, z: 0 };
    const forward = { x: 0, y: 0, z: -1 };
    const orthoHeight = 10;
    const aspectRatio = 1.5;
    const sseDenom = 0.7;

    const centerTile = { x: 0, y: 0, z: 0 };
    const cornerTile = { x: 12, y: 8, z: 0 };
    const radius = 0.5;

    // 1. default (focusDirection === null): every tile is central regardless of position.
    expect(isCentralInView(centerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, null, null)).toBe(true);
    expect(isCentralInView(cornerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, null, null)).toBe(true);
    expect(isCentralInView(cornerTile, radius, PERSP, camPos, right, up, orthoHeight, aspectRatio, sseDenom, null, null)).toBe(true);

    // 2. foveated (focusOrigin === null): viewport center is prioritized, far corner is outside.
    expect(isCentralInView(centerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, forward, null)).toBe(true);
    expect(isCentralInView(cornerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, forward, null)).toBe(false);

    // 3. cursor (focusOrigin at corner ray): the corner tile under the cursor becomes prioritized.
    const cursorOrigin = { x: 12, y: 8, z: 10 };
    expect(isCentralInView(cornerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, forward, cursorOrigin)).toBe(true);
    expect(isCentralInView(centerTile, radius, ORTHO, camPos, right, up, orthoHeight, aspectRatio, sseDenom, forward, cursorOrigin)).toBe(false);
});

test('normalizeProjectedDepth turns orthographic NDC z into positive eye-space depth', () => {
    // Point closer than clip midpoint has negative NDC z in PlayCanvas ortho projection.
    const nearHalf = normalizeProjectedDepth({ x: 100, y: 200, z: -0.096 }, ORTHO, 0.01, 270);
    expect(nearHalf.x).toBe(100);
    expect(nearHalf.y).toBe(200);
    expect(nearHalf.z).toBeGreaterThan(0);

    // Points outside [-1, 1] remain hidden (negative z).
    expect(normalizeProjectedDepth({ x: 100, y: 200, z: -1.05 }, ORTHO, 0.01, 270).z).toBeLessThan(0);
    expect(normalizeProjectedDepth({ x: 100, y: 200, z: 1.05 }, ORTHO, 0.01, 270).z).toBeLessThan(0);

    // Perspective projection z is preserved unchanged.
    expect(normalizeProjectedDepth({ x: 100, y: 200, z: 42 }, PERSP, 0.01, 270).z).toBe(42);
});
