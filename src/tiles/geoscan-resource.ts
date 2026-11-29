import { fetchRangeBytes } from './range-reader';
import type { TileResourceProvider } from './tile-resource';

/** Existing unpacked Geoscan 3D Tiles, accessed through the same public-link proxy. */
export class GeoscanResourceProvider implements TileResourceProvider {
    readonly tilesetUrl = 'geoscan-tiles://project/tileset.json';

    constructor(private endpoint: string, private signal: AbortSignal) {}

    close() {}

    resolve(uri: string, baseUrl: string): string {
        const url = new URL(uri, baseUrl);
        if (url.protocol !== 'geoscan-tiles:' || url.host !== 'project' || url.search || url.hash) throw new Error('Invalid Geoscan tile resource.');
        return url.href;
    }

    async fetch(input: string, init?: { signal?: AbortSignal }): Promise<Response> {
        const parsed = new URL(this.resolve(input, this.tilesetUrl));
        const url = new URL(this.endpoint);
        url.searchParams.set('path', parsed.pathname.slice(1));
        const signal = init?.signal ? AbortSignal.any([this.signal, init.signal]) : this.signal;
        if (parsed.pathname.endsWith('.json')) return fetch(url, { signal, credentials: 'omit', cache: 'no-store' });
        // Discover the exact file size with a bounded first read. Large single-tile models
        // are assembled in the browser; the function never buffers their complete payload.
        const response = await fetch(url, { headers: { Range: 'bytes=0-1048575' }, signal, credentials: 'omit' });
        const match = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        if (response.status !== 206 || !match) throw new Error(`Geoscan resource HTTP ${response.status}`);
        const size = Number(match[2]);
        if (!Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024 * 1024) throw new Error('Geoscan tile is too large.');
        const first = new Uint8Array(await response.arrayBuffer());
        if (first.length !== Number(match[1]) + 1) throw new Error('Incomplete Geoscan tile.');
        if (first.length === size) return new Response(first);
        const rest = await fetchRangeBytes(url.href, first.length, size, signal);
        return new Response(new Blob([first, rest]));
    }
}
