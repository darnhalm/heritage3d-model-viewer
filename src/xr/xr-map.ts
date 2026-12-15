import type { Observer } from '@playcanvas/observer';
import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    LAYERID_WORLD,
    PIXELFORMAT_DEPTH,
    PIXELFORMAT_RGBA8,
    PROJECTION_ORTHOGRAPHIC,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    Mat4,
    Quat,
    RenderTarget,
    StandardMaterial,
    Texture,
    Vec2,
    Vec3,
    type AppBase,
    type BoundingBox
} from 'playcanvas';

import type { WalkSurfaceProbeFn } from './xr-teleport';

const MAP_CANVAS_SIZE = 640;
const PHOTO_RES = 512;
const MAP_WORLD_WIDTH_M = 0.46;
const MAP_PLOT_INNER = 540;
const MAP_PLOT_LEFT = (MAP_CANVAS_SIZE - MAP_PLOT_INNER) * 0.5;
const MAP_PLOT_TOP = 68;

// Head pitch thresholds (camera.forward.y): ~-0.75 ≈ looking down ~50°+.
const LOOK_DOWN_SHOW_Y = -0.75;
const LOOK_DOWN_HIDE_Y = -0.58;
const MAX_TRAIL_POINTS = 180;

const PCUI_BG_DARKEST = '#202020';
const PCUI_BG_DARK = '#282828';
const PCUI_BORDER = '#3c3c3c';
const PCUI_TEXT_PRIMARY = '#ffffff';
const PCUI_TEXT_SECONDARY = '#aaaaaa';
const PCUI_DEFAULT_ACCENT = '#ff3300';

const tmpHeadPos = new Vec3();
const tmpForward = new Vec3();
const tmpFlatFwd = new Vec3();
const tmpMapPos = new Vec3();
const tmpToHead = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpMat = new Mat4();
const tmpRot = new Quat();

const parseAccent = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw.trim()) return PCUI_DEFAULT_ACCENT;
    const t = raw.trim();
    return (/^#[0-9a-f]{3,8}$/i.test(t) || /^rgba?\(/i.test(t)) ? t : PCUI_DEFAULT_ACCENT;
};

const parsePoiColor = (raw: unknown, fallback: string): string => {
    if (typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw.trim())) {
        return raw.trim();
    }
    return fallback;
};

const parseWorldXZ = (raw: unknown): { x: number; z: number } | null => {
    if (Array.isArray(raw) && raw.length >= 3) {
        const x = Number(raw[0]);
        const z = Number(raw[2]);
        if (Number.isFinite(x) && Number.isFinite(z)) return { x, z };
    } else if (raw && typeof raw === 'object') {
        const obj = raw as { x?: unknown; z?: unknown };
        const x = Number(obj.x);
        const z = Number(obj.z);
        if (Number.isFinite(x) && Number.isFinite(z)) return { x, z };
    }
    return null;
};

const drawRoundedRect = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
};

/**
 * Indiana Jones-style look-down field map for VR.
 * Captures a single-frame orthographic top-down photo of the scene (using already-loaded
 * coarsest 3D Tiles / model meshes) via a dedicated offscreen camera, then overlays a
 * crisp PCUI HUD with compass, walked trail, Geoscan Cloud POIs, and live player heading.
 */
export class XrLookDownMap {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly photoLayer: Layer;

    private readonly layer: Layer;

    private readonly rootEntity: Entity;

    private readonly photoQuad: Entity;

    private readonly hudQuad: Entity;

    private readonly orthoCamEntity: Entity;

    private readonly photoColorTexture: Texture;

    private readonly photoDepthTexture: Texture;

    private readonly photoRenderTarget: RenderTarget;

    private readonly photoMaterial: StandardMaterial;

    private readonly canvas: HTMLCanvasElement;

    private readonly ctx: CanvasRenderingContext2D;

    private readonly hudTexture: Texture;

    private readonly hudMaterial: StandardMaterial;

    private enabled = true;

    private shown = false;

    private mapMinX = -10;

    private mapMaxX = 10;

    private mapMinZ = -10;

    private mapMaxZ = 10;

    private captureState: 'idle' | 'waiting' | 'capturing' | 'done' = 'idle';

    private captureWaitFrames = 0;

    private trail: Array<{ x: number; z: number }> = [];

    private lastDrawTime = 0;

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;

        this.photoLayer = new Layer({
            name: 'XrLookDownMapPhoto',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.photoLayer);

        this.layer = new Layer({
            name: 'XrLookDownMap',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.layer);

        const cam = this.cameraEntity.camera;
        if (cam) {
            const nextLayers = [...cam.layers];
            if (!nextLayers.includes(this.photoLayer.id)) nextLayers.push(this.photoLayer.id);
            if (!nextLayers.includes(this.layer.id)) nextLayers.push(this.layer.id);
            cam.layers = nextLayers;
        }

        // Dedicated 512x512 offscreen orthographic camera for a 1-frame top-down map snapshot.
        this.photoColorTexture = new Texture(app.graphicsDevice, {
            name: 'XrLookDownMapPhotoColor',
            width: PHOTO_RES,
            height: PHOTO_RES,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.photoDepthTexture = new Texture(app.graphicsDevice, {
            name: 'XrLookDownMapPhotoDepth',
            width: PHOTO_RES,
            height: PHOTO_RES,
            format: PIXELFORMAT_DEPTH,
            mipmaps: false
        });
        this.photoRenderTarget = new RenderTarget({
            name: 'XrLookDownMapPhotoRT',
            colorBuffer: this.photoColorTexture,
            depthBuffer: this.photoDepthTexture,
            flipY: false,
            samples: 1
        });

        this.orthoCamEntity = new Entity('XrLookDownMapOrthoCamera');
        this.orthoCamEntity.addComponent('camera', {
            projection: PROJECTION_ORTHOGRAPHIC,
            orthoHeight: 10,
            nearClip: 0.1,
            farClip: 2000,
            clearColor: new Color(0.1, 0.1, 0.11, 1),
            clearColorBuffer: true,
            clearDepthBuffer: true,
            layers: [LAYERID_WORLD],
            priority: -10,
            renderTarget: this.photoRenderTarget
        });
        this.orthoCamEntity.setEulerAngles(-90, 0, 0);
        this.orthoCamEntity.enabled = false;
        this.app.root.addChild(this.orthoCamEntity);

        this.photoMaterial = new StandardMaterial();
        this.photoMaterial.name = 'XrLookDownMapPhotoMat';
        this.photoMaterial.useLighting = false;
        this.photoMaterial.useSkybox = false;
        this.photoMaterial.useFog = false;
        this.photoMaterial.useTonemap = false;
        this.photoMaterial.diffuse = new Color(0, 0, 0);
        this.photoMaterial.emissive = new Color(1, 1, 1);
        this.photoMaterial.emissiveMap = this.photoColorTexture;
        this.photoMaterial.opacity = 1;
        this.photoMaterial.blendType = BLEND_NORMAL;
        if (!app.graphicsDevice.isWebGPU) {
            // In WebGL2, RenderTarget v=0 is bottom of frame; flip V so North (-Z) stays at top.
            this.photoMaterial.emissiveMapTiling = new Vec2(1, -1);
            this.photoMaterial.emissiveMapOffset = new Vec2(0, 1);
        }
        this.photoMaterial.depthTest = false;
        this.photoMaterial.depthWrite = false;
        this.photoMaterial.cull = CULLFACE_NONE;
        this.photoMaterial.update();

        this.canvas = document.createElement('canvas');
        this.canvas.width = MAP_CANVAS_SIZE;
        this.canvas.height = MAP_CANVAS_SIZE;
        const ctx = this.canvas.getContext('2d');
        if (!ctx) throw new Error('Failed to create 2D context for XR look-down map.');
        this.ctx = ctx;

        this.hudTexture = new Texture(app.graphicsDevice, {
            name: 'XrLookDownMapHudTexture',
            width: MAP_CANVAS_SIZE,
            height: MAP_CANVAS_SIZE,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.hudTexture.setSource(this.canvas);

        this.hudMaterial = new StandardMaterial();
        this.hudMaterial.name = 'XrLookDownMapHudMat';
        this.hudMaterial.useLighting = false;
        this.hudMaterial.useSkybox = false;
        this.hudMaterial.useFog = false;
        this.hudMaterial.useTonemap = false;
        this.hudMaterial.diffuse = new Color(0, 0, 0);
        this.hudMaterial.emissive = new Color(1, 1, 1);
        this.hudMaterial.emissiveMap = this.hudTexture;
        this.hudMaterial.opacityMap = this.hudTexture;
        this.hudMaterial.opacityMapChannel = 'a';
        this.hudMaterial.opacity = 0.98;
        this.hudMaterial.blendType = BLEND_NORMAL;
        this.hudMaterial.depthTest = false;
        this.hudMaterial.depthWrite = false;
        this.hudMaterial.cull = CULLFACE_NONE;
        this.hudMaterial.update();

        this.rootEntity = new Entity('XrLookDownMapRoot');

        // Bottom quad: real orthographic top-down photo of the scene.
        this.photoQuad = new Entity('XrLookDownMapPhotoQuad');
        this.photoQuad.addComponent('render', {
            type: 'plane',
            material: this.photoMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.photoLayer.id]
        });
        this.photoQuad.setLocalEulerAngles(90, 0, 0);
        this.photoQuad.enabled = false;
        this.rootEntity.addChild(this.photoQuad);

        // Top quad: crisp PCUI frame, grid, compass, walked trail, Geoscan POIs, and player heading.
        this.hudQuad = new Entity('XrLookDownMapHudQuad');
        this.hudQuad.addComponent('render', {
            type: 'plane',
            material: this.hudMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.hudQuad.setLocalEulerAngles(90, 0, 0);
        this.rootEntity.addChild(this.hudQuad);

        this.rootEntity.enabled = false;
        this.app.root.addChild(this.rootEntity);

        for (const mi of [...(this.photoQuad.render?.meshInstances ?? []), ...(this.hudQuad.render?.meshInstances ?? [])]) {
            mi.cull = false;
        }
    }

    get active(): boolean {
        return this.enabled;
    }

    setActive(value: boolean) {
        this.enabled = value;
        if (!value) {
            this.shown = false;
            this.rootEntity.enabled = false;
        }
    }

    /**
     * Configure orthographic map bounds and schedule a single-frame top-down snapshot on XR start.
     *
     * @param bounds - Current scene bounding box.
     */
    prepare(bounds: BoundingBox) {
        const min = bounds.getMin();
        const max = bounds.getMax();
        const spanX = Math.max(1, max.x - min.x);
        const spanZ = Math.max(1, max.z - min.z);
        const spanY = Math.max(1, max.y - min.y);
        const halfSpan = Math.max(spanX, spanZ) * 0.56;
        const cx = (min.x + max.x) * 0.5;
        const cz = (min.z + max.z) * 0.5;

        this.mapMinX = cx - halfSpan;
        this.mapMaxX = cx + halfSpan;
        this.mapMinZ = cz - halfSpan;
        this.mapMaxZ = cz + halfSpan;

        const topMargin = Math.max(5, spanY * 0.5);
        const camY = max.y + topMargin;
        this.orthoCamEntity.setPosition(cx, camY, cz);
        this.orthoCamEntity.setEulerAngles(-90, 0, 0);
        const camComp = this.orthoCamEntity.camera;
        if (camComp) {
            camComp.orthoHeight = halfSpan;
            camComp.nearClip = 0.1;
            camComp.farClip = spanY + topMargin * 2 + 50;
        }
        this.orthoCamEntity.enabled = false;
        this.photoQuad.enabled = false;
        this.captureState = 'waiting';
        this.captureWaitFrames = 15;

        this.trail = [];
        this.shown = false;
        this.rootEntity.enabled = false;
    }

    reset() {
        this.shown = false;
        this.rootEntity.enabled = false;
        this.orthoCamEntity.enabled = false;
        this.photoQuad.enabled = false;
        this.captureState = 'idle';
        this.trail = [];
    }

    /**
     * Trigger the 1-frame orthographic capture, record walked trail, and display map on look-down.
     *
     * @param allowDisplay - True in VR mode when menu is not blocking the view.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @param _probeSurface - Unused (kept for controller interface compatibility).
     */
    update(
        allowDisplay: boolean,
        metersPerSceneUnit: number,
        rigScale: number,
        _probeSurface?: WalkSurfaceProbeFn
    ) {
        if (this.disposed) return;

        // 1-frame offscreen orthographic snapshot of the scene (coarsest loaded LOD).
        if (this.captureState === 'waiting') {
            if (this.captureWaitFrames > 0) {
                this.captureWaitFrames--;
            } else {
                this.orthoCamEntity.enabled = true;
                this.captureState = 'capturing';
            }
        } else if (this.captureState === 'capturing') {
            // The previous frame rendered into photoRenderTarget; disable camera immediately.
            this.orthoCamEntity.enabled = false;
            this.photoQuad.enabled = true;
            this.captureState = 'done';
        }

        // Record player breadcrumb trail every ~0.6 m walked.
        tmpHeadPos.copy(this.cameraEntity.getPosition());
        const last = this.trail[this.trail.length - 1];
        const minStepUnits = 0.6 / Math.max(1e-6, metersPerSceneUnit);
        if (!last || Math.hypot(tmpHeadPos.x - last.x, tmpHeadPos.z - last.z) >= minStepUnits) {
            this.trail.push({ x: tmpHeadPos.x, z: tmpHeadPos.z });
            if (this.trail.length > MAX_TRAIL_POINTS) {
                this.trail.shift();
            }
        }

        if (!this.enabled || !allowDisplay) {
            this.shown = false;
            this.rootEntity.enabled = false;
            return;
        }

        tmpForward.copy(this.cameraEntity.forward);
        if (!this.shown && tmpForward.y <= LOOK_DOWN_SHOW_Y) {
            this.shown = true;
        } else if (this.shown && tmpForward.y >= LOOK_DOWN_HIDE_Y) {
            this.shown = false;
        }

        this.rootEntity.enabled = this.shown;
        if (!this.shown) return;

        // Place map comfortably below the user's chin/gaze, angled toward the face.
        tmpFlatFwd.set(tmpForward.x, 0, tmpForward.z);
        if (tmpFlatFwd.lengthSq() < 1e-5) {
            tmpFlatFwd.set(0, 0, -1);
        } else {
            tmpFlatFwd.normalize();
        }

        tmpMapPos.copy(tmpHeadPos)
        .add(tmpFlatFwd.clone().mulScalar(0.32 * rigScale));
        tmpMapPos.y -= 0.48 * rigScale;

        tmpToHead.sub2(tmpHeadPos, tmpMapPos).normalize();
        tmpRight.cross(Vec3.UP, tmpToHead);
        if (tmpRight.lengthSq() < 1e-5) {
            tmpRight.cross(tmpFlatFwd, tmpToHead);
        }
        tmpRight.normalize();
        tmpUp.cross(tmpToHead, tmpRight).normalize();

        tmpMat.set([
            tmpRight.x, tmpRight.y, tmpRight.z, 0,
            tmpUp.x, tmpUp.y, tmpUp.z, 0,
            tmpToHead.x, tmpToHead.y, tmpToHead.z, 0,
            0, 0, 0, 1
        ]);
        tmpRot.setFromMat4(tmpMat);

        this.rootEntity.setPosition(tmpMapPos);
        this.rootEntity.setRotation(tmpRot);

        const w = MAP_WORLD_WIDTH_M * rigScale;
        this.hudQuad.setLocalPosition(0, 0, 0.001 * rigScale);
        this.hudQuad.setLocalScale(w, 1, w);

        // Align the photo quad precisely with the inner map plot rect of the HUD canvas.
        const plotSize = (MAP_PLOT_INNER / MAP_CANVAS_SIZE) * w;
        const plotCenterCanvasY = MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5;
        const plotOffsetY = (0.5 - plotCenterCanvasY / MAP_CANVAS_SIZE) * w;
        this.photoQuad.setLocalPosition(0, plotOffsetY, 0);
        this.photoQuad.setLocalScale(plotSize, 1, plotSize);

        // Redraw HUD overlay at ~15 Hz while visible to keep Quest 3 GPU overhead negligible.
        const now = performance.now();
        if (now - this.lastDrawTime >= 66) {
            this.lastDrawTime = now;
            this.renderHud(tmpHeadPos, tmpFlatFwd, metersPerSceneUnit);
            this.hudTexture.upload();
        }
    }

    private worldToMap(wx: number, wz: number): { x: number; y: number } {
        const u = (wx - this.mapMinX) / Math.max(1e-5, this.mapMaxX - this.mapMinX);
        const v = (wz - this.mapMinZ) / Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
        return {
            x: MAP_PLOT_LEFT + Math.max(0, Math.min(1, u)) * MAP_PLOT_INNER,
            y: MAP_PLOT_TOP + Math.max(0, Math.min(1, v)) * MAP_PLOT_INNER
        };
    }

    private renderHud(headPos: Vec3, flatFwd: Vec3, metersPerSceneUnit: number) {
        const ctx = this.ctx;
        const ru = this.observer.get('ui.language') !== 'en';
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const hasPhoto = this.captureState === 'done';

        ctx.clearRect(0, 0, MAP_CANVAS_SIZE, MAP_CANVAS_SIZE);

        // Outer PCUI field map shell.
        drawRoundedRect(ctx, 6, 6, MAP_CANVAS_SIZE - 12, MAP_CANVAS_SIZE - 12, 18);
        ctx.fillStyle = PCUI_BG_DARKEST;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = PCUI_BORDER;
        ctx.stroke();

        // Top header bar.
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fillRect(10, 10, MAP_CANVAS_SIZE - 20, 48);
        ctx.fillStyle = accent;
        ctx.fillRect(22, 22, 6, 24);

        ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(ru ? 'КАРТА МЕСТНОСТИ' : 'FIELD MAP', 38, 34);

        const spanMeters = (this.mapMaxX - this.mapMinX) * metersPerSceneUnit;
        ctx.font = '600 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'right';
        ctx.fillText(`${spanMeters.toFixed(0)} ${ru ? 'м' : 'm'}`, MAP_CANVAS_SIZE - 24, 34);

        // Cut out a transparent window over the real orthographic top-down photo quad!
        if (hasPhoto) {
            ctx.clearRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
            // Subtle dark scrim so compass, trail, and Geoscan POIs stay crisp over bright models.
            ctx.fillStyle = 'rgba(16, 16, 18, 0.18)';
            ctx.fillRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        } else {
            ctx.fillStyle = '#181818';
            ctx.fillRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        }

        // Subtle tactical grid lines.
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = 1;
        for (let i = 1; i < 6; i++) {
            const p = (i / 6) * MAP_PLOT_INNER;
            ctx.beginPath();
            ctx.moveTo(MAP_PLOT_LEFT + p, MAP_PLOT_TOP);
            ctx.lineTo(MAP_PLOT_LEFT + p, MAP_PLOT_TOP + MAP_PLOT_INNER);
            ctx.moveTo(MAP_PLOT_LEFT, MAP_PLOT_TOP + p);
            ctx.lineTo(MAP_PLOT_LEFT + MAP_PLOT_INNER, MAP_PLOT_TOP + p);
            ctx.stroke();
        }

        // Border around map plot.
        ctx.strokeStyle = PCUI_BORDER;
        ctx.lineWidth = 2;
        ctx.strokeRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);

        // Compass labels (N / S / E / W) with dark halo for readability over photo.
        ctx.font = '700 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const compassPoints: Array<[string, number, number]> = [
            ['N', MAP_PLOT_LEFT + MAP_PLOT_INNER * 0.5, MAP_PLOT_TOP + 16],
            ['S', MAP_PLOT_LEFT + MAP_PLOT_INNER * 0.5, MAP_PLOT_TOP + MAP_PLOT_INNER - 14],
            ['W', MAP_PLOT_LEFT + 16, MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5],
            ['E', MAP_PLOT_LEFT + MAP_PLOT_INNER - 16, MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5]
        ];
        for (const [label, cx, cy] of compassPoints) {
            ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
            ctx.beginPath();
            ctx.arc(cx, cy, 12, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = label === 'N' ? accent : '#ffffff';
            ctx.fillText(label, cx, cy + 1);
        }

        // Walked breadcrumb trail.
        if (this.trail.length > 1) {
            ctx.beginPath();
            for (let i = 0; i < this.trail.length; i++) {
                const pt = this.worldToMap(this.trail[i].x, this.trail[i].z);
                if (i === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
            }
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
            ctx.lineWidth = 3;
            ctx.stroke();
        }

        // Numbered POI pins (including Geoscan Cloud tour POIs in their native colors).
        try {
            const raw = this.observer.get('poi.list');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                const visiblePois = parsed.filter((item: Record<string, unknown>) => item && item.visible !== false);
                const showTitles = visiblePois.length <= 10;
                for (let i = 0; i < visiblePois.length; i++) {
                    const item = visiblePois[i] as {
                        position?: unknown;
                        number?: unknown;
                        color?: unknown;
                        title?: unknown;
                    };
                    const xz = parseWorldXZ(item.position);
                    if (!xz) continue;
                    const pt = this.worldToMap(xz.x, xz.z);
                    const pinColor = parsePoiColor(item.color, accent);
                    const numText = String(Number(item.number) || i + 1);

                    ctx.beginPath();
                    ctx.arc(pt.x, pt.y, 12, 0, Math.PI * 2);
                    ctx.fillStyle = pinColor;
                    ctx.fill();
                    ctx.lineWidth = 2.5;
                    ctx.strokeStyle = '#ffffff';
                    ctx.stroke();

                    ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                    ctx.fillStyle = '#ffffff';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(numText, pt.x, pt.y + 1);

                    if (showTitles && typeof item.title === 'string' && item.title.trim()) {
                        const rawTitle = item.title.trim();
                        const shortTitle = rawTitle.length > 16 ? `${rawTitle.slice(0, 15)}…` : rawTitle;
                        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                        const tw = ctx.measureText(shortTitle).width + 10;
                        const tx = Math.min(MAP_PLOT_LEFT + MAP_PLOT_INNER - tw - 4, pt.x + 15);
                        const ty = pt.y - 10;
                        drawRoundedRect(ctx, tx, ty, tw, 20, 5);
                        ctx.fillStyle = 'rgba(24, 24, 26, 0.84)';
                        ctx.fill();
                        ctx.fillStyle = '#ffffff';
                        ctx.textAlign = 'left';
                        ctx.fillText(shortTitle, tx + 5, pt.y + 1);
                    }
                }
            }
        } catch {
            // Ignore malformed POI list.
        }

        // Live player marker + directional FOV cone.
        const player = this.worldToMap(headPos.x, headPos.z);
        const angle = Math.atan2(flatFwd.z, flatFwd.x);

        ctx.save();
        ctx.translate(player.x, player.y);
        ctx.rotate(angle);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, 44, -0.45, 0.45);
        ctx.closePath();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
        ctx.fill();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(player.x, player.y, 9, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.orthoCamEntity.destroy();
        this.rootEntity.destroy();
        this.photoMaterial.destroy();
        this.hudMaterial.destroy();
        this.photoRenderTarget.destroy();
        this.photoColorTexture.destroy();
        this.photoDepthTexture.destroy();
        this.hudTexture.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id && id !== this.photoLayer.id);
        }
        this.app.scene.layers.remove(this.photoLayer);
        this.app.scene.layers.remove(this.layer);
    }
}
