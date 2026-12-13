import { expect, test } from '@playwright/test';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import ts from 'typescript';

import { TileRequestQueue } from '../src/tiles/tile-request-queue';

let engine: typeof import('playcanvas');
let WalkRegions: typeof import('../src/tiles/walk-tile-streaming').WalkTileStreaming;
let temporary: string;
test.beforeAll(async () => {
    const nativeImport = new Function('specifier', 'return import(specifier)');
    const engineUrl = pathToFileURL(path.resolve('node_modules/playcanvas/build/playcanvas.dbg/src/index.js')).href;
    engine = await nativeImport(engineUrl);
    temporary = await mkdtemp(path.join(os.tmpdir(), 'h3d-walk-test-'));
    for (const name of ['tile-types', 'tile-math', 'walk-tile-streaming']) {
        let source = await readFile(`src/tiles/${name}.ts`, 'utf8');
        source = source.replaceAll("'playcanvas'", JSON.stringify(engineUrl)).replaceAll("'./tile-math'", "'./tile-math.mjs'").replaceAll("'./tile-types'", "'./tile-types.mjs'");
        await writeFile(path.join(temporary, `${name}.mjs`), ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
        }).outputText);
    }
    WalkRegions = (await nativeImport(pathToFileURL(path.join(temporary, 'walk-tile-streaming.mjs')).href)).WalkTileStreaming;
});
test.afterAll(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }); });

const tile = (x = 0, y = 0, z = 0, size = 0.4): any => ({
    state: 'unloaded', entity: null, bytes: 0, children: [], externalRoot: null, externalTilesetUri: null, implicit: null,
    contentUris: ['tile.glb'], geometricError: 0, refine: 'REPLACE', lastUsedFrame: -1, inFrustum: false,
    depth: 1, error: 0, distance: 0, central: false,
    obb: { center: new engine.Vec3(x, y, z), halfAxes: [new engine.Vec3(size, 0, 0), new engine.Vec3(0, size, 0), new engine.Vec3(0, 0, size)] }
});
const root = (children: any[]): any => ({ ...tile(0, 0, 0, 100), contentUris: [], geometricError: 100, children });
const ready = (t: any) => { t.state = 'ready'; t.entity = {}; t.bytes = 1024; return t; };
const callbacks = (requested: Set<any>) => ({
    content: (t: any) => { requested.add(t); t.state = 'queued'; },
    metadata: (t: any) => { requested.add(t); t.state = 'queued'; },
    intersectsClip: () => true
});
const view = { metersPerSceneUnit: 1, eyeHeight: 1.75, deltaTime: 0.16 };
const budget = 64 * 1024 * 1024;

test('regional selection requests offscreen support and surroundings without loading distant tiles', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const floor = tile(), rear = tile(0, 0, 4), far = tile(0, 0, 20);
    const tree = root([floor, rear, far]);
    regions.update(tree, new engine.Vec3(0, 1.75, 0), view, 10, budget, 0, 1, callbacks(requested));
    expect([...requested]).toEqual([floor, rear]);
    expect(floor.walkPriority).toBe('support');
    expect(rear.walkPriority).toBe('prefetch');
    ready(floor); regions.invalidate();
    regions.update(tree, new engine.Vec3(0, 1.75, 0), view, 11, budget, 1024, 1, callbacks(requested));
    expect(regions.support.has(floor)).toBe(true);
    expect(regions.protectedTiles.has(floor)).toBe(true);
    regions.clear();
    expect(regions.protectedTiles.size).toBe(0);
    expect(floor.walkPriority).toBeUndefined();
});

test('support keeps its parent until every intersecting REPLACE branch is ready', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const a = ready(tile(-0.3)), b = tile(0.3);
    const parent = ready({ ...tile(0, 0, 0, 2), geometricError: 1, children: [a, b] });
    regions.update(parent, new engine.Vec3(0, 1.75, 0), view, 1, budget, 2048, 1, callbacks(requested));
    expect([...regions.support]).toEqual([parent]);
    ready(b); regions.invalidate();
    regions.update(parent, new engine.Vec3(0, 1.75, 0), view, 2, budget, 3072, 1, callbacks(requested));
    expect([...regions.support]).toEqual([a, b]);
});

test('memory pressure suppresses background loading while calibrated support stays available', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const floor = tile(0, 0, 0, 40), rear = tile(0, 0, 400, 40);
    regions.update(root([floor, rear]), new engine.Vec3(0, 175, 0), { ...view, metersPerSceneUnit: 0.01, eyeHeight: 175 },
        1, budget, budget, 1, callbacks(requested));
    expect([...requested]).toEqual([floor]);
});

test('interior sphere radius is configurable without a forward ahead sphere and support is optional', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const near10 = tile(10, 1, 0), distant = tile(20, 1, 0), floor = tile(), tree = root([floor, near10, distant]);
    regions.update(tree, new engine.Vec3(0, 1.75, 0), { ...view, includeSupport: false, regionRadiusMeters: 6 }, 1, budget, 0, 1, callbacks(requested));
    expect(requested.has(floor)).toBe(true);
    expect(requested.has(near10)).toBe(false);
    expect(regions.support.size).toBe(0);
    expect(regions.getDebugRegions()?.support).toBeNull();
    expect(regions.getDebugRegions()?.ahead).toBeNull();
    expect(regions.getDebugRegions()?.region?.radius).toBe(6);

    regions.update(tree, new engine.Vec3(0, 1.75, 0), { ...view, includeSupport: false, regionRadiusMeters: 12 }, 2, budget, 0, 1, callbacks(requested));
    expect(requested.has(near10)).toBe(true);
    expect(requested.has(distant)).toBe(false);
    expect(regions.getDebugRegions()?.region?.radius).toBe(12);
    expect(regions.getDebugRegions()?.ahead).toBeNull();
});

test('the walking queue prioritizes support and limits background work to one slot', async () => {
    const queue = new TileRequestQueue(3);
    queue.setFrame(1); queue.setWalking(true); queue.setCollecting(true);
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const push = (id: string, role?: 'support' | 'prefetch') => queue.push({
        tile: { ...tile(), walkPriority: role, lastUsedFrame: role === undefined ? 1 : 0, inFrustum: role === undefined },
        run: () => new Promise<void>(resolve => { started.push(id); finish.set(id, resolve); })
    });
    for (let i = 0; i < 4; i++) push(`background-${i}`, 'prefetch');
    push('image'); push('support', 'support');
    queue.setCollecting(false); queue.dispatch();
    expect(started).toEqual(['support', 'image', 'background-0']);
    finish.get('support')!(); finish.get('image')!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toHaveLength(3);
    push('new-image');
    expect(started.at(-1)).toBe('new-image');
    queue.clear(); finish.forEach(resolve => resolve());
});


test('a pathological wide tree stays inside traversal, request and pin budgets', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const tree = root(Array.from({ length: 5000 }, () => tile()));
    regions.update(tree, new engine.Vec3(0, 1.75, 0), view, 1, budget, 0, 1, callbacks(requested));
    expect(regions.getStats().visited).toBeLessThanOrEqual(2048);
    expect(regions.getStats().targets).toBeLessThanOrEqual(64);
    expect(requested.size).toBeLessThanOrEqual(12);
});


test('cancelling a regional metadata entry preserves the same tile geometry request', async () => {
    const queue = new TileRequestQueue(2);
    queue.setCollecting(true);
    const shared = tile(), started: string[] = [];
    queue.push({ tile: shared, walkMetadata: true, run: async () => { started.push('metadata'); } });
    queue.push({ tile: shared, run: async () => { started.push('geometry'); } });
    queue.remove((_tile, entry) => entry.walkMetadata === true);
    queue.setCollecting(false); queue.dispatch();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toEqual(['geometry']);
});

test('background admission charges queued bytes and remembers an underestimated tile', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const first = tile(0, 1, 4), second = tile(0, 1, 5), tree = root([first, second]);
    const position = new engine.Vec3(0, 1.75, 0);
    const options = { ...view, includeSupport: false, deltaTime: 0.01 };
    const mib = 1024 * 1024;
    // The reserve at 32 MiB is 4.8 MiB. Two estimated 2 MiB tiles fit.
    regions.update(tree, position, options, 1, 32 * mib, 0, 1, callbacks(requested));
    expect([...requested]).toEqual([first, second]);
    expect(regions.acceptPrefetch(first, mib)).toBe(true);
    ready(first).bytes = mib;
    expect(regions.acceptPrefetch(second, 4 * mib)).toBe(false);
    second.state = 'unloaded';
    requested.clear();
    regions.invalidate();
    regions.update(tree, position, options, 2, 32 * mib, mib, 1, callbacks(requested));
    expect(requested.size).toBe(0);
    // A newly available reserve is effective even before the ordinary 150 ms refresh.
    regions.update(tree, position, options, 3, 64 * mib, mib, 1, callbacks(requested));
    expect([...requested]).toEqual([second]);
});

test('switching to orbit immediately releases support even without camera motion', () => {
    const regions = new WalkRegions(), requested = new Set<any>();
    const floor = ready(tile()), tree = root([floor]);
    const position = new engine.Vec3(0, 1.75, 0);
    const options = { ...view, deltaTime: 0.01 };
    regions.update(tree, position, options, 1, budget, floor.bytes, 1, callbacks(requested));
    expect(regions.support.has(floor)).toBe(true);
    regions.update(tree, position, { ...options, includeSupport: false }, 2, budget, floor.bytes, 1, callbacks(requested));
    expect(regions.support.size).toBe(0);
    expect(regions.getDebugRegions()?.support).toBeNull();
    expect(floor.walkPriority).toBe('prefetch');
});
