import { networkTileResourceProvider, type TileResourceProvider } from './tile-resource';

const CACHE_PREFIX = 'h3d-tiles-v1-';
const META_PATH = '/__h3d_tile_meta__';
const MAX_SINGLE_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_PENDING_WRITETHROUGHS = 24;
const SHARED_FETCH_TIMEOUT_MS = 20000;
const PREFETCH_TIMEOUT_MS = 15000;
const DEFAULT_DISK_BUDGET_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per dataset ceiling
const MIN_FREE_RESERVE_BYTES = 512 * 1024 * 1024; // always leave ≥ 512 MB free on headset

export const DISK_CACHE_HEADER = 'X-H3D-Cache';

type SharedNetworkResult = {
    buffer: ArrayBuffer;
    status: number;
    statusText: string;
    contentType: string | null;
};

type SharedNetworkEntry = {
    controller: AbortController;
    promise: Promise<SharedNetworkResult>;
    waiters: number;
    persistToDisk: boolean;
    forceDiskWrite: boolean;
};

const createAbortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

const awaitWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(createAbortError());
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
        });
    });
};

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

    private cacheGeneration = 0;

    private readonly inFlightNetwork = new Map<string, SharedNetworkEntry>();

    private readonly pendingDiskWrites = new Map<string, Promise<boolean>>();

    private readonly entrySizes = new Map<string, number>();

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

    /**
     * Synchronous O(1) lookup of stored byte size for a cached tile URI (falling back to the
     * average cached entry size for tiles persisted in an earlier browser session).
     *
     * @param resolvedUrl - Resolved tile resource URL.
     * @returns Cached byte size, or 0 if not cached.
     */
    getCachedBytes(resolvedUrl: string): number {
        if (!this.isCacheable(resolvedUrl)) return 0;
        const reqUrl = toCacheRequestUrl(resolvedUrl);
        if (!this.knownKeys.has(reqUrl)) return 0;
        const exact = this.entrySizes.get(reqUrl);
        if (exact !== undefined) return exact;
        return this.knownKeys.size > 0 && this.storedBytes > 0 ? Math.round(this.storedBytes / this.knownKeys.size) : 0;
    }

    /**
     * Synchronous O(1) check whether a resolved tile URI is currently being downloaded over the
     * network (by live view or disk prefetch) or queued for flash write-through.
     *
     * @param resolvedUrl - Resolved tile resource URL.
     * @returns True if an HTTP download or disk write for this URI is already active.
     */
    isInFlightOrPendingDisk(resolvedUrl: string): boolean {
        if (!this.isCacheable(resolvedUrl)) return false;
        const reqUrl = toCacheRequestUrl(resolvedUrl);
        return this.inFlightNetwork.has(reqUrl) || this.pendingDiskWrites.has(reqUrl);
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
        this.cacheGeneration++;
        this.knownKeys.clear();
        this.entrySizes.clear();
        this.pendingDiskWrites.clear();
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
        const generation = this.cacheGeneration;
        if (this.storedBytes + buffer.byteLength > this.budgetBytes) {
            await this.refreshBudget();
            if (this.storedBytes + buffer.byteLength > this.budgetBytes) {
                this.quotaExhausted = true;
                return false;
            }
        }
        const cache = await this.ensureOpen();
        if (!cache || this.closed || generation !== this.cacheGeneration) return false;
        return this.enqueueDiskWrite(async () => {
            if (this.closed || this.quotaExhausted || generation !== this.cacheGeneration) return false;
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
                if (generation !== this.cacheGeneration) return false;
                this.knownKeys.add(reqUrl);
                this.entrySizes.set(reqUrl, buffer.byteLength);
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

    private scheduleDiskWrite(
        reqUrl: string,
        buffer: ArrayBuffer,
        contentType: string | null,
        force = false
    ): Promise<boolean> {
        const existing = this.pendingDiskWrites.get(reqUrl);
        if (existing) return existing;
        if (this.knownKeys.has(reqUrl)) return Promise.resolve(true);
        if (!force && this.pendingWriteThroughs >= MAX_PENDING_WRITETHROUGHS) {
            return Promise.resolve(false);
        }
        this.pendingWriteThroughs++;
        const writePromise = this.storeBytes(reqUrl, buffer, contentType).catch(() => false).finally(() => {
            this.pendingWriteThroughs = Math.max(0, this.pendingWriteThroughs - 1);
            if (this.pendingDiskWrites.get(reqUrl) === writePromise) {
                this.pendingDiskWrites.delete(reqUrl);
            }
        });
        this.pendingDiskWrites.set(reqUrl, writePromise);
        return writePromise;
    }

    /**
     * Single-flight HTTP download coalescer shared between live-view `fetch()` (RAM/GPU) and
     * background `prefetchToDisk()` (Preload Zone Phase B). If both queues request the same URI
     * concurrently, only ONE HTTP request is sent; aborting one caller never cancels the other.
     *
     * @param url - Resolved network URL.
     * @param reqUrl - Canonical Cache Storage key URL.
     * @param persistToDisk - Whether the downloaded bytes should be persisted to flash storage.
     * @param forceDiskWrite - Bypass background write-through concurrency cap for explicit disk prefetch.
     * @param signal - Optional per-caller AbortSignal.
     * @returns Downloaded payload plus `coalesced` flag (true when joined an existing request).
     */
    private fetchNetworkCoalesced(
        url: string,
        reqUrl: string,
        persistToDisk: boolean,
        forceDiskWrite: boolean,
        signal?: AbortSignal
    ): Promise<{ result: SharedNetworkResult; coalesced: boolean }> {
        if (signal?.aborted) {
            return Promise.reject(createAbortError());
        }
        let entry = this.inFlightNetwork.get(reqUrl);
        const coalesced = Boolean(entry);
        if (!entry) {
            const controller = new AbortController();
            const created: SharedNetworkEntry = {
                controller,
                promise: null as unknown as Promise<SharedNetworkResult>,
                waiters: 0,
                persistToDisk,
                forceDiskWrite
            };
            const detachInFlight = () => {
                if (this.inFlightNetwork.get(reqUrl) === created) {
                    this.inFlightNetwork.delete(reqUrl);
                }
            };
            const timer = setTimeout(() => {
                detachInFlight();
                controller.abort(new Error(`Tile fetch timeout on ${url}`));
            }, SHARED_FETCH_TIMEOUT_MS);
            const promise = (async (): Promise<SharedNetworkResult> => {
                try {
                    const upstream = await awaitWithAbort(
                        this.inner.fetch(url, { signal: controller.signal }),
                        controller.signal
                    );
                    const contentType = upstream.headers.get('content-type');
                    const buffer = await awaitWithAbort(upstream.arrayBuffer(), controller.signal);
                    controller.signal.throwIfAborted();
                    if ((created.persistToDisk || this.writeThrough) && upstream.ok &&
                        !this.quotaExhausted && !this.closed &&
                        !this.knownKeys.has(reqUrl) && !this.pendingDiskWrites.has(reqUrl)) {
                        this.scheduleDiskWrite(reqUrl, buffer.slice(0), contentType, created.forceDiskWrite);
                    }
                    return {
                        buffer,
                        status: upstream.status,
                        statusText: upstream.statusText,
                        contentType
                    };
                } finally {
                    clearTimeout(timer);
                    detachInFlight();
                }
            })();
            // Prevent unhandled rejection when all waiters detach after aborting.
            promise.catch(() => {});
            created.promise = promise;
            this.inFlightNetwork.set(reqUrl, created);
            entry = created;
        } else {
            if (persistToDisk) entry.persistToDisk = true;
            if (forceDiskWrite) entry.forceDiskWrite = true;
        }

        const active = entry;
        active.waiters++;
        return new Promise<{ result: SharedNetworkResult; coalesced: boolean }>((resolve, reject) => {
            let settled = false;
            const onAbort = () => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener('abort', onAbort);
                active.waiters = Math.max(0, active.waiters - 1);
                if (active.waiters === 0) {
                    if (this.inFlightNetwork.get(reqUrl) === active) {
                        this.inFlightNetwork.delete(reqUrl);
                    }
                    active.controller.abort(signal?.reason);
                }
                reject(createAbortError());
            };
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            active.promise.then((result) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener('abort', onAbort);
                active.waiters = Math.max(0, active.waiters - 1);
                resolve({ result, coalesced });
            }, (err) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener('abort', onAbort);
                active.waiters = Math.max(0, active.waiters - 1);
                reject(err);
            });
        });
    }

    resolve(uri: string, baseUrl: string): string {
        return this.inner.resolve(uri, baseUrl);
    }

    async fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response> {
        const cacheable = this.available && isCacheableTileUrl(url, this.rootTilesetUrl);
        if (!cacheable) {
            return this.inner.fetch(url, init);
        }

        const reqUrl = toCacheRequestUrl(url);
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

        // If Phase B (or a previous live request) just finished downloading this URI and is
        // flushing it to flash storage right now, wait briefly and read it locally (0 HTTP bytes).
        const pendingWrite = cache ? this.pendingDiskWrites.get(reqUrl) : undefined;
        if (cache && pendingWrite) {
            try {
                await awaitWithAbort(pendingWrite, init?.signal);
            } catch (err) {
                if (err instanceof DOMException && err.name === 'AbortError') throw err;
            }
            if (this.knownKeys.has(reqUrl)) {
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

        const { result, coalesced } = await this.fetchNetworkCoalesced(url, reqUrl, this.writeThrough, false, init?.signal);
        const headers: Record<string, string> = {};
        if (result.contentType) {
            headers['Content-Type'] = result.contentType;
        }
        if (coalesced) {
            headers[DISK_CACHE_HEADER] = 'coalesced';
        }
        return new Response(coalesced ? result.buffer.slice(0) : result.buffer, {
            status: result.status,
            statusText: result.statusText,
            headers
        });
    }

    /**
     * Download a tile directly into Quest 3 flash storage without instantiating GPU meshes or
     * consuming VRAM (used in Phase B of VR Map Preload Zone after the RAM window fills).
     * Coalesces with any active live-view download of the same URI so a tile is never fetched twice.
     *
     * @param url - Resolved tile resource URL.
     * @param signal - Optional cancellation signal.
     * @returns Byte size newly fetched from network (0 if already cached or coalesced onto live fetch).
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

        const existingWrite = this.pendingDiskWrites.get(reqUrl);
        if (existingWrite) {
            await awaitWithAbort(existingWrite, signal);
            if (this.knownKeys.has(reqUrl)) return 0;
        }

        const timeoutController = new AbortController();
        let timedOut = false;
        const onAbort = () => timeoutController.abort(signal?.reason);
        if (signal) {
            if (signal.aborted) return 0;
            signal.addEventListener('abort', onAbort, { once: true });
        }
        const timer = setTimeout(() => {
            timedOut = true;
            timeoutController.abort(new Error(`Disk prefetch timeout on ${url}`));
        }, PREFETCH_TIMEOUT_MS);
        let result: SharedNetworkResult;
        let coalesced: boolean;
        try {
            const fetched = await this.fetchNetworkCoalesced(url, reqUrl, true, true, timeoutController.signal);
            result = fetched.result;
            coalesced = fetched.coalesced;
            if (result.status < 200 || result.status >= 300) {
                throw new Error(`HTTP ${result.status} on ${url}`);
            }
        } catch (err) {
            if (timedOut && !signal?.aborted) {
                throw new Error(`Disk prefetch timeout on ${url}`);
            }
            throw err;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
        signal?.throwIfAborted();
        const writePromise = this.pendingDiskWrites.get(reqUrl) ?? (
            this.knownKeys.has(reqUrl) ?
                Promise.resolve(true) :
                this.scheduleDiskWrite(reqUrl, result.buffer.slice(0), result.contentType, true)
        );
        const stored = await awaitWithAbort(writePromise, signal);
        signal?.throwIfAborted();
        if (!stored && !this.quotaExhausted && !this.closed) {
            throw new Error(`Disk cache write failed for ${url}`);
        }
        return stored && !coalesced ? result.buffer.byteLength : 0;
    }

    async close(): Promise<void> {
        if (this.metaFlushTimer) {
            clearTimeout(this.metaFlushTimer);
            this.metaFlushTimer = null;
        }
        await this.flushMetaNow();
        this.closed = true;
        for (const entry of this.inFlightNetwork.values()) {
            entry.controller.abort();
        }
        this.inFlightNetwork.clear();
        this.pendingDiskWrites.clear();
        await this.inner.close?.();
    }
}
