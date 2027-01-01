import { Vec3 } from 'playcanvas';

type ProbeRayDef = {
    dir: Vec3;
    isCeiling: boolean;
    isStraightUp: boolean;
    isMidWall: boolean;
    /** Horizontal quadrant index 0..3 for horizontal rays, or -1 for ceiling/mid-wall rays. */
    quadrant: number;
};

export type EnclosureRaySample = {
    origin: Vec3;
    dir: Vec3;
    isCeiling: boolean;
    maxDistScene: number;
    hitDistScene: number | null;
    hitDistMeters: number | null;
};

export type EnclosureBatchCaster = (
    origin: Vec3,
    rays: ReadonlyArray<{ dir: Vec3; maxDistance: number }>,
    outDistances: Array<number | null>
) => void;

const MAX_CEILING_RANGE_M = 22;
const ENCLOSURE_SIDE_RANGE_M = 20;
const MAX_SIDE_RANGE_M = 32;
const MIN_SPHERE_RADIUS_M = 6;
const MAX_SPHERE_RADIUS_M = 35;
const SPHERE_RADIUS_MARGIN_M = 3;

const RAYS_PER_BATCH = 3;
const IDLE_BATCH_INTERVAL_MS = 160;
const MOVING_BATCH_INTERVAL_MS = 55;
const MOVE_SPEEDUP_METERS = 1.2;

const ENTER_SIDE_RATIO = 0.75; // >= 9 of 12 wall rays hit within 20 m
const EXIT_SIDE_RATIO = 0.50; // < 6 of 12 wall rays hit
const ENTER_HYSTERESIS_SWEEPS = 3;
const EXIT_HYSTERESIS_SWEEPS = 3;
const OPEN_SKY_EXIT_SWEEPS = 2;
const MIN_STATE_DWELL_MS = 3000;

const buildProbeRays = (): ProbeRayDef[] => {
    const rays: ProbeRayDef[] = [];
    // 1) Straight-up ceiling ray.
    rays.push({ dir: new Vec3(0, 1, 0), isCeiling: true, isStraightUp: true, isMidWall: false, quadrant: -1 });

    // 2) Four upper-hemisphere diagonal rays (+42° elevation) for vaulted ceilings / domes.
    // Under a narrow archway or portico, front/back +42° rays escape to open sky and prevent false triggers.
    const ceilElev = (42 * Math.PI) / 180;
    const ceilCos = Math.cos(ceilElev);
    const ceilSin = Math.sin(ceilElev);
    for (let i = 0; i < 4; i++) {
        const az = (i * Math.PI) / 2;
        rays.push({
            dir: new Vec3(Math.cos(az) * ceilCos, ceilSin, Math.sin(az) * ceilCos).normalize(),
            isCeiling: true,
            isStraightUp: false,
            isMidWall: false,
            quadrant: -1
        });
    }

    // 3) Eight horizontal wall rays (every 45° around 360°, grouped into 4 quadrants).
    for (let i = 0; i < 8; i++) {
        const az = (i * Math.PI) / 4;
        rays.push({
            dir: new Vec3(Math.cos(az), 0, Math.sin(az)).normalize(),
            isCeiling: false,
            isStraightUp: false,
            isMidWall: false,
            quadrant: Math.floor(i / 2)
        });
    }

    // 4) Four mid-upper wall rays (+18° elevation, offset 22.5°) to distinguish true rooms from low outdoor ruins.
    const midElev = (18 * Math.PI) / 180;
    const midCos = Math.cos(midElev);
    const midSin = Math.sin(midElev);
    for (let i = 0; i < 4; i++) {
        const az = ((22.5 + i * 90) * Math.PI) / 180;
        rays.push({
            dir: new Vec3(Math.cos(az) * midCos, midSin, Math.sin(az) * midCos).normalize(),
            isCeiling: false,
            isStraightUp: false,
            isMidWall: true,
            quadrant: i
        });
    }

    return rays;
};

const PROBE_RAYS: readonly ProbeRayDef[] = buildProbeRays();
const SIDE_RAY_COUNT = PROBE_RAYS.filter(r => !r.isCeiling).length;

/**
 * Lightweight incremental raycast probe that detects when the user is truly enclosed inside
 * an interior room (overhead ceiling dome + all 4 horizontal wall quadrants + mid-upper walls)
 * while ignoring open archways and streets, and estimates a room-fitting sphere radius from
 * the 90th-percentile hit distance.
 */
export class InteriorEnclosureProbe {
    private _enclosed = false;

    private _measuredRadiusMeters: number | null = null;

    private _roomCenter = new Vec3();

    private _hasRoomHull = false;

    private _roomRadiusMeters: number | null = null;

    private roomMin = new Vec3();

    private roomMax = new Vec3();

    private roomScale = 1;

    private _lastSideCoverage = 0;

    private _lastCeilingBlocked = false;

    private _sweepVersion = 0;

    private rayIndex = 0;

    private lastBatchMs = 0;

    private sweepOrigin = new Vec3();

    private hasSweepOrigin = false;

    private sweepStraightUpHit = false;

    private sweepCeilingHits = 0;

    private sweepSideHits = 0;

    private sweepMidWallHits = 0;

    private sweepQuadrantHits = [0, 0, 0, 0];

    private sweepHitDistancesMeters: number[] = [];

    private enterStreak = 0;

    private exitStreak = 0;

    private lastStateChangeMs = 0;

    private batchScratch: Array<{ dir: Vec3; maxDistance: number }> = [];

    private batchResults: Array<number | null> = [];

    private workingSamples: EnclosureRaySample[] = [];

    private publishedSamples: EnclosureRaySample[] = [];

    get enclosed(): boolean {
        return this._enclosed;
    }

    get measuredRadiusMeters(): number | null {
        return this._measuredRadiusMeters;
    }

    /** @returns Stable accumulated world center of the current interior room, or `null` outdoors. */
    get roomCenter(): Vec3 | null {
        return this._hasRoomHull ? this._roomCenter : null;
    }

    /** @returns Monotonically expanding sphere radius covering all visited parts of the current room. */
    get roomRadiusMeters(): number | null {
        return this._hasRoomHull ? this._roomRadiusMeters : this._measuredRadiusMeters;
    }

    get lastSideCoverage(): number {
        return this._lastSideCoverage;
    }

    get lastCeilingBlocked(): boolean {
        return this._lastCeilingBlocked;
    }

    get sweepVersion(): number {
        return this._sweepVersion;
    }

    getDebugRays(): readonly EnclosureRaySample[] {
        return this.publishedSamples;
    }

    reset() {
        this._enclosed = false;
        this._measuredRadiusMeters = null;
        this.resetRoomAccumulator();
        this._lastSideCoverage = 0;
        this._lastCeilingBlocked = false;
        this._sweepVersion++;
        this.rayIndex = 0;
        this.lastBatchMs = 0;
        this.hasSweepOrigin = false;
        this.enterStreak = 0;
        this.exitStreak = 0;
        this.lastStateChangeMs = 0;
        this.publishedSamples = [];
        this.resetSweepAccumulators();
    }

    /** Reset the accumulated room hull (called when exiting interior mode). */
    resetRoomAccumulator() {
        this._hasRoomHull = false;
        this._roomRadiusMeters = null;
    }

    private resetSweepAccumulators() {
        this.sweepStraightUpHit = false;
        this.sweepCeilingHits = 0;
        this.sweepSideHits = 0;
        this.sweepMidWallHits = 0;
        this.sweepQuadrantHits[0] = 0;
        this.sweepQuadrantHits[1] = 0;
        this.sweepQuadrantHits[2] = 0;
        this.sweepQuadrantHits[3] = 0;
        this.sweepHitDistancesMeters.length = 0;
        this.workingSamples = [];
    }

    /**
     * Advance the incremental ray probe by at most one small batch.
     *
     * @param nowMs - Monotonic timestamp from `performance.now()`.
     * @param origin - World-space camera / head position.
     * @param metersPerSceneUnit - Scene-to-meters scale factor (`measure.unitScale`).
     * @param castBatch - Callback that casts a small batch of rays against nearby 360° meshes.
     * @param accumulateRoom - True to accumulate the room hull even in manual Interior mode.
     * @returns `true` if a full 360° sweep completed on this step.
     */
    update(
        nowMs: number,
        origin: Vec3,
        metersPerSceneUnit: number,
        castBatch: EnclosureBatchCaster,
        accumulateRoom = false
    ): boolean {
        const scale = Math.max(1e-6, metersPerSceneUnit);
        this.roomScale = scale;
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
            const def = PROBE_RAYS[start + i];
            const maxDistScene = this.batchScratch[i].maxDistance;
            const hitSceneUnits = this.batchResults[i];
            const validHit = hitSceneUnits !== null && Number.isFinite(hitSceneUnits);
            const distMeters = validHit ? hitSceneUnits * scale : null;

            this.workingSamples.push({
                origin: origin.clone(),
                dir: def.dir,
                isCeiling: def.isCeiling,
                maxDistScene,
                hitDistScene: validHit ? hitSceneUnits : null,
                hitDistMeters: distMeters
            });

            if (distMeters === null) continue;
            if (def.isCeiling) {
                if (distMeters <= MAX_CEILING_RANGE_M) {
                    this.sweepCeilingHits++;
                    if (def.isStraightUp) this.sweepStraightUpHit = true;
                    this.sweepHitDistancesMeters.push(distMeters);
                }
            } else {
                // Use tighter 20 m range when deciding enclosure so distant ruins down an open
                // street (e.g. through a Palmyra archway) don't count as enclosing walls,
                // while still measuring up to 32 m for sphere sizing in grand halls.
                const wallCap = this._enclosed ? MAX_SIDE_RANGE_M : ENCLOSURE_SIDE_RANGE_M;
                if (distMeters <= wallCap) {
                    this.sweepSideHits++;
                    if (def.isMidWall) this.sweepMidWallHits++;
                    if (def.quadrant >= 0) this.sweepQuadrantHits[def.quadrant]++;
                }
                if (distMeters <= MAX_SIDE_RANGE_M) {
                    this.sweepHitDistancesMeters.push(distMeters);
                }
            }
        }

        this.rayIndex = end;
        if (this.rayIndex < PROBE_RAYS.length) {
            return false;
        }

        this.rayIndex = 0;
        this.finishSweep(accumulateRoom, nowMs);
        return true;
    }

    private finishSweep(accumulateRoom: boolean, nowMs: number) {
        // Require BOTH straight-up ceiling AND at least 3 of 4 upper-diagonal (+42°) hits so
        // walking under a small archway (where front/back +42° rays see open sky) never triggers.
        const ceilingBlocked = this.sweepStraightUpHit && this.sweepCeilingHits >= 4;
        const sideCoverage = SIDE_RAY_COUNT > 0 ? this.sweepSideHits / SIDE_RAY_COUNT : 0;
        const allQuadrantsEnclosed =
            this.sweepQuadrantHits[0] > 0 &&
            this.sweepQuadrantHits[1] > 0 &&
            this.sweepQuadrantHits[2] > 0 &&
            this.sweepQuadrantHits[3] > 0;
        const midWallsEnclosed = this.sweepMidWallHits >= 3;

        this._lastCeilingBlocked = ceilingBlocked;
        this._lastSideCoverage = sideCoverage;
        this.publishedSamples = this.workingSamples;
        this._sweepVersion++;

        const canToggle = this.lastStateChangeMs === 0 || (nowMs - this.lastStateChangeMs) >= MIN_STATE_DWELL_MS;

        if (!this._enclosed) {
            if (ceilingBlocked && allQuadrantsEnclosed && midWallsEnclosed && sideCoverage >= ENTER_SIDE_RATIO) {
                this.enterStreak++;
                if (this.enterStreak >= ENTER_HYSTERESIS_SWEEPS && canToggle) {
                    this._enclosed = true;
                    this.lastStateChangeMs = nowMs;
                    this.enterStreak = 0;
                    this.exitStreak = 0;
                }
            } else {
                this.enterStreak = 0;
            }
        } else if (!this.sweepStraightUpHit && this.sweepCeilingHits <= 1) {
            // Stepped out under open sky — still require consecutive sweeps + dwell time so
            // doorway thresholds, porches, or a single missing ceiling tile never flap mode.
            this.exitStreak++;
            if (this.exitStreak >= OPEN_SKY_EXIT_SWEEPS && canToggle) {
                this._enclosed = false;
                this.lastStateChangeMs = nowMs;
                this.exitStreak = 0;
                this.enterStreak = 0;
            }
        } else if (!ceilingBlocked || !allQuadrantsEnclosed || sideCoverage < EXIT_SIDE_RATIO) {
            this.exitStreak++;
            if (this.exitStreak >= EXIT_HYSTERESIS_SWEEPS && canToggle) {
                this._enclosed = false;
                this.lastStateChangeMs = nowMs;
                this.exitStreak = 0;
                this.enterStreak = 0;
            }
        } else {
            this.exitStreak = 0;
        }

        // Compute room sphere radius from the 90th percentile of hit distances so far corners
        // stay covered while a single ray escaping through a window/door cannot inflate it.
        const hits = this.sweepHitDistancesMeters;
        let p90Meters: number | null = null;
        if (hits.length >= 4) {
            hits.sort((a, b) => a - b);
            const p90Idx = Math.min(hits.length - 1, Math.floor((hits.length - 1) * 0.90));
            p90Meters = hits[p90Idx];
            const target = Math.max(
                MIN_SPHERE_RADIUS_M,
                Math.min(MAX_SPHERE_RADIUS_M, p90Meters + SPHERE_RADIUS_MARGIN_M)
            );
            if (this._measuredRadiusMeters === null) {
                this._measuredRadiusMeters = target;
            } else {
                // Expand fast when entering a wider room; contract gently past pillars.
                const alpha = target > this._measuredRadiusMeters ? 0.65 : 0.25;
                this._measuredRadiusMeters += (target - this._measuredRadiusMeters) * alpha;
            }
        }

        // Accumulate a stable, non-shrinking room hull (center + radius) while inside the room
        // so walking from wall to wall never slides the sphere off already-loaded walls.
        const shouldAccumulate = this._enclosed || accumulateRoom;
        if (!shouldAccumulate) {
            this.resetRoomAccumulator();
            return;
        }

        const scale = this.roomScale;
        // If the user walked into a completely different space far from the accumulated room, re-anchor.
        if (this._hasRoomHull) {
            const distFromAnchorM = this.sweepOrigin.distance(this._roomCenter) * scale;
            if (distFromAnchorM > MAX_SPHERE_RADIUS_M * 0.72) {
                this._hasRoomHull = false;
                this._roomRadiusMeters = null;
            }
        }

        const expandPoint = (x: number, y: number, z: number) => {
            if (!this._hasRoomHull) {
                this.roomMin.set(x, y, z);
                this.roomMax.set(x, y, z);
                this._hasRoomHull = true;
            } else {
                if (x < this.roomMin.x) this.roomMin.x = x;
                if (y < this.roomMin.y) this.roomMin.y = y;
                if (z < this.roomMin.z) this.roomMin.z = z;
                if (x > this.roomMax.x) this.roomMax.x = x;
                if (y > this.roomMax.y) this.roomMax.y = y;
                if (z > this.roomMax.z) this.roomMax.z = z;
            }
        };

        expandPoint(this.sweepOrigin.x, this.sweepOrigin.y, this.sweepOrigin.z);
        const maxAcceptM = p90Meters !== null ? Math.min(MAX_SIDE_RANGE_M, p90Meters * 1.15) : ENCLOSURE_SIDE_RANGE_M;
        for (let i = 0; i < this.publishedSamples.length; i++) {
            const s = this.publishedSamples[i];
            if (s.hitDistScene === null || s.hitDistMeters === null || s.hitDistMeters > maxAcceptM) continue;
            expandPoint(
                s.origin.x + s.dir.x * s.hitDistScene,
                s.origin.y + s.dir.y * s.hitDistScene,
                s.origin.z + s.dir.z * s.hitDistScene
            );
        }

        if (this._hasRoomHull) {
            this._roomCenter.set(
                (this.roomMin.x + this.roomMax.x) * 0.5,
                (this.roomMin.y + this.roomMax.y) * 0.5,
                (this.roomMin.z + this.roomMax.z) * 0.5
            );
            const halfDiagMeters = Math.hypot(
                this.roomMax.x - this.roomMin.x,
                this.roomMax.y - this.roomMin.y,
                this.roomMax.z - this.roomMin.z
            ) * 0.5 * scale;
            const hullRadiusM = Math.max(
                MIN_SPHERE_RADIUS_M,
                Math.min(MAX_SPHERE_RADIUS_M, halfDiagMeters + SPHERE_RADIUS_MARGIN_M)
            );
            const baselineM = this._measuredRadiusMeters ?? hullRadiusM;
            const nextRadiusM = Math.max(hullRadiusM, baselineM);
            this._roomRadiusMeters = this._roomRadiusMeters === null ?
                nextRadiusM :
                Math.max(this._roomRadiusMeters, nextRadiusM);
        }
    }
}
