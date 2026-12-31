import { networkTileResourceProvider, type TileResourceProvider } from './tile-resource';

const CACHE_PREFIX = 'h3d-tiles-v1-';
const META_PATH = '/__h3d_tile_meta__';
const MAX_SINGLE_ENTRY_BYTES = 128 * 1024 * 1024;
const DEFAULT_DISK_BUDGET_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per dataset ceiling
const MIN_FREE_RESERVE_BYTES = 512 * 1024 * 1024; // always leave ≥ 512 MB free on headset

export const DISK_CACHE_HEADER = 'X-H3D-Cache';

export type DiskCacheStats = {
    available: boolean;
    bytes: number;
    entries: number;
    budgetBytes: number;
    quotaExhausted: boolean;
};

const fnv1aHex = (input: string): string => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const c = input.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= c + i;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
};

/**
 * Derive a stable cache namespace for a tileset URL (preserving dataset IDs while stripping
 * ephemeral auth tokens or viewer camera params so cached tiles survive browser restarts).
 *
 * @param sourceUrl - Logical dataset URL (`file.url`).
 * @returns Canonical dataset key string, or empty string when non-cacheable (e.g. `blob:`).
 */
export function canonicalDatasetCacheKey(sourceUrl: string): string {
    if (!sourceUrl || sourceUrl.startsWith('blob:') || sourceUrl.startsWith('data:')) return '';
    try {
        const u = new URL(sourceUrl, typeof location !== 'undefined' ? location.href : 'https://localhost/');
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        const dataset = u.searchParams.get('dataset');
        return dataset ? `${u.origin}${u.pathname}?dataset=${dataset}` : `${u.origin}${u.pathname}`;
    } catch {
        return '';
    }
}

const isCacheStorageSupported = (): boolean => {
    if (typeof caches === 'undefined' || typeof location === 'undefined') return false;
    return location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
};

const isCacheableTileUrl = (url: string, rootTilesetUrl: string): boolean => {
    if (!url || url === rootTilesetUrl || url.startsWith('blob:') || url.startsWith('data:')) return false;
    const clean = url.split(/[?#]/)[0].toLowerCase();
    return (
        clean.endsWith('.glb') ||
        clean.endsWith('.b3dm') ||
        clean.endsWith('.cmpt') ||
        clean.endsWith('.i3dm') ||
        clean.endsWith('.pnts') ||
        clean.endsWith('.subtree') ||
        clean.endsWith('.h3hdr') ||
        clean.endsWith('.json')
    );
};

const toCacheRequestUrl = (resolvedUrl: string): string => {
    let normalized = resolvedUrl;
    if (resolvedUrl.startsWith('http://') || resolvedUrl.startsWith('https://')) {
        try {
            const u = new URL(resolvedUrl);
            // Strip ephemeral signed-URL query params while preserving meaningful path.
            const drop = ['token', 'sig', 'signature', 'expires', 'x-amz-signature', 'x-amz-credential', 'x-amz-date', 'x-amz-security-token'];
            for (const key of [...u.searchParams.keys()]) {
                if (drop.includes(key.toLowerCase())) u.searchParams.delete(key);
            }
            normalized = u.href;
        } catch {
            normalized = resolvedUrl;
        }
    }
    return new URL(`/__h3d_tile__/${encodeURIComponent(normalized)}`, location.origin).href;
};

/**
 * Persistent flash-storage tile cache built on Web Cache Storage (backed by Chromium Simple Cache
 * on Meta Quest 3, with multi-GB quota). Wraps any `TileResourceProvider` (HTTP, Geoscan Cloud,
 * or 3TZ archive) so cached tiles stream locally in ~15–25 ms without Wi-Fi and survive restarts.
 */
export class DiskCachedTileResourceProvider implements TileResourceProvider {
    private readonly inner: TileResourceProvider;

    private readonly cacheName: string;

    private rootTilesetUrl = '';

    private readonly available: boolean;

    private cachePromise: Promise<Cache | null> | null = null;

    private cache: Cache | null = null;

    private readonly knownKeys = new Set<string>();

    private storedBytes = 0;

    private budgetBytes = DEFAULT_DISK_BUDGET_BYTES;

    private quotaExhausted = false;

    private writeThrough = false;

    private persistRequested = false;

    private metaDirty = false;

    private metaFlushTimer: ReturnType<typeof setTimeout> | null = null;

    private writeChain: Promise<void> = Promise.resolve();

    private pendingWriteThroughs = 0;

    private closed = false;

    constructor(inner: TileResourceProvider | undefined, datasetKey: string) {
        this.inner = inner ?? networkTileResourceProvider;
        this.available = Boolean(datasetKey) && isCacheStorageSupported();
        this.cacheName = `${CACHE_PREFIX}${fnv1aHex(datasetKey || 'default')}`;
        if (this.available) {
            this.ensureOpen().catch(() => {});
        }
    }

    get isAvailable(): boolean {
        return this.available;
    }

    setRootTilesetUrl(url: string) {
        this.rootTilesetUrl = url;
    }

    /**
     * Enable or disable write-through caching of fetched tiles (enabled in VR / preload mode so
     * desktop browsing never fills local disk unexpectedly). Reads from existing cache always work.
     *
     * @param enabled - Whether newly fetched tiles should be persisted to flash storage.
     */
    setWriteThrough(enabled: boolean) {
        this.writeThrough = enabled;
        if (enabled && this.available) {
            this.ensureOpen().catch(() => {});
            this.requestPersistentStorage();
        }
    }

    private requestPersistentStorage() {
        if (this.persistRequested) return;
        this.persistRequested = true;
        try {
            navigator.storage?.persist?.().catch(() => {});
        } catch {
            // Ignore when storage persistence API is unavailable.
        }
    }

    private async refreshBudget() {
        try {
            const est = await navigator.storage?.estimate?.();
            if (est && typeof est.quota === 'number' && typeof est.usage === 'number') {
                const free = Math.max(0, est.quota - est.usage);
                // Allow up to 2 GB per dataset while always leaving ≥ 512 MB free on headset.
                const safeAdditional = Math.max(0, free - MIN_FREE_RESERVE_BYTES);
                this.budgetBytes = Math.min(
                    DEFAULT_DISK_BUDGET_BYTES,
                    Math.max(this.storedBytes + Math.floor(safeAdditional * 0.6), Math.min(DEFAULT_DISK_BUDGET_BYTES, this.storedBytes))
                );
                if (this.budgetBytes < 64 * 1024 * 1024 && free > 128 * 1024 * 1024) {
                    this.budgetBytes = Math.floor(free * 0.5);
                }
            }
        } catch {
            // Keep default budget estimate.
        }
    }

    private ensureOpen(): Promise<Cache | null> {
        if (!this.available || this.closed) return Promise.resolve(null);
        if (this.cache) return Promise.resolve(this.cache);
        if (!this.cachePromise) {
            this.cachePromise = (async () => {
                try {
                    const cache = await caches.open(this.cacheName);
                    if (this.closed) return null;
                    this.cache = cache;
                    const metaUrl = new URL(META_PATH, location.origin).href;
                    const [keys, metaRes] = await Promise.all([
                        cache.keys(),
                        cache.match(metaUrl)
                    ]);
                    for (const req of keys) {
                        if (req.url !== metaUrl) this.knownKeys.add(req.url);
                    }
                    if (metaRes) {
                        try {
                            const meta = await metaRes.json() as { bytes?: number };
                            if (typeof meta.bytes === 'number' && Number.isFinite(meta.bytes) && meta.bytes >= 0) {
                                this.storedBytes = meta.bytes;
                            }
                        } catch {
                            // Ignore malformed metadata entry.
                        }
                    }
                    if (this.knownKeys.size === 0) {
                        this.storedBytes = 0;
                    }
                    await this.refreshBudget();
                    return cache;
                } catch {
                    return null;
                }
            })();
        }
        return this.cachePromise;
    }

    private scheduleMetaFlush() {
        if (!this.available || this.closed || this.metaFlushTimer) return;
        this.metaDirty = true;
        this.metaFlushTimer = setTimeout(() => {
            this.metaFlushTimer = null;
            this.flushMetaNow().catch(() => {});
        }, 1200);
    }

    private async flushMetaNow() {
        if (!this.metaDirty || !this.cache) return;
        this.metaDirty = false;
        try {
            const metaUrl = new URL(META_PATH, location.origin).href;
            const payload = JSON.stringify({ bytes: this.storedBytes, entries: this.knownKeys.size });
            await this.cache.put(metaUrl, new Response(payload, {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            }));
        } catch {
            // Non-fatal metadata persistence failure.
        }
    }

    /**
     * Check whether a resolved tile URI is eligible for persistent flash disk caching.
     *
     * @param resolvedUrl - Resolved tile resource URL.
     * @returns True if Cache Storage is available and the URL matches a cacheable tile asset.
     */
    isCacheable(resolvedUrl: string): boolean {
        return this.available && isCacheableTileUrl(resolvedUrl, this.rootTilesetUrl);
    }

    /**
     * Synchronous O(1) check whether a resolved tile URI is already cached on disk.
     *
     * @param resolvedUrl - Resolved tile resource URL.
     * @returns True if the entry is present in the open disk cache index.
     */
    hasCached(resolvedUrl: string): boolean {
        if (!this.isCacheable(resolvedUrl)) return false;
        return this.knownKeys.has(toCacheRequestUrl(resolvedUrl));
    }

    getStats(): DiskCacheStats {
        return {
            available: this.available,
            bytes: this.storedBytes,
            entries: this.knownKeys.size,
            budgetBytes: this.budgetBytes,
            quotaExhausted: this.quotaExhausted
        };
    }

    /**
     * Clear all cached tiles for the current dataset from Quest 3 flash storage.
     */
    async clear(): Promise<void> {
        if (!this.available) return;
        if (this.metaFlushTimer) {
            clearTimeout(this.metaFlushTimer);
            this.metaFlushTimer = null;
        }
        this.metaDirty = false;
        this.knownKeys.clear();
        this.storedBytes = 0;
        this.quotaExhausted = false;
        this.cache = null;
        this.cachePromise = null;
        try {
            await caches.delete(this.cacheName);
        } catch {
            // Ignore deletion error.
        }
        if (!this.closed) {
            await this.ensureOpen();
        }
    }

    private enqueueDiskWrite<T>(task: () => Promise<T>): Promise<T> {
        const next = this.writeChain.then(task, task);
        this.writeChain = next.then((): void => undefined, (): void => undefined);
        return next;
    }

    private async storeBytes(reqUrl: string, buffer: ArrayBuffer, contentType: string | null): Promise<boolean> {
        if (!this.available || this.closed || this.quotaExhausted) return false;
        if (buffer.byteLength <= 0 || buffer.byteLength > MAX_SINGLE_ENTRY_BYTES) return false;
        if (this.knownKeys.has(reqUrl)) return true;
        if (this.storedBytes + buffer.byteLength > this.budgetBytes) {
            await this.refreshBudget();
            if (this.storedBytes + buffer.byteLength > this.budgetBytes) {
                this.quotaExhausted = true;
                return false;
            }
        }
        const cache = await this.ensureOpen();
        if (!cache || this.closed) return false;
        return this.enqueueDiskWrite(async () => {
            if (this.closed || this.quotaExhausted) return false;
            if (this.knownKeys.has(reqUrl)) return true;
            const headers: Record<string, string> = {
                'Content-Type': contentType || 'application/octet-stream',
                [DISK_CACHE_HEADER]: 'disk'
            };
            let putTimer: ReturnType<typeof setTimeout> | null = null;
            try {
                await Promise.race([
                    cache.put(reqUrl, new Response(buffer, { status: 200, headers })),
                    new Promise<never>((_, reject) => {
                        putTimer = setTimeout(() => reject(new Error('CacheStorage put timeout')), 10000);
                    })
                ]);
                this.knownKeys.add(reqUrl);
                this.storedBytes += buffer.byteLength;
                this.scheduleMetaFlush();
                return true;
            } catch (err) {
                if (err instanceof DOMException && err.name === 'QuotaExceededError') {
                    this.quotaExhausted = true;
                }
                return false;
            } finally {
                if (putTimer !== null) clearTimeout(putTimer);
            }
        });
    }

    resolve(uri: string, baseUrl: string): string {
        return this.inner.resolve(uri, baseUrl);
    }

    async fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response> {
        const cacheable = this.available && isCacheableTileUrl(url, this.rootTilesetUrl);
        let reqUrl = '';
        if (cacheable) {
            reqUrl = toCacheRequestUrl(url);
            const cache = this.cache ?? await this.ensureOpen();
            if (cache && this.knownKeys.has(reqUrl)) {
                try {
                    const hit = await cache.match(reqUrl);
                    init?.signal?.throwIfAborted();
                    if (hit && hit.ok) {
                        return hit;
                    }
                    this.knownKeys.delete(reqUrl);
                } catch (err) {
                    if (err instanceof DOMException && err.name === 'AbortError') throw err;
                }
            }
        }

        const upstream = await this.inner.fetch(url, init);
        if (!cacheable || !this.writeThrough || !upstream.ok || this.quotaExhausted) {
            return upstream;
        }

        const contentType = upstream.headers.get('content-type');
        const buf = await upstream.arrayBuffer();
        init?.signal?.throwIfAborted();

        // Persist asynchronously to flash storage without blocking GPU decoding, capping
        // concurrent background copies so Quest 3 Chromium Simple Cache never backlogs.
        if (this.pendingWriteThroughs < 8) {
            const copyForDisk = buf.slice(0);
            this.pendingWriteThroughs++;
            this.storeBytes(reqUrl, copyForDisk, contentType).catch(() => {}).finally(() => {
                this.pendingWriteThroughs = Math.max(0, this.pendingWriteThroughs - 1);
            });
        }

        return new Response(buf, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: contentType ? { 'Content-Type': contentType } : undefined
        });
    }

    /**
     * Download a tile directly into Quest 3 flash storage without instantiating GPU meshes or
     * consuming VRAM (used in Phase B of VR Map Preload Zone after the 192 MB RAM window fills).
     *
     * @param url - Resolved tile resource URL.
     * @param signal - Optional cancellation signal.
     * @returns Byte size fetched from network (0 if already cached on disk).
     */
    async prefetchToDisk(url: string, signal?: AbortSignal): Promise<number> {
        if (!this.available || this.closed || this.quotaExhausted || !isCacheableTileUrl(url, this.rootTilesetUrl)) {
            return 0;
        }
        this.requestPersistentStorage();
        const reqUrl = toCacheRequestUrl(url);
        const cache = await this.ensureOpen();
        if (!cache || this.closed) return 0;
        if (this.knownKeys.has(reqUrl)) return 0;

        const timeoutController = new AbortController();
        const onAbort = () => timeoutController.abort(signal?.reason);
        if (signal) {
            if (signal.aborted) return 0;
            signal.addEventListener('abort', onAbort, { once: true });
        }
        const timer = setTimeout(() => {
            timeoutController.abort(new Error(`Disk prefetch timeout on ${url}`));
        }, 15000);
        let upstream: Response;
        let buf: ArrayBuffer;
        try {
            upstream = await this.inner.fetch(url, { signal: timeoutController.signal });
            if (!upstream.ok) {
                throw new Error(`HTTP ${upstream.status} on ${url}`);
            }
            buf = await upstream.arrayBuffer();
            timeoutController.signal.throwIfAborted();
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
        const contentType = upstream.headers.get('content-type');
        signal?.throwIfAborted();
        const stored = await this.storeBytes(reqUrl, buf, contentType);
        if (!stored && !this.quotaExhausted && !this.closed) {
            throw new Error(`Disk cache write failed for ${url}`);
        }
        return stored ? buf.byteLength : 0;
    }

    async close(): Promise<void> {
        if (this.metaFlushTimer) {
            clearTimeout(this.metaFlushTimer);
            this.metaFlushTimer = null;
        }
        await this.flushMetaNow();
        this.closed = true;
        await this.inner.close?.();
    }
}
