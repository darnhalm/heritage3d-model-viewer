import { Vec3, type Entity, type XrInputSource } from 'playcanvas';

/**
 * Compute the true world-space WebXR target ray origin when `vrOrigin` (camera parent)
 * has a non-unit scale (`rigScale !== 1`, e.g. VR Museum Gallery Wall or MR Tabletop).
 *
 * PlayCanvas's `XrInputSource._updateRayTransforms()` adds `parentRot * rayLocal.origin`
 * to `parentPos` without multiplying by `parent.localScale`, which detaches controller
 * and hand rays from the user's hands whenever `vrOrigin` is scaled.
 *
 * @param source - WebXR input source (controller or tracked hand).
 * @param cameraEntity - Active XR camera entity whose parent is `vrOrigin`.
 * @param out - Output vector receiving the corrected world-space ray origin.
 * @returns `out`, containing the world-space ray origin.
 */
export const getScaledRayOrigin = (source: XrInputSource, cameraEntity: Entity, out: Vec3): Vec3 => {
    const rawOrigin = source.getOrigin();
    const parent = cameraEntity.parent;
    if (!parent) {
        return out.copy(rawOrigin);
    }
    const scale = parent.getLocalScale().x;
    if (!Number.isFinite(scale) || Math.abs(scale - 1) < 1e-5) {
        return out.copy(rawOrigin);
    }
    const parentPos = parent.getPosition();
    return out.sub2(rawOrigin, parentPos).mulScalar(scale).add(parentPos);
};

/**
 * Return the unit "up" axis of the active XR rig (`vrOrigin.up`, or world `+Y` if unparented).
 * Keeps floating panels, billboards, and hand chevrons upright even when `vrOrigin` is rotated
 * to align with a horizontal 2D GeoTIFF plane in Museum Gallery Wall mode.
 *
 * @param cameraEntity - Active XR camera entity whose parent is `vrOrigin`.
 * @param out - Output vector receiving the normalized rig up axis.
 * @returns `out`, normalized rig up vector.
 */
export const getRigUp = (cameraEntity: Entity, out: Vec3): Vec3 => {
    const parent = cameraEntity.parent;
    if (!parent) {
        return out.copy(Vec3.UP);
    }
    out.copy(parent.up);
    if (out.lengthSq() < 1e-6) {
        return out.copy(Vec3.UP);
    }
    return out.normalize();
};

const PALM_LOCAL_DIR = new Vec3(0, -1, 0);
const tmpPalmWorld = new Vec3();
const tmpPalmRigUp = new Vec3();

/**
 * Compute `dot(palmNormalWorld, rigUp)` for a tracked WebXR hand:
 * - `-1.0`: palm facing straight down toward the floor (natural pinch-aim / teleport posture)
 * - `0.0`: hand held sideways / edge-on with thumb on top (Meta microgesture posture)
 * - `+1.0`: palm facing up toward the sky / user (wrist-watch / relaxed inverted hand)
 *
 * Returns `null` for physical controllers or when wrist tracking is unavailable.
 *
 * @param source - WebXR input source.
 * @param cameraEntity - Active XR camera entity.
 * @returns Cosine between palm normal and rig up axis, or `null` if not a tracked hand.
 */
export const getHandPalmDotUp = (source: XrInputSource | null, cameraEntity: Entity): number | null => {
    const wrist = source?.hand?.tracking ? source.hand.getJointById('wrist') : null;
    const wristRot = wrist?.getRotation();
    if (!wristRot) return null;
    wristRot.transformVector(PALM_LOCAL_DIR, tmpPalmWorld);
    getRigUp(cameraEntity, tmpPalmRigUp);
    return tmpPalmWorld.dot(tmpPalmRigUp);
};
