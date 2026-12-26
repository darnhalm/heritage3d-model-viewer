import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    Color,
    Entity,
    FILTER_LINEAR,
    FUNC_LESSEQUAL,
    Layer,
    Mat4,
    PIXELFORMAT_RGBA8,
    Quat,
    SORTMODE_NONE,
    StandardMaterial,
    Texture,
    Vec3,
    type AppBase
} from 'playcanvas';

import type { EnclosureRaySample } from '../tiles/interior-enclosure-probe';

const LABEL_W = 144;
const LABEL_H = 48;
const FOCUS_TEX_SIZE = 512;
const FOCUS_QUAD_DEPTH = 0.85;
const CENTRAL_CONE_FRACTION = 0.5;
const RING_SEGMENTS = 48;

const COLOR_HIT = new Color(0.18, 0.92, 0.48, 0.95);
const COLOR_MISS = new Color(0.95, 0.32, 0.26, 0.72);
const COLOR_SPHERE = new Color(0.22, 0.76, 0.98, 0.85);
const COLOR_ZONE_RAM = new Color(0.22, 0.74, 0.97, 0.92);
const COLOR_ZONE_DISK = new Color(0.66, 0.33, 0.97, 0.92);
const COLOR_ZONE_DONE = new Color(0.20, 0.83, 0.60, 0.82);

const tmpStart = new Vec3();
const tmpEnd = new Vec3();
const tmpLabelPos = new Vec3();
const tmpToCam = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpMat = new Mat4();
const tmpRot = new Quat();
const tmpRingA = new Vec3();
const tmpRingB = new Vec3();
const tmpZoneP0 = new Vec3();
const tmpZoneP1 = new Vec3();
const tmpZoneP2 = new Vec3();
const tmpZoneP3 = new Vec3();
const tmpZoneT0 = new Vec3();
const tmpZoneT1 = new Vec3();
const tmpZoneT2 = new Vec3();
const tmpZoneT3 = new Vec3();

type RayLabelSlot = {
    entity: Entity;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    texture: Texture;
    material: StandardMaterial;
    lastText: string;
    lastHit: boolean | null;
};

export type XrTileDebugOverlayUpdate = {
    showRays: boolean;
    showFocusCone: boolean;
    foveatedActive: boolean;
    rays: readonly EnclosureRaySample[];
    sweepVersion: number;
    metersPerSceneUnit: number;
    interiorActive: boolean;
    interiorRadiusMeters: number;
    interiorCenter?: Vec3 | null;
    sseDenominator: number;
    lang: string;
    preloadZone?: {
        minX: number;
        maxX: number;
        minZ: number;
        maxZ: number;
        minY: number;
        maxY: number;
        done: boolean;
        phase: 'ram' | 'disk' | 'done';
    } | null;
};

/**
 * Debug visualizer for 3D Tiles streaming in VR and desktop:
 * 1. `showRays` — renders the 17 enclosure-probe rays in 3D (green = hit wall/ceiling,
 *    red = open sky/miss), floating distance badges (`3.4м`, `∞`), and a cyan ring for
 *    the active interior sphere radius.
 * 2. `showFocusCone` — renders a subtle tinted circular overlay centered in the camera
 *    matching the exact `CENTRAL_CONE_FRACTION = 0.5` foveated priority cone.
 *
 * Allocates zero GPU resources until toggled on.
 */
export class XrTileDebugOverlay {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private disposed = false;

    private rayLayer: Layer | null = null;

    private focusLayer: Layer | null = null;

    private rayLabels: RayLabelSlot[] = [];

    private lastRenderedSweepVersion = -1;

    private focusQuad: Entity | null = null;

    private focusCanvas: HTMLCanvasElement | null = null;

    private focusTexture: Texture | null = null;

    private focusMaterial: StandardMaterial | null = null;

    private lastFocusVisualKey = '';

    constructor(app: AppBase, cameraEntity: Entity) {
        this.app = app;
        this.cameraEntity = cameraEntity;
    }

    private ensureRayResources(count: number) {
        if (this.disposed) return;
        if (!this.rayLayer) {
            this.rayLayer = new Layer({
                name: 'XrTileDebugRays',
                opaqueSortMode: SORTMODE_NONE,
                transparentSortMode: SORTMODE_NONE
            });
            const uiResetLayer = this.app.scene.layers.getLayerByName('XrUiDepthReset');
            const resetIdx = uiResetLayer ? this.app.scene.layers.getTransparentIndex(uiResetLayer) : -1;
            if (resetIdx >= 0) {
                this.app.scene.layers.insertTransparent(this.rayLayer, resetIdx);
            } else {
                this.app.scene.layers.pushTransparent(this.rayLayer);
            }
            const cam = this.cameraEntity.camera;
            if (cam && !cam.layers.includes(this.rayLayer.id)) {
                cam.layers = [...cam.layers, this.rayLayer.id];
            }
        }

        const device = this.app.graphicsDevice;
        while (this.rayLabels.length < count) {
            const idx = this.rayLabels.length;
            const canvas = document.createElement('canvas');
            canvas.width = LABEL_W;
            canvas.height = LABEL_H;
            const ctx = canvas.getContext('2d')!;

            const texture = new Texture(device, {
                name: `XrDebugRayLabel_${idx}`,
                width: LABEL_W,
                height: LABEL_H,
                format: PIXELFORMAT_RGBA8,
                mipmaps: false,
                minFilter: FILTER_LINEAR,
                magFilter: FILTER_LINEAR,
                addressU: ADDRESS_CLAMP_TO_EDGE,
                addressV: ADDRESS_CLAMP_TO_EDGE
            });

            const material = new StandardMaterial();
            material.name = `XrDebugRayLabelMat_${idx}`;
            material.useLighting = false;
            material.useSkybox = false;
            material.useFog = false;
            material.useTonemap = false;
            material.diffuse = new Color(0, 0, 0);
            material.emissive = new Color(1, 1, 1);
            material.emissiveMap = texture;
            material.opacityMap = texture;
            material.opacityMapChannel = 'a';
            material.blendType = BLEND_NORMAL;
            material.depthTest = true;
            material.depthFunc = FUNC_LESSEQUAL;
            material.depthWrite = false;
            material.cull = CULLFACE_NONE;
            material.update();

            const entity = new Entity(`XrDebugRayBadge_${idx}`);
            entity.addComponent('render', {
                type: 'plane',
                material,
                layers: [this.rayLayer.id],
                castShadows: false,
                receiveShadows: false
            });
            entity.enabled = false;
            this.app.root.addChild(entity);

            this.rayLabels.push({
                entity,
                canvas,
                ctx,
                texture,
                material,
                lastText: '',
                lastHit: null
            });
        }
    }

    private drawRayBadge(slot: RayLabelSlot, text: string, isHit: boolean) {
        if (slot.lastText === text && slot.lastHit === isHit) return;
        slot.lastText = text;
        slot.lastHit = isHit;

        const { ctx, canvas, texture } = slot;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        const r = 12;
        const pad = 3;
        const w = canvas.width - pad * 2;
        const h = canvas.height - pad * 2;
        ctx.beginPath();
        ctx.moveTo(pad + r, pad);
        ctx.lineTo(pad + w - r, pad);
        ctx.quadraticCurveTo(pad + w, pad, pad + w, pad + r);
        ctx.lineTo(pad + w, pad + h - r);
        ctx.quadraticCurveTo(pad + w, pad + h, pad + w - r, pad + h);
        ctx.lineTo(pad + r, pad + h);
        ctx.quadraticCurveTo(pad, pad + h, pad, pad + h - r);
        ctx.lineTo(pad, pad + r);
        ctx.quadraticCurveTo(pad, pad, pad + r, pad);
        ctx.closePath();

        ctx.fillStyle = isHit ? 'rgba(12, 30, 22, 0.86)' : 'rgba(40, 14, 14, 0.80)';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = isHit ? 'rgba(52, 211, 153, 0.95)' : 'rgba(248, 113, 113, 0.88)';
        ctx.stroke();

        ctx.font = '700 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isHit ? '#d1fae5' : '#fecaca';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, canvas.width * 0.5, canvas.height * 0.5 + 1);

        texture.setSource(canvas);
        texture.upload();
    }

    private ensureFocusResources() {
        if (this.disposed || this.focusQuad) return;

        this.focusLayer = new Layer({
            name: 'XrTileDebugFocusCone',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        const uiResetLayer = this.app.scene.layers.getLayerByName('XrUiDepthReset');
        const resetIdx = uiResetLayer ? this.app.scene.layers.getTransparentIndex(uiResetLayer) : -1;
        if (resetIdx >= 0) {
            this.app.scene.layers.insertTransparent(this.focusLayer, resetIdx);
        } else {
            this.app.scene.layers.pushTransparent(this.focusLayer);
        }
        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.focusLayer.id)) {
            cam.layers = [...cam.layers, this.focusLayer.id];
        }

        const canvas = document.createElement('canvas');
        canvas.width = FOCUS_TEX_SIZE;
        canvas.height = FOCUS_TEX_SIZE;
        this.focusCanvas = canvas;

        this.focusTexture = new Texture(this.app.graphicsDevice, {
            name: 'XrTileFocusConeTex',
            width: FOCUS_TEX_SIZE,
            height: FOCUS_TEX_SIZE,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });

        this.focusMaterial = new StandardMaterial();
        this.focusMaterial.name = 'XrTileFocusConeMat';
        this.focusMaterial.useLighting = false;
        this.focusMaterial.useSkybox = false;
        this.focusMaterial.useFog = false;
        this.focusMaterial.useTonemap = false;
        this.focusMaterial.diffuse = new Color(0, 0, 0);
        this.focusMaterial.emissive = new Color(1, 1, 1);
        this.focusMaterial.emissiveMap = this.focusTexture;
        this.focusMaterial.opacityMap = this.focusTexture;
        this.focusMaterial.opacityMapChannel = 'a';
        this.focusMaterial.blendType = BLEND_NORMAL;
        this.focusMaterial.depthTest = false;
        this.focusMaterial.depthWrite = false;
        this.focusMaterial.cull = CULLFACE_NONE;
        this.focusMaterial.update();

        this.focusQuad = new Entity('XrTileFocusConeQuad');
        this.focusQuad.addComponent('render', {
            type: 'plane',
            material: this.focusMaterial,
            layers: [this.focusLayer.id],
            castShadows: false,
            receiveShadows: false
        });
        this.focusQuad.setLocalEulerAngles(90, 0, 0);
        this.focusQuad.enabled = false;
        this.cameraEntity.addChild(this.focusQuad);
    }

    private drawFocusConeTexture(activeFoveated: boolean, lang: string) {
        const key = `${activeFoveated ? '1' : '0'}|${lang}`;
        if (this.lastFocusVisualKey === key || !this.focusCanvas || !this.focusTexture) return;
        this.lastFocusVisualKey = key;

        const ctx = this.focusCanvas.getContext('2d')!;
        const s = FOCUS_TEX_SIZE;
        const cx = s * 0.5;
        const cy = s * 0.5;
        const radius = s * 0.46;

        ctx.clearRect(0, 0, s, s);

        if (activeFoveated) {
            const grad = ctx.createRadialGradient(cx, cy, radius * 0.08, cx, cy, radius);
            grad.addColorStop(0, 'rgba(56, 189, 248, 0.06)');
            grad.addColorStop(0.78, 'rgba(56, 189, 248, 0.13)');
            grad.addColorStop(1, 'rgba(56, 189, 248, 0.22)');
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.fillStyle = grad;
            ctx.fill();

            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.lineWidth = 3;
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.62)';
            ctx.stroke();

            // Small subtle caption at the bottom inside the ring.
            const label = lang === 'ru' ? 'Приоритет взгляда' : (lang === 'zh' ? '注视优先区' : 'Foveated priority');
            ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = 'rgba(186, 230, 253, 0.85)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(label, cx, cy + radius - 22);
        } else {
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.setLineDash([12, 10]);
            ctx.lineWidth = 2;
            ctx.strokeStyle = 'rgba(180, 190, 205, 0.35)';
            ctx.stroke();
            ctx.setLineDash([]);
        }

        this.focusTexture.setSource(this.focusCanvas);
        this.focusTexture.upload();
    }

    /**
     * Render debug rays / badges and foveated priority cone overlay.
     *
     * @param opts - Current frame debug visualization state.
     */
    update(opts: XrTileDebugOverlayUpdate) {
        if (this.disposed) return;

        // 1) Enclosure probe rays + distance badges + interior sphere ring.
        if (opts.showRays && opts.rays.length > 0) {
            this.ensureRayResources(opts.rays.length);
            const scale = Math.max(1e-6, opts.metersPerSceneUnit);
            const unitsPerMeter = 1 / scale;
            const camPos = this.cameraEntity.getPosition();
            const eyeDrop = 0.14 * unitsPerMeter;
            const missStub = 3.5 * unitsPerMeter;
            const maxBadgeDist = 3.8 * unitsPerMeter;
            const unitSuffix = opts.lang === 'ru' ? 'м' : 'm';
            const shouldRefreshBadges = opts.sweepVersion !== this.lastRenderedSweepVersion;
            this.lastRenderedSweepVersion = opts.sweepVersion;

            for (let i = 0; i < opts.rays.length; i++) {
                const ray = opts.rays[i];
                const isHit = ray.hitDistScene !== null && ray.hitDistMeters !== null;
                const drawLen = isHit ? ray.hitDistScene! : Math.min(ray.maxDistScene, missStub);

                tmpStart.set(ray.origin.x, ray.origin.y - eyeDrop, ray.origin.z);
                tmpEnd.copy(ray.dir).mulScalar(drawLen).add(ray.origin);
                this.app.drawLine(tmpStart, tmpEnd, isHit ? COLOR_HIT : COLOR_MISS, true);

                const slot = this.rayLabels[i];
                if (!slot) continue;
                if (shouldRefreshBadges) {
                    const text = isHit ? `${ray.hitDistMeters!.toFixed(1)}${unitSuffix}` : '∞';
                    this.drawRayBadge(slot, text, isHit);
                }

                // Place label partway along the ray (capped at ~3.8 m so distant hits stay readable).
                const badgeDist = isHit ? Math.min(drawLen * 0.72, maxBadgeDist) : Math.min(drawLen * 0.9, maxBadgeDist);
                tmpLabelPos.copy(ray.dir).mulScalar(badgeDist).add(tmpStart);
                slot.entity.setPosition(tmpLabelPos);

                // Billboard toward the camera.
                tmpToCam.sub2(camPos, tmpLabelPos);
                const distToCam = tmpToCam.length();
                if (distToCam > 1e-4) {
                    tmpToCam.mulScalar(1 / distToCam);
                    tmpRight.cross(Vec3.UP, tmpToCam);
                    if (tmpRight.lengthSq() < 1e-5) tmpRight.set(1, 0, 0);
                    else tmpRight.normalize();
                    tmpUp.cross(tmpToCam, tmpRight).normalize();
                    tmpMat.set([
                        tmpRight.x, tmpRight.y, tmpRight.z, 0,
                        tmpToCam.x, tmpToCam.y, tmpToCam.z, 0,
                        -tmpUp.x, -tmpUp.y, -tmpUp.z, 0,
                        0, 0, 0, 1
                    ]);
                    tmpRot.setFromMat4(tmpMat);
                    slot.entity.setRotation(tmpRot);
                }

                const wScene = Math.max(0.14 * unitsPerMeter, Math.min(0.55 * unitsPerMeter, distToCam * 0.095));
                const hScene = wScene * (LABEL_H / LABEL_W);
                slot.entity.setLocalScale(wScene, 1, hScene);
                slot.entity.enabled = true;
            }

            for (let i = opts.rays.length; i < this.rayLabels.length; i++) {
                this.rayLabels[i].entity.enabled = false;
            }

            // Draw cyan horizontal circle showing the active interior sphere radius (anchored to room center).
            if (opts.interiorActive && opts.interiorRadiusMeters > 0) {
                const rScene = opts.interiorRadiusMeters * unitsPerMeter;
                const center = opts.interiorCenter ?? camPos;
                const ringY = camPos.y - 0.35 * unitsPerMeter;
                for (let s = 0; s < RING_SEGMENTS; s++) {
                    const a0 = (s / RING_SEGMENTS) * Math.PI * 2;
                    const a1 = ((s + 1) / RING_SEGMENTS) * Math.PI * 2;
                    tmpRingA.set(center.x + Math.cos(a0) * rScene, ringY, center.z + Math.sin(a0) * rScene);
                    tmpRingB.set(center.x + Math.cos(a1) * rScene, ringY, center.z + Math.sin(a1) * rScene);
                    this.app.drawLine(tmpRingA, tmpRingB, COLOR_SPHERE, true);
                }
            }
        } else {
            for (let i = 0; i < this.rayLabels.length; i++) {
                this.rayLabels[i].entity.enabled = false;
            }
        }

        // 2) Foveated center-of-view priority cone tint.
        if (opts.showFocusCone) {
            this.ensureFocusResources();
            if (this.focusQuad) {
                this.drawFocusConeTexture(opts.foveatedActive, opts.lang);
                const halfFov = Math.atan(0.5 * Math.max(0.1, opts.sseDenominator));
                const coneHalfAngle = halfFov * CENTRAL_CONE_FRACTION;
                // Circle radius on texture is 0.46 * FOCUS_TEX_SIZE, so scale quad slightly larger
                // so the drawn circle matches the exact mathematical priority cone boundary.
                const ringRadius = FOCUS_QUAD_DEPTH * Math.tan(coneHalfAngle);
                const quadSize = (ringRadius / 0.46) * 2;
                this.focusQuad.setLocalPosition(0, 0, -FOCUS_QUAD_DEPTH);
                this.focusQuad.setLocalScale(quadSize, 1, quadSize);
                this.focusQuad.enabled = true;
            }
        } else if (this.focusQuad) {
            this.focusQuad.enabled = false;
        }

        // 3) 3D perimeter frame of the active VR preload zone (stays visible as a clean ground +
        // corner boundary after caching finishes so the user can see the cached footprint from afar).
        const zone = opts.preloadZone;
        if (zone) {
            const unitsPerMeter = 1 / Math.max(1e-6, opts.metersPerSceneUnit);
            const camY = this.cameraEntity.getPosition().y;
            const groundY = Math.max(zone.minY, camY - 1.45 * unitsPerMeter);
            const col = zone.done ? COLOR_ZONE_DONE : (zone.phase === 'disk' ? COLOR_ZONE_DISK : COLOR_ZONE_RAM);

            // Ground-level perimeter rectangle (always drawn so the cached footprint is unmistakable).
            tmpZoneP0.set(zone.minX, groundY, zone.minZ);
            tmpZoneP1.set(zone.maxX, groundY, zone.minZ);
            tmpZoneP2.set(zone.maxX, groundY, zone.maxZ);
            tmpZoneP3.set(zone.minX, groundY, zone.maxZ);
            this.app.drawLine(tmpZoneP0, tmpZoneP1, col, true);
            this.app.drawLine(tmpZoneP1, tmpZoneP2, col, true);
            this.app.drawLine(tmpZoneP2, tmpZoneP3, col, true);
            this.app.drawLine(tmpZoneP3, tmpZoneP0, col, true);

            // Second faint ring at exact tile base when groundY differs noticeably from zone.minY.
            if (Math.abs(groundY - zone.minY) > 1.2 * unitsPerMeter) {
                tmpZoneT0.set(zone.minX, zone.minY, zone.minZ);
                tmpZoneT1.set(zone.maxX, zone.minY, zone.minZ);
                tmpZoneT2.set(zone.maxX, zone.minY, zone.maxZ);
                tmpZoneT3.set(zone.minX, zone.minY, zone.maxZ);
                this.app.drawLine(tmpZoneT0, tmpZoneT1, col, true);
                this.app.drawLine(tmpZoneT1, tmpZoneT2, col, true);
                this.app.drawLine(tmpZoneT2, tmpZoneT3, col, true);
                this.app.drawLine(tmpZoneT3, tmpZoneT0, col, true);
            }

            // Vertical corner pillars: full building height while preloading, crisp 4 m architectural
            // corner posts after caching completes (so the sky and domes remain uncluttered).
            const topY = zone.done ?
                Math.min(zone.maxY, groundY + 4.0 * unitsPerMeter) :
                Math.max(zone.maxY, groundY + 4.0 * unitsPerMeter);
            const botY = Math.min(zone.minY, groundY);

            tmpZoneP0.set(zone.minX, botY, zone.minZ);
            tmpZoneP1.set(zone.maxX, botY, zone.minZ);
            tmpZoneP2.set(zone.maxX, botY, zone.maxZ);
            tmpZoneP3.set(zone.minX, botY, zone.maxZ);
            tmpZoneT0.set(zone.minX, topY, zone.minZ);
            tmpZoneT1.set(zone.maxX, topY, zone.minZ);
            tmpZoneT2.set(zone.maxX, topY, zone.maxZ);
            tmpZoneT3.set(zone.minX, topY, zone.maxZ);

            this.app.drawLine(tmpZoneP0, tmpZoneT0, col, true);
            this.app.drawLine(tmpZoneP1, tmpZoneT1, col, true);
            this.app.drawLine(tmpZoneP2, tmpZoneT2, col, true);
            this.app.drawLine(tmpZoneP3, tmpZoneT3, col, true);

            // Top cap rectangle while actively downloading so the full 3D column is clear from afar.
            if (!zone.done) {
                this.app.drawLine(tmpZoneT0, tmpZoneT1, col, true);
                this.app.drawLine(tmpZoneT1, tmpZoneT2, col, true);
                this.app.drawLine(tmpZoneT2, tmpZoneT3, col, true);
                this.app.drawLine(tmpZoneT3, tmpZoneT0, col, true);
            }
        }
    }

    hideAll() {
        for (let i = 0; i < this.rayLabels.length; i++) {
            this.rayLabels[i].entity.enabled = false;
        }
        if (this.focusQuad) {
            this.focusQuad.enabled = false;
        }
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        for (const slot of this.rayLabels) {
            slot.entity.destroy();
            slot.material.destroy();
            slot.texture.destroy();
        }
        this.rayLabels = [];
        this.focusQuad?.destroy();
        this.focusQuad = null;
        this.focusMaterial?.destroy();
        this.focusMaterial = null;
        this.focusTexture?.destroy();
        this.focusTexture = null;
        const cam = this.cameraEntity.camera;
        if (this.rayLayer) {
            if (cam) cam.layers = cam.layers.filter(id => id !== this.rayLayer!.id);
            this.app.scene.layers.remove(this.rayLayer);
            this.rayLayer = null;
        }
        if (this.focusLayer) {
            if (cam) cam.layers = cam.layers.filter(id => id !== this.focusLayer!.id);
            this.app.scene.layers.remove(this.focusLayer);
            this.focusLayer = null;
        }
    }
}
