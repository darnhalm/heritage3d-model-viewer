// Offline comparison of a requested GLB across two production builds.
// BENCH_BEFORE_DIST=/path/to/old/dist node scripts/benchmark-glb.mjs /path/to/model.glb
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

import { chromium } from '@playwright/test';

const runs = Number(process.env.BENCH_RUNS || 4);
const rate = Number(process.env.BENCH_MBPS || 100);
const ranges = process.env.BENCH_RANGE !== '0';
if (!process.argv[2] || !Number.isSafeInteger(runs) || runs < 1 || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Supply a local GLB, a positive BENCH_MBPS and a positive integer BENCH_RUNS.');
}
const builds = new Map();
if (process.env.BENCH_BEFORE_DIST) builds.set('before', realpathSync(process.env.BENCH_BEFORE_DIST));
builds.set('current', realpathSync('dist'));
const model = readFileSync(process.argv[2]);
const etag = '"' + createHash('sha256').update(model).digest('hex') + '"';
const types = {
    '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.html': 'text/html',
    '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png'
};
const resources = new Map();
let transfers;
const server = createServer((req, res) => {
    const [, id, ...parts] = new URL(req.url, 'http://localhost').pathname.split('/');
    const root = builds.get(id);
    const name = parts.join('/') || 'index.html';
    if (!root) return res.writeHead(404).end();
    if (name === 'input.glb') {
        const range = ranges && req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
        const bytes = range ? model.subarray(Number(range[1]), Number(range[2]) + 1) : model;
        const transfer = { range: req.headers.range ?? null, bytes: 0 };
        transfers.push(transfer);
        res.writeHead(range ? 206 : 200, {
            'Content-Type': 'model/gltf-binary', 'Content-Length': bytes.length,
            ...(ranges && { 'Accept-Ranges': 'bytes', ETag: etag }),
            ...(range && { 'Content-Range': `bytes ${range[1]}-${range[2]}/${model.length}` })
        });
        const start = performance.now();
        const send = () => {
            if (res.destroyed) return;
            const end = Math.min(bytes.length, Math.floor((performance.now() - start) * rate * 125));
            const drained = res.write(bytes.subarray(transfer.bytes, end));
            transfer.bytes = end;
            if (end === bytes.length) res.end();
            else if (drained) setTimeout(send, 10);
            else res.once('drain', send);
        };
        send();
        return;
    }
    const ext = extname(name);
    const compress = ['.html', '.css', '.js', '.json', '.svg'].includes(ext);
    try {
        const file = realpathSync(join(root, name));
        if (!file.startsWith(root + sep) || !statSync(file).isFile()) return res.writeHead(404).end();
        if (!resources.has(file)) {
            const data = readFileSync(file);
            resources.set(file, compress ? gzipSync(data, { level: 9 }) : data);
        }
        const data = resources.get(file);
        res.writeHead(200, {
            'Content-Type': types[ext] ?? 'application/octet-stream', 'Content-Length': data.length,
            ...(compress && { 'Content-Encoding': 'gzip' })
        }).end(data);
    } catch {
        res.writeHead(404).end();
    }
});

const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL || undefined });
try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    console.log(JSON.stringify({ browser: browser.version(), runs, rate, ranges, bytes: model.length, etag }));
    for (let i = 0; i < runs; i++) {
        const order = [...builds.keys()];
        if (i % 2) order.reverse();
        for (const id of order) {
            transfers = [];
            const page = await browser.newPage({ viewport: { width: 1024, height: 640 }, deviceScaleFactor: 1 });
            try {
                const session = await page.context().newCDPSession(page);
                await session.send('Network.enable');
                await session.send('Network.setBlockedURLs', { urls: ['https://*'] });
                await page.addInitScript(() => {
                    localStorage.setItem('h3d.tour.v1.seen', '1');
                    const set = Storage.prototype.setItem;
                    let writes = 0;
                    Storage.prototype.setItem = function (key, value) {
                        if (key === 'model-viewer-uistate') writes++;
                        return set.call(this, key, value);
                    };
                    let viewer;
                    Object.defineProperty(window, 'viewer', {
                        configurable: true,
                        get: () => viewer,
                        set(value) {
                            viewer = value;
                            viewer.app.on('postrender', () => {
                                if (!window.firstFrame && viewer.meshInstances?.length) {
                                    window.firstFrame = { ms: performance.now(), writes, meshes: viewer.meshInstances.length };
                                }
                            });
                        }
                    });
                });
                await page.goto(`${origin}/${id}/?webgl&load=input.glb`, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => window.firstFrame || window.viewer?.observer.get('ui.error'),
                    null, { timeout: 60000 + Math.ceil(model.length / (rate * 125)) });
                const result = await page.evaluate(() => {
                    const error = window.viewer.observer.get('ui.error');
                    if (error) throw new Error(String(error));
                    return window.firstFrame;
                });
                console.log(JSON.stringify({ id, run: i + 1, ...result, transfers }));
            } finally {
                await page.close();
            }
        }
    }
} finally {
    await browser.close();
    server.close();
}
