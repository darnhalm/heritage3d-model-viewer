/** Lazy reader for a 3TZ (3D Tiles Archive) container. */

import {
    BlobReader,
    BlobWriter,
    HttpRangeReader,
    type HttpOptions,
    type Reader,
    ZipReader,
    type Entry,
    type FileEntry
} from '@zip.js/zip.js';

import { readJsonBounded } from '../loaders/bounded-response';
import type { File as ViewerFile } from '../types';
import { fetchModelResource } from '../url-policy';
import { ThreeTzIndexReader } from './three-tz-index';
import type { TileResourceProvider } from './tile-resource';

// URL schemes must start with a letter, so the on-disk extension cannot be used verbatim.
const ARCHIVE_ORIGIN = 'threetz://archive/';
// Match the adapter's bounded response limit to avoid doubling long-distance round trips.
const RANGE_WINDOW_SIZE = 1024 * 1024;

// Includes one optional monolithic ~189 MB representation on desktop. The viewer still
// passes a small per-entry limit on low-memory devices.
const ROOT_CACHE_MAX_BYTES = 224 * 1024 * 1024;

const rootContentCache = new Map<string, Blob>();
let rootContentCacheBytes = 0;

const readRootCache = (key: string): Blob | null => {
    const blob = rootContentCache.get(key);
    if (!blob) return null;
    rootContentCache.delete(key);
    rootContentCache.set(key, blob);
    return blob;
};

const writeRootCache = (key: string, blob: Blob): void => {
    if (blob.size > ROOT_CACHE_MAX_BYTES) return;
    const previous = rootContentCache.get(key);
    if (previous) {
        rootContentCacheBytes -= previous.size;
        rootContentCache.delete(key);
    }
    while (rootContentCacheBytes + blob.size > ROOT_CACHE_MAX_BYTES) {
        const oldest = rootContentCache.keys().next().value as string | undefined;
        if (!oldest) break;
        rootContentCacheBytes -= rootContentCache.get(oldest)?.size ?? 0;
        rootContentCache.delete(oldest);
    }
    rootContentCache.set(key, blob);
    rootContentCacheBytes += blob.size;
};

const normalizePath = (value: string): string => {
    const parts: string[] = [];
    value.replace(/\\/g, '/').split('/').forEach((part) => {
        if (!part || part === '.') return;
        if (part === '..') {
            if (parts.length === 0) throw new Error(`Недопустимый путь в 3TZ: ${value}`);
            parts.pop();
            return;
        }
        parts.push(part);
    });
    return parts.join('/');
};

const mimeTypeFor = (filename: string): string => {
    const path = filename.toLowerCase();
    if (path.endsWith('.json')) return 'application/json';
    if (path.endsWith('.glb')) return 'model/gltf-binary';
    if (path.endsWith('.gltf')) return 'model/gltf+json';
    if (path.endsWith('.subtree')) return 'application/octet-stream';
    if (path.endsWith('.bin')) return 'application/octet-stream';
    if (path.endsWith('.png')) return 'image/png';
    if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
    if (path.endsWith('.webp')) return 'image/webp';
    if (path.endsWith('.ktx2')) return 'image/ktx2';
    return 'application/octet-stream';
};

const isFileEntry = (entry: Entry): entry is FileEntry => !entry.directory;

interface ArchiveBackend {
    readonly tilesetPath: string;
    read(path: string, signal?: AbortSignal, maxBytes?: number): Promise<Blob | null>;
    close(): Promise<void>;
}

// maximumRangeSize windows zip.js streams, but its random-access readUint8Array API
// still sends one request for the complete read. Large 3TZ indexes use that API too.
class WindowedHttpRangeReader extends HttpRangeReader {
    async readUint8Array(index: number, length: number): Promise<Uint8Array> {
        const windowSize = RANGE_WINDOW_SIZE;
        if (length <= windowSize) return super.readUint8Array(index, length);
        const result = new Uint8Array(length);
        const concurrency = 4;
        for (let base = 0; base < length; base += windowSize * concurrency) {
            const offsets = Array.from({ length: Math.min(concurrency, Math.ceil((length - base) / windowSize)) }, (_, i) => base + i * windowSize);
            // eslint-disable-next-line no-await-in-loop -- bound parallel requests instead of queueing the entire archive entry
            await Promise.all(offsets.map(async (offset) => {
                const bytes = await super.readUint8Array(index + offset, Math.min(windowSize, length - offset));
                result.set(bytes, offset);
            }));
        }
        return result;
    }
}

const createReader = (file: ViewerFile): Reader<unknown> => {
    const httpOptions: HttpOptions = {
        combineSizeEocd: true,
        ...(file.archiveFetch ? { fetch: file.archiveFetch, maximumRangeSize: RANGE_WINDOW_SIZE } : {})
    };
    return (file.blob ?
        new BlobReader(file.blob) :
        (file.archiveFetch ? new WindowedHttpRangeReader(file.url, httpOptions) : new HttpRangeReader(file.url, httpOptions))) as Reader<unknown>;
};

class IndexedArchiveBackend implements ArchiveBackend {
    readonly tilesetPath: string;

    private constructor(private readonly reader: ThreeTzIndexReader) {
        this.tilesetPath = reader.tilesetPath;
    }

    static async open(file: ViewerFile): Promise<IndexedArchiveBackend> {
        return new IndexedArchiveBackend(await ThreeTzIndexReader.open(createReader(file)));
    }

    async read(path: string, signal?: AbortSignal, maxBytes?: number): Promise<Blob | null> {
        const data = await this.reader.read(path, signal, maxBytes);
        return data ? new Blob([Uint8Array.from(data).buffer], { type: mimeTypeFor(path) }) : null;
    }

    async close(): Promise<void> {}
}

class ZipJsArchiveBackend implements ArchiveBackend {
    readonly tilesetPath: string;

    private constructor(
        private readonly reader: ZipReader<Blob>,
        private readonly entries: Map<string, FileEntry>,
        tilesetPath: string
    ) {
        this.tilesetPath = tilesetPath;
    }

    static async open(file: ViewerFile): Promise<ZipJsArchiveBackend> {
        const reader = new ZipReader(createReader(file));
        const allEntries = await reader.getEntries();
        const entries = new Map<string, FileEntry>();
        try {
            allEntries.filter(isFileEntry).forEach((entry) => {
                const path = normalizePath(entry.filename);
                // ZIP permits duplicate names. Reject them instead of making the loaded model depend
                // on central-directory ordering.
                if (entries.has(path)) throw new Error(`В 3TZ повторяется файл: ${path}`);
                entries.set(path, entry);
            });
        } catch (err) {
            await reader.close();
            throw err;
        }

        const tilesetPath = [...entries.keys()]
        .filter(path => path.toLowerCase() === 'tileset.json' || path.toLowerCase().endsWith('/tileset.json'))
        .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0];
        if (!tilesetPath) {
            await reader.close();
            throw new Error('В архиве 3TZ отсутствует tileset.json.');
        }
        return new ZipJsArchiveBackend(reader, entries, tilesetPath);
    }

    read(path: string, signal?: AbortSignal, maxBytes = Infinity): Promise<Blob | null> {
        const entry = this.entries.get(path);
        return entry && entry.uncompressedSize <= maxBytes ? entry.getData(new BlobWriter(mimeTypeFor(path)), { signal }) : Promise.resolve(null);
    }

    async close(): Promise<void> {
        await this.reader.close();
    }
}

/**
 * Makes files in one archive look like an ordinary URL hierarchy to TileManager.
 * Entries are decompressed only when selected by the LOD traversal.
 */
export class ThreeTzResourceProvider implements TileResourceProvider {
    readonly tilesetUrl: string;

    private constructor(
        private readonly backend: ArchiveBackend,
        private readonly archiveKey: string | null
    ) {
        this.tilesetUrl = new URL(backend.tilesetPath, ARCHIVE_ORIGIN).href;
    }

    static async open(file: ViewerFile): Promise<ThreeTzResourceProvider> {
        let indexedError: unknown;
        try {
            return new ThreeTzResourceProvider(await IndexedArchiveBackend.open(file), file.geoscanType && !file.resourceVersion ? null : `${file.url}\n${file.resourceVersion ?? ''}`);
        } catch (err) {
            indexedError = err;
        }

        try {
            return new ThreeTzResourceProvider(await ZipJsArchiveBackend.open(file), file.geoscanType && !file.resourceVersion ? null : `${file.url}\n${file.resourceVersion ?? ''}`);
        } catch (err) {
            const indexedDetail = indexedError instanceof Error ? indexedError.message : String(indexedError);
            const fallbackDetail = err instanceof Error ? err.message : String(err);
            throw new Error('Не удалось открыть 3TZ. Для URL сервер должен поддерживать HTTP Range и CORS. ' +
                `Быстрый индекс: ${indexedDetail} ZIP fallback: ${fallbackDetail}`);
        }
    }

    /**
     * Prefetch the first renderable tile depth from a 3TZ archive into a bounded cache.
     *
     * @param file - Archive file to prefetch.
     * @param maxBytes - Maximum uncompressed content bytes to retain.
     * @param minimumRenderableDepth - Shallowest tile-tree depth eligible for rendering.
     * @param signal - Cancels background warm-up when the active scene changes.
     * @returns Number of uncompressed bytes retained in the cache.
     */
    static async prefetchRootContent(
        file: ViewerFile,
        maxBytes = 16 * 1024 * 1024,
        minimumRenderableDepth = 0,
        signal?: AbortSignal
    ): Promise<number> {
        const provider = await ThreeTzResourceProvider.open(file);
        try {
            signal?.throwIfAborted();
            const tilesetResponse = await provider.fetch(provider.tilesetUrl, { signal });
            if (!tilesetResponse.ok) return 0;
            type TileJson = {
                content?: { uri?: string; url?: string } | Array<{ uri?: string; url?: string }>;
                contents?: Array<{ uri?: string; url?: string }>;
                children?: TileJson[];
            };
            const tileset = await readJsonBounded(tilesetResponse, 32 * 1024 * 1024) as { root?: TileJson };
            const root = tileset.root;
            if (!root) return 0;
            let level: Array<{ tile: TileJson; depth: number }> = [{ tile: root, depth: 0 }];
            let tiles: TileJson[] = [];
            while (level.length > 0 && tiles.length === 0) {
                tiles = level
                .filter(({ tile, depth }) => depth >= minimumRenderableDepth &&
                    (tile.contents?.length || tile.content))
                .map(({ tile }) => tile);
                level = level.flatMap(({ tile, depth }) => (tile.children ?? [])
                .map(child => ({ tile: child, depth: depth + 1 })));
            }
            const entries = tiles.flatMap(tile => tile.contents ??
                (Array.isArray(tile.content) ? tile.content : tile.content ? [tile.content] : []));
            const seen = new Set<string>();
            let bytes = 0;
            for (const entry of entries) {
                const uri = entry?.uri ?? entry?.url;
                if (!uri) continue;
                const resourceUrl = provider.resolve(uri, provider.tilesetUrl);
                const key = provider.cacheKey(resourceUrl);
                if (!key || seen.has(key) || readRootCache(key)) continue;
                seen.add(key);

                // Backends check the declared entry size before downloading its payload.
                // eslint-disable-next-line no-await-in-loop
                const response = await provider.fetch(resourceUrl, { signal, maxBytes: maxBytes - bytes });
                if (!response.ok) continue;
                // eslint-disable-next-line no-await-in-loop
                const blob = await response.blob();
                if (bytes + blob.size > maxBytes) break;
                writeRootCache(key, blob);
                bytes += blob.size;
            }
            return bytes;
        } finally {
            await provider.close();
        }
    }

    private cacheKey(url: string): string | null {
        if (!this.archiveKey) return null;
        const parsed = new URL(url);
        if (parsed.protocol !== 'threetz:') return null;
        const path = normalizePath(decodeURIComponent(parsed.pathname.replace(/^\//, '')));
        return `${this.archiveKey}\n${path}`;
    }

    resolve(uri: string, baseUrl: string): string {
        return new URL(uri, baseUrl).href;
    }

    async fetch(url: string, init?: { signal?: AbortSignal; maxBytes?: number }): Promise<Response> {
        const parsed = new URL(url);
        if (parsed.protocol !== 'threetz:') {
            return fetchModelResource(url, init);
        }

        init?.signal?.throwIfAborted();
        const key = this.cacheKey(url);
        const cached = key ? readRootCache(key) : null;
        if (cached) return new Response(cached, { headers: { 'content-type': mimeTypeFor(parsed.pathname), 'content-length': String(cached.size) } });
        const path = normalizePath(decodeURIComponent(parsed.pathname.replace(/^\//, '')));
        const blob = await this.backend.read(path, init?.signal, init?.maxBytes);
        if (!blob) {
            return new Response(`Файл отсутствует в 3TZ: ${path}`, { status: 404 });
        }
        return new Response(blob, {
            status: 200,
            headers: {
                'content-type': mimeTypeFor(path),
                'content-length': String(blob.size)
            }
        });
    }

    async close(): Promise<void> {
        await this.backend.close();
    }
}
