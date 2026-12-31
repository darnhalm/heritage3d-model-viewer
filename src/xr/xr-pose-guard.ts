import type { Vec3, XrInputSource, XrManager } from 'playcanvas';

/**
 * Consecutive valid 6DoF frames required before a source re-appears after tracking loss.
 * Hiding is immediate (0 frames) so emulated/stale poses never flash in front of the eyes,
 * while re-appearing takes ~3 frames (~35-40 ms) to suppress camera-edge strobe jitter.
 */
const STABLE_TRACKING_FRAMES = 3;

const MIN_EYE_DIST_M = 0.18;
const MAX_ARM_REACH_M = 1.35;

const stableFramesBySource = new WeakMap<XrInputSource, number>();
const liveTrackedBySource = new WeakMap<XrInputSource, boolean>();

type InternalXrManager = XrManager & {
    _referenceSpace?: XRReferenceSpace | null;
};

type RawXrInputSource = XRInputSource & {
    hand?: XRHand | null;
};

const isPoseLive6DoF = (pose: XRPose | null | undefined): boolean => {
    if (!pose || pose.emulatedPosition) return false;
    const p = pose.transform?.position;
    if (!p) return false;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return false;
    return (p.x * p.x + p.y * p.y + p.z * p.z) > 1e-4;
};

/**
 * Subscribe to PlayCanvas's official `xr.on('update', frame)` hook and inspect each input source's
 * raw WebXR pose while `XRFrame` is active.
 *
 * PlayCanvas `XrInputSource.update()` neither checks `pose.emulatedPosition` nor clears `_grip`
 * when `frame.getPose()` returns `null`, causing Meta Quest 3 controllers and hands to snap or
 * hover in front of the user's face whenever tracking cameras lose sight of them (e.g. looking
 * straight up at a dome). This guard tracks true optical 6DoF state per source on every frame.
 *
 * @param xr - PlayCanvas XR manager.
 * @returns Cleanup callback that removes the XR listeners.
 */
export function attachXrTrackingGuard(xr: XrManager | null | undefined): () => void {
    if (!xr) return () => {};

    const onUpdate = (frame: XRFrame | undefined) => {
        const refSpace = (xr as InternalXrManager)._referenceSpace ?? null;
        const inputSources = xr.input?.inputSources;
        if (!inputSources) return;

        for (let i = 0; i < inputSources.length; i++) {
            const source = inputSources[i];
            const raw = source.inputSource as RawXrInputSource | undefined;
            let live = false;

            if (source.hand) {
                if (source.hand.tracking) {
                    if (frame && refSpace && raw?.hand && typeof frame.getJointPose === 'function') {
                        const wristSpace = raw.hand.get('wrist');
                        const pose = wristSpace ? frame.getJointPose(wristSpace, refSpace) : null;
                        live = isPoseLive6DoF(pose);
                    } else {
                        live = true;
                    }
                }
            } else if (source.grip && source.getLinearVelocity() !== null) {
                // PlayCanvas only sets `_velocitiesAvailable = true` when `gripPose` was non-null
                // on the current frame; checking `getLinearVelocity() !== null` catches null poses
                // even if raw `XRFrame` inspection is unavailable.
                if (frame && refSpace && raw?.gripSpace) {
                    const pose = frame.getPose(raw.gripSpace, refSpace);
                    live = isPoseLive6DoF(pose);
                } else {
                    const lp = source.getLocalPosition();
                    live = Boolean(lp && lp.lengthSq() > 1e-4);
                }
            }

            liveTrackedBySource.set(source, live);
            if (!live) {
                stableFramesBySource.set(source, 0);
            } else {
                const prev = stableFramesBySource.get(source) ?? 0;
                stableFramesBySource.set(source, Math.min(STABLE_TRACKING_FRAMES + 2, prev + 1));
            }
        }
    };

    const onEnd = () => {
        const inputSources = xr.input?.inputSources;
        if (!inputSources) return;
        for (let i = 0; i < inputSources.length; i++) {
            stableFramesBySource.set(inputSources[i], 0);
            liveTrackedBySource.set(inputSources[i], false);
        }
    };

    xr.on('update', onUpdate);
    xr.on('end', onEnd);

    return () => {
        xr.off('update', onUpdate);
        xr.off('end', onEnd);
    };
}

/**
 * Check whether an XR controller or hand currently has stable, non-emulated 6DoF optical tracking.
 *
 * @param source - PlayCanvas XR input source.
 * @returns `true` only when the source has true optical 6DoF tracking (never emulated or stale).
 */
export function isXrSourceTracked(source: XrInputSource | null | undefined): boolean {
    if (!source) return false;
    const stable = stableFramesBySource.get(source);
    if (stable !== undefined) {
        return stable >= STABLE_TRACKING_FRAMES && liveTrackedBySource.get(source) === true;
    }
    if (source.hand) {
        return Boolean(source.hand.tracking);
    }
    const lp = source.getLocalPosition();
    return Boolean(source.grip && source.getLinearVelocity() !== null && lp && lp.lengthSq() > 1e-4);
}

/**
 * Verify that a world-space hand/controller position lies within natural human arm reach from the
 * head — filtering out WebXR head-origin snaps (`< 18 cm` from eyes) and frozen stale world poses
 * (`> 1.35 m` away).
 *
 * @param worldPos - World-space hand or controller position.
 * @param headWorldPos - World-space headset camera position.
 * @param rigScale - Active XR rig scale (scene units per physical meter).
 * @returns `true` if the pose is within plausible physical reach.
 */
export function isXrPoseInHumanReach(worldPos: Vec3, headWorldPos: Vec3, rigScale: number): boolean {
    const scale = Math.max(1e-4, rigScale);
    const distM = worldPos.distance(headWorldPos) / scale;
    return Number.isFinite(distM) && distM >= MIN_EYE_DIST_M && distM <= MAX_ARM_REACH_M;
}
