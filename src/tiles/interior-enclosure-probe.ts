import { Vec3 } from 'playcanvas';

type ProbeRayDef = {
    dir: Vec3;
    isCeiling: boolean;
    isStraightUp: boolean;
};

export type EnclosureBatchCaster = (
    origin: Vec3,
    rays: ReadonlyArray<{ dir: Vec3; maxDistance: number }>,
    outDistances: Array<number | null>
) => void;

const MAX_CEILING_RANGE_M = 24;
const MAX_SIDE_RANGE_M = 32;
const MIN_SPHERE_RADIUS_M = 6;
const MAX_SPHERE_RADIUS_M = 35;
const SPHERE_RADIUS_MARGIN_M = 3;

const RAYS_PER_BATCH = 3;
const IDLE_BATCH_INTERVAL_MS = 160;
const MOVING_BATCH_INTERVAL_MS = 55;
const MOVE_SPEEDUP_METERS = 1.2;

const ENTER_SIDE_RATIO = 0.75; // >= 9 of 12 wall rays hit
const EXIT_SIDE_RATIO = 0.50; // < 6 of 12 wall rays hit
const HYSTERESIS_SWEEPS = 2;

const buildProbeRays = (): ProbeRayDef[] => {
    const rays: ProbeRayDef[] = [];
    // 1) Straight-up ceiling ray.
    rays.push({ dir: new Vec3(0, 1, 0), isCeiling: true, isStraightUp: true });

    // 2) Four upper-hemisphere diagonal rays (+42° elevation) for vaulted ceilings / domes.
    const ceilElev = (42 * Math.PI) / 180;
    const ceilCos = Math.cos(ceilElev);
    const ceilSin = Math.sin(ceilElev);
    for (let i = 0; i < 4; i++) {
        const az = (i * Math.PI) / 2;
        rays.push({
            dir: new Vec3(Math.cos(az) * ceilCos, ceilSin, Math.sin(az) * ceilCos).normalize(),
            isCeiling: true,
            isStraightUp: false
        });
    }

    // 3) Eight horizontal wall rays (every 45° around 360°).
    for (let i = 0; i < 8; i++) {
        const az = (i * Math.PI) / 4;
        rays.push({
            dir: new Vec3(Math.cos(az), 0, Math.sin(az)).normalize(),
            isCeiling: false,
            isStraightUp: false
        });
    }

    // 4) Four mid-upper wall rays (+18° elevation, offset 22.5°) to catch walls above doors/windows.
    const midElev = (18 * Math.PI) / 180;
    const midCos = Math.cos(midElev);
    const midSin = Math.sin(midElev);
    for (let i = 0; i < 4; i++) {
        const az = ((22.5 + i * 90) * Math.PI) / 180;
        rays.push({
            dir: new Vec3(Math.cos(az) * midCos, midSin, Math.sin(az) * midCos).normalize(),
            isCeiling: false,
            isStraightUp: false
        });
    }

    return rays;
};

const PROBE_RAYS: readonly ProbeRayDef[] = buildProbeRays();
const SIDE_RAY_COUNT = PROBE_RAYS.filter(r => !r.isCeiling).length;

/**
 * Lightweight incremental raycast probe that detects when the user is enclosed inside an
 * interior room (ceiling + surrounding walls) and estimates a room-fitting sphere radius
 * from the 90th-percentile hit distance so the whole room stays covered without wasting
 * VRAM on distant exterior geometry.
 */
export class InteriorEnclosureProbe {
    private _enclosed = false;

    private _measuredRadiusMeters: number | null = null;

    private _lastSideCoverage = 0;

    private _lastCeilingBlocked = false;

    private rayIndex = 0;

    private lastBatchMs = 0;

    private sweepOrigin = new Vec3();

    private hasSweepOrigin = false;

    private sweepStraightUpHit = false;

    private sweepCeilingHits = 0;

    private sweepSideHits = 0;

    private sweepHitDistancesMeters: number[] = [];

    private enterStreak = 0;

    private exitStreak = 0;

    private batchScratch: Array<{ dir: Vec3; maxDistance: number }> = [];

    private batchResults: Array<number | null> = [];

    get enclosed(): boolean {
        return this._enclosed;
    }

    get measuredRadiusMeters(): number | null {
        return this._measuredRadiusMeters;
    }

    get lastSideCoverage(): number {
        return this._lastSideCoverage;
    }

    get lastCeilingBlocked(): boolean {
        return this._lastCeilingBlocked;
    }

    reset() {
        this._enclosed = false;
        this._measuredRadiusMeters = null;
        this._lastSideCoverage = 0;
        this._lastCeilingBlocked = false;
        this.rayIndex = 0;
        this.lastBatchMs = 0;
        this.hasSweepOrigin = false;
        this.enterStreak = 0;
        this.exitStreak = 0;
        this.resetSweepAccumulators();
    }

    private resetSweepAccumulators() {
        this.sweepStraightUpHit = false;
        this.sweepCeilingHits = 0;
        this.sweepSideHits = 0;
        this.sweepHitDistancesMeters.length = 0;
    }

    /**
     * Advance the incremental ray probe by at most one small batch.
     *
     * @param nowMs - Monotonic timestamp from `performance.now()`.
     * @param origin - World-space camera / head position.
     * @param metersPerSceneUnit - Scene-to-meters scale factor (`measure.unitScale`).
     * @param castBatch - Callback that casts a small batch of rays against nearby 360° meshes.
     * @returns `true` if a full 360° sweep completed on this step.
     */
    update(
        nowMs: number,
        origin: Vec3,
        metersPerSceneUnit: number,
        castBatch: EnclosureBatchCaster
    ): boolean {
        const scale = Math.max(1e-6, metersPerSceneUnit);
        const movedMeters = this.hasSweepOrigin ? origin.distance(this.sweepOrigin) * scale : Infinity;
        const intervalMs = movedMeters >= MOVE_SPEEDUP_METERS ? MOVING_BATCH_INTERVAL_MS : IDLE_BATCH_INTERVAL_MS;
        if (this.lastBatchMs > 0 && nowMs - this.lastBatchMs < intervalMs) {
            return false;
        }
        this.lastBatchMs = nowMs;

        if (this.rayIndex === 0) {
            this.resetSweepAccumulators();
            this.sweepOrigin.copy(origin);
            this.hasSweepOrigin = true;
        }

        const start = this.rayIndex;
        const end = Math.min(PROBE_RAYS.length, start + RAYS_PER_BATCH);
        const count = end - start;
        this.batchScratch.length = count;
        this.batchResults.length = count;
        for (let i = 0; i < count; i++) {
            const def = PROBE_RAYS[start + i];
            const rangeMeters = def.isCeiling ? MAX_CEILING_RANGE_M : MAX_SIDE_RANGE_M;
            this.batchScratch[i] = { dir: def.dir, maxDistance: rangeMeters / scale };
            this.batchResults[i] = null;
        }

        castBatch(origin, this.batchScratch, this.batchResults);

        for (let i = 0; i < count; i++) {
            const hitSceneUnits = this.batchResults[i];
            if (hitSceneUnits === null || !Number.isFinite(hitSceneUnits)) continue;
            const def = PROBE_RAYS[start + i];
            const distMeters = hitSceneUnits * scale;
            if (def.isCeiling) {
                if (distMeters <= MAX_CEILING_RANGE_M) {
                    this.sweepCeilingHits++;
                    if (def.isStraightUp) this.sweepStraightUpHit = true;
                    this.sweepHitDistancesMeters.push(distMeters);
                }
            } else if (distMeters <= MAX_SIDE_RANGE_M) {
                this.sweepSideHits++;
                this.sweepHitDistancesMeters.push(distMeters);
            }
        }

        this.rayIndex = end;
        if (this.rayIndex < PROBE_RAYS.length) {
            return false;
        }

        this.rayIndex = 0;
        this.finishSweep();
        return true;
    }

    private finishSweep() {
        const ceilingBlocked = this.sweepStraightUpHit || this.sweepCeilingHits >= 3;
        const sideCoverage = SIDE_RAY_COUNT > 0 ? this.sweepSideHits / SIDE_RAY_COUNT : 0;
        this._lastCeilingBlocked = ceilingBlocked;
        this._lastSideCoverage = sideCoverage;

        if (!this._enclosed) {
            if (ceilingBlocked && sideCoverage >= ENTER_SIDE_RATIO) {
                this.enterStreak++;
                if (this.enterStreak >= HYSTERESIS_SWEEPS) {
                    this._enclosed = true;
                    this.enterStreak = 0;
                    this.exitStreak = 0;
                }
            } else {
                this.enterStreak = 0;
            }
        } else if (!ceilingBlocked || sideCoverage < EXIT_SIDE_RATIO) {
            this.exitStreak++;
            if (this.exitStreak >= HYSTERESIS_SWEEPS) {
                this._enclosed = false;
                this.exitStreak = 0;
                this.enterStreak = 0;
            }
        } else {
            this.exitStreak = 0;
        }

        // Compute room sphere radius from the 90th percentile of hit distances so far corners
        // stay covered while a single ray escaping through a window/door cannot inflate it.
        const hits = this.sweepHitDistancesMeters;
        if (hits.length >= 4) {
            hits.sort((a, b) => a - b);
            const p90Idx = Math.min(hits.length - 1, Math.floor((hits.length - 1) * 0.90));
            const target = Math.max(
                MIN_SPHERE_RADIUS_M,
                Math.min(MAX_SPHERE_RADIUS_M, hits[p90Idx] + SPHERE_RADIUS_MARGIN_M)
            );
            if (this._measuredRadiusMeters === null) {
                this._measuredRadiusMeters = target;
            } else {
                // Expand fast when entering a wider room; contract gently past pillars.
                const alpha = target > this._measuredRadiusMeters ? 0.65 : 0.25;
                this._measuredRadiusMeters += (target - this._measuredRadiusMeters) * alpha;
            }
        }
    }
}
