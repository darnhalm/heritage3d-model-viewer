import type { Observer } from '@playcanvas/observer';
import {
    AppBase,
    BLEND_NORMAL,
    CULLFACE_NONE,
    Color,
    Entity,
    LAYERID_SKYBOX,
    LAYERID_WORLD,
    Mat4,
    Quat,
    SEMANTIC_POSITION,
    SKYTYPE_BOX,
    SKYTYPE_INFINITE,
    ShaderMaterial,
    StandardMaterial,
    Vec3
} from 'playcanvas';

import type { WalkSurfaceHit } from '../camera-controls';

export type GalleryWallInfo = {
    origin: Vec3;
    right: Vec3;
    up: Vec3;
    normal: Vec3;
    width: number;
    height: number;
};

const MUSEUM_SKYBOX_LABEL = 'Museum Gallery';
const MAX_WALL_WIDTH_M = 4.2;
const MAX_WALL_HEIGHT_M = 2.35;
const MIN_BOTTOM_CLEARANCE_M = 0.48;
const DEFAULT_EYE_CENTER_M = 1.62;
const DEFAULT_STAND_DIST_M = 2.65;
// Rectangular museum gallery room proportions matched to museum_gallery_1k.hdr:
// front wall spans ±54.5° (W/D ≈ 1.40), baseboard meets floor at -27.9° (h_eye ≈ 1.75 m),
// cornice meets coffered skylight at +45.9° (H ≈ 5.15 m). Front face sits directly behind the frame.
const ROOM_DEPTH_M = 6.6;
const ROOM_WIDTH_M = 9.24;
const ROOM_HEIGHT_M = 5.15;
const ROOM_TRIPOD_HEIGHT_M = 1.75;
const WALL_BEHIND_FRAME_M = 0.14;
const ROOM_WALL_MARGIN_M = 0.55;
const MIN_WALL_APPROACH_M = 0.25;
const MAX_BACK_DIST_M = ROOM_DEPTH_M - WALL_BEHIND_FRAME_M - ROOM_WALL_MARGIN_M;
// Unconstrained studio floor bounds (used in Dark Millimeter Grid & non-room HDRIs).
const GRID_FLOOR_SIZE_M = 56.0;
const GRID_FLOOR_OFFSET_Z_M = 3.0;
const STUDIO_MAX_SIDE_M = 18.0;
const STUDIO_MAX_BACK_M = 18.0;
const MIN_ELEVATION_M = -0.55;
const MAX_ELEVATION_M = 1.65;

export const GALLERY_DARK_STUDIO_CLEAR_COLOR = new Color(0.028, 0.032, 0.04, 1);

const gridVertexGLSL = /* glsl */`
attribute vec3 vertex_position;

varying vec2 vMeters;

uniform mat4 matrix_model;
uniform mat4 matrix_viewProjection;
uniform float uGridSizeM;
uniform float uGridOffsetZ;

void main(void) {
    vMeters = vec2(vertex_position.x * uGridSizeM, vertex_position.z * uGridSizeM + uGridOffsetZ);
    gl_Position = matrix_viewProjection * matrix_model * vec4(vertex_position, 1.0);
}
`;

const gridFragmentGLSL = /* glsl */`
precision highp float;

varying vec2 vMeters;

float gridTier(vec2 coord, float stepM, float widthPx) {
    vec2 p = coord / stepM;
    vec2 deriv = max(fwidth(p), vec2(1e-4));
    vec2 dist = abs(fract(p - 0.5) - 0.5) / deriv;
    float line = 1.0 - clamp(min(dist.x, dist.y) / widthPx, 0.0, 1.0);
    float aaFade = smoothstep(0.95, 0.22, max(deriv.x, deriv.y));
    return line * aaFade;
}

void main(void) {
    float r = length(vMeters - vec2(0.0, 2.5));
    float radialFade = 1.0 - smoothstep(7.0, 25.0, r);
    if (radialFade <= 0.001) discard;

    // 10 cm millimeter-style fine sub-grid (close-up precision), 1 m metric grid, 5 m major lines.
    float fineFade = 1.0 - smoothstep(2.5, 9.0, r);
    float fine = gridTier(vMeters, 0.1, 1.05) * 0.22 * fineFade;
    float mid = gridTier(vMeters, 1.0, 1.25) * 0.46;
    float major = gridTier(vMeters, 5.0, 1.5) * 0.72;

    // Subtle centerline (X = 0 toward artwork center) and wall baseline (Z = 0).
    vec2 axisDeriv = max(fwidth(vMeters), vec2(1e-4));
    float axisX = (1.0 - clamp(abs(vMeters.x) / (axisDeriv.x * 1.6), 0.0, 1.0)) * smoothstep(0.8, 0.15, axisDeriv.x) * 0.55;
    float axisZ = (1.0 - clamp(abs(vMeters.y) / (axisDeriv.y * 1.6), 0.0, 1.0)) * smoothstep(0.8, 0.15, axisDeriv.y) * 0.45;

    vec3 col = vec3(0.0);
    col = mix(col, vec3(0.24, 0.29, 0.37), fine);
    col = mix(col, vec3(0.36, 0.44, 0.56), mid);
    col = mix(col, vec3(0.55, 0.65, 0.78), major);
    col = mix(col, vec3(0.45, 0.64, 0.88), max(axisX, axisZ));

    float alpha = clamp(max(max(fine, mid), max(major, max(axisX, axisZ))) * radialFade, 0.0, 0.92);
    if (alpha <= 0.002) discard;

    gl_FragColor = vec4(col, alpha);
}
`;

const gridVertexWGSL = /* wgsl */`
attribute vertex_position: vec3f;

varying vMeters: vec2f;

uniform matrix_model: mat4x4f;
uniform matrix_viewProjection: mat4x4f;
uniform uGridSizeM: f32;
uniform uGridOffsetZ: f32;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    output.vMeters = vec2f(
        vertex_position.x * uniform.uGridSizeM,
        vertex_position.z * uniform.uGridSizeM + uniform.uGridOffsetZ
    );
    output.position = uniform.matrix_viewProjection * uniform.matrix_model * vec4f(vertex_position, 1.0);
    return output;
}
`;

const gridFragmentWGSL = /* wgsl */`
varying vMeters: vec2f;

fn gridTier(coord: vec2f, stepM: f32, widthPx: f32) -> f32 {
    let p = coord / stepM;
    let deriv = max(fwidth(p), vec2f(1e-4));
    let dist = abs(fract(p - 0.5) - 0.5) / deriv;
    let line = 1.0 - clamp(min(dist.x, dist.y) / widthPx, 0.0, 1.0);
    let aaFade = smoothstep(0.95, 0.22, max(deriv.x, deriv.y));
    return line * aaFade;
}

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    let r = length(input.vMeters - vec2f(0.0, 2.5));
    let radialFade = 1.0 - smoothstep(7.0, 25.0, r);
    if (radialFade <= 0.001) {
        discard;
    }

    let fineFade = 1.0 - smoothstep(2.5, 9.0, r);
    let fine = gridTier(input.vMeters, 0.1, 1.05) * 0.22 * fineFade;
    let mid = gridTier(input.vMeters, 1.0, 1.25) * 0.46;
    let major = gridTier(input.vMeters, 5.0, 1.5) * 0.72;

    let axisDeriv = max(fwidth(input.vMeters), vec2f(1e-4));
    let axisX = (1.0 - clamp(abs(input.vMeters.x) / (axisDeriv.x * 1.6), 0.0, 1.0)) * smoothstep(0.8, 0.15, axisDeriv.x) * 0.55;
    let axisZ = (1.0 - clamp(abs(input.vMeters.y) / (axisDeriv.y * 1.6), 0.0, 1.0)) * smoothstep(0.8, 0.15, axisDeriv.y) * 0.45;

    var col = vec3f(0.0);
    col = mix(col, vec3f(0.24, 0.29, 0.37), fine);
    col = mix(col, vec3f(0.36, 0.44, 0.56), mid);
    col = mix(col, vec3f(0.55, 0.65, 0.78), major);
    col = mix(col, vec3f(0.45, 0.64, 0.88), max(axisX, axisZ));

    let alpha = clamp(max(max(fine, mid), max(major, max(axisX, axisZ))) * radialFade, 0.0, 0.92);
    if (alpha <= 0.002) {
        discard;
    }

    output.color = vec4f(col, alpha);
    return output;
}
`;

const tmpMat = new Mat4();
const tmpVec = new Vec3();
const tmpLocal = new Vec3();
const tmpWorld = new Vec3();
const tmpRot180 = new Quat().setFromEulerAngles(0, 180, 0);
const tmpSkyRot = new Quat();

/**
 * Virtual Museum Gallery Wall environment for 2D gigapixel GeoTIFFs & paintings in WebXR VR.
 *
 * Keeps the 2D GeoTIFF tileset untouched in world space and instead aligns `vrOrigin`,
 * a sleek museum frame, and PlayCanvas's rectangular `SKYTYPE_BOX` museum room
 * to the artwork's plane — so the 4 flat walls, molding corners, coffered skylight,
 * and herringbone parquet floor have zero spherical distortion in 1:1 human scale.
 */
export class XrGalleryWall {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly vrOrigin: Entity;

    private active = false;

    private info: GalleryWallInfo | null = null;

    /** World units per 1 physical VR meter. */
    private rigScale = 1;

    private dispWidthM = 3.5;

    private dispHeightM = 2.2;

    private canvasCenterYM = DEFAULT_EYE_CENTER_M;

    private readonly galleryRot = new Quat();

    private readonly galleryInvRot = new Quat();

    /** World position of the gallery floor directly below the painting center (local X=0, Y=0, Z=0). */
    private readonly wallFloorCenter = new Vec3();

    private readonly domeCenterWorld = new Vec3();

    private elevationM = 0;

    private frameRoot: Entity | null = null;

    private frameMaterials: StandardMaterial[] = [];

    private gridFloorEntity: Entity | null = null;

    private gridFloorMaterial: ShaderMaterial | null = null;

    // Saved desktop skybox state restored cleanly on VR session end.
    private savedSkyboxValue = 'None';

    private savedSkyboxBackground = 'Solid Color';

    private savedSkyboxExposure = 0;

    private savedSkyboxRotation = new Quat();

    private savedSkyType = '';

    private savedSkyCenter = new Vec3();

    private savedSkyPos = new Vec3();

    private savedSkyRot = new Quat();

    private savedSkyScale = new Vec3(1, 1, 1);

    private savedSkyboxLayerEnabled = false;

    constructor(app: AppBase, observer: Observer, vrOrigin: Entity) {
        this.app = app;
        this.observer = observer;
        this.vrOrigin = vrOrigin;
    }

    get isActive(): boolean {
        return this.active;
    }

    get scale(): number {
        return this.rigScale;
    }

    get wallUp(): Vec3 {
        return this.info ? this.info.up : Vec3.UP;
    }

    get wallRight(): Vec3 {
        return this.info ? this.info.right : Vec3.RIGHT;
    }

    get wallNormal(): Vec3 {
        return this.info ? this.info.normal : Vec3.BACK;
    }

    /**
     * Enter Museum Gallery Wall mode for the active 2D GeoTIFF painting.
     *
     * @param info - World-space plane geometry and dimensions from `OrthoCanvas`.
     */
    activate(info: GalleryWallInfo) {
        this.deactivate();
        this.active = true;
        this.info = {
            origin: info.origin.clone(),
            right: info.right.clone().normalize(),
            up: info.up.clone().normalize(),
            normal: info.normal.clone().normalize(),
            width: Math.max(1e-4, info.width),
            height: Math.max(1e-4, info.height)
        };

        const { origin, right, up, normal, width, height } = this.info;

        // Compute orthonormal rotation basis mapping local (+X, +Y, +Z) -> (right, up, normal).
        tmpMat.set([
            right.x, right.y, right.z, 0,
            up.x, up.y, up.z, 0,
            normal.x, normal.y, normal.z, 0,
            0, 0, 0, 1
        ]);
        this.galleryRot.setFromMat4(tmpMat);
        this.galleryInvRot.copy(this.galleryRot).invert();

        // Scale the physical gallery room so the artwork hangs at commanding museum dimensions.
        this.rigScale = Math.max(width / MAX_WALL_WIDTH_M, height / MAX_WALL_HEIGHT_M);
        this.dispWidthM = width / this.rigScale;
        this.dispHeightM = height / this.rigScale;
        this.canvasCenterYM = Math.max(DEFAULT_EYE_CENTER_M, this.dispHeightM * 0.5 + MIN_BOTTOM_CLEARANCE_M);
        this.elevationM = 0;

        // World point on the gallery floor directly beneath the center of the painting.
        this.wallFloorCenter.copy(origin).addScaled(up, -this.canvasCenterYM * this.rigScale);

        // Position the rectangular room box so its front face (local Z = -ROOM_DEPTH_M/2)
        // sits directly behind the framed painting at gallery local Z = -WALL_BEHIND_FRAME_M.
        this.domeCenterWorld.copy(this.wallFloorCenter).addScaled(
            normal,
            (ROOM_DEPTH_M * 0.5 - WALL_BEHIND_FRAME_M) * this.rigScale
        );

        // Place vrOrigin on the gallery floor facing the painting (-Z looks straight at -normal).
        this.resetRigToDefaultPose();

        // Build subtle physical museum frame & backing behind the artwork + procedural dark millimeter grid floor.
        this.buildMuseumFrame();
        this.buildGridFloor();

        // Save desktop skybox settings and default 2D VR to the unconstrained Dark Millimeter Grid studio.
        // Users can switch to Museum Gallery or any other HDRI anytime from the standard VR HDRI selector.
        this.saveAndActivateDefaultStudio();
    }

    /**
     * Refresh the artwork geometry & frame when switching between 2D layers (representations)
     * inside VR without resetting the viewer's standing position if the new layer is co-aligned.
     *
     * @param info - New world-space plane geometry from `OrthoCanvas`.
     */
    updateArtworkInPlace(info: GalleryWallInfo) {
        if (!this.active || !this.info) {
            this.activate(info);
            return;
        }
        const sameSpot = this.info.origin.distance(info.origin) < Math.max(this.info.width, this.info.height) * 0.25 &&
            Math.abs(this.info.normal.dot(info.normal.clone().normalize())) > 0.98;
        if (!sameSpot) {
            this.activate(info);
            return;
        }
        const prevWidth = this.info.width;
        const prevHeight = this.info.height;
        this.info = {
            origin: info.origin.clone(),
            right: info.right.clone().normalize(),
            up: info.up.clone().normalize(),
            normal: info.normal.clone().normalize(),
            width: Math.max(1e-4, info.width),
            height: Math.max(1e-4, info.height)
        };
        if (Math.abs(prevWidth - this.info.width) > 1e-3 || Math.abs(prevHeight - this.info.height) > 1e-3) {
            this.dispWidthM = this.info.width / Math.max(1e-6, this.rigScale);
            this.dispHeightM = this.info.height / Math.max(1e-6, this.rigScale);
            this.buildMuseumFrame();
        }
        this.syncSkyDome();
    }

    /** Restore the user back to the center of the gallery floor facing the painting. */
    resetRigToDefaultPose() {
        if (!this.active || !this.info) return;
        this.elevationM = 0;
        const startPos = tmpWorld.copy(this.wallFloorCenter).addScaled(this.info.normal, DEFAULT_STAND_DIST_M * this.rigScale);
        this.vrOrigin.setPosition(startPos);
        this.vrOrigin.setRotation(this.galleryRot);
        this.vrOrigin.setLocalScale(this.rigScale, this.rigScale, this.rigScale);
    }

    /**
     * Check whether the closed rectangular Museum Gallery HDRI room is currently active.
     *
     * @returns True when `Museum Gallery` HDRI room is active.
     */
    private isMuseumRoomActive(): boolean {
        const bg = String(this.observer.get('skybox.background') ?? 'Solid Color');
        const val = String(this.observer.get('skybox.value') ?? 'None');
        return bg !== 'Solid Color' && val === MUSEUM_SKYBOX_LABEL;
    }

    /**
     * Keep the 2D VR environment synced with the standard HDRI selector:
     * - Solid Color / None -> Matte dark studio + procedural millimeter grid floor (unconstrained walking).
     * - Museum Gallery HDRI -> Rectangular `SKYTYPE_BOX` museum room (grid hidden, room-clamped walking).
     * - Any other HDRI -> Standard `SKYTYPE_INFINITE` skybox (grid hidden, unconstrained walking).
     */
    syncSkyDome() {
        if (!this.active) return;
        const scene = this.app.scene;
        const sky = scene.sky;
        const bg = String(this.observer.get('skybox.background') ?? 'Solid Color');
        const val = String(this.observer.get('skybox.value') ?? 'None');
        const useDarkGrid = bg === 'Solid Color' || val === 'None' || !val;

        const skyLayer = scene.layers.getLayerById(LAYERID_SKYBOX);
        if (skyLayer) {
            skyLayer.enabled = !useDarkGrid;
        }
        if (this.gridFloorEntity) {
            this.gridFloorEntity.enabled = useDarkGrid;
        }
        if (useDarkGrid) return;

        if (val === MUSEUM_SKYBOX_LABEL) {
            // Project the museum panorama onto a rectangular room box (flat walls, corners, ceiling, and floor
            // anchored at local Y = 0) so straight architectural lines stay undistorted.
            if (sky.type !== SKYTYPE_BOX) {
                sky.type = SKYTYPE_BOX;
            }
            sky.node.setPosition(this.domeCenterWorld);
            sky.node.setRotation(this.galleryRot);
            sky.node.setLocalScale(
                ROOM_WIDTH_M * this.rigScale,
                ROOM_HEIGHT_M * this.rigScale,
                ROOM_DEPTH_M * this.rigScale
            );
            sky.center = new Vec3(0, ROOM_TRIPOD_HEIGHT_M / ROOM_HEIGHT_M, 0);

            // PlayCanvas equirectangular azimuth 0° (+Z) faces the blank spotlighted wall of Museum Gallery;
            // rotating 180° around local Y puts that wall straight ahead (-Z) behind the artwork.
            tmpSkyRot.copy(this.galleryRot).mul(tmpRot180);
            scene.skyboxRotation = tmpSkyRot;
        } else {
            if (sky.type !== SKYTYPE_INFINITE) {
                sky.type = SKYTYPE_INFINITE;
            }
            scene.skyboxRotation = this.galleryRot.clone();
        }
    }

    /**
     * Move the user smoothly along the gallery floor (local X/Z) and/or vertically (lift along the wall),
     * clamping neatly inside the museum room so they never clip behind the painting or through walls.
     *
     * @param worldDelta - Desired horizontal world-space movement vector.
     * @param elevationDeltaM - Vertical lift delta in physical meters (from dominant thumbstick Y).
     */
    applyGalleryMovement(worldDelta: Vec3, elevationDeltaM: number) {
        if (!this.active || !this.info) return;
        this.elevationM = Math.max(MIN_ELEVATION_M, Math.min(MAX_ELEVATION_M, this.elevationM + elevationDeltaM));

        tmpWorld.copy(this.vrOrigin.getPosition()).add(worldDelta);
        // Convert rig world position into wall-floor-local meters to clamp cleanly inside the gallery room.
        tmpVec.copy(tmpWorld).sub(this.wallFloorCenter);
        this.galleryInvRot.transformVector(tmpVec, tmpLocal);
        tmpLocal.mulScalar(1 / Math.max(1e-6, this.rigScale));

        const inRoom = this.isMuseumRoomActive();
        const maxSideM = inRoom ? (ROOM_WIDTH_M * 0.5 - ROOM_WALL_MARGIN_M) : Math.max(STUDIO_MAX_SIDE_M, this.dispWidthM * 0.65 + 4.0);
        const maxBackM = inRoom ? MAX_BACK_DIST_M : STUDIO_MAX_BACK_M;
        tmpLocal.x = Math.max(-maxSideM, Math.min(maxSideM, tmpLocal.x));
        tmpLocal.y = this.elevationM;
        tmpLocal.z = Math.max(MIN_WALL_APPROACH_M, Math.min(maxBackM, tmpLocal.z));

        tmpLocal.mulScalar(this.rigScale);
        this.galleryRot.transformVector(tmpLocal, tmpVec);
        tmpWorld.copy(this.wallFloorCenter).add(tmpVec);
        this.vrOrigin.setPosition(tmpWorld);
    }

    /**
     * Teleport the viewer horizontally across the parquet floor so their head lands above `floorPoint`.
     *
     * @param cameraWorldPos - Current headset world position.
     * @param floorPoint - Target point on the gallery floor plane.
     */
    teleportToFloorPoint(cameraWorldPos: Vec3, floorPoint: Vec3) {
        if (!this.active || !this.info) return;
        const { up } = this.info;
        const delta = tmpVec.copy(floorPoint).sub(cameraWorldPos);
        delta.addScaled(up, -delta.dot(up));
        this.applyGalleryMovement(delta, 0);
    }

    /**
     * Rotate the rig around the viewer's head along the gallery's vertical axis (`painting.up`).
     *
     * @param cameraWorldPos - Current head world position.
     * @param yawDeltaDeg - Yaw delta in degrees.
     */
    rotateRigAroundHead(cameraWorldPos: Vec3, yawDeltaDeg: number) {
        if (!this.active || !this.info) return;
        const deltaQuat = new Quat().setFromAxisAngle(this.info.up, yawDeltaDeg);
        const rigPos = this.vrOrigin.getPosition().clone();
        const offset = rigPos.sub(cameraWorldPos);
        deltaQuat.transformVector(offset, offset);
        this.vrOrigin.setPosition(cameraWorldPos.x + offset.x, cameraWorldPos.y + offset.y, cameraWorldPos.z + offset.z);
        const nextRot = deltaQuat.mul(this.vrOrigin.getRotation());
        this.vrOrigin.setRotation(nextRot);
    }

    /**
     * Intersect a controller/hand ray with the flat museum parquet floor (for teleportation inside the gallery).
     *
     * @param rayOrigin - Ray origin in world space.
     * @param rayDir - Unit ray direction in world space.
     * @param maxDistance - Max ray distance in world units.
     * @returns Walkable floor hit inside gallery bounds, or null.
     */
    probeFloorSurface(rayOrigin: Vec3, rayDir: Vec3, maxDistance: number): WalkSurfaceHit | null {
        if (!this.active || !this.info) return null;
        const { up } = this.info;
        const denom = rayDir.dot(up);
        if (denom >= -0.05) return null; // Must aim downward toward the floor.
        tmpVec.copy(this.wallFloorCenter).sub(rayOrigin);
        const t = tmpVec.dot(up) / denom;
        if (t <= 0.1 * this.rigScale || t > maxDistance) return null;

        const hitPoint = new Vec3().copy(rayOrigin).addScaled(rayDir, t);
        tmpVec.copy(hitPoint).sub(this.wallFloorCenter);
        this.galleryInvRot.transformVector(tmpVec, tmpLocal);
        tmpLocal.mulScalar(1 / Math.max(1e-6, this.rigScale));

        const inRoom = this.isMuseumRoomActive();
        const maxSideM = inRoom ? (ROOM_WIDTH_M * 0.5 - ROOM_WALL_MARGIN_M) : Math.max(STUDIO_MAX_SIDE_M, this.dispWidthM * 0.65 + 4.0);
        const maxBackM = inRoom ? MAX_BACK_DIST_M : STUDIO_MAX_BACK_M;
        if (Math.abs(tmpLocal.x) > maxSideM || tmpLocal.z < MIN_WALL_APPROACH_M || tmpLocal.z > maxBackM) {
            return null;
        }
        return {
            point: hitPoint,
            normal: up.clone(),
            distance: t
        };
    }

    /**
     * Intersect a ray with the painting plane (for VR Ruler measurements on the artwork).
     *
     * @param rayOrigin - Ray origin in world space.
     * @param rayDir - Unit ray direction in world space.
     * @param maxDistance - Max ray distance in world units.
     * @returns Hit on the painting surface, or null.
     */
    probePaintingSurface(rayOrigin: Vec3, rayDir: Vec3, maxDistance: number): WalkSurfaceHit | null {
        if (!this.active || !this.info) return null;
        const { origin, normal, width, height } = this.info;
        const denom = rayDir.dot(normal);
        if (Math.abs(denom) < 1e-5) return null;
        tmpVec.copy(origin).sub(rayOrigin);
        const t = tmpVec.dot(normal) / denom;
        if (t <= 0.05 * this.rigScale || t > maxDistance) return null;

        const hitPoint = new Vec3().copy(rayOrigin).addScaled(rayDir, t);
        tmpVec.copy(hitPoint).sub(origin);
        this.galleryInvRot.transformVector(tmpVec, tmpLocal);
        if (Math.abs(tmpLocal.x) > width * 0.52 || Math.abs(tmpLocal.y) > height * 0.52) {
            return null;
        }
        return {
            point: hitPoint,
            normal: normal.clone(),
            distance: t
        };
    }

    /** Cleanly exit Gallery Wall mode and restore all original desktop skybox settings. */
    deactivate() {
        if (!this.active) return;
        this.active = false;
        this.info = null;
        this.destroyMuseumFrame();
        this.destroyGridFloor();
        this.restoreDesktopSky();
    }

    destroy() {
        this.deactivate();
    }

    private saveAndActivateDefaultStudio() {
        const scene = this.app.scene;
        const sky = scene.sky;
        const skyLayer = scene.layers.getLayerById(LAYERID_SKYBOX);

        this.savedSkyboxValue = String(this.observer.get('skybox.value') ?? 'None');
        this.savedSkyboxBackground = String(this.observer.get('skybox.background') ?? 'Solid Color');
        this.savedSkyboxExposure = Number(this.observer.get('skybox.exposure') ?? 0);
        this.savedSkyboxRotation.copy(scene.skyboxRotation);
        this.savedSkyType = sky.type;
        this.savedSkyCenter.copy(sky.center);
        this.savedSkyPos.copy(sky.node.getLocalPosition());
        this.savedSkyRot.copy(sky.node.getLocalRotation());
        this.savedSkyScale.copy(sky.node.getLocalScale());
        this.savedSkyboxLayerEnabled = skyLayer?.enabled ?? false;

        this.observer.set('skybox.background', 'Solid Color');
        this.observer.set('skybox.value', 'None');
        this.syncSkyDome();
    }

    private restoreDesktopSky() {
        const scene = this.app.scene;
        const sky = scene.sky;

        this.observer.set('skybox.background', this.savedSkyboxBackground);
        this.observer.set('skybox.exposure', this.savedSkyboxExposure);
        this.observer.set('skybox.value', this.savedSkyboxValue);

        sky.type = this.savedSkyType as typeof sky.type;
        sky.center = this.savedSkyCenter.clone();
        sky.node.setLocalPosition(this.savedSkyPos);
        sky.node.setLocalRotation(this.savedSkyRot);
        sky.node.setLocalScale(this.savedSkyScale);
        scene.skyboxRotation = this.savedSkyboxRotation.clone();

        const skyLayer = scene.layers.getLayerById(LAYERID_SKYBOX);
        if (skyLayer) {
            skyLayer.enabled = this.savedSkyboxLayerEnabled;
        }
    }

    private buildMuseumFrame() {
        this.destroyMuseumFrame();
        if (!this.info) return;

        const { origin, width, height } = this.info;
        const s = this.rigScale;

        const root = new Entity('XrGalleryWallFrame');
        root.setPosition(origin);
        root.setRotation(this.galleryRot);
        this.app.root.addChild(root);
        this.frameRoot = root;

        // Matte dark museum wood/ebony outer molding + subtle antique muted-gold inner fillet.
        const outerMat = new StandardMaterial();
        outerMat.name = 'XrGalleryOuterFrameMat';
        outerMat.useLighting = false;
        outerMat.useSkybox = false;
        outerMat.useFog = false;
        outerMat.diffuse = new Color(0, 0, 0);
        outerMat.emissive = new Color(0.085, 0.072, 0.06);
        outerMat.update();

        const filletMat = new StandardMaterial();
        filletMat.name = 'XrGalleryInnerFilletMat';
        filletMat.useLighting = false;
        filletMat.useSkybox = false;
        filletMat.useFog = false;
        filletMat.diffuse = new Color(0, 0, 0);
        filletMat.emissive = new Color(0.36, 0.29, 0.17);
        filletMat.update();

        const backMat = new StandardMaterial();
        backMat.name = 'XrGalleryBackingMat';
        backMat.useLighting = false;
        backMat.useSkybox = false;
        backMat.useFog = false;
        backMat.diffuse = new Color(0, 0, 0);
        backMat.emissive = new Color(0.04, 0.038, 0.035);
        backMat.update();

        this.frameMaterials = [outerMat, filletMat, backMat];

        const addBox = (
            name: string,
            lx: number,
            ly: number,
            lz: number,
            sx: number,
            sy: number,
            sz: number,
            mat: StandardMaterial
        ) => {
            const box = new Entity(name);
            box.addComponent('render', {
                type: 'box',
                material: mat,
                layers: [LAYERID_WORLD],
                castShadows: false,
                receiveShadows: false
            });
            box.setLocalPosition(lx, ly, lz);
            box.setLocalScale(sx, sy, sz);
            root.addChild(box);
        };

        const padW = 0.055 * s;
        const filletW = 0.014 * s;
        const frameDepth = 0.05 * s;
        const backDepth = 0.035 * s;

        // Solid dark panel directly behind the artwork so it reads as a physical museum canvas.
        addBox('Backing', 0, 0, -backDepth * 0.65, width + padW * 2, height + padW * 2, backDepth, backMat);

        // Subtle antique gold inner fillet framing the canvas perimeter.
        const fZ = -frameDepth * 0.22;
        const fD = frameDepth * 0.55;
        addBox('FilletTop', 0, height * 0.5 + filletW * 0.5, fZ, width + filletW * 2, filletW, fD, filletMat);
        addBox('FilletBot', 0, -height * 0.5 - filletW * 0.5, fZ, width + filletW * 2, filletW, fD, filletMat);
        addBox('FilletL', -width * 0.5 - filletW * 0.5, 0, fZ, filletW, height, fD, filletMat);
        addBox('FilletR', width * 0.5 + filletW * 0.5, 0, fZ, filletW, height, fD, filletMat);

        // Outer dark ebony museum frame molding.
        const mW = padW - filletW;
        const mZ = -frameDepth * 0.1;
        const outerOffX = width * 0.5 + filletW + mW * 0.5;
        const outerOffY = height * 0.5 + filletW + mW * 0.5;
        addBox('FrameTop', 0, outerOffY, mZ, width + padW * 2, mW, frameDepth, outerMat);
        addBox('FrameBot', 0, -outerOffY, mZ, width + padW * 2, mW, frameDepth, outerMat);
        addBox('FrameL', -outerOffX, 0, mZ, mW, height + filletW * 2, frameDepth, outerMat);
        addBox('FrameR', outerOffX, 0, mZ, mW, height + filletW * 2, frameDepth, outerMat);
    }

    private destroyMuseumFrame() {
        if (this.frameRoot) {
            this.frameRoot.destroy();
            this.frameRoot = null;
        }
        for (const mat of this.frameMaterials) {
            mat.destroy();
        }
        this.frameMaterials = [];
    }

    private buildGridFloor() {
        this.destroyGridFloor();
        if (!this.info) return;

        const mat = new ShaderMaterial({
            uniqueName: 'XrGalleryDarkMillimeterGrid',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexGLSL: gridVertexGLSL,
            fragmentGLSL: gridFragmentGLSL,
            vertexWGSL: gridVertexWGSL,
            fragmentWGSL: gridFragmentWGSL
        });
        mat.blendType = BLEND_NORMAL;
        mat.depthWrite = false;
        mat.depthTest = true;
        mat.cull = CULLFACE_NONE;
        mat.setParameter('uGridSizeM', GRID_FLOOR_SIZE_M);
        mat.setParameter('uGridOffsetZ', GRID_FLOOR_OFFSET_Z_M);
        mat.update();
        this.gridFloorMaterial = mat;

        const floor = new Entity('XrGalleryGridFloor');
        floor.addComponent('render', {
            type: 'plane',
            material: mat,
            layers: [LAYERID_WORLD],
            castShadows: false,
            receiveShadows: false
        });
        const centerWorld = tmpWorld.copy(this.wallFloorCenter).addScaled(
            this.info.normal,
            GRID_FLOOR_OFFSET_Z_M * this.rigScale
        );
        floor.setPosition(centerWorld);
        floor.setRotation(this.galleryRot);
        const span = GRID_FLOOR_SIZE_M * this.rigScale;
        floor.setLocalScale(span, 1, span);
        for (const mi of floor.render?.meshInstances ?? []) {
            mi.cull = false;
        }
        this.app.root.addChild(floor);
        this.gridFloorEntity = floor;
    }

    private destroyGridFloor() {
        if (this.gridFloorEntity) {
            this.gridFloorEntity.destroy();
            this.gridFloorEntity = null;
        }
        if (this.gridFloorMaterial) {
            this.gridFloorMaterial.destroy();
            this.gridFloorMaterial = null;
        }
    }
}
