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
    type BoundingBox,
    type XrInputSource
} from 'playcanvas';

import { isTeleportPoi } from './xr-poi-tour';
import { normalizeXrLang, xrText } from './xr-prefs-cookie';
import { getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { XrPoiTarget } from './xr-wrist-menu';

export type XrMapOverviewState = {
    entities: Entity[];
    pending: boolean;
    readyCount?: number;
    totalCount?: number;
    bounds?: BoundingBox | null;
};

const MAP_CANVAS_SIZE = 640;
const PHOTO_RES = 1024;
const MAP_WORLD_WIDTH_M = 0.46;
const MAP_PLOT_INNER = 540;
const MAP_PLOT_LEFT = (MAP_CANVAS_SIZE - MAP_PLOT_INNER) * 0.5;
const MAP_PLOT_TOP = 68;

// Head pitch thresholds (camera.forward.y): ~-0.75 ≈ looking down ~50°+.
const LOOK_DOWN_SHOW_Y = -0.75;
const LOOK_DOWN_HIDE_Y = -0.58;
const MAX_TRAIL_POINTS = 180;
const POI_HIT_RADIUS_PX = 24;
const POKE_HOVER_MAX_Z = 0.085;
const POKE_PRESS_Z = 0.014;
const POKE_RELEASE_Z = 0.032;
const POKE_MIN_Z = -0.045;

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
const tmpInvMat = new Mat4();
const tmpRayOriginLocal = new Vec3();
const tmpRayDirLocal = new Vec3();
const tmpTipLocal = new Vec3();
const tmpHitWorld = new Vec3();
const tmpLaserColor = new Color(1, 0.35, 0.15, 1);

type MapPoiHitbox = {
    poi: XrPoiTarget;
    x: number;
    y: number;
    color: string;
    numberText: string;
    title: string;
};

const parseVec3Like = (raw: unknown): Vec3 | null => {
    if (Array.isArray(raw) && raw.length >= 3) {
        const x = Number(raw[0]);
        const y = Number(raw[1]);
        const z = Number(raw[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return new Vec3(x, y, z);
    } else if (raw && typeof raw === 'object') {
        const obj = raw as { x?: unknown; y?: unknown; z?: unknown };
        const x = Number(obj.x);
        const y = Number(obj.y);
        const z = Number(obj.z);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return new Vec3(x, y, z);
    }
    return null;
};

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
 * All GPU resources (512x512 RenderTarget, ortho camera, canvas textures, layers) are allocated
 * lazily on first VR session start so desktop/mobile users incur zero VRAM or CPU overhead.
 * During the 1-frame capture, coarsest loaded tiles across the entire scene are temporarily
 * unculled so the top-down photo has no missing blocks behind the player's back.
 */
export class XrLookDownMap {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly getOverviewState?: () => XrMapOverviewState | null;

    private readonly onJumpToPoi?: (poi: XrPoiTarget) => void;

    private initialized = false;

    private photoLayer: Layer | null = null;

    private layer: Layer | null = null;

    private rootEntity: Entity | null = null;

    private photoQuad: Entity | null = null;

    private hudQuad: Entity | null = null;

    private orthoCamEntity: Entity | null = null;

    private photoColorTexture: Texture | null = null;

    private photoDepthTexture: Texture | null = null;

    private photoRenderTarget: RenderTarget | null = null;

    private photoMaterial: StandardMaterial | null = null;

    private canvas: HTMLCanvasElement | null = null;

    private ctx: CanvasRenderingContext2D | null = null;

    private hudTexture: Texture | null = null;

    private hudMaterial: StandardMaterial | null = null;

    private enabled = true;

    private shown = false;

    private mapMinX = -10;

    private mapMaxX = 10;

    private mapMinZ = -10;

    private mapMaxZ = 10;

    private captureState: 'idle' | 'building' | 'capturing' | 'done' = 'idle';

    private lastOverviewCheckAt = 0;

    private lastProgressAt = 0;

    private buildReadyCount = 0;

    private buildTotalCount = 0;

    private pendingCaptureEntities: Entity[] = [];

    private fallbackSceneBounds: BoundingBox | null = null;

    private tempEnabledRestore: Array<{ entity: Entity; wasEnabled: boolean }> = [];

    private captureHooksBound = false;

    private trail: Array<{ x: number; z: number }> = [];

    private poiHitboxes: MapPoiHitbox[] = [];

    private hoveredPoiId: string | null = null;

    private cursorX = -1;

    private cursorY = -1;

    private wasTriggerHeld = false;

    private wasFingerPoking = false;

    private lastDrawTime = 0;

    private disposed = false;

    constructor(
        app: AppBase,
        observer: Observer,
        cameraEntity: Entity,
        getOverviewState?: () => XrMapOverviewState | null,
        onJumpToPoi?: (poi: XrPoiTarget) => void
    ) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        this.getOverviewState = getOverviewState;
        this.onJumpToPoi = onJumpToPoi;
    }

    private ensureInitialized() {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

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

        this.photoColorTexture = new Texture(this.app.graphicsDevice, {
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
        this.photoDepthTexture = new Texture(this.app.graphicsDevice, {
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
        if (!this.app.graphicsDevice.isWebGPU) {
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
        this.ctx = this.canvas.getContext('2d');

        this.hudTexture = new Texture(this.app.graphicsDevice, {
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
            if (this.rootEntity) this.rootEntity.enabled = false;
        }
    }

    private applyMapBounds(bounds: BoundingBox) {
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

        if (this.orthoCamEntity) {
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
        }
    }

    /**
     * Configure orthographic map bounds and arm the top-down snapshot on XR start.
     * For streamed 3D Tiles, waits in the background until the coarse overview is ready
     * before taking a single clean snapshot (freezing permanently once captured).
     *
     * @param bounds - Current scene bounding box.
     */
    prepare(bounds: BoundingBox) {
        this.ensureInitialized();
        this.restoreTempTileVisibility();
        this.fallbackSceneBounds = bounds.clone();
        this.applyMapBounds(bounds);

        if (this.photoQuad) this.photoQuad.enabled = false;
        if (this.rootEntity) this.rootEntity.enabled = false;

        // Stay idle until the user actually looks down at the map for the first time,
        // then stream the full uniform cover with a live progress preloader and freeze once ready.
        this.captureState = 'idle';
        this.lastOverviewCheckAt = 0;
        this.lastProgressAt = 0;
        this.buildReadyCount = 0;
        this.buildTotalCount = 0;
        this.pendingCaptureEntities = [];
        this.trail = [];
        this.shown = false;
    }

    reset() {
        this.unbindCaptureHooks();
        this.restoreTempTileVisibility();
        this.shown = false;
        if (this.rootEntity) this.rootEntity.enabled = false;
        if (this.orthoCamEntity) this.orthoCamEntity.enabled = false;
        if (this.photoQuad) this.photoQuad.enabled = false;
        this.captureState = 'idle';
        this.buildReadyCount = 0;
        this.buildTotalCount = 0;
        this.pendingCaptureEntities = [];
        this.trail = [];
        this.poiHitboxes = [];
        this.hoveredPoiId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        this.wasTriggerHeld = false;
        this.wasFingerPoking = false;
    }

    private readonly onCapturePreRender = () => {
        if (this.disposed || this.captureState !== 'capturing' || !this.orthoCamEntity) return;
        // Enable the complete top-down map cover AFTER TileManager.update() finishes and BEFORE
        // orthoCamEntity renders, so frustum culling never turns them back off mid-frame.
        const coarse = this.pendingCaptureEntities;
        this.tempEnabledRestore = coarse.map(entity => ({
            entity,
            wasEnabled: entity.enabled
        }));
        for (const item of this.tempEnabledRestore) {
            item.entity.enabled = true;
        }
        this.orthoCamEntity.enabled = true;
    };

    private readonly onCapturePostRender = () => {
        if (this.captureState !== 'capturing') return;
        if (this.orthoCamEntity) this.orthoCamEntity.enabled = false;
        this.restoreTempTileVisibility();
        if (this.photoQuad && !this.disposed) this.photoQuad.enabled = true;
        this.captureState = 'done';
        this.unbindCaptureHooks();
    };

    private bindCaptureHooks() {
        if (this.captureHooksBound) return;
        this.captureHooksBound = true;
        this.app.on('prerender', this.onCapturePreRender);
        this.app.on('postrender', this.onCapturePostRender);
    }

    private unbindCaptureHooks() {
        if (!this.captureHooksBound) return;
        this.captureHooksBound = false;
        this.app.off('prerender', this.onCapturePreRender);
        this.app.off('postrender', this.onCapturePostRender);
    }

    private restoreTempTileVisibility() {
        for (const item of this.tempEnabledRestore) {
            if (item.entity.parent) {
                item.entity.enabled = item.wasEnabled;
            }
        }
        this.tempEnabledRestore = [];
    }

    /**
     * Trigger the 1-frame orthographic capture (with full coarse tileset coverage),
     * record walked trail, display map on look-down, and handle POI teleport clicks/pokes.
     *
     * @param allowDisplay - True in VR mode when menu is not blocking the view.
     * @param rightSource - Right controller or tracked hand for pointing/poking POIs.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @param _probeSurface - Unused (kept for controller interface compatibility).
     * @returns True when the right hand/controller is interacting with the map (suppresses floor teleport).
     */
    update(
        allowDisplay: boolean,
        rightSource: XrInputSource | null,
        metersPerSceneUnit: number,
        rigScale: number,
        _probeSurface?: WalkSurfaceProbeFn
    ): boolean {
        if (this.disposed || !this.initialized || !this.rootEntity || !this.photoQuad || !this.hudQuad) return false;

        // On-demand top-down map builder: begins streaming the complete uniform cover the first
        // time the user looks down (or continues finishing in background if started), showing a
        // clear animated preloader until 100% of blocks are ready, then freezes permanently.
        if (this.captureState === 'idle' && this.shown && this.orthoCamEntity) {
            this.captureState = 'building';
            this.lastOverviewCheckAt = 0;
            this.lastProgressAt = performance.now();
        }

        if (this.captureState === 'building' && this.orthoCamEntity) {
            const nowMs = performance.now();
            if (nowMs - this.lastOverviewCheckAt >= 200) {
                this.lastOverviewCheckAt = nowMs;
                const overview = this.getOverviewState?.() ?? null;
                if (!overview) {
                    // Static non-tileset model: capture once immediately and freeze.
                    this.pendingCaptureEntities = [];
                    this.captureState = 'capturing';
                    this.bindCaptureHooks();
                } else {
                    const ready = overview.readyCount ?? overview.entities.length;
                    const total = Math.max(ready, overview.totalCount ?? overview.entities.length);
                    if (ready !== this.buildReadyCount || total !== this.buildTotalCount) {
                        this.buildReadyCount = ready;
                        this.buildTotalCount = total;
                        this.lastProgressAt = nowMs;
                    }
                    const stalled = nowMs - this.lastProgressAt >= 25000 && overview.entities.length > 0;
                    if ((!overview.pending && overview.entities.length > 0) || stalled) {
                        if (overview.bounds) {
                            this.applyMapBounds(overview.bounds);
                        } else if (this.fallbackSceneBounds) {
                            this.applyMapBounds(this.fallbackSceneBounds);
                        }
                        this.pendingCaptureEntities = overview.entities;
                        this.captureState = 'capturing';
                        this.bindCaptureHooks();
                    }
                }
            }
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
            this.hoveredPoiId = null;
            this.cursorX = -1;
            this.cursorY = -1;
            this.wasTriggerHeld = false;
            this.wasFingerPoking = false;
            return false;
        }

        tmpForward.copy(this.cameraEntity.forward);
        if (!this.shown && tmpForward.y <= LOOK_DOWN_SHOW_Y) {
            this.shown = true;
        } else if (this.shown && tmpForward.y >= LOOK_DOWN_HIDE_Y) {
            this.shown = false;
        }

        this.rootEntity.enabled = this.shown;
        if (!this.shown) {
            this.hoveredPoiId = null;
            this.cursorX = -1;
            this.cursorY = -1;
            this.wasTriggerHeld = false;
            this.wasFingerPoking = false;
            return false;
        }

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

        const plotSize = (MAP_PLOT_INNER / MAP_CANVAS_SIZE) * w;
        const plotCenterCanvasY = MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5;
        const plotOffsetY = (0.5 - plotCenterCanvasY / MAP_CANVAS_SIZE) * w;
        this.photoQuad.setLocalPosition(0, plotOffsetY, 0);
        this.photoQuad.setLocalScale(plotSize, 1, plotSize);

        // Interactive POI teleport on the map via direct finger poke OR right controller ray + trigger/pinch.
        let pointingAtMap = false;
        let pokedNow = false;
        const prevHoveredPoiId = this.hoveredPoiId;
        this.hoveredPoiId = null;
        this.cursorX = -1;
        this.cursorY = -1;

        const poke = this.checkFingerPoke(rightSource, w, rigScale);
        if (poke) {
            pointingAtMap = true;
            this.cursorX = poke.canvasX;
            this.cursorY = poke.canvasY;
            const hitPoi = this.findPoiAt(poke.canvasX, poke.canvasY);
            this.hoveredPoiId = hitPoi?.poi.id ?? null;

            if (poke.pressed && !this.wasFingerPoking && hitPoi) {
                pokedNow = true;
                this.wasFingerPoking = true;
                this.triggerPoiTeleport(hitPoi.poi);
            } else if (poke.released) {
                this.wasFingerPoking = false;
            }
        } else {
            this.wasFingerPoking = false;
        }

        if (!poke && rightSource) {
            const rayOrigin = getScaledRayOrigin(rightSource, this.cameraEntity, new Vec3());
            const hit = this.intersectMapPlane(rayOrigin, rightSource.getDirection(), w);
            if (hit) {
                pointingAtMap = true;
                this.cursorX = hit.canvasX;
                this.cursorY = hit.canvasY;
                const hitPoi = this.findPoiAt(hit.canvasX, hit.canvasY);
                this.hoveredPoiId = hitPoi?.poi.id ?? null;
                parseCssToColor(parseAccent(this.observer.get('theme.primaryColor')), tmpLaserColor);
                this.app.drawLine(rayOrigin, hit.worldPoint, tmpLaserColor, false, this.layer ?? undefined);
            }
        }

        const triggerBtn = rightSource?.gamepad?.buttons?.[0];
        const triggerHeld = !!rightSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5));
        if (!pokedNow && !poke && pointingAtMap && triggerHeld && !this.wasTriggerHeld && this.hoveredPoiId) {
            const hitPoi = this.poiHitboxes.find(h => h.poi.id === this.hoveredPoiId);
            if (hitPoi) this.triggerPoiTeleport(hitPoi.poi);
        }
        this.wasTriggerHeld = triggerHeld;

        const now = performance.now();
        const hoverChanged = prevHoveredPoiId !== this.hoveredPoiId;
        const intervalMs = this.captureState === 'building' ? 50 : (pointingAtMap ? 33 : 66);
        if ((hoverChanged || now - this.lastDrawTime >= intervalMs) && this.ctx && this.hudTexture) {
            this.lastDrawTime = now;
            this.renderHud(this.ctx, tmpHeadPos, tmpFlatFwd, metersPerSceneUnit);
            this.hudTexture.upload();
        }

        return pointingAtMap;
    }

    private triggerPoiTeleport(poi: XrPoiTarget) {
        this.observer.set('poi.activeId', poi.id);
        this.onJumpToPoi?.(poi);
    }

    private findPoiAt(canvasX: number, canvasY: number): MapPoiHitbox | null {
        let best: MapPoiHitbox | null = null;
        let bestDist = POI_HIT_RADIUS_PX;
        for (const item of this.poiHitboxes) {
            const d = Math.hypot(canvasX - item.x, canvasY - item.y);
            if (d <= bestDist) {
                bestDist = d;
                best = item;
            }
        }
        return best;
    }

    private checkFingerPoke(
        rightSource: XrInputSource | null,
        widthUnits: number,
        rigScale: number
    ): { canvasX: number; canvasY: number; pressed: boolean; released: boolean } | null {
        if (!rightSource?.hand || !rightSource.hand.tracking || !this.rootEntity) return null;
        const tip = rightSource.hand.getJointById('index-finger-tip');
        if (!tip) return null;
        const tipPos = tip.getPosition();
        if (!tipPos) return null;

        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(tipPos, tmpTipLocal);

        const half = widthUnits * 0.5;
        if (Math.abs(tmpTipLocal.x) > half || Math.abs(tmpTipLocal.y) > half) return null;

        const zMeters = tmpTipLocal.z / Math.max(1e-4, rigScale);
        if (zMeters > POKE_HOVER_MAX_Z || zMeters < POKE_MIN_Z) return null;

        return {
            canvasX: ((tmpTipLocal.x / widthUnits) + 0.5) * MAP_CANVAS_SIZE,
            canvasY: (0.5 - (tmpTipLocal.y / widthUnits)) * MAP_CANVAS_SIZE,
            pressed: zMeters <= POKE_PRESS_Z,
            released: zMeters >= POKE_RELEASE_Z
        };
    }

    private intersectMapPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        widthUnits: number
    ): { canvasX: number; canvasY: number; worldPoint: Vec3 } | null {
        if (!this.rootEntity) return null;
        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(rayOrigin, tmpRayOriginLocal);
        tmpInvMat.transformVector(rayDir, tmpRayDirLocal);

        if (Math.abs(tmpRayDirLocal.z) < 1e-5) return null;
        const t = -tmpRayOriginLocal.z / tmpRayDirLocal.z;
        const maxDist = 8 * Math.max(1e-4, widthUnits / MAP_WORLD_WIDTH_M);
        if (t <= 0 || t > maxDist) return null;

        const localX = tmpRayOriginLocal.x + tmpRayDirLocal.x * t;
        const localY = tmpRayOriginLocal.y + tmpRayDirLocal.y * t;
        const half = widthUnits * 0.5;
        if (Math.abs(localX) > half || Math.abs(localY) > half) return null;

        tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
        return {
            canvasX: ((localX / widthUnits) + 0.5) * MAP_CANVAS_SIZE,
            canvasY: (0.5 - (localY / widthUnits)) * MAP_CANVAS_SIZE,
            worldPoint: tmpHitWorld
        };
    }

    private worldToMap(wx: number, wz: number): { x: number; y: number } {
        const u = (wx - this.mapMinX) / Math.max(1e-5, this.mapMaxX - this.mapMinX);
        const v = (wz - this.mapMinZ) / Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
        return {
            x: MAP_PLOT_LEFT + Math.max(0, Math.min(1, u)) * MAP_PLOT_INNER,
            y: MAP_PLOT_TOP + Math.max(0, Math.min(1, v)) * MAP_PLOT_INNER
        };
    }

    private renderHud(
        ctx: CanvasRenderingContext2D,
        headPos: Vec3,
        flatFwd: Vec3,
        metersPerSceneUnit: number
    ) {
        const lang = normalizeXrLang(this.observer.get('ui.language'));
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const hasPhoto = this.captureState === 'done';

        ctx.clearRect(0, 0, MAP_CANVAS_SIZE, MAP_CANVAS_SIZE);

        drawRoundedRect(ctx, 6, 6, MAP_CANVAS_SIZE - 12, MAP_CANVAS_SIZE - 12, 18);
        ctx.fillStyle = PCUI_BG_DARKEST;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = PCUI_BORDER;
        ctx.stroke();

        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fillRect(10, 10, MAP_CANVAS_SIZE - 20, 48);
        ctx.fillStyle = accent;
        ctx.fillRect(22, 22, 6, 24);

        ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(xrText(lang, 'КАРТА МЕСТНОСТИ', 'FIELD MAP', '地形地图'), 38, 34);

        const spanMeters = (this.mapMaxX - this.mapMinX) * metersPerSceneUnit;
        ctx.font = '600 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'right';
        ctx.fillText(`${spanMeters.toFixed(0)} ${xrText(lang, 'м', 'm', '米')}`, MAP_CANVAS_SIZE - 24, 34);

        if (hasPhoto) {
            ctx.clearRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
            ctx.fillStyle = 'rgba(16, 16, 18, 0.18)';
            ctx.fillRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        } else {
            ctx.fillStyle = '#181818';
            ctx.fillRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        }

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

        if (!hasPhoto) {
            const cx = MAP_PLOT_LEFT + MAP_PLOT_INNER * 0.5;
            const cy = MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5;
            const cardW = 340;
            const cardH = 156;
            drawRoundedRect(ctx, cx - cardW * 0.5, cy - cardH * 0.5, cardW, cardH, 16);
            ctx.fillStyle = 'rgba(26, 27, 31, 0.92)';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
            ctx.stroke();

            // Animated spinner ring.
            const angle = (performance.now() * 0.0045) % (Math.PI * 2);
            const spinY = cy - 32;
            ctx.beginPath();
            ctx.arc(cx, spinY, 20, 0, Math.PI * 2);
            ctx.lineWidth = 4;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(cx, spinY, 20, angle, angle + Math.PI * 1.25);
            ctx.lineWidth = 4;
            ctx.lineCap = 'round';
            ctx.strokeStyle = accent;
            ctx.stroke();

            const pct = this.buildTotalCount > 0 ?
                Math.min(99, Math.round((this.buildReadyCount / this.buildTotalCount) * 100)) :
                0;
            ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = PCUI_TEXT_PRIMARY;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                xrText(lang, 'Идёт построение карты…', 'Building map…', '正在构建地图…'),
                cx,
                cy + 14
            );

            // Progress bar.
            const barW = cardW - 56;
            const barH = 8;
            const barX = cx - barW * 0.5;
            const barY = cy + 38;
            drawRoundedRect(ctx, barX, barY, barW, barH, 4);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
            ctx.fill();
            if (pct > 0) {
                drawRoundedRect(ctx, barX, barY, Math.max(8, (barW * pct) / 100), barH, 4);
                ctx.fillStyle = accent;
                ctx.fill();
            }

            ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = PCUI_TEXT_SECONDARY;
            const detailText = this.buildTotalCount > 0 ?
                `${pct}%  ·  ${this.buildReadyCount} / ${this.buildTotalCount}` :
                xrText(lang, 'Анализ структуры тайлов…', 'Inspecting tileset…', '正在分析瓦片结构…');
            ctx.fillText(detailText, cx, cy + 60);
        }

        ctx.strokeStyle = PCUI_BORDER;
        ctx.lineWidth = 2;
        ctx.strokeRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);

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

        if (!hasPhoto) {
            this.poiHitboxes = [];
            return;
        }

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

        this.poiHitboxes = [];
        try {
            const raw = this.observer.get('poi.list');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                const visiblePois = parsed.filter((item: Record<string, unknown>) => item && item.visible !== false);
                const showTitles = visiblePois.length <= 10;
                for (let i = 0; i < visiblePois.length; i++) {
                    const item = visiblePois[i] as {
                        id?: unknown;
                        position?: unknown;
                        camera?: { position?: unknown; focus?: unknown };
                        number?: unknown;
                        color?: unknown;
                        title?: unknown;
                        description?: unknown;
                    };
                    const xz = parseWorldXZ(item.position);
                    if (!xz) continue;
                    const pt = this.worldToMap(xz.x, xz.z);
                    const pinColor = parsePoiColor(item.color, accent);
                    const description = typeof item.description === 'string' ? item.description : '';
                    const teleportPin = isTeleportPoi(pinColor, description);
                    const num = Number(item.number) || i + 1;
                    const numText = String(num);
                    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `POI ${num}`;
                    const id = String(item.id ?? i);
                    const camPos = parseVec3Like(item.camera?.position);
                    const poiPos = parseVec3Like(item.position);
                    // Prefer the ground marker position (`item.position`) over the elevated orbital camera.
                    const targetPos = poiPos ?? camPos;
                    if (targetPos) {
                        const lookAt = parseVec3Like(item.camera?.focus);
                        this.poiHitboxes.push({
                            poi: { id, label: `${num}. ${title}`, position: targetPos, lookAt },
                            x: pt.x,
                            y: pt.y,
                            color: pinColor,
                            numberText: numText,
                            title
                        });
                    }

                    const isHovered = this.hoveredPoiId === id;
                    const radius = isHovered ? 16 : 12;

                    if (isHovered) {
                        ctx.beginPath();
                        ctx.arc(pt.x, pt.y, 22, 0, Math.PI * 2);
                        ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
                        ctx.fill();
                    }

                    if (teleportPin) {
                        // Purple teleport POI: diamond marker with upward arrow.
                        const d = radius * 0.95;
                        ctx.save();
                        ctx.translate(pt.x, pt.y);
                        ctx.rotate(Math.PI * 0.25);
                        drawRoundedRect(ctx, -d, -d, d * 2, d * 2, 4);
                        ctx.fillStyle = pinColor;
                        ctx.fill();
                        ctx.lineWidth = isHovered ? 3.5 : 2.5;
                        ctx.strokeStyle = '#ffffff';
                        ctx.stroke();
                        ctx.restore();

                        ctx.fillStyle = '#ffffff';
                        ctx.beginPath();
                        ctx.moveTo(pt.x, pt.y - 6);
                        ctx.lineTo(pt.x + 5, pt.y + 3);
                        ctx.lineTo(pt.x - 5, pt.y + 3);
                        ctx.closePath();
                        ctx.fill();
                    } else {
                        ctx.beginPath();
                        ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
                        ctx.fillStyle = pinColor;
                        ctx.fill();
                        ctx.lineWidth = isHovered ? 3.5 : 2.5;
                        ctx.strokeStyle = '#ffffff';
                        ctx.stroke();

                        ctx.font = `700 ${isHovered ? 15 : 13}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                        ctx.fillStyle = '#ffffff';
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'middle';
                        ctx.fillText(numText, pt.x, pt.y + 1);
                    }

                    if ((showTitles || isHovered) && title) {
                        const shortTitle = title.length > 18 ? `${title.slice(0, 17)}…` : title;
                        const labelText = isHovered ? `${shortTitle} · ${xrText(lang, 'Телепорт', 'Go', '传送')}` : shortTitle;
                        ctx.font = `${isHovered ? '700' : '600'} 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                        const tw = ctx.measureText(labelText).width + 12;
                        const tx = Math.min(MAP_PLOT_LEFT + MAP_PLOT_INNER - tw - 4, pt.x + radius + 5);
                        const ty = pt.y - 11;
                        drawRoundedRect(ctx, tx, ty, tw, 22, 6);
                        ctx.fillStyle = isHovered ? accent : 'rgba(24, 24, 26, 0.84)';
                        ctx.fill();
                        ctx.fillStyle = '#ffffff';
                        ctx.textAlign = 'left';
                        ctx.fillText(labelText, tx + 6, pt.y + 1);
                    }
                }
            }
        } catch {
            // Ignore malformed POI list.
        }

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

        // Draw pointer cursor dot when aiming/poking the map.
        if (this.cursorX >= 0 && this.cursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.cursorX, this.cursorY, 8, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = accent;
            ctx.stroke();
        }
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.unbindCaptureHooks();
        this.restoreTempTileVisibility();
        if (!this.initialized) return;

        this.orthoCamEntity?.destroy();
        this.rootEntity?.destroy();
        this.photoMaterial?.destroy();
        this.hudMaterial?.destroy();
        this.photoRenderTarget?.destroy();
        this.photoColorTexture?.destroy();
        this.photoDepthTexture?.destroy();
        this.hudTexture?.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer?.id && id !== this.photoLayer?.id);
        }
        if (this.photoLayer) this.app.scene.layers.remove(this.photoLayer);
        if (this.layer) this.app.scene.layers.remove(this.layer);
    }
}
