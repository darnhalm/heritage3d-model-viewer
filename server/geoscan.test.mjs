import assert from 'node:assert/strict';
import test from 'node:test';

import { createGeoscanHandler, parseSource, handler } from './geoscan.mjs';
import { parseTourLayer } from './geoscan-tour.mjs';

const access = '6ac432f9-21a7-4331-985b-0bf8af76df90';
const team = '91e66125-78af-466c-8fc8-37eb7ba57aa6';
const project = '8cf399de-ea33-40ba-b580-a58872562bca';
const dataset = 'c081caf3-fe23-455e-8e38-e2df8ab97018';
const data = 'eb52f0e7-324f-4a70-954c-62312de76626';
const source = `https://cloud.geoscan.ru/shared/projects/${access}`;
const origin = 'https://playcanvasviewer.website.yandexcloud.net';
const bytes = new Uint8Array(1000).map((_, i) => i % 256);

const requestFor = (action = 'resolve', headers, src = source) => {
    const url = new URL('https://viewer.test/api/geoscan');
    url.searchParams.set('source', src);
    url.searchParams.set('action', action);
    url.searchParams.set('dataset', dataset);
    return new Request(url, { headers: { origin, ...headers } });
};

const fixture = (options = {}) => {
    let time = Date.UTC(2026, 10, 26);
    const calls = [];
    let signatures = 0;
    let assets = 0;
    const fetch = async (value, init) => {
        const url = new URL(value);
        calls.push({ url, init });
        if (url.hostname === 'cloud.geoscan.ru') {
            assert.equal(init.redirect, 'manual');
            if (url.pathname.startsWith('/api/accesses/')) {
                if (options.denied) return new Response(null, { status: 302, headers: { location: 'https://login.geoscan.ru/' } });
                return Response.json({ teamUid: team, projectUid: project });
            }
            assert.equal(url.searchParams.get('access'), access);
            if (url.pathname.endsWith('/structures')) {
                if (options.viewDenied) return new Response(null, { status: 403 });
                return new Response(options.viewText ?? '', { headers: { 'content-type': 'application/stream+json' } });
            }
            if (/\/download\/presign\/tileset\.(3tz|copc\.laz|cog\.tif)$/.test(url.pathname)) {
                signatures++;
                const date = new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
                return Response.json({ url: `https://agisoft-prod-workspace-bucket.storage.yandexcloud.net/model.3tz?X-Amz-Date=${date}&X-Amz-Expires=3000&signature=${signatures}` });
            }
            if (url.pathname.endsWith('/geometries')) {
                assert.equal(init.headers.accept, 'application/stream+json');
                if (options.tourDenied) return new Response(null, { status: 403 });
                return new Response(options.tourBody ?? '', { headers: { 'content-type': 'application/stream+json' } });
            }
            if (url.pathname.endsWith('/tileset.json') && options.resource) return Response.json(options.resource);
            if (url.pathname.endsWith('/model.b3dm') && options.resource) {
                if (init.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(bytes.length) } });
                if (options.resourceFull) return new Response(bytes);
                const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
                const start = Number(startText), end = Math.min(Number(endText), bytes.length - 1);
                return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` } });
            }
            return Response.json({ projectInfo: { name: 'Kizhi', coordinateSystemInfo: options.localCoordinates ? [{ uid: team, type: 'LOCALCS' }] : [] }, structure: { datasets: options.empty ? [] : options.datasets ?? [
                { datasetUid: dataset, coordinateSystemUid: team, name: 'Kizhi.3tz', visualData: { dataUid: data, type: 'CESIUM_TILES_3TZ', status: 'COMPLETED', sizeInBytes: bytes.length } },
                { datasetUid: team, name: 'Tour', properties: { isPresentation: options.tour ? 'true' : 'false', color: '#e0a642' }, sourceData: { type: 'GEOJSON' }, visualData: { dataUid: project, type: null, status: 'COMPLETED' } }
            ] } });
        }
        assert.equal(url.hostname, 'agisoft-prod-workspace-bucket.storage.yandexcloud.net');
        assert.equal(init.headers['Accept-Encoding'], 'identity');
        assets++;
        if (options.expired && assets === 1) return new Response(null, { status: 403 });
        if (options.fullResponse) return new Response('must not be downloaded', { status: 200 });
        const range = init.headers.Range;
        const suffix = /^bytes=-(\d+)$/.exec(range);
        const explicit = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = suffix ? Math.max(0, bytes.length - Number(suffix[1])) : Number(explicit[1]);
        const end = suffix ? bytes.length - 1 : Math.min(Number(explicit[2]), bytes.length - 1);
        return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
            'content-range': `bytes ${start}-${end}/${bytes.length}`, etag: 'stable-model-version', 'content-length': String(end - start + 1)
        } });
    };
    return { handle: createGeoscanHandler({ fetch, now: () => time, allowedOrigins: options.allowedOrigins }), calls, advance: milliseconds => { time += milliseconds; }, signatures: () => signatures, assets: () => assets };
};

test('resolves public project metadata without leaking signed URLs or unrelated layers', async () => {
    const { handle, calls } = fixture();
    const response = await handle(requestFor());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { source, name: 'Kizhi', datasets: [{ id: dataset, name: 'Kizhi.3tz' }] });
    assert.equal(calls.length, 2);
});

test('accepts embed links but refuses forged hosts, private paths and mismatched project IDs', async () => {
    assert.equal(parseSource(`https://cloud.geoscan.ru/embedded/projects/${project}/${access}/?autoplay=0`).access, access);
    const { handle } = fixture();
    for (const src of ['http://cloud.geoscan.ru/shared/projects/' + access, source.replace('cloud.geoscan.ru', 'cloud.geoscan.ru.evil.test'), source.replace('/shared/', '/private/'), source.replace('https://', 'https://name@')]) {
        assert.equal((await handle(requestFor('resolve', undefined, src))).status, 400);
    }
    const mismatch = `https://cloud.geoscan.ru/embedded/projects/${team}/${access}`;
    assert.equal((await handle(requestFor('resolve', undefined, mismatch))).status, 400);
});

test('forwards exact ranges and exposes size and immutable archive validators', async () => {
    const { handle } = fixture();
    const response = await handle(requestFor('archive', { range: 'bytes=10-29' }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 10-29/1000');
    assert.equal(response.headers.get('etag'), 'stable-model-version');
    assert.match(response.headers.get('access-control-expose-headers'), /ETag/);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(10, 30));
    const suffix = await handle(requestFor('archive', { range: 'bytes=-65557' }));
    assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), bytes);
});

test('refuses whole archives, open-ended ranges, multiple ranges and overlarge requests before networking', async () => {
    const { handle, calls } = fixture();
    for (const range of [undefined, 'bytes=0-', 'bytes=0-1048576', 'bytes=-1048577', 'bytes=10-9', 'bytes=0-1,4-5', 'bytes=9007199254740992-9007199254740993']) {
        const response = await handle(requestFor('archive', range ? { range } : undefined));
        assert.equal(response.status, 416);
    }
    assert.equal(calls.length, 0);
    const full = fixture({ fullResponse: true });
    assert.equal((await full.handle(requestFor('archive', { range: 'bytes=0-9' }))).status, 502);
});

test('renews signed URLs during long sessions and coalesces parallel signing requests', async () => {
    const f = fixture();
    const req = () => requestFor('archive', { range: 'bytes=0-9' });
    await Promise.all(Array.from({ length: 8 }, () => f.handle(req())));
    assert.equal(f.signatures(), 1);
    f.advance(51 * 60 * 1000);
    assert.equal((await f.handle(req())).status, 206);
    assert.equal(f.signatures(), 2);
});

test('rechecks access and retries an expired signature once', async () => {
    const f = fixture({ expired: true });
    assert.equal((await f.handle(requestFor('archive', { range: 'bytes=0-9' }))).status, 206);
    assert.equal(f.signatures(), 2);
    assert.equal(f.calls.filter(call => call.url.pathname.startsWith('/api/accesses/')).length, 2);
});

test('reuses identical ranges briefly and coalesces simultaneous byte requests', async () => {
    const f = fixture();
    const req = () => requestFor('archive', { range: 'bytes=0-19' });
    const results = await Promise.all(Array.from({ length: 6 }, () => f.handle(req())));
    for (const response of results) assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(0, 20));
    assert.equal(f.assets(), 1);
    const cached = await f.handle(req());
    assert.equal(cached.headers.get('x-geoscan-cache'), 'HIT');
    assert.equal(cached.headers.get('cache-control'), 'no-store');
    f.advance(31000);
    assert.equal((await f.handle(req())).headers.get('x-geoscan-cache'), 'MISS');
    assert.equal(f.assets(), 2);
});

test('cached bytes do not bypass a subsequently closed public link', async () => {
    const options = {};
    const f = fixture(options);
    const req = () => requestFor('archive', { range: 'bytes=0-19' });
    assert.equal((await f.handle(req())).status, 206);
    options.denied = true;
    f.advance(61000);
    assert.equal((await f.handle(req())).status, 403);
    assert.equal(f.assets(), 1);
});

test('byte cache bounds the number of tiny entries and never confuses adjacent ranges', async () => {
    const f = fixture();
    for (let start = 0; start < 257; start++) {
        const response = await f.handle(requestFor('archive', { range: `bytes=${start}-${start}` }));
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, start + 1));
    }
    assert.equal(f.assets(), 257);
    assert.equal((await f.handle(requestFor('archive', { range: 'bytes=0-0' }))).headers.get('x-geoscan-cache'), 'MISS');
    assert.equal(f.assets(), 258);
});

test('closed public access and missing models are explicit errors, never login redirects', async () => {
    const closed = await fixture({ denied: true }).handle(requestFor());
    assert.equal(closed.status, 403);
    assert.deepEqual(await closed.json(), { error: 'access_denied' });
    const empty = await fixture({ empty: true }).handle(requestFor());
    assert.equal(empty.status, 422);
    assert.deepEqual(await empty.json(), { error: 'no_models' });
});

test('cloud function envelope preserves CORS for preflights', async () => {
    const result = await handler({ httpMethod: 'OPTIONS', headers: { origin }, queryStringParameters: {} });
    assert.equal(result.statusCode, 204);
    assert.equal(result.headers['access-control-allow-origin'], origin);
    assert.equal(result.isBase64Encoded, true);
});

test('rejects foreign origins before upstream access, including preflights and null origins', async () => {
    const { handle, calls } = fixture();
    for (const value of ['https://cloud.geoscan.ru', `${origin}.evil.test`, 'https://other.test', 'null']) {
        for (const method of ['GET', 'OPTIONS']) {
            const req = requestFor('resolve', { origin: value });
            const response = await handle(new Request(req, { method }));
            assert.equal(response.status, 403);
            assert.equal(response.headers.get('access-control-allow-origin'), origin);
            assert.equal(response.headers.get('vary'), 'Origin');
        }
    }
    assert.equal(calls.length, 0);
});

test('CORS varies per response even when archive bytes are shared between allowed origins', async () => {
    const f = fixture({ allowedOrigins: [origin, 'http://localhost:43498'] });
    const first = await f.handle(requestFor('archive', { range: 'bytes=0-19' }));
    assert.equal(first.headers.get('access-control-allow-origin'), origin);
    const second = await f.handle(requestFor('archive', { origin: 'http://localhost:43498', range: 'bytes=0-19' }));
    assert.equal(second.headers.get('access-control-allow-origin'), 'http://localhost:43498');
    assert.equal(second.headers.get('x-geoscan-cache'), 'HIT');
    assert.equal(f.assets(), 1);
    const req = requestFor();
    req.headers.delete('origin');
    const serverResponse = await f.handle(req);
    assert.equal(serverResponse.status, 200);
    assert.equal(serverResponse.headers.get('access-control-allow-origin'), origin);
});

const tourRow = (uid, properties = {}, coordinates = [35, 62, 50]) => JSON.stringify({ uid, content: JSON.stringify({
    type: 'Feature', geometry: { type: 'Point', coordinates }, properties: {
        ac_name: 'Point', ac_description: 'first\\nsecond', ac_duration: 5,
        ac_point_of_view: { destination: [2446984, 1727738, 5612216], orientation: { direction: [1, 0, 0], up: [0, 1, 0] } }, ...properties
    }
}), documents: [{ url: 'must-not-be-forwarded' }] });

test('reads presentation layers with public access and preserves order, text, individual colours and cameras', async () => {
    const f = fixture({ tour: true, tourBody: [tourRow('one', { ac_color: '#ff0101' }), tourRow('two', { ac_visibility: false })].join('\n') });
    const response = await f.handle(requestFor('tour'));
    assert.equal(response.status, 200);
    const { points } = await response.json();
    assert.equal(points.length, 2);
    assert.deepEqual(points.map(p => p.id), [`${team}:one`, `${team}:two`]);
    assert.deepEqual(points.map(p => p.color), ['#ff0101', '#e0a642']);
    assert.equal(points[0].description, 'first\nsecond');
    assert.equal(points[0].holdTime, 5);
    assert.equal(points[1].visible, false);
    assert.deepEqual(points[0].camera.up, [0, 1, 0]);
    assert.equal(points[0].documents, undefined);
    assert.equal(f.signatures(), 0);
    assert.equal(f.calls.at(-1).url.pathname, `/api/teams/${team}/projects/${project}/datasets/${team}/layers/${project}/geometries`);
});

test('empty tours need no layer requests and denied tour reads cannot bypass public access', async () => {
    const empty = fixture();
    assert.deepEqual(await (await empty.handle(requestFor('tour'))).json(), { points: [] });
    assert.equal(empty.calls.length, 2);
    assert.equal((await fixture({ denied: true, tour: true }).handle(requestFor('tour'))).status, 403);
    const denied = await fixture({ tour: true, tourDenied: true }).handle(requestFor('tour'));
    assert.equal(denied.status, 502);
    const f = fixture({ tour: true });
    const req = requestFor('tour');
    const url = new URL(req.url); url.searchParams.set('dataset', team);
    assert.equal((await f.handle(new Request(url, { headers: { origin } }))).status, 404);
    assert.equal(f.calls.length, 2);
});

test('malformed tour entries are skipped and output is bounded', () => {
    const layer = { id: team, color: '#e0a642' };
    const text = ['{', tourRow('bad', {}, [500, 62, 50]), tourRow('ok', { ac_color: 'url(javascript:x)', ac_point_of_view: {} })].join('\n');
    const points = parseTourLayer(text, layer);
    assert.equal(points.length, 1);
    assert.equal(points[0].color, '#e0a642');
    assert.equal(points[0].camera, undefined);
    assert.equal(parseTourLayer(Array.from({ length: 1005 }, (_, i) => tourRow(String(i))).join('\n'), layer).length, 1000);
});

const formatDataset = (id, type, name = type) => ({
    datasetUid: id, name, visualData: { dataUid: data, type, status: 'COMPLETED', sizeInBytes: bytes.length }
});

test('exposes all supported public project layers, including unpacked models, COPC clouds and COG rasters', async () => {
    const f = fixture({ datasets: [
        formatDataset(dataset, 'CESIUM_TILES'), formatDataset(team, 'CESIUM_TILES_3TZ'),
        formatDataset(project, 'COPC_LAZ'), formatDataset(access, 'RASTER_MAP_COG'),
        formatDataset(data, 'GEOJSON')
    ] });
    const result = await (await f.handle(requestFor())).json();
    assert.deepEqual(result.datasets, [
        { id: dataset, name: 'CESIUM_TILES', type: 'CESIUM_TILES' },
        { id: team, name: 'CESIUM_TILES_3TZ' },
        { id: project, name: 'COPC_LAZ', type: 'COPC_LAZ' },
        { id: access, name: 'RASTER_MAP_COG', type: 'RASTER_MAP_COG' }
    ]);
    assert.equal(f.calls.length, 2);
});

test('uses the COPC presign filename and keeps signed URLs server-side', async () => {
    const f = fixture({ datasets: [formatDataset(dataset, 'COPC_LAZ')] });
    const result = await f.handle(requestFor('archive', { range: 'bytes=10-29' }));
    assert.equal(result.status, 206);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes.slice(10, 30));
    assert.equal(f.calls[2].url.pathname, `/api/teams/${team}/projects/${project}/datasets/${dataset}/tilesets/${data}/download/presign/tileset.copc.laz`);
    assert.equal(result.headers.get('location'), null);
});

test('uses the COG presign filename and keeps signed URLs server-side', async () => {
    const f = fixture({ datasets: [formatDataset(dataset, 'RASTER_MAP_COG')] });
    const result = await f.handle(requestFor('archive', { range: 'bytes=10-29' }));
    assert.equal(result.status, 206);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes.slice(10, 30));
    assert.equal(f.calls[2].url.pathname, `/api/teams/${team}/projects/${project}/datasets/${dataset}/tilesets/${data}/download/presign/tileset.cog.tif`);
    assert.equal(result.headers.get('location'), null);
});

const resourceRequest = (path, headers, method = 'GET') => {
    const url = new URL(requestFor('resource').url);
    url.searchParams.set('path', path);
    return new Request(url, { method, headers: { origin, ...headers } });
};

test('reads scoped unpacked tileset JSON and bounded binary ranges without presigning', async () => {
    const tileset = { asset: { version: '1.0' }, root: { content: { uri: 'model.b3dm' } } };
    const f = fixture({ datasets: [formatDataset(dataset, 'CESIUM_TILES')], resource: tileset });
    assert.deepEqual(await (await f.handle(resourceRequest('tileset.json'))).json(), tileset);
    const read = await f.handle(resourceRequest('model.b3dm', { range: 'bytes=10-29' }));
    assert.equal(read.status, 206);
    assert.deepEqual(new Uint8Array(await read.arrayBuffer()), bytes.slice(10, 30));
    assert.equal((await f.handle(resourceRequest('model.b3dm', { range: 'bytes=10-29' }))).headers.get('x-geoscan-cache'), 'HIT');
    const head = await f.handle(resourceRequest('model.b3dm', undefined, 'HEAD'));
    assert.equal(head.headers.get('content-length'), String(bytes.length));
    assert.equal(f.signatures(), 0);
    assert.equal((await f.handle(requestFor('archive', { range: 'bytes=0-9' }))).status, 400);
    assert.equal((await fixture().handle(resourceRequest('tileset.json'))).status, 400);
});

test('unpacked resources cannot escape a dataset or trigger a whole-model download', async () => {
    const f = fixture({ datasets: [formatDataset(dataset, 'CESIUM_TILES')], resource: {} });
    for (const path of ['', '../tileset.json', '%2e%2e/tileset.json', '/tileset.json', 'a//b.json', 'https://evil.test/model', 'a\\b.json', 'x%252fy.json', 'x?access=other', 'x#hash', 'download/presign/tileset.json', '%64ownload/presign/tileset.json']) {
        assert.equal((await f.handle(resourceRequest(path))).status, 400, path);
    }
    assert.equal(f.calls.length, 2);
    assert.equal((await f.handle(resourceRequest('model.b3dm'))).status, 400);
    assert.equal((await f.handle(resourceRequest('model.b3dm', { range: 'bytes=0-1048576' }))).status, 416);
    assert.equal(f.calls.length, 2);
    const full = fixture({ datasets: [formatDataset(dataset, 'CESIUM_TILES')], resource: {}, resourceFull: true });
    assert.equal((await full.handle(resourceRequest('model.b3dm', { range: 'bytes=0-9' }))).status, 502);
});

test('versioned catalogs expose only public generation IDs and reject changed byte sources', async () => {
    const f = fixture();
    const url = new URL(requestFor().url); url.searchParams.set('versions', '1');
    const result = await (await f.handle(new Request(url, { headers: { origin } }))).json();
    assert.equal(result.datasets[0].version, data);
    const wrong = new URL(requestFor('archive').url); wrong.searchParams.set('version', team);
    const changed = await f.handle(new Request(wrong, { headers: { origin, range: 'bytes=0-9' } }));
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), { error: 'model_changed' });
    assert.equal(f.assets(), 0);
    wrong.searchParams.set('version', data);
    assert.equal((await f.handle(new Request(wrong, { headers: { origin, range: 'bytes=0-9' } }))).status, 206);
});

test('optional scene view reads only the project root and coalesces cached structure requests', async () => {
    const view = { destination: [6378147, 5, 10], orientation: { direction: [-1, 0, 0], up: [0, 0, 1] } };
    const body = [{ uid: dataset, properties: { defaultPointOfView: JSON.stringify({ ...view, destination: [1, 2, 3] }) } },
        { uid: project, properties: { defaultPointOfView: JSON.stringify(view), unrelated: 'do not expose' } }].map(row => JSON.stringify(row)).join('\n');
    const f = fixture({ viewText: body });
    const url = new URL(requestFor().url); url.searchParams.set('view', '1');
    const responses = await Promise.all([f.handle(new Request(url, { headers: { origin } })), f.handle(new Request(url, { headers: { origin } }))]);
    for (const response of responses) {
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.deepEqual(result.initialCamera, { position: view.destination, ...view.orientation });
        assert.equal(JSON.stringify(result).includes('unrelated'), false);
    }
    assert.equal(f.calls.filter(call => call.url.pathname.endsWith('/structures')).length, 1);
});

test('absent, invalid and denied default views never prevent loading the project', async () => {
    for (const options of [{}, { viewDenied: true }, { viewText: 'not json' },
        { viewText: JSON.stringify({ uid: project, properties: { defaultPointOfView: JSON.stringify({ destination: [1, 2, 3], orientation: { direction: [0, 0, 0], up: [0, 0, 1] } }) } }) }]) {
        const f = fixture(options), url = new URL(requestFor().url); url.searchParams.set('view', '1');
        const response = await f.handle(new Request(url, { headers: { origin } }));
        assert.equal(response.status, 200);
        const data = await response.json();
        assert.equal(data.initialCamera, undefined); assert.equal(data.datasets.length, 1);
    }
});

test('local camera coordinates are selected from the dataset CRS and do not change the legacy resolve schema', async () => {
    const f = fixture({ localCoordinates: true });
    const url = new URL(requestFor().url); url.searchParams.set('view', '1');
    const data = await (await f.handle(new Request(url, { headers: { origin } }))).json();
    assert.equal(data.datasets[0].localCoordinates, true);
    const legacy = await (await f.handle(requestFor())).json();
    assert.equal(legacy.datasets[0].localCoordinates, undefined);
});

test('resolves shared SITE links (/shared/sites/<uuid>/view) and reads child project CESIUM_TILES resources', async () => {
    const childProject = 'eda1746d-42e8-4464-82a6-4cf337103439';
    const siteSource = `https://cloud.geoscan.ru/shared/sites/${access}/view`;
    assert.equal(parseSource(siteSource).access, access);

    const fetch = async (value, init) => {
        const url = new URL(value);
        if (url.pathname === `/api/accesses/${access}`) {
            return Response.json({ teamUid: team, projectUid: project });
        }
        if (url.pathname === `/api/teams/${team}/projects/${project}`) {
            return Response.json({ projectInfo: { name: 'Palmira_2019', type: 'SITE' }, structure: { datasets: [] } });
        }
        if (url.pathname === `/api/teams/${team}/sites/${project}`) {
            return Response.json({ uid: project, name: 'Palmira_2019', projects: [{ uid: childProject, name: 'Palmira' }] });
        }
        if (url.pathname === `/api/teams/${team}/projects/${childProject}`) {
            return Response.json({
                projectInfo: { name: 'Palmira', version: 'v1' },
                structure: {
                    datasets: [{
                        datasetUid: dataset,
                        name: 'Palmira_2019_merged.zip',
                        visualData: { dataUid: data, type: 'CESIUM_TILES', status: 'COMPLETED', sizeInBytes: 17000000000 }
                    }]
                }
            });
        }
        if (url.pathname === `/api/teams/${team}/projects/${childProject}/datasets/${dataset}/tilesets/${data}/tileset.json`) {
            return Response.json({ asset: { version: '1.0' }, root: { geometricError: 100 } });
        }
        if (url.pathname === `/api/teams/${team}/projects/${childProject}/datasets/${dataset}/tilesets/${data}/Data/a.b3dm`) {
            const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
            const start = Number(startText), end = Math.min(Number(endText), bytes.length - 1);
            return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` } });
        }
        return new Response('not found', { status: 404 });
    };

    const handle = createGeoscanHandler({ fetch });
    const resolved = await handle(requestFor('resolve', undefined, siteSource));
    assert.equal(resolved.status, 200);
    const meta = await resolved.json();
    assert.equal(meta.name, 'Palmira_2019');
    assert.deepEqual(meta.datasets, [{ id: dataset, name: 'Palmira_2019_merged.zip', type: 'CESIUM_TILES' }]);

    const tileJsonUrl = new URL(requestFor('resource', undefined, siteSource).url);
    tileJsonUrl.searchParams.set('path', 'tileset.json');
    const tileJsonRes = await handle(new Request(tileJsonUrl, { headers: { origin } }));
    assert.equal(tileJsonRes.status, 200);
    assert.equal((await tileJsonRes.json()).asset.version, '1.0');

    const tileBinUrl = new URL(requestFor('resource', undefined, siteSource).url);
    tileBinUrl.searchParams.set('path', 'Data/a.b3dm');
    const tileBinRes = await handle(new Request(tileBinUrl, { headers: { origin, range: 'bytes=0-15' } }));
    assert.equal(tileBinRes.status, 206);
    assert.deepEqual(new Uint8Array(await tileBinRes.arrayBuffer()), bytes.slice(0, 16));
});

test('reads non-presentation GeoJSON vector layers (Point, LineString, Polygon) when layers=1 is requested', async () => {
    const vectorId = '11111111-2222-3333-4444-555555555555';
    const vectorDataId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    const vectorNdjson = [
        JSON.stringify({ uid: 'p1', content: { type: 'Feature', geometry: { type: 'Point', coordinates: [38.2687, 34.5505, 406.05] }, properties: { ac_name: 'Точка', ac_color: '#57e042', ac_visibility: true } } }),
        JSON.stringify({ uid: 'l1', content: { type: 'Feature', geometry: { type: 'LineString', coordinates: [[38.2687, 34.5505, 406.09], [38.2688, 34.5506, 406.05]] }, properties: { ac_name: 'Ломаная', ac_color: '#57e042', ac_length_meters: 4.116 } } }),
        JSON.stringify({ uid: 'g1', content: { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[38.2687, 34.5505, 406.05], [38.2688, 34.5506, 406.04], [38.2686, 34.5507, 406.05], [38.2687, 34.5505, 406.05]]] }, properties: { ac_name: 'Полигон', ac_color: '#57e04266', ac_stroke_color: '#57e042', ac_area_square_meters: 5.735, ac_perimeter3d_meters: 10.018 } } })
    ].join('\n');

    const f = fixture({
        datasets: [
            { datasetUid: dataset, name: 'Model.3tz', visualData: { dataUid: data, type: 'CESIUM_TILES_3TZ', status: 'COMPLETED', sizeInBytes: bytes.length } },
            { datasetUid: vectorId, name: 'Слой 1', properties: { name: 'Слой 1', isPresentation: false, color: '#57e042' }, sourceData: { type: 'GEOJSON' }, visualData: { dataUid: vectorDataId, type: null, status: 'COMPLETED' } }
        ],
        tourBody: vectorNdjson
    });

    const url = new URL(requestFor('tour').url);
    url.searchParams.set('layers', '1');
    const res = await f.handle(new Request(url, { headers: { origin } }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.points, []);
    assert.equal(body.vectorLayers.length, 1);
    assert.equal(body.vectorLayers[0].name, 'Слой 1');
    assert.equal(body.vectorLayers[0].features.length, 3);
    assert.equal(body.vectorLayers[0].features[0].geometryType, 'Point');
    assert.equal(body.vectorLayers[0].features[1].geometryType, 'LineString');
    assert.equal(body.vectorLayers[0].features[1].lengthM, 4.116);
    assert.equal(body.vectorLayers[0].features[2].geometryType, 'Polygon');
    assert.equal(body.vectorLayers[0].features[2].color, '#57e042');
    assert.equal(body.vectorLayers[0].features[2].areaM2, 5.735);
});
