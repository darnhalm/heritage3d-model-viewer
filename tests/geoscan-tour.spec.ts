import { expect, test } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import ts from 'typescript';

let engine: typeof import('playcanvas');
let tour: typeof import('../src/geoscan-tour');
let temporary: string;

test.beforeAll(async () => {
    // Use native ESM: the engine's legacy require export is a browser UMD bundle.
    const nativeImport = new Function('specifier', 'return import(specifier)');
    const engineUrl = pathToFileURL(path.resolve('node_modules/playcanvas/build/playcanvas.dbg/src/index.js')).href;
    engine = await nativeImport(engineUrl);
    const source = (await readFile(path.resolve('src/geoscan-tour.ts'), 'utf8')).replace("'playcanvas'", JSON.stringify(engineUrl));
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
    temporary = await mkdtemp(path.join(os.tmpdir(), 'h3d-tour-test-'));
    const moduleFile = path.join(temporary, 'tour.mjs');
    await writeFile(moduleFile, js);
    tour = await nativeImport(pathToFileURL(moduleFile).href);
});

test.afterAll(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }); });

const point = {
    id: 'layer:one', title: 'Interior', description: '<b>literal text</b>\nsecond paragraph', color: '#e0a642',
    visible: true, holdTime: 5, coordinates: [0, 0, 0],
    camera: { position: [6378147, 5, 0], direction: [-1, 0, 0], up: [0, Math.sqrt(0.5), Math.sqrt(0.5)] }
};

test('WGS84 markers and ECEF camera vectors share the exact source transform and preserve roll', () => {
    const { geodeticToEcef, convertGeoscanTour } = tour;
    const { Mat4, Quat, Vec3 } = engine;
    expect(geodeticToEcef([0, 0, 0]).toArray()).toEqual([6378137, 0, 0]);
    expect(geodeticToEcef([90, 0, 0]).y).toBeCloseTo(6378137, 5);
    expect(geodeticToEcef([0, 90, 0]).z).toBeCloseTo(6356752.314245, 5);
    const transform = new Mat4().setFromAxisAngle(Vec3.RIGHT, -90);
    transform.mul2(transform, new Mat4().setTranslate(-6378137, 0, 0));
    const [p] = convertGeoscanTour([point], transform);
    expect(p.position).toEqual([0, 0, 0]);
    expect(p.camera!.position).toEqual([10, 0, -5].map(n => expect.closeTo(n, 6)));
    const camera = p.camera!;
    const dir = new Vec3(camera.focus).sub(new Vec3(camera.position)).normalize();
    const up = new Quat().setFromEulerAngles(
        Math.atan2(dir.y, Math.hypot(dir.x, dir.z)) * 180 / Math.PI,
        Math.atan2(-dir.x, -dir.z) * 180 / Math.PI, 0
    ).mul(new Quat().setFromAxisAngle(Vec3.BACK, camera.roll)).transformVector(Vec3.UP);
    const expectedUp = transform.transformVector(new Vec3(point.camera.up)).normalize();
    expect(up.distance(expectedUp)).toBeLessThan(1e-6);
    expect(p.color).toBe('#e0a642');
    expect(p.description).toBe(point.description);
    expect(p.holdTime).toBe(5);
    expect(camera).not.toHaveProperty('fov');
});

test('malformed or duplicate tour points cannot poison the viewer pose', () => {
    const { convertGeoscanTour } = tour;
    const { Mat4 } = engine;
    const points = convertGeoscanTour([null, {}, { ...point, coordinates: [NaN, 0, 0] }, point, point,
        { ...point, id: 'no-camera', visible: false, camera: { position: [0, 0, 0], direction: [0, 0, 0], up: [0, 1, 0] } }], new Mat4());
    expect(points).toHaveLength(2);
    expect(points[1].camera).toBeUndefined();
    expect(points[1].visible).toBe(false);
    expect(convertGeoscanTour(null, new Mat4())).toEqual([]);
});
