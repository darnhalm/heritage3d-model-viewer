import { Vec3 } from 'playcanvas';

import { distanceToObb } from './tile-math';
import { TILE_FAILED, TILE_READY, TILE_UNLOADED, type Tile } from './tile-types';

/** Units and live camera motion for the walking-only regional selection. */
export type WalkTileView = {
    metersPerSceneUnit: number;
    eyeHeight: number;
    deltaTime: number;
    loadSeconds?: number;
    memoryScale?: number;
};

export type WalkDebugSphere = {
    center: Vec3;
    radius: number;
};

export type WalkDebugRegions = {
    support: WalkDebugSphere;
    region: WalkDebugSphere | null;
    ahead: WalkDebugSphere | null;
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
        support: { center: regions.support.center.clone(), radius: regions.support.radius },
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
        support: lerpSphere(a.support, b.support, alpha)!,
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
 * This is an independent implementation for our PlayCanvas tree: a body region,
 * coarse surroundings and a velocity-led region supplement the ordinary camera.
 * It neither infers rooms nor treats loaded walls as proof of occlusion.
 */
export class WalkTileStreaming {
    readonly support = new Set<Tile>();

    readonly protectedTiles = new Set<Tile>();

    private targets = new Map<Tile, 'support' | 'prefetch'>();

    private held = new Map<Tile, number>();

    private knownBytes = new WeakMap<Tile, number>();

    private position = new Vec3();

    private velocity = new Vec3();

    private anchor = new Vec3();

    private initialized = false;

    private elapsed = 0;

    private refreshAt = 0;

    private dirty = true;

    private visited = 0;

    private requests = 0;

    private prefetchBytes = 0;

    private reserveBytes = 0;

    private frame = 0;

    private demandBytes = 0;

    private lastRegions: WalkDebugRegions | null = null;

    /** @returns Snapshot of the active walking spheres (support, surroundings, ahead). */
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
        this.initialized = false;
        this.velocity.set(0, 0, 0);
        this.dirty = true;
        this.lastRegions = null;
    }

    /**
     * Refresh bounded regional coverage at most every 150 ms, or on content arrival.
     * @param root - Active tile tree.
     * @param camera - Current world-space camera position.
     * @param view - Walking calibration and frame interval.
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
        const displacement = this.initialized ? camera.distance(this.position) : Infinity;
        if (!this.initialized || displacement > 10 * units) {
            this.clear();
            this.initialized = true;
            this.position.copy(camera);
        } else if (dt > 0) {
            const alpha = 1 - Math.exp(-dt * 8);
            const vx = (camera.x - this.position.x) / dt;
            const vz = (camera.z - this.position.z) / dt;
            this.velocity.x += (vx - this.velocity.x) * alpha;
            this.velocity.z += (vz - this.velocity.z) * alpha;
            this.position.copy(camera);
        }
        if (!this.dirty && this.elapsed < this.refreshAt && camera.distance(this.anchor) < 0.25 * units) return;
        this.anchor.copy(camera);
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
        this.reserveBytes = Math.min(24 * 1024 * 1024, budget * 0.15);
        this.prefetchBytes = 0;
        this.demandBytes = 0;
        // Source error is not necessarily world error after a model has been scaled.
        const scale = Math.max(1e-8, errorScale);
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

        const nearby: Tile[] = [];
        let surroundingSphere: WalkDebugSphere | null = null;
        let aheadSphere: WalkDebugSphere | null = null;
        if (cachedBytes < budget * 0.9) {
            const region: Region = { center: camera, radius: 6 * units, error: 0.5 * units / scale * Math.max(1, view.memoryScale ?? 1), support: false };
            surroundingSphere = { center: region.center.clone(), radius: region.radius };
            this.visit(root, region, nearby, callbacks);
            const speed = Math.hypot(this.velocity.x, this.velocity.z);
            if (speed > 0.1 * units) {
                const lead = Math.min(8 * units, speed * Math.max(0.5, Math.min(4, (view.loadSeconds ?? 1.5) + 0.3)));
                const ahead = camera.clone().add(new Vec3(this.velocity.x, 0, this.velocity.z).mulScalar(lead / speed));
                aheadSphere = { center: ahead.clone(), radius: 3 * units };
                this.visit(root, { center: ahead, radius: 3 * units, error: region.error, support: false }, nearby, callbacks);
            }
        }
        this.lastRegions = {
            support: { center: support.center.clone(), radius: support.radius },
            region: surroundingSphere,
            ahead: aheadSphere
        };
        // A short grace period uses only the small regional reserve, never the full cache.
        nearby.forEach(tile => this.held.set(tile, this.elapsed + 2));
        [...this.held].sort((a, b) => b[1] - a[1]).forEach(([tile, expires]) => {
            if (expires <= this.elapsed || tile.state !== TILE_READY || cachedBytes >= budget ||
                this.prefetchBytes + tile.bytes > this.reserveBytes) {
                this.held.delete(tile);
                return;
            }
            if (!this.protectedTiles.has(tile)) {
                this.prefetchBytes += tile.bytes;
                this.protectedTiles.add(tile);
            }
        });
    }

    private want(tile: Tile, support: boolean, callbacks: Requests): boolean {
        const existing = this.targets.get(tile);
        if (!existing && this.targets.size >= 64) return false;
        if (tile.bytes > 0) this.knownBytes.set(tile, tile.bytes);
        const visible = tile.lastUsedFrame === this.frame && tile.inFrustum;
        if (!support && !visible && !existing && tile.contentUris.length) {
            const estimate = this.knownBytes.get(tile) ?? 2 * 1024 * 1024;
            if (this.demandBytes + estimate > this.reserveBytes) return false;
            this.demandBytes += estimate;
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
