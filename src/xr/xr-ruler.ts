import type { Observer } from '@playcanvas/observer';
import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    Mat4,
    Quat,
    StandardMaterial,
    Texture,
    Vec3,
    type AppBase,
    type XrInputSource
} from 'playcanvas';

import { normalizeXrLang, xrText, type XrLang } from './xr-prefs-cookie';
import { getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';

const LABEL_W = 320;
const LABEL_H = 96;
const PCUI_BG = '#202020';
const PCUI_DEFAULT_ACCENT = '#ff3300';

const tmpRayOrigin = new Vec3();
const tmpRayDir = new Vec3();
const tmpMid = new Vec3();
const tmpToCam = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpMat = new Mat4();
const tmpRot = new Quat();
const tmpLineColor = new Color(1, 0.35, 0.15, 1);
const tmpAimColor = new Color(0.9, 0.95, 1, 0.7);

const parseAccent = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw.trim()) return PCUI_DEFAULT_ACCENT;
    const t = raw.trim();
    return (/^#[0-9a-f]{3,8}$/i.test(t) || /^rgba?\(/i.test(t)) ? t : PCUI_DEFAULT_ACCENT;
};

const parseCssToColor = (css: string, out: Color) => {
    const rgbMatch = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        out.set(Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255, 1);
        return;
    }
    const hex = css.replace('#', '');
    if (hex.length === 6) {
        const n = parseInt(hex, 16);
        if (Number.isFinite(n)) {
            out.set(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1);
            return;
        }
    }
    out.set(1, 0.2, 0, 1);
};

const formatDistance = (meters: number, lang: XrLang): string => {
    if (meters < 1) {
        return `${(meters * 100).toFixed(1)} ${xrText(lang, 'см', 'cm', '厘米')}`;
    }
    if (meters < 100) {
        return `${meters.toFixed(2)} ${xrText(lang, 'м', 'm', '米')}`;
    }
    return `${meters.toFixed(1)} ${xrText(lang, 'м', 'm', '米')}`;
};

/**
 * Interactive 3D point-to-point ruler for VR/MR.
 * Casts from the right controller onto the model/tileset surface and renders
 * start/end markers, a 3D line, and a billboarded PCUI-styled distance label.
 */
export class XrRulerTool {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly layer: Layer;

    private readonly markerMat: StandardMaterial;

    private readonly previewMat: StandardMaterial;

    private readonly markerA: Entity;

    private readonly markerB: Entity;

    private readonly previewMarker: Entity;

    private readonly labelRoot: Entity;

    private readonly labelQuad: Entity;

    private readonly labelCanvas: HTMLCanvasElement;

    private readonly labelCtx: CanvasRenderingContext2D;

    private readonly labelTexture: Texture;

    private readonly labelMat: StandardMaterial;

    private enabled = false;

    private pointA: Vec3 | null = null;

    private pointB: Vec3 | null = null;

    private wasTriggerHeld = false;

    private lastLabelKey = '';

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;

        this.layer = new Layer({
            name: 'XrRulerOverlay',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.layer);

        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        this.markerMat = new StandardMaterial();
        this.markerMat.useLighting = false;
        this.markerMat.useTonemap = false;
        this.markerMat.diffuse = new Color(0, 0, 0);
        this.markerMat.emissive = new Color(1, 0.28, 0.08);
        this.markerMat.depthTest = false;
        this.markerMat.depthWrite = false;
        this.markerMat.update();

        this.previewMat = new StandardMaterial();
        this.previewMat.useLighting = false;
        this.previewMat.useTonemap = false;
        this.previewMat.diffuse = new Color(0, 0, 0);
        this.previewMat.emissive = new Color(1, 1, 1);
        this.previewMat.opacity = 0.85;
        this.previewMat.blendType = BLEND_NORMAL;
        this.previewMat.depthTest = false;
        this.previewMat.depthWrite = false;
        this.previewMat.update();

        this.markerA = this.createSphere('XrRulerA', this.markerMat);
        this.markerB = this.createSphere('XrRulerB', this.markerMat);
        this.previewMarker = this.createSphere('XrRulerPreview', this.previewMat);

        this.labelCanvas = document.createElement('canvas');
        this.labelCanvas.width = LABEL_W;
        this.labelCanvas.height = LABEL_H;
        const ctx = this.labelCanvas.getContext('2d');
        if (!ctx) throw new Error('Failed to create 2D context for XR ruler label.');
        this.labelCtx = ctx;

        this.labelTexture = new Texture(app.graphicsDevice, {
            name: 'XrRulerLabelTexture',
            width: LABEL_W,
            height: LABEL_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.labelTexture.setSource(this.labelCanvas);

        this.labelMat = new StandardMaterial();
        this.labelMat.useLighting = false;
        this.labelMat.useSkybox = false;
        this.labelMat.useFog = false;
        this.labelMat.useTonemap = false;
        this.labelMat.diffuse = new Color(0, 0, 0);
        this.labelMat.emissive = new Color(1, 1, 1);
        this.labelMat.emissiveMap = this.labelTexture;
        this.labelMat.opacityMap = this.labelTexture;
        this.labelMat.opacityMapChannel = 'a';
        this.labelMat.opacity = 1;
        this.labelMat.blendType = BLEND_NORMAL;
        this.labelMat.depthTest = false;
        this.labelMat.depthWrite = false;
        this.labelMat.cull = CULLFACE_NONE;
        this.labelMat.update();

        this.labelRoot = new Entity('XrRulerLabelRoot');
        this.labelQuad = new Entity('XrRulerLabelQuad');
        this.labelQuad.addComponent('render', {
            type: 'plane',
            material: this.labelMat,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.labelQuad.setLocalEulerAngles(90, 0, 0);
        this.labelRoot.addChild(this.labelQuad);
        this.labelRoot.enabled = false;
        this.app.root.addChild(this.labelRoot);

        for (const mi of this.labelQuad.render?.meshInstances ?? []) {
            mi.cull = false;
        }
    }

    private createSphere(name: string, material: StandardMaterial): Entity {
        const e = new Entity(name);
        e.addComponent('render', {
            type: 'sphere',
            material,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        e.enabled = false;
        this.app.root.addChild(e);
        return e;
    }

    get active(): boolean {
        return this.enabled;
    }

    get hasMeasurement(): boolean {
        return this.pointA !== null;
    }

    setActive(value: boolean) {
        this.enabled = value;
        if (!value) {
            this.previewMarker.enabled = false;
            this.wasTriggerHeld = false;
        }
    }

    clearMeasurement() {
        this.pointA = null;
        this.pointB = null;
        this.markerA.enabled = false;
        this.markerB.enabled = false;
        this.labelRoot.enabled = false;
        this.lastLabelKey = '';
    }

    reset() {
        this.enabled = false;
        this.wasTriggerHeld = false;
        this.previewMarker.enabled = false;
        this.clearMeasurement();
    }

    /**
     * Update ruler aiming, trigger placement, 3D line, and floating distance label.
     *
     * @param rightSource - Right controller input source.
     * @param pointingAtMenu - True if right controller is aimed at the 2D menu.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @param maxDistance - Maximum raycast distance in scene units.
     * @param probeSurface - Walkable/model surface ray probe.
     * @returns True when the ruler owns the right trigger this frame (suppresses teleport).
     */
    update(
        rightSource: XrInputSource | null,
        pointingAtMenu: boolean,
        metersPerSceneUnit: number,
        rigScale: number,
        maxDistance: number,
        probeSurface: WalkSurfaceProbeFn
    ): boolean {
        if (this.disposed) return false;

        let liveHit: Vec3 | null = null;

        if (this.enabled && !pointingAtMenu && rightSource) {
            getScaledRayOrigin(rightSource, this.cameraEntity, tmpRayOrigin);
            tmpRayDir.copy(rightSource.getDirection()).normalize();
            const hit = probeSurface(tmpRayOrigin, tmpRayDir, maxDistance);
            if (hit) {
                liveHit = hit.point;
                this.app.drawLine(tmpRayOrigin, liveHit, tmpAimColor);
                this.previewMarker.enabled = true;
                this.previewMarker.setPosition(liveHit);
                const s = 0.018 * rigScale;
                this.previewMarker.setLocalScale(s, s, s);
            } else {
                this.previewMarker.enabled = false;
                const end = tmpRayOrigin.clone().add(tmpRayDir.clone().mulScalar(3 * rigScale));
                this.app.drawLine(tmpRayOrigin, end, tmpAimColor);
            }

            const btn = rightSource.gamepad?.buttons?.[0];
            const triggerHeld = !!rightSource.selecting || (!!btn && (btn.pressed || btn.value > 0.5));
            if (triggerHeld && !this.wasTriggerHeld && liveHit) {
                if (!this.pointA || this.pointB) {
                    this.pointA = liveHit.clone();
                    this.pointB = null;
                } else {
                    this.pointB = liveHit.clone();
                }
            }
            this.wasTriggerHeld = triggerHeld;
        } else {
            this.previewMarker.enabled = false;
            this.wasTriggerHeld = false;
        }

        // Render active or locked measurement even if ruler mode was toggled off so user can inspect it.
        const markerScale = 0.022 * rigScale;
        if (this.pointA) {
            this.markerA.enabled = true;
            this.markerA.setPosition(this.pointA);
            this.markerA.setLocalScale(markerScale, markerScale, markerScale);
        } else {
            this.markerA.enabled = false;
        }

        const endPoint = this.pointB ?? (this.enabled ? liveHit : null);
        if (this.pointB) {
            this.markerB.enabled = true;
            this.markerB.setPosition(this.pointB);
            this.markerB.setLocalScale(markerScale, markerScale, markerScale);
        } else {
            this.markerB.enabled = false;
        }

        if (this.pointA && endPoint) {
            const accent = parseAccent(this.observer.get('theme.primaryColor'));
            parseCssToColor(accent, tmpLineColor);
            this.markerMat.setParameter('material_emissive', [tmpLineColor.r, tmpLineColor.g, tmpLineColor.b]);
            this.app.drawLine(this.pointA, endPoint, tmpLineColor);
            const distMeters = this.pointA.distance(endPoint) * metersPerSceneUnit;
            this.updateLabel(this.pointA, endPoint, distMeters, rigScale);
        } else {
            this.labelRoot.enabled = false;
        }

        return this.enabled;
    }

    private updateLabel(a: Vec3, b: Vec3, distMeters: number, rigScale: number) {
        const lang = normalizeXrLang(this.observer.get('ui.language'));
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const text = formatDistance(distMeters, lang);
        const key = `${text}|${accent}`;
        if (key !== this.lastLabelKey) {
            this.lastLabelKey = key;
            this.renderLabel(text, accent);
            this.labelTexture.upload();
        }

        tmpMid.add2(a, b).mulScalar(0.5);
        tmpMid.y += 0.08 * rigScale;
        this.labelRoot.setPosition(tmpMid);

        const camPos = this.cameraEntity.getPosition();
        const distToCam = Math.max(0.4 * rigScale, camPos.distance(tmpMid));
        // Scale gently with distance so the label stays readable both up close and across a room.
        const width = Math.max(0.22 * rigScale, Math.min(0.65 * rigScale, distToCam * 0.18));
        const height = width * (LABEL_H / LABEL_W);
        this.labelQuad.setLocalScale(width, 1, height);

        tmpToCam.sub2(camPos, tmpMid).normalize();
        tmpRight.cross(Vec3.UP, tmpToCam);
        if (tmpRight.lengthSq() < 1e-6) tmpRight.set(1, 0, 0);
        else tmpRight.normalize();
        tmpUp.cross(tmpToCam, tmpRight).normalize();

        tmpMat.set([
            tmpRight.x, tmpRight.y, tmpRight.z, 0,
            tmpUp.x, tmpUp.y, tmpUp.z, 0,
            tmpToCam.x, tmpToCam.y, tmpToCam.z, 0,
            0, 0, 0, 1
        ]);
        tmpRot.setFromMat4(tmpMat);
        this.labelRoot.setRotation(tmpRot);
        this.labelRoot.enabled = true;
    }

    private renderLabel(text: string, accent: string) {
        const ctx = this.labelCtx;
        ctx.clearRect(0, 0, LABEL_W, LABEL_H);

        const r = 20;
        const x = 4;
        const y = 4;
        const w = LABEL_W - 8;
        const h = LABEL_H - 8;
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();

        ctx.fillStyle = PCUI_BG;
        ctx.fill();
        ctx.lineWidth = 4;
        ctx.strokeStyle = accent;
        ctx.stroke();

        ctx.font = '700 40px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, LABEL_W * 0.5, LABEL_H * 0.5 + 2);
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.markerA.destroy();
        this.markerB.destroy();
        this.previewMarker.destroy();
        this.labelRoot.destroy();
        this.markerMat.destroy();
        this.previewMat.destroy();
        this.labelMat.destroy();
        this.labelTexture.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.app.scene.layers.remove(this.layer);
    }
}
