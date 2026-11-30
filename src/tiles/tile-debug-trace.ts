import type { Tile, TileStats } from './tile-types';

export type TileDebugContext = {
    loadingOrder: string;
    navigationMode: string;
    fov: number;
    moveSpeed: number;
    lookSpeed: number;
    eyeHeight: number;
    pointerDevice: string;
    unitScale: number;
    coloringMode: string;
};

/**
 * Export stable resource names without credentials, signed queries or inline file data.
 * @param value - Resource URL or relative file name.
 * @returns Resource name with credentials, queries and inline data removed.
 */
export function debugResourceName(value: string): string {
    if (/^(?:data|blob):/i.test(value)) return `${value.split(':')[0]}:[local]`;
    try {
        const url = new URL(value);
        url.username = ''; url.password = ''; url.search = ''; url.hash = '';
        return url.href.slice(0, 2048);
    } catch {
        return value.split(/[?#]/)[0].slice(0, 2048);
    }
}

/** Bounded, recording-only diagnostic data. No timers, fetching or observer updates. */
export class TileDebugTrace {
    readonly startedAt = new Date().toISOString();

    private active = true;

    private readonly tiles = new Map<number, object>();

    private readonly events: Array<object> = [];

    private readonly samples: Array<object> = [];

    private readonly contexts: Array<TileDebugContext & { tMs: number }> = [];

    private readonly frames: Array<{ tMs: number; dtMs: number }> = [];

    private readonly dropped = { tiles: 0, events: 0, samples: 0, contexts: 0, frames: 0 };

    private lastSampleMs = Number.NEGATIVE_INFINITY;

    private lastFrameMs: number;

    constructor(private readonly startMs: number, private readonly limit = 20000) {
        this.lastFrameMs = startMs;
    }

    private time() {
        return Math.max(0, performance.now() - this.startMs);
    }

    register(tile: Tile, refresh = false) {
        if (!this.active) return;
        if (this.tiles.has(tile.id) && !refresh) return;
        if (tile.parent && !this.tiles.has(tile.parent.id)) this.register(tile.parent);
        if (!this.tiles.has(tile.id) && this.tiles.size >= this.limit) {
            this.dropped.tiles++;
            return;
        }
        this.tiles.set(tile.id, {
            id: tile.id,
            parentId: tile.parent?.id ?? null,
            depth: tile.depth,
            refine: tile.refine,
            geometricError: tile.geometricError,
            resources: tile.contentUris.map(debugResourceName),
            externalResource: tile.externalTilesetUri ? debugResourceName(tile.externalTilesetUri) : null,
            transform: Array.from(tile.transform.data),
            bounds: tile.obb ? { center: tile.obb.center.toArray(), halfAxes: tile.obb.halfAxes.map(axis => axis.toArray()) } : null
        });
    }

    event(type: string, tile?: Tile, error?: unknown) {
        if (!this.active) return;
        if (this.events.length >= this.limit * 5) {
            this.dropped.events++; return;
        }
        if (tile) this.register(tile, type === 'hierarchy-ready' || type === 'external-ready');
        this.events.push({ tMs: this.time(),
            type,
            tileId: tile?.id ?? null,
            ...(error instanceof Error ? { error: { name: error.name, message: error.message.replace(/https?:\/\/[^\s"'<>]+/g, debugResourceName).slice(0, 512) } } : {}),
            ...(tile ? { state: tile.state,
                sse: Number.isFinite(tile.error) ? tile.error : null,
                distance: Number.isFinite(tile.distance) ? tile.distance : null,
                central: tile.central,
                inFrustum: tile.inFrustum,
                walkPriority: tile.walkPriority ?? null,
                residentBytes: tile.bytes } : {}) });
    }

    context(context: TileDebugContext) {
        if (!this.active) return;
        const previous = this.contexts[this.contexts.length - 1];
        if (previous && Object.keys(context).every(key => context[key as keyof TileDebugContext] === previous[key as keyof TileDebugContext])) return;
        if (this.contexts.length >= this.limit) {
            this.dropped.contexts++; return;
        }
        this.contexts.push({ ...context, tMs: this.time() });
    }

    frame() {
        if (!this.active) return;
        const now = performance.now();
        if (this.frames.length < this.limit) this.frames.push({ tMs: now - this.startMs, dtMs: now - this.lastFrameMs });
        else this.dropped.frames++;
        this.lastFrameMs = now;
    }

    sample(stats: TileStats, rootWorld: ArrayLike<number>, focusDirection: { x: number; y: number; z: number } | null) {
        if (!this.active) return;
        const tMs = this.time();
        if (tMs - this.lastSampleMs < 100) return;
        this.lastSampleMs = tMs;
        if (this.samples.length >= this.limit) {
            this.dropped.samples++; return;
        }
        this.samples.push({ tMs,
            stats: { ...stats, depthCounts: stats.depthCounts.slice(), ...(stats.walk ? { walk: { ...stats.walk } } : {}) },
            rootWorld: Array.from(rootWorld),
            focusDirection: focusDirection ? [focusDirection.x, focusDirection.y, focusDirection.z] : null });
    }

    stop() {
        this.event('recording-stop');
        this.active = false;
    }

    contextAt(timeMs = Number.POSITIVE_INFINITY) {
        for (let i = this.contexts.length - 1; i >= 0; i--) {
            if (this.contexts[i].tMs <= timeMs) return this.contexts[i];
        }
        return this.contexts[0] ?? null;
    }

    snapshot() {
        return { startedAt: this.startedAt,
            tiles: [...this.tiles.values()],
            events: this.events,
            samples: this.samples,
            contexts: this.contexts,
            frames: this.frames,
            dropped: { ...this.dropped },
            limits: { tiles: this.limit, events: this.limit * 5, samples: this.limit, contexts: this.limit, frames: this.limit } };
    }
}
