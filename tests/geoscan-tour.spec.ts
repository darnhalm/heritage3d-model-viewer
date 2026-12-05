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

test('2D COG tours project EPSG:4326, UTM and LOCALCS markers and cameras onto the canvas', () => {
    const { convertGeoscanTour, geodeticToEcef } = tour;
    const { Mat4, Vec3 } = engine;
    const sourceToWorld = new Mat4().setFromAxisAngle(Vec3.RIGHT, -90);

    // 1) Geographic EPSG:4326 raster (like Van Eyck uploaded in WGS84).
    const geo4326 = {
        crs: 'EPSG:4326',
        originX: -0.08,
        originY: 1.48,
        scaleX: 0.0001,
        scaleY: 0.0001
    };
    const [marker4326] = convertGeoscanTour([{
        id: 'p1',
        title: 'Fountain',
        description: '',
        color: '#e042d8',
        visible: true,
        holdTime: 5,
        coordinates: [1.22, 0.28, -4800],
        camera: {
            position: [6393845, 134422, -10862],
            direction: [-0.547, 0.024, 0.836],
            up: [0.836, 0.041, 0.546]
        }
    }], sourceToWorld, {
        profile: {
            widthPx: 26000,
            heightPx: 16000,
            gsdMeters: 11.131949,
            normal: new Vec3(0, -1, 0),
            up: new Vec3(0, 0, 1),
            geo: geo4326
        },
        center: new Vec3(0, 0, 0)
    });
    const widthM = 26000 * 11.131949;
    const heightM = 16000 * 11.131949;
    // u = (1.22 - (-0.08)) / 2.6 = 0.5 -> x = 0; v = (1.48 - 0.28) / 1.6 = 0.75 -> y = -0.25 * heightM
    expect(marker4326.position[0]).toBeCloseTo(0, 1);
    expect(marker4326.position[1]).toBeCloseTo(-0.25 * heightM, 1);
    expect(marker4326.position[2]).toBeCloseTo(0, 5);
    expect(marker4326.normal).toEqual([0, 0, 1].map(n => expect.closeTo(n, 5)));
    expect(marker4326.camera!.position[2]).toBeGreaterThan(heightM * 0.02);
    expect(marker4326.camera!.focus[2]).toBeCloseTo(0, 5);
    expect(Math.abs(marker4326.camera!.focus[0])).toBeLessThan(widthM);

    // 2) Metric UTM 37N (EPSG:32637) raster with WGS84 tour point near central meridian 39E (x = 500000m, y = 0m).
    const [markerUtm] = convertGeoscanTour([{
        id: 'utm1',
        title: 'Center',
        description: '',
        color: '#ff0101',
        visible: true,
        holdTime: 5,
        coordinates: [39, 0, 0]
    }], sourceToWorld, {
        profile: {
            widthPx: 2000,
            heightPx: 1000,
            gsdMeters: 0.001,
            normal: new Vec3(0, -1, 0),
            up: new Vec3(0, 0, 1),
            geo: { crs: 'EPSG:32637', originX: 499999, originY: 0.5, scaleX: 0.001, scaleY: 0.001 }
        },
        center: new Vec3(0, 0, 0)
    });
    expect(markerUtm.position[0]).toBeCloseTo(0, 2);
    expect(markerUtm.position[1]).toBeCloseTo(0, 2);
    expect(markerUtm.position[2]).toBeCloseTo(0, 5);

    // 3) LOCALCS metric raster where Geoscan places local (0.5m, -0.25m) in ENU around (0, 0).
    const ecefCenter = geodeticToEcef([0, 0, 0]);
    const localLon = (0.5 / ecefCenter.x) * 180 / Math.PI;
    const localLat = (-0.25 / ecefCenter.x) * 180 / Math.PI;
    const [markerLocal] = convertGeoscanTour([{
        id: 'loc1',
        title: 'Local',
        description: '',
        color: '#ff0101',
        visible: true,
        holdTime: 5,
        coordinates: [localLon, localLat, 0]
    }], sourceToWorld, {
        profile: {
            widthPx: 2000,
            heightPx: 1000,
            gsdMeters: 0.001,
            normal: new Vec3(0, -1, 0),
            up: new Vec3(0, 0, 1),
            geo: { originX: -1, originY: 0.5, scaleX: 0.001, scaleY: 0.001 }
        },
        center: new Vec3(0, 0, 0),
        localCoordinates: true
    });
    expect(markerLocal.position[0]).toBeCloseTo(0.5, 2);
    expect(markerLocal.position[1]).toBeCloseTo(-0.25, 2);
    expect(markerLocal.position[2]).toBeCloseTo(0, 5);
});
