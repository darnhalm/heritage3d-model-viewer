/** Public Geoscan adapter: bounded 3TZ/COPC ranges and scoped unpacked 3D Tiles resources. */
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { Readable } from 'node:stream';

import { parseTourLayer, parseVectorLayer } from './geoscan-tour.mjs';

const API = 'https://cloud.geoscan.ru';
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const uuidPattern = new RegExp(`^${UUID}$`, 'i');
const MAX_RANGE = 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;
const BYTE_CACHE_LIMIT = 32 * 1024 * 1024;
const BYTE_CACHE_ENTRIES = 256;
const BYTE_CACHE_TTL = 30000;
const PRODUCTION_ORIGIN = 'https://playcanvasviewer.website.yandexcloud.net';
const cors = {
    vary: 'Origin',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'Range',
    'access-control-expose-headers': 'Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified, X-Geoscan-Cache',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
};

class GeoscanError extends Error {
    constructor(code, status = 502) {
        super(code);
        this.status = status;
    }
}

/** Keep unpacked resources inside the selected public dataset's tileset directory. */
function validateResourcePath(value) {
    if (!value || value.length > 1024) throw new GeoscanError('invalid_request', 400);
    return value.split('/').map(part => {
        let decoded;
        try { decoded = decodeURIComponent(part); } catch { throw new GeoscanError('invalid_request', 400); }
        if (!decoded || decoded === '.' || decoded === '..' || decoded.toLowerCase() === 'download' ||
            /[\\/:?#%\x00-\x1f]/.test(decoded)) throw new GeoscanError('invalid_request', 400);
        return encodeURIComponent(decoded);
    }).join('/');
}

/** Accept only public links, never an arbitrary upstream URL or an authenticated project. */
export function parseSource(value) {
    let url;
    try { url = new URL(value); } catch { throw new GeoscanError('invalid_link', 400); }
    if (url.protocol !== 'https:' || url.hostname !== 'cloud.geoscan.ru' || url.port || url.username || url.password) {
        throw new GeoscanError('invalid_link', 400);
    }
    const shared = new RegExp(`^/shared/projects/(${UUID})/?$`, 'i').exec(url.pathname);
    const sharedSite = new RegExp(`^/shared/sites/(${UUID})(?:/view)?/?$`, 'i').exec(url.pathname);
    const embedded = new RegExp(`^/embedded/projects/(${UUID})/(${UUID})/?$`, 'i').exec(url.pathname);
    if (!shared && !sharedSite && !embedded) throw new GeoscanError('invalid_link', 400);
    return {
        access: (shared?.[1] ?? sharedSite?.[1] ?? embedded[2]).toLowerCase(),
        project: embedded?.[1].toLowerCase(),
        source: `${url.origin}${url.pathname.replace(/\/$/, '')}`
    };
}

// Geoscan uses Russian Trusted CA and omits its intermediate. Scope the supplied official
// chain to this host; storage and all other HTTPS requests keep the normal trust store.
const geoscanAgent = new https.Agent({
    ca: readFileSync(new URL('./certs/geoscan-ca.pem', import.meta.url)),
    keepAlive: true,
    maxSockets: 6,
    maxFreeSockets: 2
});

function upstreamFetch(input, init) {
    if (new URL(input).origin !== API) return fetch(input, init);
    return new Promise((resolve, reject) => {
        const req = https.request(input, { method: init.method ?? 'GET', headers: init.headers, signal: init.signal, agent: geoscanAgent }, (res) => {
            resolve(new Response([204, 304].includes(res.statusCode) ? null : Readable.toWeb(res), {
                status: res.statusCode, headers: res.headers
            }));
        });
        req.once('error', reject);
        req.end();
    });
}

export function createGeoscanHandler({
    fetch: request = upstreamFetch, now = Date.now,
    allowedOrigins = (process.env.GEOSCAN_ALLOWED_ORIGINS ?? PRODUCTION_ORIGIN).split(',').map(value => value.trim()).filter(Boolean)
} = {}) {
    const origins = new Set(allowedOrigins.map((value) => {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) throw new Error('Invalid allowed origin');
        return url.origin;
    }));
    const projects = new Map();
    const initialViews = new Map();
    const signatures = new Map();
    const inFlight = new Map();
    const byteCache = new Map();
    const byteRequests = new Map();
    let cachedBytes = 0;

    const forgetBytes = (key) => {
        const entry = byteCache.get(key);
        if (entry) cachedBytes -= entry.body.byteLength;
        byteCache.delete(key);
    };

    const cached = async (cache, key, load) => {
        const item = cache.get(key);
        if (item && item.expires > now()) return item.value;
        const pendingKey = `${cache === projects ? 'project' : cache === initialViews ? 'view' : 'signature'}:${key}`;
        if (!inFlight.has(pendingKey)) {
            const pending = load().then(({ value, expires }) => {
                if (cache.size >= 256) cache.delete(cache.keys().next().value);
                cache.set(key, { value, expires });
                return value;
            }).finally(() => inFlight.delete(pendingKey));
            inFlight.set(pendingKey, pending);
        }
        return inFlight.get(pendingKey);
    };

    const apiJson = async (path) => {
        const response = await request(`${API}${path}`, {
            redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' }
        });
        if ([301, 302, 303, 307, 308, 401, 403, 404].includes(response.status)) {
            await response.body?.cancel();
            throw new GeoscanError('access_denied', 403);
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new GeoscanError('upstream_unavailable');
        }
        const bytes = await readBounded(response, MAX_JSON);
        try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new GeoscanError('upstream_unavailable'); }
    };

    const extractProjectEntries = (projectBase, projectJson, labelPrefix = '') => {
        const rawDatasets = projectJson.structure?.datasets ?? [];
        const crsList = projectJson.projectInfo?.coordinateSystemInfo ?? [];
        const datasets = rawDatasets.filter(dataset =>
            uuidPattern.test(dataset.datasetUid) && uuidPattern.test(dataset.visualData?.dataUid) &&
            ['CESIUM_TILES_3TZ', 'CESIUM_TILES', 'COPC_LAZ', 'RASTER_MAP_COG'].includes(dataset.visualData?.type) && dataset.visualData?.status === 'COMPLETED'
        ).map((dataset) => {
            const rawName = dataset.properties?.name || dataset.name || 'Geoscan';
            return {
                id: dataset.datasetUid,
                name: labelPrefix ? `${labelPrefix} / ${rawName}` : rawName,
                dataId: dataset.visualData.dataUid,
                type: dataset.visualData.type,
                localCoordinates: crsList.some(crs => crs.uid === dataset.coordinateSystemUid && crs.type === 'LOCALCS'),
                size: Number(dataset.visualData.sizeInBytes) || 0,
                projectBase
            };
        });
        const geojsonLayers = rawDatasets.filter(layer =>
            uuidPattern.test(layer.datasetUid) && uuidPattern.test(layer.visualData?.dataUid) &&
            layer.sourceData?.type === 'GEOJSON' && layer.visualData?.status === 'COMPLETED' &&
            // GeoJSON defaults to WGS 84; an explicitly different CRS needs a separate conversion.
            !crsList.some(crs => crs.uid === layer.coordinateSystemUid && Number(crs.epsgCode) !== 4326)
        );
        const tours = geojsonLayers.filter(layer => [true, 'true'].includes(layer.properties?.isPresentation))
        .slice(0, 4)
        .map(layer => ({
            id: layer.datasetUid,
            name: layer.properties?.name || layer.name || 'Tour',
            dataId: layer.visualData.dataUid,
            color: layer.properties?.color,
            projectBase
        }));
        const vectorLayers = geojsonLayers.filter(layer => ![true, 'true'].includes(layer.properties?.isPresentation))
        .slice(0, 8)
        .map(layer => ({
            id: layer.datasetUid,
            name: layer.properties?.name || layer.name || 'Layer',
            dataId: layer.visualData.dataUid,
            color: layer.properties?.color,
            projectBase
        }));
        return { datasets, tours, vectorLayers };
    };

    const projectFor = source => cached(projects, source.access, async () => {
        const access = await apiJson(`/api/accesses/${source.access}`);
        if (!uuidPattern.test(access.teamUid) || !uuidPattern.test(access.projectUid) ||
            (source.project && source.project !== access.projectUid.toLowerCase())) {
            throw new GeoscanError('invalid_link', 400);
        }
        const base = `/api/teams/${access.teamUid}/projects/${access.projectUid}`;
        const project = await apiJson(`${base}?access=${source.access}`);
        let { datasets, tours, vectorLayers } = extractProjectEntries(base, project);
        let viewBase = base;
        let version = project.projectInfo?.version ?? '';

        // Geoscan "Sites" (`type: "SITE"`, `/shared/sites/<access>/view`) are containers whose
        // actual datasets live inside child projects listed under `/api/teams/{team}/sites/{site}`.
        if (!datasets.length && project.projectInfo?.type === 'SITE') {
            const site = await apiJson(`/api/teams/${access.teamUid}/sites/${access.projectUid}?access=${source.access}`);
            const children = (site.projects ?? []).filter(child => uuidPattern.test(child?.uid)).slice(0, 16);
            const usePrefix = children.length > 1;
            const loaded = await Promise.all(children.map(async (child) => {
                const childBase = `/api/teams/${access.teamUid}/projects/${child.uid}`;
                const childJson = await apiJson(`${childBase}?access=${source.access}`);
                const prefix = usePrefix ? (child.name || childJson.projectInfo?.name || '') : '';
                return { childBase, childJson, ...extractProjectEntries(childBase, childJson, prefix) };
            }));
            datasets = loaded.flatMap(item => item.datasets);
            tours = loaded.flatMap(item => item.tours).slice(0, 4);
            vectorLayers = loaded.flatMap(item => item.vectorLayers).slice(0, 8);
            const firstWithModels = loaded.find(item => item.datasets.length > 0);
            if (firstWithModels) {
                viewBase = firstWithModels.childBase;
                version = firstWithModels.childJson.projectInfo?.version ?? version;
            }
        }

        if (!datasets.length) throw new GeoscanError('no_models', 422);
        return { value: { base, viewBase, name: project.projectInfo?.name || 'Geoscan', version, datasets, tours, vectorLayers }, expires: now() + 60000 };
    });

    const initialViewFor = (source, project) => cached(initialViews, source.access, async () => {
        let camera = null;
        try {
            const viewBase = project.viewBase ?? project.base;
            const response = await request(`${API}${viewBase}/structures?access=${source.access}`, {
                redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { accept: 'application/stream+json' }
            });
            if (!response.ok || response.status >= 300) {
                await response.body?.cancel();
            } else {
                const text = new TextDecoder().decode(await readBounded(response, MAX_JSON));
                let rows;
                try { const json = JSON.parse(text); rows = Array.isArray(json) ? json : [json]; }
                catch { rows = text.split('\n').filter(line => line.trim()).slice(0, 10000).map(line => JSON.parse(line)); }
                const root = rows.find(row => row.uid === viewBase.split('/').at(-1));
                const value = root?.properties?.defaultPointOfView;
                const view = typeof value === 'string' && value.length <= 4096 ? JSON.parse(value) : null;
                const triple = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
                if (triple(view?.destination) && triple(view.orientation?.direction) && triple(view.orientation?.up) &&
                    Math.hypot(...view.destination) < 1e8 && Math.hypot(...view.orientation.direction) > 1e-8 && Math.hypot(...view.orientation.up) > 1e-8) {
                    camera = { position: view.destination, direction: view.orientation.direction, up: view.orientation.up };
                }
            }
        } catch { /* The optional view must never prevent the public model from opening. */ }
        return { value: camera, expires: now() + 60000 };
    });

    const signatureFor = (source, project, dataset) => cached(signatures, `${source.access}:${dataset.id}:${dataset.dataId}`, async () => {
        const filename = dataset.type === 'COPC_LAZ' ? 'tileset.copc.laz' : dataset.type === 'RASTER_MAP_COG' ? 'tileset.cog.tif' : 'tileset.3tz';
        const datasetBase = dataset.projectBase ?? project.base;
        const result = await apiJson(`${datasetBase}/datasets/${dataset.id}/tilesets/${dataset.dataId}/download/presign/${filename}?access=${source.access}`);
        let url;
        try { url = new URL(result.url); } catch { throw new GeoscanError('upstream_unavailable'); }
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !(url.hostname === 'storage.yandexcloud.net' || url.hostname.endsWith('.storage.yandexcloud.net'))) {
            throw new GeoscanError('upstream_unavailable');
        }
        const date = url.searchParams.get('X-Amz-Date') ?? '';
        const parsedDate = /^\d{8}T\d{6}Z$/.test(date) ? Date.parse(
            `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`
        ) : now();
        const duration = Number(url.searchParams.get('X-Amz-Expires')) || 300;
        // Keep signed URLs server-side and renew before they expire during a long session.
        const expires = Math.max(now() + 1000, Math.min(now() + 2400000, parsedDate + duration * 1000 - 60000));
        return { value: url.href, expires };
    });

    const handle = async (req) => {
        try {
            if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
            if (!['GET', 'HEAD'].includes(req.method)) throw new GeoscanError('method_not_allowed', 405);
            const query = new URL(req.url).searchParams;
            const source = parseSource(query.get('source'));
            const action = query.get('action') ?? 'resolve';
            if (!['resolve', 'archive', 'tour', 'resource'].includes(action)) throw new GeoscanError('invalid_request', 400);
            const range = req.method === 'GET' && (action === 'archive' || action === 'resource' && req.headers.has('range')) ? validateRange(req.headers.get('range')) : null;
            const project = await projectFor(source);
            if (source.project && !project.base.endsWith(`/${source.project}`)) throw new GeoscanError('invalid_link', 400);
            if (action === 'resolve') {
                const initialCamera = query.get('view') === '1' ? await initialViewFor(source, project) : null;
                return json({ name: project.name, source: source.source, ...(initialCamera ? { initialCamera } : {}), datasets: project.datasets.map(({ id, name, type, dataId, localCoordinates }) => ({ id, name, ...(query.get('view') === '1' && localCoordinates ? { localCoordinates: true } : {}), ...(query.get('versions') === '1' ? { version: dataId } : {}), ...(type !== 'CESIUM_TILES_3TZ' ? { type } : {}) })) });
            }
            const datasetId = query.get('dataset');
            const dataset = project.datasets.find(item => item.id === datasetId);
            if (!dataset) throw new GeoscanError('model_not_found', 404);
            if (query.has('version') && query.get('version') !== dataset.dataId) throw new GeoscanError('model_changed', 409);
            if (action === 'tour') {
                const fetchGeometries = async (layer) => {
                    const layerBase = layer.projectBase ?? project.base;
                    const response = await request(`${API}${layerBase}/datasets/${layer.id}/layers/${layer.dataId}/geometries?access=${source.access}`, {
                        redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { accept: 'application/stream+json' }
                    });
                    if (!response.ok || response.status >= 300) {
                        await response.body?.cancel();
                        throw new GeoscanError([401, 403, 404].includes(response.status) ? 'access_denied' : 'upstream_unavailable');
                    }
                    return new TextDecoder().decode(await readBounded(response, MAX_JSON));
                };
                const tourLists = await Promise.all(project.tours.map(async layer => parseTourLayer(await fetchGeometries(layer), layer)));
                const includeVectors = query.get('layers') === '1';
                if (!includeVectors) {
                    return json({ points: tourLists.flat().slice(0, 1000) });
                }
                const vectorLists = await Promise.all((project.vectorLayers ?? []).map(async (layer) => {
                    try {
                        const features = parseVectorLayer(await fetchGeometries(layer), layer);
                        return features.length ? { id: layer.id, name: layer.name, color: layer.color || '#22c55e', features } : null;
                    } catch {
                        return null;
                    }
                }));
                return json({
                    points: tourLists.flat().slice(0, 1000),
                    vectorLayers: vectorLists.filter(Boolean)
                });
            }
            if (action === 'resource' && dataset.type !== 'CESIUM_TILES' || action === 'archive' && dataset.type === 'CESIUM_TILES') {
                throw new GeoscanError('invalid_request', 400);
            }
            const resourcePath = action === 'resource' ? validateResourcePath(query.get('path')) : null;
            const datasetBase = dataset.projectBase ?? project.base;
            const resourceUrl = resourcePath ? `${API}${datasetBase}/datasets/${dataset.id}/tilesets/${dataset.dataId}/${resourcePath}?access=${source.access}` : null;
            if (resourceUrl && (req.method === 'HEAD' || !range)) {
                if (req.method === 'GET' && !resourcePath.endsWith('.json')) throw new GeoscanError('invalid_range', 400);
                const response = await request(resourceUrl, {
                    method: req.method, redirect: 'manual', signal: AbortSignal.timeout(30000), headers: { accept: 'application/json' }
                });
                if (!response.ok || response.status >= 300) {
                    await response.body?.cancel();
                    throw new GeoscanError([401, 403, 404].includes(response.status) ? 'access_denied' : 'upstream_unavailable', [401, 403, 404].includes(response.status) ? 403 : 502);
                }
                if (req.method === 'HEAD') return new Response(null, { headers: { ...cors,
                    'accept-ranges': 'bytes', 'content-length': response.headers.get('content-length') ?? '0' } });
                return new Response(await readBounded(response, MAX_JSON), { headers: { ...cors, 'content-type': 'application/json' } });
            }
            if (req.method === 'HEAD') return new Response(null, {
                headers: { ...cors, 'accept-ranges': 'bytes', 'content-length': String(dataset.size) }
            });
            // Cache only after the public-access check above. Scope bytes to the public link,
            // dataset and project version; browser caching remains disabled for revocation.
            const key = JSON.stringify([source.access, dataset.id, dataset.dataId, project.version, resourcePath, range]);
            const previous = byteCache.get(key);
            if (previous && previous.expires > now()) {
                byteCache.delete(key);
                byteCache.set(key, previous);
                return new Response(previous.body, { status: 206, headers: { ...previous.headers, 'x-geoscan-cache': 'HIT' } });
            }
            if (previous) forgetBytes(key);
            if (!byteRequests.has(key)) {
                const pending = (async () => {
                    let url = resourceUrl ?? await signatureFor(source, project, dataset);
                    const init = {
                        redirect: 'manual', signal: AbortSignal.timeout(30000),
                        headers: { Range: range, 'Accept-Encoding': 'identity' }
                    };
                    let response = await request(url, init);
                    if (response.status === 401 || response.status === 403) {
                        await response.body?.cancel();
                        signatures.delete(`${source.access}:${dataset.id}:${dataset.dataId}`);
                        // Recheck public access before retrying an expired or revoked signature.
                        projects.delete(source.access);
                        const refreshed = await projectFor(source);
                        const current = refreshed.datasets.find(item => item.id === dataset.id);
                        if (!current || current.dataId !== dataset.dataId) throw new GeoscanError('model_changed', 409);
                        url = resourceUrl ?? await signatureFor(source, refreshed, current);
                        response = await request(url, { ...init, signal: AbortSignal.timeout(30000) });
                    }
                    if (response.status !== 206 || !/^bytes \d+-\d+\/\d+$/.test(response.headers.get('content-range') ?? '')) {
                        await response.body?.cancel();
                        throw new GeoscanError(response.status === 416 ? 'invalid_range' : 'archive_unavailable', response.status === 416 ? 416 : 502);
                    }
                    const body = await readBounded(response, MAX_RANGE);
                    const headers = { ...cors, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', 'content-length': String(body.length) };
                    for (const key of ['content-range', 'etag', 'last-modified']) {
                        if (response.headers.has(key)) headers[key] = response.headers.get(key);
                    }
                    const entry = { body, headers, expires: now() + BYTE_CACHE_TTL };
                    for (const [cachedKey, cached] of byteCache) {
                        if (cached.expires <= now()) forgetBytes(cachedKey);
                    }
                    while ((cachedBytes + body.byteLength > BYTE_CACHE_LIMIT || byteCache.size >= BYTE_CACHE_ENTRIES) && byteCache.size) {
                        forgetBytes(byteCache.keys().next().value);
                    }
                    byteCache.set(key, entry);
                    cachedBytes += body.byteLength;
                    return entry;
                })().finally(() => byteRequests.delete(key));
                byteRequests.set(key, pending);
            }
            const entry = await byteRequests.get(key);
            return new Response(entry.body, { status: 206, headers: { ...entry.headers, 'x-geoscan-cache': 'MISS' } });
        } catch (error) {
            return json({ error: error instanceof GeoscanError ? error.message : 'upstream_unavailable' }, error instanceof GeoscanError ? error.status : 502);
        }
    };

    return async (req) => {
        const origin = req.headers.get('origin');
        // Reject other browser origins before any upstream work. CORS is not authentication:
        // same-origin requests and server clients can omit Origin altogether.
        const allowed = origin && origins.has(origin);
        const response = origin && !allowed ? json({ error: 'origin_not_allowed' }, 403) : await handle(req);
        // Cloud Functions inserts '*' when the handler omits this header. Always provide
        // an allowed origin explicitly, including errors and requests without Origin.
        response.headers.set('access-control-allow-origin', allowed ? origin : (origins.values().next().value ?? PRODUCTION_ORIGIN));
        return response;
    };
}

function validateRange(range) {
    const explicit = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    const suffix = /^bytes=-(\d+)$/.exec(range ?? '');
    if (explicit) {
        const start = Number(explicit[1]);
        const end = Number(explicit[2]);
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start < MAX_RANGE) return range;
    } else if (suffix && Number(suffix[1]) > 0 && Number(suffix[1]) <= MAX_RANGE) return range;
    throw new GeoscanError('invalid_range', 416);
}

async function readBounded(response, limit) {
    const reader = response.body?.getReader();
    if (!reader) return new Uint8Array();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) throw new GeoscanError('upstream_unavailable');
            chunks.push(value);
        }
    } finally { await reader.cancel(); }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
}

function json(value, status = 200) {
    return Response.json(value, { status, headers: cors });
}

const handle = createGeoscanHandler();

/** Yandex Cloud Functions / API Gateway envelope; no credentials or external dependencies. */
export async function handler(event) {
    const url = new URL('https://viewer.invalid/api/geoscan');
    for (const [key, value] of Object.entries(event.queryStringParameters ?? {})) url.searchParams.set(key, value);
    const response = await handle(new Request(url, { method: event.httpMethod ?? 'GET', headers: event.headers }));
    return {
        statusCode: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()).toString('base64'),
        isBase64Encoded: true
    };
}
