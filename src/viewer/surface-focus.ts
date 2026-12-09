import { BoundingBox, CameraComponent, Mat4, math, Vec3 } from 'playcanvas';

// One double-click halves the distance. A single recenter or a new orbit must stay sharp.
const APPROACH_START = 2;
const APPROACH_FULL = 4;
export const MAX_FOCUS_DISTANCE = 0.6;
const MAX_FRAME_SPAN = 0.6;
export const focusDistanceLimit = (value: number) => {
    return Number.isFinite(value) ? math.clamp(value, 0.05, MAX_FOCUS_DISTANCE) : MAX_FOCUS_DISTANCE;
};

// The subject diagonal can veto a full-model view, but cannot extend macro range.
const CLOSE_FULL = 0.04;
const CLOSE_END = 0.08;

/** Autofocus driven by existing surface picks. No depth readback or per-frame raycast. */
export class SurfaceFocus {
    private point: Vec3 | null = null;

    private referenceDistance = 0;

    private delta = new Vec3();

    private scale = new Vec3();

    strength = 0;

    distance = 1;

    range = 0.1;

    /** @returns Whether a visible amount of background blur remains. */
    get active(): boolean {
        return this.strength > 0;
    }

    /** @returns Depth of the current hit, if any, for fitting the near clip plane. */
    get surfaceDepth(): number {
        return this.point ? this.distance : Infinity;
    }

    /**
     * Start measuring approach before the camera moves. Repeat picks on the same patch
     * (including a change of tile LOD) must not restart the zoom. Rebase at the new
     * depth so that merely picking a nearer point cannot count as camera movement.
     *
     * @param point - World-space surface hit, or null on a miss.
     * @param eye - Camera position at the time of the pick.
     */
    setPoint(point: Vec3 | null, eye: Vec3) {
        if (!point) {
            this.point = null;
            this.referenceDistance = 0;
            return;
        }
        const distance = eye.distance(point);
        const previous = this.point ? eye.distance(this.point) : 0;
        const samePatch = this.point && this.point.distance(point) <= 0.5 * Math.min(distance, previous);
        const approach = samePatch && previous > 0 ? Math.max(1, this.referenceDistance / previous) : 1;
        this.referenceDistance = distance * approach;
        this.point ??= new Vec3();
        this.point.copy(point);
    }

    /** Release scene-specific focus and all transition state. */
    clear() {
        this.point = null;
        this.referenceDistance = 0;
        this.strength = 0;
    }

    /**
     * Follow the focal plane while limiting the effect to close, visible targets.
     *
     * @param camera - Camera whose depth buffer is used by DoF.
     * @param dt - Elapsed seconds.
     * @param metersPerUnit - Physical calibration of scene units, or null when the scale is unknown.
     * @param enabled - Whether this mode and model support surface autofocus.
     * @param bounds - Stable subject bounds, independent of visible tiles.
     * @param distanceLimit - Camera-to-surface distance in metres where blur fades to zero.
     * @param transform - Local-to-world transform for an oriented fragment box.
     * @returns Whether another rendered frame is needed.
     */
    update(camera: CameraComponent, dt: number, metersPerUnit: number | null, enabled: boolean, bounds: BoundingBox, distanceLimit = MAX_FOCUS_DISTANCE, transform?: Mat4): boolean {
        const previous = this.strength;
        if (!enabled || camera.projection !== 0) {
            this.clear();
            return previous !== 0;
        }
        let target = 0;
        let depth = this.distance;
        if (this.point) {
            const entity = camera.entity;
            this.delta.sub2(this.point, entity.getPosition());
            const distance = this.delta.length();
            const forwardDepth = this.delta.dot(entity.forward);
            const tangent = Math.tan(camera.fov * Math.PI / 360);
            const aspect = Math.max(0.001, camera.aspectRatio);
            const tanX = tangent * (camera.horizontalFov ? 1 : aspect);
            const tanY = tangent * (camera.horizontalFov ? 1 / aspect : 1);
            const visible = forwardDepth > 0 &&
                Math.abs(this.delta.dot(entity.right)) <= forwardDepth * tanX &&
                Math.abs(this.delta.dot(entity.up)) <= forwardDepth * tanY;
            if (visible) {
                depth = forwardDepth;
                // Measure the frame at the hit, never at the nearest corner of a box
                // which may surround the camera. A narrow FOV alone cannot fake proximity.
                const half = bounds.halfExtents;
                const diameter = 2 * (transform ? transform.getScale(this.scale).mul(half) : half).length();
                const frameRadius = depth * Math.max(tanX, tanY);
                const relativeSize = Math.max(distance, frameRadius) / diameter;
                if (metersPerUnit !== null && metersPerUnit > 0 && relativeSize < CLOSE_END) {
                    // Use the true eye-to-hit distance even for an off-axis cursor. A wide
                    // view must also fit a small patch at the focal plane.
                    const proximity = distance * metersPerUnit / focusDistanceLimit(distanceLimit);
                    const framing = 2 * frameRadius * metersPerUnit / MAX_FRAME_SPAN;
                    const macro = 1 - math.smoothstep(0.4, 1, Math.max(proximity, framing));
                    const approach = math.smoothstep(APPROACH_START, APPROACH_FULL, this.referenceDistance / distance);
                    target = macro * approach * (1 - math.smoothstep(CLOSE_FULL, CLOSE_END, relativeSize));
                }
            } else {
                this.point = null;
            }
        }
        // Roundoff around a 2x dolly must not allocate a full post-processing frame.
        if (target < 0.002) target = 0;
        const blend = 1 - Math.exp(-12 * Math.min(0.1, Math.max(0, dt)));
        // A jump back to an overview must be sharp on its very first frame.
        this.strength = target === 0 ? 0 : previous + (target - previous) * blend;
        if (Math.abs(this.strength - target) < 0.002) this.strength = target;
        const oldDistance = this.distance;
        // Ease the blur, not the focal plane. Lag on retreat would blur the picked surface.
        this.distance = depth;
        // PlayCanvas starts far blur half a range behind the focal plane.
        this.range = Math.max(metersPerUnit === null ? 0 : 0.01 / metersPerUnit, depth * 0.6);
        return previous !== this.strength || this.active && oldDistance !== this.distance;
    }
}
