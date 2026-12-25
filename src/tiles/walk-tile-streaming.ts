import { Vec3 } from 'playcanvas';

import { distanceToObb } from './tile-math';
import { TILE_FAILED, TILE_READY, TILE_UNLOADED, type Tile } from './tile-types';

/** Units, walking support flag, and interior sphere radius for regional selection. */
export type WalkTileView = {
    metersPerSceneUnit: number;
    eyeHeight: number;
    deltaTime: number;
    loadSeconds?: number;
    memoryScale?: number;
    /** Include the underfoot support sphere for walking floor collision probes. */
    includeSupport?: boolean;
    /** Radius of the 360-degree surrounding interior sphere in meters. */
    regionRadiusMeters?: number;
    /** Optional anchored room center (world space); defaults to camera position. */
    regionCenter?: Vec3;
};

export type WalkDebugSphere = {
    center: Vec3;
    radius: number;
};

export type WalkDebugRegions = {
    support: WalkDebugSphere | null;
    region: WalkDebugSphere | null;
    ahead: WalkDebugSphere | null;
};

export const interiorRadius = (view: WalkTileView): number => {
    const metres = Number.isFinite(view.regionRadiusMeters) ? Number(view.regionRadiusMeters) : 8;
    return Math.max(2, Math.min(40, metres)) / Math.max(0.000001, view.metersPerSceneUnit);
};

const cloneSphere = (sphere: WalkDebugSphere | null): WalkDebugSphere | null => (
    sphere ? { center: sphere.center.clone(), radius: sphere.radius } : null
);

/**
 * Clone a walk-region snapshot so replay buffers never alias live vectors.
 * @param regions - Walk debug regions snapshot to clone.
 * @returns Cloned snapshot or null.
 */
export const cloneWalkRegions = (regions: WalkDebugRegions | null): WalkDebugRegions | null => (
    regions ? {
        support: cloneSphere(regions.support),
        region: cloneSphere(regions.region),
        ahead: cloneSphere(regions.ahead)
    } : null
);

const lerpSphere = (a: WalkDebugSphere | null, b: WalkDebugSphere | null, alpha: number): WalkDebugSphere | null => {
    if (a && b) {
        return {
            center: new Vec3().lerp(a.center, b.center, alpha),
            radius: a.radius + (b.radius - a.radius) * alpha
        };
    }
    return cloneSphere(alpha < 0.5 ? a : b);
};

/**
 * Interpolate two walk-region snapshots for smooth timeline scrubbing.
 * @param a - Start snapshot.
 * @param b - End snapshot.
 * @param alpha - Interpolation factor in [0, 1].
 * @returns Interpolated snapshot or null.
 */
export const lerpWalkRegions = (a: WalkDebugRegions | null, b: WalkDebugRegions | null, alpha: number): WalkDebugRegions | null => {
    if (!a || !b) return cloneWalkRegions(alpha < 0.5 ? a : b);
    return {
        support: lerpSphere(a.support, b.support, alpha),
        region: lerpSphere(a.region, b.region, alpha),
        ahead: lerpSphere(a.ahead, b.ahead, alpha)
    };
};

type Region = { center: Vec3; radius: number; error: number; support: boolean };
type Requests = {
    content: (tile: Tile) => void;
    metadata: (tile: Tile) => void;
    intersectsClip: (tile: Tile) => boolean;
};

/**
 * Regional geometric-error selection inspired by NASA-AMMOS LoadRegionPlugin.
 * This is an independent implementation for our PlayCanvas tree: a coarse 360-degree
 * interior sphere around the camera (plus an optional body/floor support sphere while
 * walking) supplements the ordinary camera without any forward cone or lead sphere.
 * It neither infers rooms nor treats loaded walls as proof of occlusion.
 */
export class WalkTileStreaming {
    readonly support = new Set<Tile>();

    readonly protectedTiles = new Set<Tile>();

    private targets = new Map<Tile, 'support' | 'prefetch'>();

    private held = new Map<Tile, number>();

    private knownBytes = new WeakMap<Tile, number>();

    private position = new Vec3();

    private anchor = new Vec3();

    private initialized = false;

    private elapsed = 0;

    private refreshAt = 0;

    private lastRadius = 0;

    private dirty = true;

    private visited = 0;

    private requests = 0;

    private prefetchBytes = 0;

    private reserveBytes = 0;

    private frame = 0;

    private demandBytes = 0;

    private availableBytes = 0;

    private underPressure = false;

    private readonly reservations = new Map<Tile, number>();

    readonly surroundings: Tile[] = [];

    private lastRegions: WalkDebugRegions | null = null;

    /** @returns Snapshot of the active interior/support spheres. */
    getDebugRegions(): WalkDebugRegions | null {
        return cloneWalkRegions(this.lastRegions);
    }


    /**
     * @param tile - Candidate tile.
     * @returns Whether a tile still belongs to the bounded regional traversal.
     */
    hasTarget(tile: Tile) {
        return this.targets.has(tile);
    }


    /**
     * Reconcile a background reservation before attaching its decoded content.
     * @param tile - Requested tile.
     * @param bytes - Actual content size.
     * @returns Whether the tile still fits the shared reserve and cache.
     */
    acceptPrefetch(tile: Tile, bytes: number): boolean {
        this.knownBytes.set(tile, bytes);
        const estimate = this.reservations.get(tile);
        if (estimate === undefined) return false;
        const total = this.demandBytes - estimate + bytes;
        if (total > this.reserveBytes || bytes > this.availableBytes + estimate) return false;
        this.availableBytes += estimate - bytes;
        this.reservations.set(tile, bytes);
        this.demandBytes = total;
        return true;
    }

    /** Reconsider regional coverage when content or transforms change. */
    invalidate() {
        this.dirty = true;
    }

    /** Release regional priorities and pins; ordinary cache eviction takes over. */
    clear() {
        this.targets.forEach((_role, tile) => {
            tile.walkPriority = undefined;
        });
        this.targets.clear();
        this.support.clear();
        this.protectedTiles.clear();
        this.held.clear();
        this.surroundings.length = 0;
        this.reservations.clear();
        this.prefetchBytes = 0;
        this.initialized = false;
        this.lastRadius = 0;
        this.dirty = true;
        this.lastRegions = null;
    }

    /**
     * Refresh bounded regional coverage at most every 150 ms, on radius change, or on content arrival.
     * @param root - Active tile tree.
     * @param camera - Current world-space camera position.
     * @param view - Interior sphere calibration and frame interval.
     * @param frame - Current visual traversal frame.
     * @param budget - Shared cache byte budget.
     * @param cachedBytes - Current shared cache usage.
     * @param errorScale - Source-to-world scale for geometric error.
     * @param callbacks - Existing manager request and clipping operations.
     */
    update(root: Tile, camera: Vec3, view: WalkTileView, frame: number, budget: number,
        cachedBytes: number, errorScale: number, callbacks: Requests) {
        const dt = Math.max(0, Math.min(0.25, view.deltaTime));
        this.elapsed += dt;
        const units = 1 / Math.max(0.000001, view.metersPerSceneUnit);
        const regionRadius = interiorRadius(view);
        const includeSupport = view.includeSupport ?? true;
        const reserve = Math.min(24 * 1024 * 1024, budget * 0.15);
        const underPressure = cachedBytes >= budget * 0.9;
        const displacement = this.initialized ? camera.distance(this.position) : Infinity;
        if (!this.initialized || displacement > 10 * units) {
            this.clear();
            this.initialized = true;
            this.position.copy(camera);
        } else {
            this.position.copy(camera);
        }
        if (!this.dirty && this.elapsed < this.refreshAt && camera.distance(this.anchor) < 0.25 * units &&
            Math.abs(regionRadius - this.lastRadius) <= 1e-4 && reserve === this.reserveBytes &&
            includeSupport === !!this.lastRegions?.support && underPressure === this.underPressure) return;
        this.anchor.copy(camera);
        this.lastRadius = regionRadius;
        this.dirty = false;
        this.refreshAt = this.elapsed + 0.15;
        this.targets.forEach((_role, tile) => {
            tile.walkPriority = undefined;
        });
        this.targets.clear();
        this.support.clear();
        this.protectedTiles.clear();
        this.visited = 0;
        this.requests = 0;
        this.frame = frame;
        this.reserveBytes = reserve;
        this.underPressure = underPressure;
        this.availableBytes = Math.max(0, budget - cachedBytes);
        this.reservations.clear();
        this.surroundings.length = 0;
        this.prefetchBytes = 0;
        this.demandBytes = 0;
        // Source error is not necessarily world error after a model has been scaled.
        const scale = Math.max(1e-8, errorScale);
        let supportSphere: WalkDebugSphere | null = null;
        if (includeSupport) {
            const body = camera.clone();
            body.y -= view.eyeHeight * 0.5;
            const support: Region = {
                center: body,
                radius: Math.max(1.5 * units, view.eyeHeight * 0.5 + 0.5 * units),
                error: 0.05 * units / scale,
                support: true
            };
            const floor: Tile[] = [];
            this.visit(root, support, floor, callbacks);
            floor.forEach((tile) => {
                this.support.add(tile); this.protectedTiles.add(tile);
            });
            supportSphere = { center: support.center.clone(), radius: support.radius };
        }

        const nearby = this.surroundings;
        const sphereCenter = view.regionCenter ? view.regionCenter.clone() : camera.clone();
        const surroundingSphere: WalkDebugSphere = {
            center: sphereCenter,
            radius: regionRadius
        };
        if (!underPressure) {
            const region: Region = {
                center: surroundingSphere.center,
                radius: surroundingSphere.radius,
                error: 0.5 * units / scale * Math.max(1, view.memoryScale ?? 1),
                support: false
            };
            this.visit(root, region, nearby, callbacks);
        }
        this.lastRegions = {
            support: supportSphere,
            region: surroundingSphere,
            ahead: null
        };
        // A short grace period uses only the small regional reserve, never the full cache.
        nearby.forEach((tile) => {
            if (this.reservations.has(tile)) this.held.set(tile, this.elapsed + 2);
        });
        [...this.held].sort((a, b) => b[1] - a[1]).forEach(([tile, expires]) => {
            // Grace-period tiles and in-flight reservations share one limit.
            const extra = this.reservations.has(tile) ? 0 : tile.bytes;
            if (expires <= this.elapsed || tile.state !== TILE_READY || cachedBytes >= budget ||
                tile.lastUsedFrame === frame || this.protectedTiles.has(tile) ||
                (tile.obb && distanceToObb(tile.obb, surroundingSphere.center) > regionRadius) ||
                this.demandBytes + extra > this.reserveBytes) {
                this.held.delete(tile);
                return;
            }
            this.demandBytes += extra;
            this.prefetchBytes += tile.bytes;
            this.protectedTiles.add(tile);
        });
    }

    private want(tile: Tile, support: boolean, callbacks: Requests): boolean {
        // Visible tiles have already been handled by the view traversal. Still
        // descend through visible ancestors to find offscreen branches.
        const visible = tile.lastUsedFrame === this.frame && tile.inFrustum;
        if (!support && visible) return true;
        const existing = this.targets.get(tile);
        if (!existing && this.targets.size >= 64) return false;
        if (tile.bytes > 0) this.knownBytes.set(tile, tile.bytes);
        if (!support && !existing && tile.contentUris.length) {
            const estimate = this.knownBytes.get(tile) ?? 2 * 1024 * 1024;
            const pending = tile.state === TILE_READY ? 0 : estimate;
            if (this.demandBytes + estimate > this.reserveBytes || pending > this.availableBytes) return false;
            this.availableBytes -= pending;
            this.demandBytes += estimate;
            this.reservations.set(tile, estimate);
        }
        if (support || existing !== 'support') {
            this.targets.set(tile, support ? 'support' : 'prefetch');
            tile.walkPriority = support ? 'support' : 'prefetch';
        }
        const requestable = tile.contentUris.length > 0 || tile.externalTilesetUri && !tile.externalRoot ||
            tile.implicit && !tile.implicit.expanded && !tile.implicit.pending;
        if (requestable && tile.state === TILE_UNLOADED && this.requests < 12) {
            this.requests++;
            if (tile.externalTilesetUri || tile.implicit && !tile.implicit.expanded) callbacks.metadata(tile);
            else callbacks.content(tile);
        }
        return true;
    }

    private visit(tile: Tile, region: Region, selected: Tile[], callbacks: Requests): boolean {
        if (this.visited >= 2048) return false;
        this.visited++;
        if (!callbacks.intersectsClip(tile)) return true;
        if (tile.obb && distanceToObb(tile.obb, region.center) > region.radius) return true;
        // Unsupported volumes are not evidence that the complete subtree is local.
        if (!tile.obb && tile.contentUris.length > 0) return false;
        if (!this.want(tile, region.support, callbacks)) return false;
        const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
        const pending = tile.externalTilesetUri && !tile.externalRoot || tile.implicit && !tile.implicit.expanded;
        const ready = tile.state === TILE_READY && !!tile.entity;
        const refine = tile.contentUris.length === 0 || tile.geometricError > region.error;
        if (refine && children.length) {
            const sub: Tile[] = [];
            let covered = true;
            for (const child of children) {
                if (this.visited >= 2048) {
                    covered = false; break;
                }
                covered = this.visit(child, region, sub, callbacks) && covered;
            }
            if (tile.refine === 'ADD') {
                if (ready) selected.push(tile);
                selected.push(...sub);
                return ready || covered;
            }
            if (covered && sub.length > 0) {
                selected.push(...sub); return true;
            }
            if (ready) {
                selected.push(tile); return true;
            }
            selected.push(...sub);
            return covered && !pending;
        }
        if (ready) {
            selected.push(tile); return true;
        }
        if (tile.state === TILE_FAILED || pending) return false;
        return tile.contentUris.length === 0 && children.length === 0;
    }

    /** @returns Small diagnostics suitable for the existing tile-debug recorder. */
    getStats() {
        return { support: this.support.size,
            retained: this.protectedTiles.size,
            targets: this.targets.size,
            prefetchBytes: this.prefetchBytes,
            reserveBytes: this.reserveBytes,
            visited: this.visited };
    }
}
