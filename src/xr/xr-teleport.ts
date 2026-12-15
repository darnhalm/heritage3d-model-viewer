import { Color, Entity, StandardMaterial, Vec3, type AppBase } from 'playcanvas';

import type { WalkSurfaceHit } from '../camera-controls';

const ARC_STEPS = 22;
const TELEPORT_GRAVITY = 9.81;
const TELEPORT_SPEED_METERS = 9.5;
const MIN_WALKABLE_NORMAL_Y = 0.35;

const DEFAULT_VALID_COLOR = new Color(1, 0.2, 0, 1);
const INVALID_COLOR = new Color(0.58, 0.58, 0.62, 1);

const segStart = new Vec3();
const segEnd = new Vec3();
const segDir = new Vec3();
const vel = new Vec3();

export type WalkSurfaceProbeFn = (origin: Vec3, direction: Vec3, maxDistance: number) => WalkSurfaceHit | null;

/**
 * Parabolic controller-ray teleport preview for Quest 3 Touch Plus controllers.
 * Samples walkable surfaces via the existing `probeWalkSurface` callback so
 * off-screen support tiles and calibrated scene scale behave identically to walking.
 */
export class XrTeleportHelper {
    private readonly app: AppBase;

    private readonly ringEntity: Entity;

    private readonly ringMaterial: StandardMaterial;

    private readonly linePoints: Vec3[] = [];

    private readonly lineColors: Color[] = [];

    private readonly validColor = DEFAULT_VALID_COLOR.clone();

    private lastValidPoint: Vec3 | null = null;

    constructor(app: AppBase) {
        this.app = app;

        this.ringMaterial = new StandardMaterial();
        this.ringMaterial.name = 'XrTeleportRingMaterial';
        this.ringMaterial.useLighting = false;
        this.ringMaterial.useSkybox = false;
        this.ringMaterial.useFog = false;
        this.ringMaterial.diffuse = new Color(0, 0, 0);
        this.ringMaterial.emissive = this.validColor.clone();
        this.ringMaterial.update();

        this.ringEntity = new Entity('XrTeleportRing');
        this.ringEntity.addComponent('render', {
            type: 'cylinder',
            material: this.ringMaterial,
            castShadows: false,
            receiveShadows: false
        });
        this.ringEntity.enabled = false;
        this.app.root.addChild(this.ringEntity);
    }

    /**
     * Cast and draw a parabolic arc from the controller, returning the valid landing point if any.
     *
     * @param origin - World-space controller ray origin.
     * @param direction - Normalized world-space controller ray direction.
     * @param metersPerSceneUnit - Scene calibration scale (`measure.unitScale`).
     * @param probeWalkSurface - Surface raycast probe from Viewer.
     * @param accentColor - Optional live theme accent color for valid arc and landing ring.
     * @returns Cloned landing point if walkable, otherwise `null`.
     */
    aim(
        origin: Vec3,
        direction: Vec3,
        metersPerSceneUnit: number,
        probeWalkSurface: WalkSurfaceProbeFn,
        accentColor?: Color
    ): Vec3 | null {
        if (accentColor) {
            const changed = Math.abs(this.validColor.r - accentColor.r) > 1e-3 ||
                Math.abs(this.validColor.g - accentColor.g) > 1e-3 ||
                Math.abs(this.validColor.b - accentColor.b) > 1e-3;
            if (changed) {
                this.validColor.copy(accentColor);
                this.ringMaterial.emissive.copy(accentColor);
                this.ringMaterial.setParameter('material_emissive', [accentColor.r, accentColor.g, accentColor.b]);
            }
        }
        const units = 1 / Math.max(1e-6, metersPerSceneUnit);
        const speed = TELEPORT_SPEED_METERS * units;
        const gravity = TELEPORT_GRAVITY * units;
        const stepDt = 0.065;

        vel.copy(direction).normalize().mulScalar(speed);
        segStart.copy(origin);

        this.linePoints.length = 0;
        this.lineColors.length = 0;
        this.lastValidPoint = null;

        let hitPoint: Vec3 | null = null;

        for (let i = 0; i < ARC_STEPS; i++) {
            const t = stepDt;
            segEnd.set(
                segStart.x + vel.x * t,
                segStart.y + vel.y * t - 0.5 * gravity * t * t,
                segStart.z + vel.z * t
            );
            vel.y -= gravity * t;

            segDir.sub2(segEnd, segStart);
            const segLen = segDir.length();
            if (segLen > 1e-6) {
                segDir.mulScalar(1 / segLen);
                const hit = probeWalkSurface(segStart, segDir, segLen);
                if (hit) {
                    const walkable = Math.abs(hit.normal.y) >= MIN_WALKABLE_NORMAL_Y;
                    this.linePoints.push(segStart.clone(), hit.point.clone());
                    const col = walkable ? this.validColor : INVALID_COLOR;
                    this.lineColors.push(col, col);
                    if (walkable) {
                        hitPoint = hit.point.clone();
                    }
                    break;
                }
            }

            this.linePoints.push(segStart.clone(), segEnd.clone());
            this.lineColors.push(INVALID_COLOR, INVALID_COLOR);
            segStart.copy(segEnd);
        }

        if (hitPoint) {
            for (let i = 0; i < this.lineColors.length; i++) {
                this.lineColors[i] = this.validColor;
            }
            const radius = 0.28 * units;
            this.ringEntity.setLocalPosition(hitPoint.x, hitPoint.y + 0.015 * units, hitPoint.z);
            this.ringEntity.setLocalScale(radius * 2, 0.012 * units, radius * 2);
            this.ringEntity.enabled = true;
            this.lastValidPoint = hitPoint;
        } else {
            this.ringEntity.enabled = false;
        }

        if (this.linePoints.length >= 2) {
            this.app.drawLines(this.linePoints, this.lineColors, true);
        }

        return this.lastValidPoint;
    }

    clear() {
        this.lastValidPoint = null;
        this.ringEntity.enabled = false;
    }

    destroy() {
        this.clear();
        this.ringEntity.destroy();
        this.ringMaterial.destroy();
    }
}
