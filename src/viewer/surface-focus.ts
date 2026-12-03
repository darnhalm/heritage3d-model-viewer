import { BoundingBox, CameraComponent, Mat4, math, Vec3 } from 'playcanvas';

/** Cheap autofocus state fed by existing surface picks; performs no raycasts or GPU reads. */
export class SurfaceFocus {
    private point: Vec3 | null = null;

    private delta = new Vec3();

    private corner = new Vec3();

    private viewFromBounds = new Mat4();

    strength = 0;

    distance = 1;

    range = 0.1;

    /** @returns Whether a visible amount of background blur remains. */
    get active(): boolean {
        return this.strength > 0;
    }

    // Latch a real navigation hit, or release the target when the pointer misses.
    // @param point - Picked world-space surface point.
    //
    setPoint(point: Vec3 | null) {
        if (point) {
            this.point ??= new Vec3();
            this.point.copy(point);
        } else {
            this.point = null;
        }
    }

    /** Release scene-specific focus and all transition state. */
    clear() {
        this.point = null;
        this.strength = 0;
    }

    // Project the subject into camera space. A fitted subject spans at most one viewport, while
    // depthRatio describes how much of the camera-to-subject distance the bounds occupy. The
    // latter is important for uncalibrated scans: a whole building can fill the screen after a
    // zoom, but applying a single focal plane to its full depth would blur half of that building.
    private viewportMetrics(camera: CameraComponent, bounds: BoundingBox, transform: Mat4 | undefined, tanX: number, tanY: number): { span: number; depthRatio: number } {
        // This runs during camera input, before prerender refreshes camera.viewMatrix.
        const view = this.viewFromBounds.invert(camera.entity.getWorldTransform());
        if (transform) view.mul(transform);
        const min = bounds.getMin();
        const max = bounds.getMax();
        let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
        let nearest = Infinity, farthest = 0;
        let behind = 0;
        for (let i = 0; i < 8; i++) {
            const p = this.corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
            view.transformPoint(p, p);
            if (p.z >= 0) {
                behind++;
                continue;
            }
            const x = p.x / -p.z;
            const y = p.y / -p.z;
            left = Math.min(left, x);
            right = Math.max(right, x);
            bottom = Math.min(bottom, y);
            top = Math.max(top, y);
            const depth = -p.z;
            nearest = Math.min(nearest, depth);
            farthest = Math.max(farthest, depth);
        }
        if (behind === 8) return { span: 0, depthRatio: 0 };
        // A box crossing the eye plane has unbounded perspective extent (e.g. the room around the camera).
        if (behind) return { span: Infinity, depthRatio: 0 };
        const midpoint = (nearest + farthest) * 0.5;
        return {
            span: Math.max((right - left) / (2 * tanX), (top - bottom) / (2 * tanY)),
            depthRatio: (farthest - nearest) / Math.max(midpoint, 1e-6)
        };
    }

    /**
     * Follow the focal plane smoothly while limiting the effect to close, visible targets.
     *
     * @param camera - Camera whose depth buffer is used by DoF.
     * @param dt - Elapsed seconds.
     * @param metersPerUnit - Physical calibration of scene units, or null when the scale is unknown.
     * @param enabled - Whether this mode and model support surface autofocus.
     * @param bounds - Bounds of the subject against which close-up magnification is measured.
     * @param distanceLimit - Camera-to-surface distance in metres where blur fades to zero.
     * @param transform - Local-to-world transform for an oriented fragment box.
     * @returns Whether another rendered frame is needed.
     */
    update(camera: CameraComponent, dt: number, metersPerUnit: number | null, enabled: boolean, bounds: BoundingBox, distanceLimit = 1, transform?: Mat4): boolean {
        const previous = this.strength;
        if (!enabled) {
            this.strength = 0;
            return previous !== 0;
        }
        let target = 0;
        let depth = this.distance;
        if (this.point && camera.projection === 0) {
            const entity = camera.entity;
            this.delta.sub2(this.point, entity.getPosition());
            const forwardDepth = this.delta.dot(entity.forward);
            const tangent = Math.tan(camera.fov * Math.PI / 360);
            const aspect = Math.max(0.001, camera.aspectRatio);
            const tanX = tangent * (camera.horizontalFov ? 1 : aspect);
            const tanY = tangent * (camera.horizontalFov ? 1 / aspect : 1);
            const visible = forwardDepth > 0 &&
                Math.abs(this.delta.dot(entity.right)) <= forwardDepth * tanX * 1.05 &&
                Math.abs(this.delta.dot(entity.up)) <= forwardDepth * tanY * 1.05;
            if (visible) {
                depth = forwardDepth;
                const limit = Number.isFinite(distanceLimit) ? Math.max(0.05, Math.min(5, distanceLimit)) : 1;
                const distanceStrength = metersPerUnit === null ? 1 :
                    1 - math.smoothstep(0.25, 1, this.delta.length() * metersPerUnit / limit);
                if (distanceStrength > 0) {
                    const metrics = this.viewportMetrics(camera, bounds, transform, tanX, tanY);
                    // Without a physical scale we cannot know whether a close-up is truly
                    // macro. A depth-heavy bounding box is the reliable signal that the user
                    // is looking at a large object (cathedral/building/terrain), where a single
                    // focal plane would incorrectly blur another part of the same object. Keep
                    // those scenes sharp unless the subject is selected or isolated into a
                    // smaller bounds box by the caller.
                    const compactEnough = metersPerUnit !== null || metrics.depthRatio <= 0.75;
                    target = compactEnough ? distanceStrength * math.smoothstep(2, 3, metrics.span) : 0;
                }
            }
        }
        const blend = 1 - Math.exp(-12 * Math.min(0.1, Math.max(0, dt)));
        this.strength += (target - this.strength) * blend;
        if (Math.abs(this.strength - target) < 0.002) this.strength = target;
        const oldDistance = this.distance;
        this.distance = previous === 0 ? depth : this.distance + (depth - this.distance) * blend;
        if (Math.abs(this.distance - depth) < 1e-5 * Math.max(1, depth)) this.distance = depth;
        this.range = Math.max(metersPerUnit === null ? 0 : 0.01 / metersPerUnit, this.distance * 0.25);
        return previous !== this.strength || this.active && oldDistance !== this.distance;
    }
}
