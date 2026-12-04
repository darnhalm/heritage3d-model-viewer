export type Vec3Like = { x: number; y: number; z: number };

const ORTHOGRAPHIC_PROJECTION = 1;
const CENTRAL_CONE_FRACTION = 0.5;

/**
 * Determine whether a tile lies inside the prioritized focus cone (perspective) or ellipse (orthographic/2D).
 *
 * @param tileCenter - Tile bounding volume center in world coordinates.
 * @param tileRadius - Tile bounding radius in world units.
 * @param projection - Camera projection (`1` = orthographic, `0` = perspective).
 * @param cameraPos - Camera world position.
 * @param cameraRight - Camera world right axis.
 * @param cameraUp - Camera world up axis.
 * @param orthoHeight - Camera orthographic half-height in world units.
 * @param aspectRatio - Viewport aspect ratio (width / height).
 * @param sseDenominator - Perspective SSE denominator `2 * tan(fovY / 2)`.
 * @param focusDirection - Normalized focus direction (`null` disables prioritization).
 * @param focusOrigin - Ray origin for cursor/grab focus in orthographic mode.
 * @returns True if the tile should receive priority loading.
 */
export const isCentralInView = (
    tileCenter: Vec3Like,
    tileRadius: number,
    projection: number,
    cameraPos: Vec3Like,
    cameraRight: Vec3Like,
    cameraUp: Vec3Like,
    orthoHeight: number,
    aspectRatio: number,
    sseDenominator: number,
    focusDirection: Vec3Like | null,
    focusOrigin: Vec3Like | null
): boolean => {
    if (!focusDirection) return true;
    if (projection === ORTHOGRAPHIC_PROJECTION) {
        const origin = focusOrigin ?? cameraPos;
        const dx = tileCenter.x - origin.x;
        const dy = tileCenter.y - origin.y;
        const dz = tileCenter.z - origin.z;
        const rx = dx * cameraRight.x + dy * cameraRight.y + dz * cameraRight.z;
        const ry = dx * cameraUp.x + dy * cameraUp.y + dz * cameraUp.z;
        return Math.hypot(rx / aspectRatio, ry) <= orthoHeight * CENTRAL_CONE_FRACTION + tileRadius;
    }

    const dx = tileCenter.x - cameraPos.x;
    const dy = tileCenter.y - cameraPos.y;
    const dz = tileCenter.z - cameraPos.z;
    const length = Math.hypot(dx, dy, dz);
    if (length <= 1e-6) return true;

    const dot = (dx * focusDirection.x + dy * focusDirection.y + dz * focusDirection.z) / length;
    const halfFov = Math.atan(0.5 * sseDenominator);
    return dot >= Math.cos(halfFov * CENTRAL_CONE_FRACTION);
};

/**
 * Convert PlayCanvas orthographic NDC depth (`[-1, 1]`) into positive eye-space depth so
 * overlay visibility checks (`screen.z > 0`) work consistently in both 2D/ortho and perspective.
 *
 * @param screen - Projected screen coordinates (`x`, `y` in CSS pixels, `z` from `worldToScreen`).
 * @param projection - Camera projection (`1` = orthographic, `0` = perspective).
 * @param nearClip - Camera near clip distance.
 * @param farClip - Camera far clip distance.
 * @returns The mutated `screen` vector.
 */
export const normalizeProjectedDepth = <T extends Vec3Like>(
    screen: T,
    projection: number,
    nearClip: number,
    farClip: number
): T => {
    if (projection !== ORTHOGRAPHIC_PROJECTION) return screen;
    screen.z = screen.z >= -1 && screen.z <= 1 ?
        nearClip + (screen.z + 1) * 0.5 * Math.max(1e-6, farClip - nearClip) :
        -1;
    return screen;
};
