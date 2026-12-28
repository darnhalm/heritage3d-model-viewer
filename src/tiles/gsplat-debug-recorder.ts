import { Mat4, Quat, Vec3 } from 'playcanvas';

import type { TileDebugContext } from './tile-debug-trace';

export type GSplatLiveNode = {
    key: string;
    instanceIndex: number;
    nodeIndex: number;
    currentLod: number;
    optimalLod: number;
    maxLod: number;
    pending: boolean;
    worldCenter: Vec3;
    ax: Vec3;
    ay: Vec3;
    az: Vec3;
};

export type GSplatPickedNodeInfo = {
    key: string;
    instanceIndex: number;
    nodeIndex: number;
    currentLod: number;
    optimalLod: number;
    maxLod: number;
    state: 'optimal' | 'coarser' | 'finer' | 'loading' | 'missing';
    worldCenter: [number, number, number];
    size: [number, number, number];
    distance: number;
    order?: number;
    lodOrder?: number;
    firstSeenSec?: number;
};

export type GSplatReplayMilestone = {
    depth: number;
    sequence: number;
    errorRatio: number;
    lastSequence: number;
    lastErrorRatio: number;
    time: number;
    lastTime: number;
};

type CameraSample = {
    time: number;
    position: Vec3;
    rotation: Quat;
    fov: number;
};

type NodeTransitionEvent = {
    time: number;
    sequence: number;
    lodSequence: number;
    key: string;
    instanceIndex: number;
    nodeIndex: number;
    lod: number;
    optimalLod: number;
};

type RecordedNodeGeom = {
    key: string;
    instanceIndex: number;
    nodeIndex: number;
    maxLod: number;
    worldCenter: Vec3;
    ax: Vec3;
    ay: Vec3;
    az: Vec3;
};

export type GSplatReplayNodeSnapshot = {
    key: string;
    instanceIndex: number;
    nodeIndex: number;
    currentLod: number;
    optimalLod: number;
    maxLod: number;
    order: number;
    lodOrder: number;
    worldCenter: Vec3;
    ax: Vec3;
    ay: Vec3;
    az: Vec3;
};

const tmpMat = new Mat4();
const tmpPos = new Vec3();
const tmpRot = new Quat();
const tmpScale = new Vec3(1, 1, 1);

/**
 * Ray-OBB intersection (Kay-Kajiya slab method in the node's local orthogonal frame).
 *
 * @param origin - World ray origin.
 * @param direction - Unit world ray direction.
 * @param center - OBB world center.
 * @param ax - Half-extent X axis vector in world space.
 * @param ay - Half-extent Y axis vector in world space.
 * @param az - Half-extent Z axis vector in world space.
 * @returns Ray hit distance `t >= 0`, or `null` if missed.
 */
export const intersectRayWithObb = (
    origin: Vec3,
    direction: Vec3,
    center: Vec3,
    ax: Vec3,
    ay: Vec3,
    az: Vec3
): number | null => {
    const deltaX = center.x - origin.x;
    const deltaY = center.y - origin.y;
    const deltaZ = center.z - origin.z;
    let tMin = 0;
    let tMax = Number.POSITIVE_INFINITY;

    const axes = [ax, ay, az];
    for (let i = 0; i < 3; i++) {
        const axis = axes[i];
        const lenSq = axis.lengthSq();
        if (lenSq < 1e-12) return null;
        const halfLen = Math.sqrt(lenSq);
        const invLen = 1 / halfLen;
        const ux = axis.x * invLen;
        const uy = axis.y * invLen;
        const uz = axis.z * invLen;

        const e = ux * deltaX + uy * deltaY + uz * deltaZ;
        const f = ux * direction.x + uy * direction.y + uz * direction.z;
        if (Math.abs(f) > 1e-7) {
            let t1 = (e - halfLen) / f;
            let t2 = (e + halfLen) / f;
            if (t1 > t2) {
                const tmp = t1;
                t1 = t2;
                t2 = tmp;
            }
            if (t1 > tMin) tMin = t1;
            if (t2 < tMax) tMax = t2;
            if (tMin > tMax) return null;
        } else if (-e - halfLen > 0 || -e + halfLen < 0) {
            return null;
        }
    }
    return tMin >= 0 ? tMin : null;
};

/**
 * Spatial LOD streaming session recorder & replay state store for GSplat octrees.
 *
 * Mirrors the polygonal `TileManager` recording/replay contract so the exact same
 * `TileReplayTimeline` UI, frozen camera frustum, OBB labels, HUD, and JSON export work
 * seamlessly on Gaussian Splat Spatial LOD scenes.
 */
export class GSplatDebugRecorder {
    private recording = false;

    private startedAtPerf = 0;

    private startedAtIso = '';

    private duration = 0;

    private maxLod = 0;

    private context: TileDebugContext | null = null;

    private cameraSamples: CameraSample[] = [];

    private events: NodeTransitionEvent[] = [];

    private nodeGeom = new Map<string, RecordedNodeGeom>();

    private lastObservedLod = new Map<string, number>();

    private liveFirstOrder = new Map<string, { order: number; lodOrder: number; lod: number; time: number }>();

    private sequenceCounter = 0;

    private lodSequenceCounters = new Map<number, number>();

    /**
     * Begin a fresh recording episode from t = 0.
     *
     * @param context - Viewer diagnostic metadata captured at episode start.
     */
    start(context: TileDebugContext) {
        this.recording = true;
        this.startedAtPerf = performance.now();
        this.startedAtIso = new Date().toISOString();
        this.duration = 0;
        this.maxLod = 0;
        this.context = { ...context };
        this.cameraSamples = [];
        this.events = [];
        this.nodeGeom.clear();
        this.lastObservedLod.clear();
        this.liveFirstOrder.clear();
        this.sequenceCounter = 0;
        this.lodSequenceCounters.clear();
    }

    /** Stop recording and freeze final episode duration. */
    stop() {
        if (!this.recording) return;
        this.duration = Math.max(this.duration, (performance.now() - this.startedAtPerf) / 1000);
        this.recording = false;
    }

    /** Clear recorded history completely. */
    clear() {
        this.recording = false;
        this.duration = 0;
        this.maxLod = 0;
        this.context = null;
        this.cameraSamples = [];
        this.events = [];
        this.nodeGeom.clear();
        this.lastObservedLod.clear();
        this.liveFirstOrder.clear();
        this.sequenceCounter = 0;
        this.lodSequenceCounters.clear();
    }

    /** @returns True while actively capturing camera and node LOD transitions. */
    isRecording(): boolean {
        return this.recording;
    }

    /** @returns Recorded episode duration in seconds (0 when no episode exists). */
    getDuration(): number {
        return this.duration;
    }

    /** @returns Highest LOD index observed during the session. */
    getMaxLod(): number {
        return this.maxLod;
    }

    /** @returns Captured diagnostic context for HUD display during replay. */
    getContext(): TileDebugContext | null {
        return this.context;
    }

    /**
     * Track live first-seen load ordering even outside explicit recording so `Подписи узлов`
     * works immediately when enabled on a live streaming splat scene.
     *
     * @param nodes - Current frame's spatial octree nodes.
     */
    observeLiveNodes(nodes: GSplatLiveNode[]) {
        const nowSec = this.recording ? (performance.now() - this.startedAtPerf) / 1000 : performance.now() / 1000;
        for (const node of nodes) {
            if (node.maxLod > this.maxLod) this.maxLod = node.maxLod;
            if (node.currentLod < 0) continue;
            const prev = this.liveFirstOrder.get(node.key);
            if (!prev || prev.lod !== node.currentLod) {
                const order = ++this.sequenceCounter;
                const lodOrder = (this.lodSequenceCounters.get(node.currentLod) ?? 0) + 1;
                this.lodSequenceCounters.set(node.currentLod, lodOrder);
                this.liveFirstOrder.set(node.key, {
                    order,
                    lodOrder,
                    lod: node.currentLod,
                    time: nowSec
                });
            }
        }
    }

    /**
     * Lookup live load-order numbers for a spatial node.
     *
     * @param key - Node key (`instanceIndex:nodeIndex`).
     * @returns Order metadata or `null` if node has not loaded yet.
     */
    getLiveOrder(key: string): { order: number; lodOrder: number; time: number } | null {
        const entry = this.liveFirstOrder.get(key);
        return entry ? { order: entry.order, lodOrder: entry.lodOrder, time: entry.time } : null;
    }

    /**
     * Capture one frame of camera pose & node LOD transitions while recording.
     *
     * @param cameraWorld - Current camera world transform.
     * @param fov - Camera vertical FOV in degrees.
     * @param nodes - Current frame's spatial octree nodes.
     */
    recordFrame(cameraWorld: Mat4, fov: number, nodes: GSplatLiveNode[]) {
        if (!this.recording) return;
        const time = Math.max(0, (performance.now() - this.startedAtPerf) / 1000);
        this.duration = Math.max(this.duration, time);

        const lastCam = this.cameraSamples[this.cameraSamples.length - 1];
        if (!lastCam || time - lastCam.time >= 0.05) {
            const pos = cameraWorld.getTranslation(new Vec3());
            const rot = new Quat().setFromMat4(cameraWorld);
            this.cameraSamples.push({ time, position: pos, rotation: rot, fov });
        }

        for (const node of nodes) {
            if (node.maxLod > this.maxLod) this.maxLod = node.maxLod;
            if (!this.nodeGeom.has(node.key)) {
                this.nodeGeom.set(node.key, {
                    key: node.key,
                    instanceIndex: node.instanceIndex,
                    nodeIndex: node.nodeIndex,
                    maxLod: node.maxLod,
                    worldCenter: node.worldCenter.clone(),
                    ax: node.ax.clone(),
                    ay: node.ay.clone(),
                    az: node.az.clone()
                });
            }
            const prevLod = this.lastObservedLod.get(node.key);
            if (prevLod !== node.currentLod) {
                this.lastObservedLod.set(node.key, node.currentLod);
                if (node.currentLod >= 0) {
                    const order = ++this.sequenceCounter;
                    const lodOrder = (this.lodSequenceCounters.get(node.currentLod) ?? 0) + 1;
                    this.lodSequenceCounters.set(node.currentLod, lodOrder);
                    this.liveFirstOrder.set(node.key, {
                        order,
                        lodOrder,
                        lod: node.currentLod,
                        time
                    });
                    this.events.push({
                        time,
                        sequence: order,
                        lodSequence: lodOrder,
                        key: node.key,
                        instanceIndex: node.instanceIndex,
                        nodeIndex: node.nodeIndex,
                        lod: node.currentLod,
                        optimalLod: node.optimalLod
                    });
                }
            }
        }
    }

    /**
     * Build first/last LOD arrival milestones for `TileReplayTimeline`.
     * Maps GSplat's `L0` (finest)..`Lmax` (coarsest) into `depth = maxLod - lod` so
     * milestone colors match `lodColorCss` and the Spatial LOD HUD palette identically.
     *
     * @returns Milestones ordered from coarsest to finest LOD.
     */
    getMilestones(): GSplatReplayMilestone[] {
        const byLod = new Map<number, GSplatReplayMilestone>();
        for (const ev of this.events) {
            const depth = Math.max(0, this.maxLod - ev.lod);
            const existing = byLod.get(depth);
            if (!existing) {
                byLod.set(depth, {
                    depth,
                    sequence: ev.sequence,
                    errorRatio: 1,
                    lastSequence: ev.sequence,
                    lastErrorRatio: 1,
                    time: ev.time,
                    lastTime: ev.time
                });
            } else {
                existing.lastSequence = ev.sequence;
                existing.lastTime = ev.time;
            }
        }
        return [...byLod.values()].sort((a, b) => a.depth - b.depth);
    }

    /**
     * Interpolate the recorded camera transform at `replayTime` (`< 0` returns final pose).
     *
     * @param replayTime - Timestamp in seconds (`< 0` for episode end).
     * @returns Interpolated camera world matrix, or `null` if no camera samples exist.
     */
    getCameraWorldAt(replayTime: number): Mat4 | null {
        const samples = this.cameraSamples;
        if (samples.length === 0) return null;
        const t = replayTime < 0 ? this.duration : Math.max(0, Math.min(this.duration, replayTime));
        if (samples.length === 1 || t <= samples[0].time) {
            tmpMat.setTRS(samples[0].position, samples[0].rotation, tmpScale);
            return tmpMat.clone();
        }
        const last = samples[samples.length - 1];
        if (t >= last.time) {
            tmpMat.setTRS(last.position, last.rotation, tmpScale);
            return tmpMat.clone();
        }
        let hi = 1;
        while (hi < samples.length && samples[hi].time < t) hi++;
        const a = samples[hi - 1];
        const b = samples[hi];
        const alpha = b.time > a.time ? (t - a.time) / (b.time - a.time) : 0;
        tmpPos.lerp(a.position, b.position, alpha);
        tmpRot.slerp(a.rotation, b.rotation, alpha);
        tmpMat.setTRS(tmpPos, tmpRot, tmpScale);
        return tmpMat.clone();
    }

    /**
     * Reconstruct every recorded spatial node's LOD & load order at `replayTime`.
     *
     * @param replayTime - Timestamp in seconds (`< 0` for final episode state).
     * @returns Snapshot of nodes active up to `replayTime`.
     */
    getNodesAt(replayTime: number): GSplatReplayNodeSnapshot[] {
        const limit = replayTime < 0 ? Number.POSITIVE_INFINITY : replayTime;
        const stateByKey = new Map<string, { lod: number; optimalLod: number; order: number; lodOrder: number }>();
        for (const ev of this.events) {
            if (ev.time > limit) break;
            stateByKey.set(ev.key, {
                lod: ev.lod,
                optimalLod: ev.optimalLod,
                order: ev.sequence,
                lodOrder: ev.lodSequence
            });
        }
        const result: GSplatReplayNodeSnapshot[] = [];
        for (const geom of this.nodeGeom.values()) {
            const st = stateByKey.get(geom.key);
            result.push({
                key: geom.key,
                instanceIndex: geom.instanceIndex,
                nodeIndex: geom.nodeIndex,
                currentLod: st ? st.lod : -1,
                optimalLod: st ? st.optimalLod : -1,
                maxLod: geom.maxLod,
                order: st ? st.order : 0,
                lodOrder: st ? st.lodOrder : 0,
                worldCenter: geom.worldCenter,
                ax: geom.ax,
                ay: geom.ay,
                az: geom.az
            });
        }
        return result;
    }

    /**
     * Build a JSON-serializable diagnostic trace for export.
     *
     * @returns Structured trace payload matching the polygonal trace format.
     */
    toTraceJson() {
        return {
            format: 'h3d-gsplat-debug-trace',
            version: 1,
            startedAt: this.startedAtIso,
            durationSec: Number(this.duration.toFixed(4)),
            maxLod: this.maxLod,
            context: this.context,
            milestones: this.getMilestones(),
            cameraSamples: this.cameraSamples.map(s => ({
                tMs: Math.round(s.time * 1000),
                position: [Number(s.position.x.toFixed(4)), Number(s.position.y.toFixed(4)), Number(s.position.z.toFixed(4))],
                fov: Number(s.fov.toFixed(2))
            })),
            events: this.events.map(ev => ({
                tMs: Math.round(ev.time * 1000),
                seq: ev.sequence,
                lodSeq: ev.lodSequence,
                node: ev.key,
                lod: ev.lod,
                optimalLod: ev.optimalLod
            }))
        };
    }
}
