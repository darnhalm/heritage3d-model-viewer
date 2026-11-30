import { CameraComponent, Vec3 } from 'playcanvas';

/** Cheap autofocus state fed by existing surface picks; performs no raycasts or GPU reads. */
export class SurfaceFocus {
    private point: Vec3 | null = null;

    private delta = new Vec3();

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

    /**
     * Follow the focal plane smoothly while limiting the effect to close, visible targets.
     *
     * @param camera - Camera whose depth buffer is used by DoF.
     * @param dt - Elapsed seconds.
     * @param metersPerUnit - Physical calibration of scene units.
     * @param enabled - Whether this mode and model support surface autofocus.
     * @param distanceLimit - Camera-to-surface distance in metres where blur fades to zero.
     * @returns Whether another rendered frame is needed.
     */
    update(camera: CameraComponent, dt: number, metersPerUnit: number, enabled: boolean, distanceLimit = 1): boolean {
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
                const metres = this.delta.length() * metersPerUnit;
                const limit = Number.isFinite(distanceLimit) ? Math.max(0.05, Math.min(5, distanceLimit)) : 1;
                const t = Math.min(1, Math.max(0, (metres / limit - 0.25) / 0.75));
                target = 1 - t * t * (3 - 2 * t);
            }
        }
        const blend = 1 - Math.exp(-12 * Math.min(0.1, Math.max(0, dt)));
        this.strength += (target - this.strength) * blend;
        if (Math.abs(this.strength - target) < 0.002) this.strength = target;
        const oldDistance = this.distance;
        this.distance = previous === 0 ? depth : this.distance + (depth - this.distance) * blend;
        if (Math.abs(this.distance - depth) < 1e-5 * Math.max(1, depth)) this.distance = depth;
        this.range = Math.max(0.01 / metersPerUnit, this.distance * 0.25);
        return previous !== this.strength || this.active && oldDistance !== this.distance;
    }
}
