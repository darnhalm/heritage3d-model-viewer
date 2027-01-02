import type { Observer } from '@playcanvas/observer';
import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    FUNC_LESSEQUAL,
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
    type LightComponent,
    type MeshInstance,
    type RenderComponent,
    type XrInputSource
} from 'playcanvas';

import { isTeleportPoi } from './xr-poi-tour';
import { normalizeXrLang, xrText } from './xr-prefs-cookie';
import { getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { XrPoiTarget } from './xr-wrist-menu';

export type XrMapRegion = {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
};

export type XrMapOverviewState = {
    entities: Entity[];
    hideEntities?: Entity[];
    pending: boolean;
    readyCount?: number;
    totalCount?: number;
    bounds?: BoundingBox | null;
};

const MAP_CANVAS_W = 640;
const MAP_CANVAS_H = 844;
const PHOTO_RES = 1024;
const MAP_WORLD_WIDTH_M = 0.48;
const MAP_ASPECT = MAP_CANVAS_H / MAP_CANVAS_W;
const MAP_PLOT_INNER = 540;
const MAP_PLOT_LEFT = (MAP_CANVAS_W - MAP_PLOT_INNER) * 0.5;
const MAP_PLOT_TOP = 64;
const MAP_MIN_ZOOM_LEVELS = [1, 2, 4, 8] as const;
const MAP_MAX_ZOOM_FACTOR = 256;
// Target physical map spans relative to human avatar scale (~1.7 m):
// max zoom reaches ~8 m across the map (~4.5x avatar height); "Follow Me" jumps to ~24 m (~14x).
const MAP_MIN_AVATAR_SPAN_M = 8;
const MAP_FOLLOW_AVATAR_SPAN_M = 24;
const SCALE_BAR_STEPS_M = [0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 500, 1000, 2000, 5000] as const;

// Head pitch thresholds (camera.forward.y): ~-0.75 ≈ looking down ~50°+.
const LOOK_DOWN_SHOW_Y = -0.75;
const LOOK_DOWN_HIDE_Y = -0.58;
const MAX_TRAIL_POINTS = 180;
const POI_HIT_RADIUS_PX = 24;
const POKE_HOVER_MAX_Z = 0.11;
const POKE_PRESS_Z = 0.018;
const POKE_RELEASE_Z = 0.038;
const POKE_MIN_Z = -0.05;

const PCUI_BG_DARKEST = '#202020';
const PCUI_BG_DARK = '#282828';
const PCUI_BG_BTN = '#30323a';
const PCUI_BG_HOVER = '#3e414d';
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
const tmpParentInvMat = new Mat4();
const tmpParentInvRot = new Quat();
const tmpRayOrigin = new Vec3();
const tmpRayOriginLocal = new Vec3();
const tmpRayDirLocal = new Vec3();
const tmpTipLocal = new Vec3();
const tmpHitWorld = new Vec3();
const tmpGrabWorld = new Vec3();
const tmpLeftPinch = new Vec3();
const tmpRightPinch = new Vec3();
const tmpLaserColor = new Color(1, 0.35, 0.15, 1);

type MapPoiHitbox = {
    poi: XrPoiTarget;
    x: number;
    y: number;
    color: string;
    numberText: string;
    title: string;
};

type MapButtonHitbox = {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    onClick: () => void;
};

type MapViewport = {
    zoom: number;
    viewSize: number;
    uMin: number;
    vMin: number;
};

type DetailCaptureVp = {
    uMin: number;
    vMin: number;
    viewSize: number;
    sliceY: number | null;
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

    private readonly getRegionCover?: (region: XrMapRegion) => XrMapOverviewState | null;

    private readonly onJumpToPoi?: (poi: XrPoiTarget) => void;

    private readonly onZoneSelected?: (zone: { minX: number; maxX: number; minZ: number; maxZ: number }) => void;

    private readonly estimateZone?: (
        zone: XrMapRegion,
        maxDepth: number
    ) => { tiles: number; estimatedMb: number; depth: number } | null;

    private initialized = false;

    private captureLayer: Layer | null = null;

    private photoLayer: Layer | null = null;

    private layer: Layer | null = null;

    private rootEntity: Entity | null = null;

    private photoQuad: Entity | null = null;

    private hudQuad: Entity | null = null;

    private orthoCamEntity: Entity | null = null;

    private photoColorTexture: Texture | null = null;

    private photoDepthTexture: Texture | null = null;

    private photoRenderTarget: RenderTarget | null = null;

    private detailColorTextures: Texture[] = [];

    private detailRenderTargets: RenderTarget[] = [];

    private detailFrontIndex = 0;

    private activePhotoTexture: Texture | null = null;

    private lastViewport: MapViewport | null = null;

    private detailState: 'idle' | 'building' | 'capturing' = 'idle';

    private detailCapturedVp: DetailCaptureVp | null = null;

    private detailTargetVp: DetailCaptureVp | null = null;

    private sliceMode: 'auto' | 'on' | 'off' = 'auto';

    private lastAutoIndoors = false;

    private lastSliceActive = false;

    private currentSliceCutY: number | null = null;

    private lastMetersPerSceneUnit = 1;

    private detailCaptureFinal = false;

    private detailFastCaptured = false;

    private detailLastPollAt = 0;

    private detailBuildStartedAt = 0;

    private detailLastVpKey = '';

    private detailVpChangedAt = 0;

    private activePhotoIsDetail = false;

    private pendingCaptureHide: Entity[] = [];

    private mapCamY = 20;

    private photoMaterial: StandardMaterial | null = null;

    private canvas: HTMLCanvasElement | null = null;

    private ctx: CanvasRenderingContext2D | null = null;

    private hudTexture: Texture | null = null;

    private hudMaterial: StandardMaterial | null = null;

    private enabled = true;

    private pinnedOpen = false;

    private pinnedLocalPos = new Vec3();

    private pinnedLocalRot = new Quat();

    private pinnedHasParent = false;

    private shown = false;

    private zoomIndex = 0;

    private followPlayer = false;

    private panU = 0.5;

    private panV = 0.5;

    private pointerDownInPlot = false;

    private pointerDownCanvasX = 0;

    private pointerDownCanvasY = 0;

    private pointerDownPanU = 0.5;

    private pointerDownPanV = 0.5;

    private pointerDownPoi: XrPoiTarget | null = null;

    private panningMap = false;

    private lastUvTileX = Number.NaN;

    private lastUvTileY = Number.NaN;

    private lastUvOffX = Number.NaN;

    private lastUvOffY = Number.NaN;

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

    private tempRenderLayersRestore: Array<{ rc: RenderComponent; layers: number[] }> = [];

    private tempLightLayersRestore: Array<{ light: LightComponent; layers: number[] }> = [];

    private tempFadeRestore: Array<{ mi: MeshInstance; prev: unknown }> = [];

    private captureHooksBound = false;

    private trail: Array<{ x: number; z: number }> = [];

    private poiHitboxes: MapPoiHitbox[] = [];

    private buttonHitboxes: MapButtonHitbox[] = [];

    private hoveredPoiId: string | null = null;

    private hoveredButtonId: string | null = null;

    private cursorX = -1;

    private cursorY = -1;

    private pokeProximity: number | null = null;

    private wasTriggerHeld = false;

    private wasGripHeld = false;

    private wasFingerPoking = false;

    private movingPinned = false;

    private moveGrabViaPoke = false;

    private moveGrabViaGrip = false;

    private moveGrabOffset = new Vec3();

    private moveGrabDist = 0.54;

    private hoveringHeader = false;

    private lastStickZoomMs = 0;

    private pinchZoomActive = false;

    private pinchZoomAnchorDist = 0;

    private pinchZoomAnchorIndex = 0;

    private selectingZone = false;

    private draggingZone = false;

    private dragStartWorld: { x: number; z: number } | null = null;

    private dragCurWorld: { x: number; z: number } | null = null;

    private activeZone: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null;

    private zoneQuality: 'ram' | 'disk' = 'disk';

    private zoneIsolate = false;

    private lastEstimateKey = '';

    private lastEstimateText = '';

    private cachedZoomSpanKey = -1;

    private cachedZoomLevels: number[] = [...MAP_MIN_ZOOM_LEVELS];

    private lastDrawTime = 0;

    private forceRedraw = false;

    private pokeAudioCtx: AudioContext | null = null;

    private disposed = false;

    constructor(
        app: AppBase,
        observer: Observer,
        cameraEntity: Entity,
        getOverviewState?: () => XrMapOverviewState | null,
        onJumpToPoi?: (poi: XrPoiTarget) => void,
        _onAutoShowChanged?: (enabled: boolean) => void,
        onZoneSelected?: (zone: { minX: number; maxX: number; minZ: number; maxZ: number }) => void,
        getRegionCover?: (region: XrMapRegion) => XrMapOverviewState | null,
        estimateZone?: (zone: XrMapRegion, maxDepth: number) => { tiles: number; estimatedMb: number; depth: number } | null
    ) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        this.getOverviewState = getOverviewState;
        this.getRegionCover = getRegionCover;
        this.onJumpToPoi = onJumpToPoi;
        this.onZoneSelected = onZoneSelected;
        this.estimateZone = estimateZone;
    }

    private ensureInitialized() {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

        this.captureLayer = new Layer({
            name: 'XrLookDownMapCapture'
        });
        this.app.scene.layers.push(this.captureLayer);

        this.photoLayer = new Layer({
            name: 'XrLookDownMapPhoto',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });

        this.layer = new Layer({
            name: 'XrLookDownMap',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });

        // Insert map layers strictly AFTER XrUiDepthReset and BEFORE XrWristMenu (and therefore
        // strictly before XrHands and XrComfortVignette) so hardware Z-testing sorts the map,
        // wrist menu, help panel, and poking fingers accurately in true 3D depth.
        const wristLayer = this.app.scene.layers.getLayerByName('XrWristMenu');
        const wristIdx = wristLayer ? this.app.scene.layers.getTransparentIndex(wristLayer) : -1;
        if (wristIdx >= 0) {
            this.app.scene.layers.insertTransparent(this.photoLayer, wristIdx);
            this.app.scene.layers.insertTransparent(this.layer, wristIdx + 1);
        } else {
            this.app.scene.layers.pushTransparent(this.photoLayer);
            this.app.scene.layers.pushTransparent(this.layer);
        }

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
        this.detailColorTextures = [0, 1].map(idx => new Texture(this.app.graphicsDevice, {
            name: `XrLookDownMapDetailColor${idx}`,
            width: PHOTO_RES,
            height: PHOTO_RES,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        }));
        this.detailRenderTargets = this.detailColorTextures.map((tex, idx) => new RenderTarget({
            name: `XrLookDownMapDetailRT${idx}`,
            colorBuffer: tex,
            depthBuffer: this.photoDepthTexture!,
            flipY: false,
            samples: 1
        }));
        this.detailFrontIndex = 0;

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
        this.photoMaterial.depthTest = true;
        this.photoMaterial.depthFunc = FUNC_LESSEQUAL;
        this.photoMaterial.depthWrite = true;
        this.photoMaterial.cull = CULLFACE_NONE;
        this.photoMaterial.update();

        this.canvas = document.createElement('canvas');
        this.canvas.width = MAP_CANVAS_W;
        this.canvas.height = MAP_CANVAS_H;
        this.ctx = this.canvas.getContext('2d');

        this.hudTexture = new Texture(this.app.graphicsDevice, {
            name: 'XrLookDownMapHudTexture',
            width: MAP_CANVAS_W,
            height: MAP_CANVAS_H,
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
        this.hudMaterial.alphaTest = 0.05;
        this.hudMaterial.blendType = BLEND_NORMAL;
        this.hudMaterial.depthTest = true;
        this.hudMaterial.depthFunc = FUNC_LESSEQUAL;
        this.hudMaterial.depthWrite = true;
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

    get isOpenInFront(): boolean {
        return this.pinnedOpen;
    }

    setActive(value: boolean) {
        this.enabled = value;
        if (!value && !this.pinnedOpen) {
            this.shown = false;
            if (this.rootEntity) this.rootEntity.enabled = false;
        }
        this.forceRedraw = true;
    }

    /**
     * Open or close the map immediately in front of the user (Variant 1 UX).
     * While open, the map travels smoothly in vrOrigin-local space so walking and turning
     * work seamlessly like a GTA minimap, and closing it keeps look-down auto-show intact.
     *
     * @param rigScale - Active XR rig scale.
     * @returns True if the map is now open in front of the user.
     */
    toggleOpenInFront(rigScale: number): boolean {
        if (this.pinnedOpen) {
            this.closeFront();
            return false;
        }
        this.openInFront(rigScale);
        return true;
    }

    openInFront(rigScale: number) {
        this.ensureInitialized();
        tmpHeadPos.copy(this.cameraEntity.getPosition());
        tmpForward.copy(this.cameraEntity.forward);
        tmpFlatFwd.set(tmpForward.x, 0, tmpForward.z);
        if (tmpFlatFwd.lengthSq() < 1e-5) {
            tmpFlatFwd.set(0, 0, -1);
        } else {
            tmpFlatFwd.normalize();
        }

        tmpMapPos.copy(tmpHeadPos).addScaled(tmpFlatFwd, 0.54 * rigScale);
        tmpMapPos.y -= 0.12 * rigScale;

        tmpToHead.sub2(tmpHeadPos, tmpMapPos).normalize();
        tmpRight.cross(Vec3.UP, tmpToHead);
        if (tmpRight.lengthSq() < 1e-5) {
            tmpRight.set(1, 0, 0);
        } else {
            tmpRight.normalize();
        }
        tmpUp.cross(tmpToHead, tmpRight).normalize();

        tmpMat.set([
            tmpRight.x, tmpRight.y, tmpRight.z, 0,
            tmpUp.x, tmpUp.y, tmpUp.z, 0,
            tmpToHead.x, tmpToHead.y, tmpToHead.z, 0,
            0, 0, 0, 1
        ]);
        tmpRot.setFromMat4(tmpMat);

        const parent = this.cameraEntity.parent;
        if (parent) {
            tmpParentInvMat.copy(parent.getWorldTransform()).invert();
            tmpParentInvMat.transformPoint(tmpMapPos, this.pinnedLocalPos);
            tmpParentInvRot.copy(parent.getRotation()).invert();
            this.pinnedLocalRot.copy(tmpParentInvRot).mul(tmpRot);
            this.pinnedHasParent = true;
        } else {
            this.pinnedLocalPos.copy(tmpMapPos);
            this.pinnedLocalRot.copy(tmpRot);
            this.pinnedHasParent = false;
        }

        this.pinnedOpen = true;
        this.shown = true;
        this.forceRedraw = true;
        if (this.rootEntity) {
            this.rootEntity.setPosition(tmpMapPos);
            this.rootEntity.setRotation(tmpRot);
            this.rootEntity.enabled = true;
        }
    }

    closeFront() {
        this.pinnedOpen = false;
        this.shown = false;
        this.movingPinned = false;
        this.moveGrabViaPoke = false;
        this.moveGrabViaGrip = false;
        this.hoveringHeader = false;
        this.pinchZoomActive = false;
        this.forceRedraw = true;
        if (this.rootEntity) this.rootEntity.enabled = false;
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
            this.mapCamY = camY;
            this.orthoCamEntity.setPosition(cx, camY, cz);
            this.orthoCamEntity.setEulerAngles(-90, 0, 0);
            const camComp = this.orthoCamEntity.camera;
            if (camComp) {
                camComp.orthoHeight = halfSpan;
                camComp.nearClip = 0.1;
                camComp.farClip = spanY + topMargin * 2 + 50;
                camComp.renderTarget = this.photoRenderTarget;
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
        this.detailState = 'idle';
        this.detailCapturedVp = null;
        this.detailTargetVp = null;
        this.detailFastCaptured = false;
        this.detailLastVpKey = '';
        this.activePhotoIsDetail = false;
        this.lastOverviewCheckAt = 0;
        this.lastProgressAt = 0;
        this.buildReadyCount = 0;
        this.buildTotalCount = 0;
        this.pendingCaptureEntities = [];
        this.pendingCaptureHide = [];
        this.trail = [];
        this.shown = false;
        this.pinnedOpen = false;
        this.zoomIndex = 0;
        this.followPlayer = false;
        this.sliceMode = 'auto';
        this.lastAutoIndoors = false;
        this.lastSliceActive = false;
        this.currentSliceCutY = null;
        this.panU = 0.5;
        this.panV = 0.5;
        this.pointerDownInPlot = false;
        this.panningMap = false;
        this.pointerDownPoi = null;
        this.selectingZone = false;
        this.draggingZone = false;
        this.dragStartWorld = null;
        this.dragCurWorld = null;
        this.activeZone = null;
        this.observer.set('xr.preloadZone', '');
        this.lastUvTileX = Number.NaN;
        this.forceRedraw = true;
    }

    reset() {
        this.unbindCaptureHooks();
        this.restoreTempTileVisibility();
        this.shown = false;
        this.pinnedOpen = false;
        if (this.rootEntity) this.rootEntity.enabled = false;
        if (this.orthoCamEntity) this.orthoCamEntity.enabled = false;
        if (this.photoQuad) this.photoQuad.enabled = false;
        this.captureState = 'idle';
        this.detailState = 'idle';
        this.detailCapturedVp = null;
        this.detailTargetVp = null;
        this.detailFastCaptured = false;
        this.detailLastVpKey = '';
        this.activePhotoIsDetail = false;
        this.buildReadyCount = 0;
        this.buildTotalCount = 0;
        this.pendingCaptureEntities = [];
        this.pendingCaptureHide = [];
        this.trail = [];
        this.poiHitboxes = [];
        this.buttonHitboxes = [];
        this.hoveredPoiId = null;
        this.hoveredButtonId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        this.wasTriggerHeld = false;
        this.wasGripHeld = false;
        this.wasFingerPoking = false;
        this.movingPinned = false;
        this.moveGrabViaPoke = false;
        this.moveGrabViaGrip = false;
        this.hoveringHeader = false;
        this.pinchZoomActive = false;
        this.panU = 0.5;
        this.panV = 0.5;
        this.pointerDownInPlot = false;
        this.panningMap = false;
        this.pointerDownPoi = null;
        this.selectingZone = false;
        this.draggingZone = false;
        this.dragStartWorld = null;
        this.dragCurWorld = null;
        this.activeZone = null;
        this.observer.set('xr.preloadZone', '');
        this.lastUvTileX = Number.NaN;
    }

    private readonly onCapturePreRender = () => {
        if (this.disposed || !this.orthoCamEntity) return;
        const capturingBase = this.captureState === 'capturing';
        const capturingDetail = !capturingBase && this.detailState === 'capturing' && !!this.detailTargetVp;
        if (!capturingBase && !capturingDetail) return;

        const camComp = this.orthoCamEntity.camera;
        if (capturingDetail && this.detailTargetVp && camComp) {
            const d = this.detailTargetVp;
            const spanX = this.mapMaxX - this.mapMinX;
            const spanZ = this.mapMaxZ - this.mapMinZ;
            const cx = this.mapMinX + (d.uMin + d.viewSize * 0.5) * spanX;
            const cz = this.mapMinZ + (d.vMin + d.viewSize * 0.5) * spanZ;
            const halfSpan = Math.max(spanX, spanZ) * 0.5 * d.viewSize;
            if (d.sliceY !== null) {
                // Horizontal architectural floor slice slightly above avatar eyes: hardware nearClip
                // cleanly cuts away roofs, domes, and upper stories while showing walls & doorways.
                const units = 1 / Math.max(1e-6, this.lastMetersPerSceneUnit);
                const camY = Math.max(this.mapCamY, d.sliceY + 2.0 * units);
                this.orthoCamEntity.setPosition(cx, camY, cz);
                camComp.nearClip = Math.max(0.1, camY - d.sliceY);
                camComp.farClip = camComp.nearClip + Math.max(12.0 * units, 12);
            } else {
                this.orthoCamEntity.setPosition(cx, this.mapCamY, cz);
                camComp.nearClip = 0.1;
                camComp.farClip = 2000;
            }
            this.orthoCamEntity.setEulerAngles(-90, 0, 0);
            camComp.orthoHeight = halfSpan;
            // Always render into the offscreen back buffer (never the texture currently shown on photoQuad)
            // so updating detail tiles never causes a WebGL texture-feedback blink or 1-frame UV jump.
            const backIdx = 1 - this.detailFrontIndex;
            camComp.renderTarget = this.detailRenderTargets[backIdx] ?? this.detailRenderTargets[0] ?? null;
        } else if (capturingBase && camComp) {
            const cx = (this.mapMinX + this.mapMaxX) * 0.5;
            const cz = (this.mapMinZ + this.mapMaxZ) * 0.5;
            const halfSpan = Math.max(this.mapMaxX - this.mapMinX, this.mapMaxZ - this.mapMinZ) * 0.5;
            this.orthoCamEntity.setPosition(cx, this.mapCamY, cz);
            this.orthoCamEntity.setEulerAngles(-90, 0, 0);
            camComp.nearClip = 0.1;
            camComp.farClip = 2000;
            camComp.orthoHeight = halfSpan;
            camComp.renderTarget = this.photoRenderTarget;
        }

        // Isolate map tile capture onto `captureLayer` (never rendered by the main VR stereo camera)
        // so the main scene NEVER hides or flashes a single tile during 1-frame ortho re-captures.
        const useIsolatedLayer = !!this.captureLayer && this.pendingCaptureEntities.length > 0;
        if (camComp) {
            camComp.layers = useIsolatedLayer ? [this.captureLayer!.id] : [LAYERID_WORLD];
        }

        const entityRestore: Array<{ entity: Entity; wasEnabled: boolean }> = [];
        const renderRestore: Array<{ rc: RenderComponent; layers: number[] }> = [];
        const lightRestore: Array<{ light: LightComponent; layers: number[] }> = [];
        const fadeRestore: Array<{ mi: MeshInstance; prev: unknown }> = [];

        if (useIsolatedLayer && this.captureLayer) {
            const capLayerId = this.captureLayer.id;
            const seenEntities = new Set<Entity>();
            for (let i = 0; i < this.pendingCaptureEntities.length; i++) {
                const entity = this.pendingCaptureEntities[i];
                if (!entity.parent || seenEntities.has(entity)) continue;
                seenEntities.add(entity);
                const wasEnabled = entity.enabled;
                const renders = entity.findComponents('render') as RenderComponent[];
                for (let r = 0; r < renders.length; r++) {
                    const rc = renders[r];
                    const oldLayers = [...rc.layers];
                    renderRestore.push({ rc, layers: oldLayers });
                    // If already visible in VR, keep LAYERID_WORLD so the main stereo camera sees it
                    // unchanged; if offscreen, render ONLY on captureLayer so VR never sees extra tiles.
                    rc.layers = wasEnabled ?
                        (oldLayers.includes(capLayerId) ? oldLayers : [...oldLayers, capLayerId]) :
                        [capLayerId];
                    // Force any mid-crossfade tile to 100% opaque during the 1-frame ortho capture
                    // so Bayer 4x4 dither discard never bakes black checkerboard holes into the map.
                    const mis = rc.meshInstances;
                    for (let m = 0; m < mis.length; m++) {
                        const mi = mis[m];
                        const fadeParam = mi.getParameter('tileLodFade') as { data?: Float32Array | number[] } | undefined;
                        if (fadeParam && fadeParam.data !== undefined) {
                            fadeRestore.push({ mi, prev: fadeParam.data });
                            mi.setParameter('tileLodFade', [1, 0]);
                        }
                    }
                }
                if (!wasEnabled) {
                    entityRestore.push({ entity, wasEnabled });
                    entity.enabled = true;
                }
            }
            const lights = this.app.root.findComponents('light') as LightComponent[];
            for (let l = 0; l < lights.length; l++) {
                const light = lights[l];
                if (!light.enabled) continue;
                const oldLayers = [...light.layers];
                if (!oldLayers.includes(capLayerId)) {
                    lightRestore.push({ light, layers: oldLayers });
                    light.layers = [...oldLayers, capLayerId];
                }
            }
        }

        this.tempEnabledRestore = entityRestore;
        this.tempRenderLayersRestore = renderRestore;
        this.tempLightLayersRestore = lightRestore;
        this.tempFadeRestore = fadeRestore;
        this.orthoCamEntity.enabled = true;
    };

    private readonly onCapturePostRender = () => {
        const capturingBase = this.captureState === 'capturing';
        const capturingDetail = !capturingBase && this.detailState === 'capturing';
        if (!capturingBase && !capturingDetail) return;

        if (this.orthoCamEntity) this.orthoCamEntity.enabled = false;
        this.restoreTempTileVisibility();
        this.pendingCaptureEntities = [];
        this.pendingCaptureHide = [];

        if (capturingBase) {
            if (this.photoQuad && !this.disposed) this.photoQuad.enabled = true;
            this.captureState = 'done';
        } else if (capturingDetail) {
            if (this.detailTargetVp) {
                // Atomically flip the completed back buffer to front and sync UVs immediately.
                this.detailFrontIndex = 1 - this.detailFrontIndex;
                this.detailCapturedVp = { ...this.detailTargetVp };
                this.lastUvTileX = Number.NaN;
                if (this.lastViewport) {
                    this.syncPhotoUvTransform(this.lastViewport);
                }
                this.forceRedraw = true;
            }
            if (this.detailCaptureFinal) {
                this.detailState = 'idle';
                this.detailTargetVp = null;
            } else {
                this.detailState = 'building';
            }
        }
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
        for (let i = 0; i < this.tempFadeRestore.length; i++) {
            const item = this.tempFadeRestore[i];
            item.mi.setParameter('tileLodFade', item.prev as number[]);
        }
        this.tempFadeRestore = [];
        for (let i = 0; i < this.tempLightLayersRestore.length; i++) {
            const item = this.tempLightLayersRestore[i];
            if (item.light.entity?.parent) {
                item.light.layers = item.layers;
            }
        }
        this.tempLightLayersRestore = [];
        for (let i = 0; i < this.tempRenderLayersRestore.length; i++) {
            const item = this.tempRenderLayersRestore[i];
            if (item.rc.entity?.parent) {
                item.rc.layers = item.layers;
            }
        }
        this.tempRenderLayersRestore = [];
        for (const item of this.tempEnabledRestore) {
            if (item.entity.parent) {
                item.entity.enabled = item.wasEnabled;
            }
        }
        this.tempEnabledRestore = [];
    }

    /**
     * Trigger the 1-frame orthographic capture (with full coarse tileset coverage),
     * record walked trail, display map on look-down or front-open mode, and handle
     * zoom / GTA follow / scale bar / POI teleport clicks and pokes.
     *
     * @param allowDisplay - True in VR mode (outside gallery wall).
     * @param interactive - True when no higher-priority UI panel is capturing the pointer.
     * @param rightSource - Right controller or tracked hand for pointing/poking buttons & POIs.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @param _probeSurface - Unused (kept for controller interface compatibility).
     * @param leftSource - Optional off-hand controller / tracked hand (enables two-hand pinch-to-zoom).
     * @param aimStickY - Dominant controller thumbstick Y axis (`-1` push forward/up = zoom in, `+1` back/down = zoom out).
     * @returns True when the right hand/controller is interacting with the map (suppresses floor teleport).
     */
    update(
        allowDisplay: boolean,
        interactive: boolean,
        rightSource: XrInputSource | null,
        metersPerSceneUnit: number,
        rigScale: number,
        _probeSurface?: WalkSurfaceProbeFn,
        leftSource: XrInputSource | null = null,
        aimStickY = 0
    ): boolean {
        if (this.disposed || !this.initialized || !this.rootEntity || !this.photoQuad || !this.hudQuad) return false;

        // On-demand top-down map builder: begins streaming the complete uniform cover the first
        // time the user opens or looks down at the map, showing an animated preloader until ready.
        if (this.captureState === 'idle' && (this.shown || this.pinnedOpen) && this.orthoCamEntity) {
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
                    const stalled = nowMs - this.lastProgressAt >= 20000;
                    if (!overview.pending || stalled) {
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

        if (!allowDisplay || (!this.enabled && !this.pinnedOpen)) {
            this.shown = false;
            this.rootEntity.enabled = false;
            this.hoveredPoiId = null;
            this.hoveredButtonId = null;
            this.cursorX = -1;
            this.cursorY = -1;
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.wasFingerPoking = false;
            this.movingPinned = false;
            this.moveGrabViaPoke = false;
            this.moveGrabViaGrip = false;
            this.hoveringHeader = false;
            this.pinchZoomActive = false;
            this.draggingZone = false;
            this.dragStartWorld = null;
            this.dragCurWorld = null;
            return false;
        }

        tmpForward.copy(this.cameraEntity.forward);
        if (this.pinnedOpen) {
            this.shown = true;
        } else if (this.enabled) {
            if (!this.shown && tmpForward.y <= LOOK_DOWN_SHOW_Y) {
                this.shown = true;
            } else if (this.shown && tmpForward.y >= LOOK_DOWN_HIDE_Y) {
                this.shown = false;
            }
        } else {
            this.shown = false;
        }

        this.rootEntity.enabled = this.shown;
        if (!this.shown) {
            this.hoveredPoiId = null;
            this.hoveredButtonId = null;
            this.cursorX = -1;
            this.cursorY = -1;
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.wasFingerPoking = false;
            this.movingPinned = false;
            this.moveGrabViaPoke = false;
            this.moveGrabViaGrip = false;
            this.hoveringHeader = false;
            this.pinchZoomActive = false;
            this.draggingZone = false;
            this.dragStartWorld = null;
            this.dragCurWorld = null;
            return false;
        }

        tmpFlatFwd.set(tmpForward.x, 0, tmpForward.z);
        if (tmpFlatFwd.lengthSq() < 1e-5) {
            tmpFlatFwd.set(0, 0, -1);
        } else {
            tmpFlatFwd.normalize();
        }

        if (this.pinnedOpen) {
            // Ride rigidly in vrOrigin-local space so walking and snap-turns keep the map
            // steady like a GTA minimap tablet (zero ping-pong lag), while head rotation
            // lets the user look around the monument freely.
            const parent = this.cameraEntity.parent;
            if (parent && this.pinnedHasParent) {
                parent.getWorldTransform().transformPoint(this.pinnedLocalPos, tmpMapPos);
                tmpRot.copy(parent.getRotation()).mul(this.pinnedLocalRot);
                this.rootEntity.setPosition(tmpMapPos);
                this.rootEntity.setRotation(tmpRot);
            } else {
                this.rootEntity.setPosition(this.pinnedLocalPos);
                this.rootEntity.setRotation(this.pinnedLocalRot);
            }
        } else {
            // Look-down Indiana Jones field map: comfortably below the chin, within easy finger-poke reach.
            tmpMapPos.copy(tmpHeadPos).addScaled(tmpFlatFwd, 0.32 * rigScale);
            tmpMapPos.y -= 0.44 * rigScale;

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
        }

        const w = MAP_WORLD_WIDTH_M * rigScale;
        const h = w * MAP_ASPECT;
        this.hudQuad.setLocalPosition(0, 0, 0.001 * rigScale);
        this.hudQuad.setLocalScale(w, 1, h);

        const plotSize = (MAP_PLOT_INNER / MAP_CANVAS_W) * w;
        const plotCenterCanvasY = MAP_PLOT_TOP + MAP_PLOT_INNER * 0.5;
        const plotOffsetY = (0.5 - plotCenterCanvasY / MAP_CANVAS_H) * h;
        this.photoQuad.setLocalPosition(0, plotOffsetY, 0);
        this.photoQuad.setLocalScale(plotSize, 1, plotSize);

        const viewport = this.computeViewport(tmpHeadPos);
        this.computeFloorSliceCutY(tmpHeadPos, metersPerSceneUnit);
        this.updateAdaptiveDetailCapture(viewport);
        this.syncPhotoUvTransform(viewport);

        // Interactive map buttons & POI teleport via direct finger poke OR ray + trigger/pinch.
        let pointingAtMap = false;
        let pokedNow = false;
        const prevHoveredPoiId = this.hoveredPoiId;
        const prevHoveredButtonId = this.hoveredButtonId;
        const prevHoveringHeader = this.hoveringHeader;
        this.hoveredPoiId = null;
        this.hoveredButtonId = null;
        this.hoveringHeader = false;
        this.cursorX = -1;
        this.cursorY = -1;
        this.pokeProximity = null;

        if (interactive) {
            const leftHandPinch = this.getHandPinchPoint(leftSource, tmpLeftPinch);
            const rightHandPinch = this.getHandPinchPoint(rightSource, tmpRightPinch);
            const bothHandsPinching = leftHandPinch && rightHandPinch;

            if (bothHandsPinching) {
                const distM = tmpLeftPinch.distance(tmpRightPinch) / Math.max(1e-4, rigScale);
                if (!this.pinchZoomActive) {
                    this.pinchZoomActive = true;
                    this.pinchZoomAnchorDist = Math.max(0.04, distM);
                    this.pinchZoomAnchorIndex = this.zoomIndex;
                    this.pointerDownInPlot = false;
                    this.panningMap = false;
                    this.pointerDownPoi = null;
                    this.draggingZone = false;
                    this.movingPinned = false;
                    this.moveGrabViaPoke = false;
                    this.moveGrabViaGrip = false;
                } else {
                    const ratio = Math.max(0.05, distM) / Math.max(0.04, this.pinchZoomAnchorDist);
                    const steps = Math.round(Math.log(ratio) / Math.log(1.38));
                    const maxZoomIdx = this.getZoomLevels().length - 1;
                    const nextIdx = Math.max(0, Math.min(maxZoomIdx, this.pinchZoomAnchorIndex + steps));
                    if (nextIdx !== this.zoomIndex) {
                        this.zoomIndex = nextIdx;
                        if (this.zoomIndex === 0) {
                            this.followPlayer = false;
                            this.panU = 0.5;
                            this.panV = 0.5;
                        }
                        this.playPokeClick();
                        this.forceRedraw = true;
                    }
                }
                pointingAtMap = true;
            } else {
                this.pinchZoomActive = false;
            }

            const triggerBtn = rightSource?.gamepad?.buttons?.[0];
            const triggerHeld = !!rightSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5));
            const gripBtn = rightSource?.gamepad?.buttons?.[1];
            const gripHeld = !rightSource?.hand && (!!rightSource?.squeezing || (!!gripBtn && (gripBtn.pressed || gripBtn.value > 0.5)));

            // While dragging the pinned tablet in space, update its vrOrigin-local position smoothly.
            if (this.movingPinned && this.pinnedOpen && this.rootEntity) {
                if (this.moveGrabViaGrip && (!gripHeld || !rightSource)) {
                    this.movingPinned = false;
                    this.moveGrabViaGrip = false;
                    this.forceRedraw = true;
                } else if (this.moveGrabViaPoke && !rightSource?.hand?.tracking) {
                    this.movingPinned = false;
                    this.moveGrabViaPoke = false;
                    this.forceRedraw = true;
                } else if (!this.moveGrabViaPoke && !this.moveGrabViaGrip && (!triggerHeld || !rightSource)) {
                    this.movingPinned = false;
                    this.forceRedraw = true;
                } else if (rightSource) {
                    if (this.moveGrabViaPoke && rightSource.hand?.tracking) {
                        const tip = rightSource.hand.getJointById('index-finger-tip');
                        const tipPos = tip?.getPosition();
                        if (tipPos) {
                            tmpGrabWorld.copy(tipPos).add(this.moveGrabOffset);
                            this.applyPinnedWorldPosition(tmpGrabWorld, rigScale);
                        }
                    } else {
                        const rayOrigin = getScaledRayOrigin(rightSource, this.cameraEntity, tmpRayOrigin);
                        tmpGrabWorld.copy(rayOrigin).addScaled(rightSource.getDirection(), this.moveGrabDist).add(this.moveGrabOffset);
                        this.applyPinnedWorldPosition(tmpGrabWorld, rigScale);
                    }
                    pointingAtMap = true;
                }
            }

            const poke = this.pinchZoomActive ? null : this.checkFingerPoke(rightSource, w, h, rigScale);
            if (poke && !this.movingPinned) {
                pointingAtMap = true;
                this.cursorX = poke.canvasX;
                this.cursorY = poke.canvasY;
                this.pokeProximity = poke.proximity;
                const hitBtn = this.findButtonAt(poke.canvasX, poke.canvasY);
                const overHeader = this.pinnedOpen && !hitBtn && this.isInsideHeaderBar(poke.canvasX, poke.canvasY);
                this.hoveringHeader = overHeader;
                const hitPoi = (hitBtn || overHeader || this.selectingZone) ? null : this.findPoiAt(poke.canvasX, poke.canvasY);
                this.hoveredButtonId = hitBtn?.id ?? null;
                this.hoveredPoiId = hitPoi?.poi.id ?? null;

                if (overHeader && poke.pressed && !this.wasFingerPoking && rightSource?.hand?.tracking) {
                    const tipPos = rightSource.hand.getJointById('index-finger-tip')?.getPosition();
                    if (tipPos && this.rootEntity) {
                        pokedNow = true;
                        this.wasFingerPoking = true;
                        this.movingPinned = true;
                        this.moveGrabViaPoke = true;
                        this.moveGrabViaGrip = false;
                        this.moveGrabOffset.sub2(this.rootEntity.getPosition(), tipPos);
                        this.playPokeClick();
                        this.forceRedraw = true;
                    }
                } else if (this.selectingZone && !hitBtn && this.isInsidePlot(poke.canvasX, poke.canvasY)) {
                    if (poke.pressed && !this.wasFingerPoking) {
                        pokedNow = true;
                        this.wasFingerPoking = true;
                        this.playPokeClick();
                        const pt = this.mapToWorld(poke.canvasX, poke.canvasY, viewport);
                        this.draggingZone = true;
                        this.dragStartWorld = pt;
                        this.dragCurWorld = pt;
                        this.forceRedraw = true;
                    } else if (this.draggingZone && !poke.released) {
                        this.dragCurWorld = this.mapToWorld(poke.canvasX, poke.canvasY, viewport);
                        this.forceRedraw = true;
                    } else if (poke.released) {
                        this.wasFingerPoking = false;
                        if (this.draggingZone && this.dragStartWorld && this.dragCurWorld) {
                            this.commitPreloadZone(this.dragStartWorld, this.dragCurWorld, metersPerSceneUnit);
                        }
                    }
                } else if (!this.selectingZone && !hitBtn && this.isInsidePlot(poke.canvasX, poke.canvasY)) {
                    if (poke.pressed && !this.wasFingerPoking) {
                        pokedNow = true;
                        this.wasFingerPoking = true;
                        this.beginPlotPan(poke.canvasX, poke.canvasY, viewport, hitPoi?.poi ?? null);
                    } else if (this.pointerDownInPlot && !poke.released) {
                        this.updatePlotPan(poke.canvasX, poke.canvasY, viewport);
                    } else if (poke.released) {
                        this.wasFingerPoking = false;
                        if (this.pointerDownInPlot) {
                            this.endPlotPan(true);
                        }
                    }
                } else if (poke.pressed && !this.wasFingerPoking && hitBtn) {
                    pokedNow = true;
                    this.wasFingerPoking = true;
                    this.playPokeClick();
                    hitBtn.onClick();
                } else if (poke.released) {
                    this.wasFingerPoking = false;
                    if (this.draggingZone && this.dragStartWorld && this.dragCurWorld) {
                        this.commitPreloadZone(this.dragStartWorld, this.dragCurWorld, metersPerSceneUnit);
                    }
                    if (this.pointerDownInPlot) {
                        this.endPlotPan(true);
                    }
                }
            } else if (poke && this.movingPinned && this.moveGrabViaPoke && poke.released) {
                this.movingPinned = false;
                this.moveGrabViaPoke = false;
                this.wasFingerPoking = false;
                this.forceRedraw = true;
            } else if (!this.movingPinned) {
                if (this.draggingZone && this.wasFingerPoking && this.dragStartWorld && this.dragCurWorld) {
                    this.commitPreloadZone(this.dragStartWorld, this.dragCurWorld, metersPerSceneUnit);
                }
                if (this.pointerDownInPlot && this.wasFingerPoking) {
                    this.endPlotPan(false);
                }
                this.wasFingerPoking = false;
            }

            if (!this.pinchZoomActive && !poke && !this.movingPinned && rightSource) {
                const rayOrigin = getScaledRayOrigin(rightSource, this.cameraEntity, tmpRayOrigin);
                const hit = this.intersectMapPlane(rayOrigin, rightSource.getDirection(), w, h);
                if (hit) {
                    pointingAtMap = true;
                    this.cursorX = hit.canvasX;
                    this.cursorY = hit.canvasY;
                    const hitBtn = this.findButtonAt(hit.canvasX, hit.canvasY);
                    const overHeader = this.pinnedOpen && !hitBtn && this.isInsideHeaderBar(hit.canvasX, hit.canvasY);
                    this.hoveringHeader = overHeader;
                    const hitPoi = (hitBtn || overHeader || this.selectingZone || this.panningMap) ? null : this.findPoiAt(hit.canvasX, hit.canvasY);
                    this.hoveredButtonId = hitBtn?.id ?? null;
                    this.hoveredPoiId = hitPoi?.poi.id ?? null;
                    parseCssToColor(parseAccent(this.observer.get('theme.primaryColor')), tmpLaserColor);
                    this.app.drawLine(rayOrigin, hit.worldPoint, tmpLaserColor, true, this.layer ?? undefined);

                    // Grab pinned map anywhere with controller Grip button.
                    if (this.pinnedOpen && gripHeld && !this.wasGripHeld && this.rootEntity) {
                        this.movingPinned = true;
                        this.moveGrabViaPoke = false;
                        this.moveGrabViaGrip = true;
                        this.moveGrabDist = rayOrigin.distance(hit.worldPoint);
                        this.moveGrabOffset.sub2(this.rootEntity.getPosition(), hit.worldPoint);
                        this.pointerDownInPlot = false;
                        this.panningMap = false;
                        this.pointerDownPoi = null;
                        this.forceRedraw = true;
                    }
                }
            }

            if (!this.pinchZoomActive && !this.movingPinned && !pokedNow && !poke) {
                if (this.pinnedOpen && this.hoveringHeader && triggerHeld && !this.wasTriggerHeld && rightSource && this.rootEntity) {
                    const rayOrigin = getScaledRayOrigin(rightSource, this.cameraEntity, tmpRayOrigin);
                    const hit = this.intersectMapPlane(rayOrigin, rightSource.getDirection(), w, h);
                    if (hit) {
                        this.movingPinned = true;
                        this.moveGrabViaPoke = false;
                        this.moveGrabViaGrip = false;
                        this.moveGrabDist = rayOrigin.distance(hit.worldPoint);
                        this.moveGrabOffset.sub2(this.rootEntity.getPosition(), hit.worldPoint);
                        this.forceRedraw = true;
                    }
                } else if (this.selectingZone && pointingAtMap && !this.hoveredButtonId && this.isInsidePlot(this.cursorX, this.cursorY)) {
                    if (triggerHeld && !this.wasTriggerHeld) {
                        const pt = this.mapToWorld(this.cursorX, this.cursorY, viewport);
                        this.draggingZone = true;
                        this.dragStartWorld = pt;
                        this.dragCurWorld = pt;
                        this.forceRedraw = true;
                    } else if (this.draggingZone && triggerHeld) {
                        this.dragCurWorld = this.mapToWorld(this.cursorX, this.cursorY, viewport);
                        this.forceRedraw = true;
                    }
                } else if (this.draggingZone && triggerHeld && pointingAtMap) {
                    this.dragCurWorld = this.mapToWorld(this.cursorX, this.cursorY, viewport);
                    this.forceRedraw = true;
                } else if (!this.selectingZone && !this.draggingZone) {
                    if (pointingAtMap && !this.hoveredButtonId && this.isInsidePlot(this.cursorX, this.cursorY) &&
                        triggerHeld && !this.wasTriggerHeld) {
                        const hitPoi = this.hoveredPoiId ? this.poiHitboxes.find(p => p.poi.id === this.hoveredPoiId)?.poi ?? null : null;
                        this.beginPlotPan(this.cursorX, this.cursorY, viewport, hitPoi);
                    } else if (this.pointerDownInPlot && triggerHeld && pointingAtMap) {
                        this.updatePlotPan(this.cursorX, this.cursorY, viewport);
                    }
                }

                if (this.draggingZone && !triggerHeld && this.dragStartWorld && this.dragCurWorld) {
                    this.commitPreloadZone(this.dragStartWorld, this.dragCurWorld, metersPerSceneUnit);
                } else if (this.pointerDownInPlot && !triggerHeld) {
                    this.endPlotPan(false);
                } else if (!this.draggingZone && !this.pointerDownInPlot && pointingAtMap && triggerHeld && !this.wasTriggerHeld) {
                    if (this.hoveredButtonId) {
                        const hitBtn = this.buttonHitboxes.find(b => b.id === this.hoveredButtonId);
                        if (hitBtn) hitBtn.onClick();
                    }
                }
            }

            // Right thumbstick Y zooms map smoothly in/out while pointing at the map tablet.
            if (pointingAtMap && !this.movingPinned && !this.pinchZoomActive && Math.abs(aimStickY) >= 0.45) {
                const nowMs = performance.now();
                if (nowMs - this.lastStickZoomMs >= 260) {
                    this.lastStickZoomMs = nowMs;
                    const maxZoomIdx = this.getZoomLevels().length - 1;
                    const nextIdx = aimStickY < 0 ?
                        Math.min(maxZoomIdx, this.zoomIndex + 1) :
                        Math.max(0, this.zoomIndex - 1);
                    if (nextIdx !== this.zoomIndex) {
                        this.zoomIndex = nextIdx;
                        if (this.zoomIndex === 0) {
                            this.followPlayer = false;
                            this.panU = 0.5;
                            this.panV = 0.5;
                        }
                        this.forceRedraw = true;
                    }
                }
            } else if (Math.abs(aimStickY) < 0.25) {
                this.lastStickZoomMs = 0;
            }

            this.wasTriggerHeld = triggerHeld;
            this.wasGripHeld = gripHeld;
        } else {
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.wasFingerPoking = false;
            this.movingPinned = false;
            this.moveGrabViaPoke = false;
            this.moveGrabViaGrip = false;
            this.pinchZoomActive = false;
            this.draggingZone = false;
            this.dragStartWorld = null;
            this.dragCurWorld = null;
            this.pointerDownInPlot = false;
            this.panningMap = false;
            this.pointerDownPoi = null;
        }

        const now = performance.now();
        const hoverChanged = prevHoveredPoiId !== this.hoveredPoiId || prevHoveredButtonId !== this.hoveredButtonId || prevHoveringHeader !== this.hoveringHeader;
        const intervalMs = (this.captureState === 'building' || this.activeZone) ? 50 : ((pointingAtMap || this.followPlayer || this.draggingZone || this.panningMap) ? 33 : 66);
        if ((this.forceRedraw || hoverChanged || now - this.lastDrawTime >= intervalMs) && this.ctx && this.hudTexture) {
            this.forceRedraw = false;
            this.lastDrawTime = now;
            const liveViewport = this.computeViewport(tmpHeadPos);
            this.computeFloorSliceCutY(tmpHeadPos, metersPerSceneUnit);
            this.syncPhotoUvTransform(liveViewport);
            this.renderHud(this.ctx, tmpHeadPos, tmpFlatFwd, metersPerSceneUnit, liveViewport);
            this.hudTexture.upload();
        }

        return pointingAtMap;
    }

    private clampPan(u: number, v: number, zoom: number): { u: number; v: number } {
        if (zoom <= 1) return { u: 0.5, v: 0.5 };
        const half = 0.5 / zoom;
        return {
            u: Math.max(half, Math.min(1 - half, u)),
            v: Math.max(half, Math.min(1 - half, v))
        };
    }

    private beginPlotPan(cx: number, cy: number, vp: MapViewport, poi: XrPoiTarget | null) {
        this.pointerDownInPlot = true;
        this.pointerDownCanvasX = cx;
        this.pointerDownCanvasY = cy;
        this.pointerDownPanU = vp.uMin + vp.viewSize * 0.5;
        this.pointerDownPanV = vp.vMin + vp.viewSize * 0.5;
        this.pointerDownPoi = poi;
        this.panningMap = false;
    }

    private updatePlotPan(cx: number, cy: number, vp: MapViewport) {
        const dx = cx - this.pointerDownCanvasX;
        const dy = cy - this.pointerDownCanvasY;
        if (!this.panningMap && Math.hypot(dx, dy) >= 10) {
            this.panningMap = true;
            this.pointerDownPoi = null;
            if (this.zoomIndex > 0) {
                this.followPlayer = false;
            }
        }
        if (this.panningMap && this.zoomIndex > 0) {
            const nextU = this.pointerDownPanU - (dx / MAP_PLOT_INNER) * vp.viewSize;
            const nextV = this.pointerDownPanV - (dy / MAP_PLOT_INNER) * vp.viewSize;
            const clamped = this.clampPan(nextU, nextV, vp.zoom);
            this.panU = clamped.u;
            this.panV = clamped.v;
            this.forceRedraw = true;
        }
    }

    private endPlotPan(playClick: boolean) {
        const tapPoi = !this.panningMap ? this.pointerDownPoi : null;
        this.pointerDownInPlot = false;
        this.panningMap = false;
        this.pointerDownPoi = null;
        if (tapPoi) {
            if (playClick) this.playPokeClick();
            this.triggerPoiTeleport(tapPoi);
        }
    }

    /**
     * Build a dynamic power-of-two zoom ladder scaled to human avatar dimensions rather than
     * stopping at a fixed 8x of the full site: huge multi-kilometer scenes automatically extend
     * up to 16x..256x so the user can always zoom down to ~8 m (~4.5x avatar height).
     *
     * @returns Ordered zoom multipliers starting at `1`.
     */
    private getZoomLevels(): number[] {
        const rawUnitScale = Number(this.observer.get('measure.unitScale') ?? 1);
        const metersPerUnit = Number.isFinite(rawUnitScale) && rawUnitScale > 0 ? rawUnitScale : 1;
        const fullSpanM = Math.max(1, this.mapMaxX - this.mapMinX, this.mapMaxZ - this.mapMinZ) * metersPerUnit;
        const spanKey = Math.round(fullSpanM * 10);
        if (spanKey !== this.cachedZoomSpanKey) {
            this.cachedZoomSpanKey = spanKey;
            const levels: number[] = [...MAP_MIN_ZOOM_LEVELS];
            while (
                levels[levels.length - 1] < MAP_MAX_ZOOM_FACTOR &&
                fullSpanM / levels[levels.length - 1] > MAP_MIN_AVATAR_SPAN_M
            ) {
                levels.push(levels[levels.length - 1] * 2);
            }
            this.cachedZoomLevels = levels;
            if (this.zoomIndex >= levels.length) {
                this.zoomIndex = levels.length - 1;
            }
        }
        return this.cachedZoomLevels;
    }

    /**
     * Pick an avatar-scale zoom index (~24 m visible span) when engaging "Follow Me" from a wide
     * overview so huge archaeological sites immediately frame the user's immediate surroundings.
     *
     * @returns Recommended zoom index (at least `1`).
     */
    private getFollowZoomIndex(): number {
        const levels = this.getZoomLevels();
        const rawUnitScale = Number(this.observer.get('measure.unitScale') ?? 1);
        const metersPerUnit = Number.isFinite(rawUnitScale) && rawUnitScale > 0 ? rawUnitScale : 1;
        const fullSpanM = Math.max(1, this.mapMaxX - this.mapMinX, this.mapMaxZ - this.mapMinZ) * metersPerUnit;
        let bestIdx = 1;
        for (let i = 1; i < levels.length; i++) {
            bestIdx = i;
            if (fullSpanM / levels[i] <= MAP_FOLLOW_AVATAR_SPAN_M * 1.25) {
                break;
            }
        }
        return Math.min(levels.length - 1, Math.max(1, bestIdx));
    }

    private computeViewport(headPos: Vec3): MapViewport {
        const levels = this.getZoomLevels();
        const clampedIdx = Math.max(0, Math.min(levels.length - 1, this.zoomIndex));
        this.zoomIndex = clampedIdx;
        const zoom = levels[clampedIdx] ?? 1;
        const viewSize = 1 / zoom;
        if (this.followPlayer) {
            const spanX = Math.max(1e-5, this.mapMaxX - this.mapMinX);
            const spanZ = Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
            const playerU = (headPos.x - this.mapMinX) / spanX;
            const playerV = (headPos.z - this.mapMinZ) / spanZ;
            this.panU = playerU;
            this.panV = playerV;
            return {
                zoom,
                viewSize,
                uMin: playerU - viewSize * 0.5,
                vMin: playerV - viewSize * 0.5
            };
        }
        const clamped = this.clampPan(this.panU, this.panV, zoom);
        this.panU = clamped.u;
        this.panV = clamped.v;
        return {
            zoom,
            viewSize,
            uMin: clamped.u - viewSize * 0.5,
            vMin: clamped.v - viewSize * 0.5
        };
    }

    private computeFloorSliceCutY(headPos: Vec3, metersPerSceneUnit: number): number | null {
        this.lastMetersPerSceneUnit = Math.max(1e-6, metersPerSceneUnit);
        const autoIndoors = this.observer.get('xr.insideBuilding') === true ||
            this.observer.get('xr.autoInteriorActive') === true;
        // Crossing a building threshold (entering or exiting) hands control back to automatic
        // slice detection so leaving a building always restores the normal roof/site map.
        if (autoIndoors !== this.lastAutoIndoors) {
            this.lastAutoIndoors = autoIndoors;
            if ((autoIndoors && this.sliceMode === 'on') || (!autoIndoors && this.sliceMode !== 'auto')) {
                this.sliceMode = 'auto';
            }
        }
        const active = this.sliceMode === 'on' || (this.sliceMode === 'auto' && autoIndoors);
        if (active !== this.lastSliceActive) {
            this.lastSliceActive = active;
            this.forceRedraw = true;
        }
        if (!active) {
            this.currentSliceCutY = null;
            return null;
        }
        // Slice ~25 cm above avatar eye level (~1.90 m above floor): cuts ceilings & upper stories
        // while keeping doorway openings and interior partition walls clearly legible.
        const units = 1 / this.lastMetersPerSceneUnit;
        const cutY = headPos.y + 0.25 * units;
        this.currentSliceCutY = cutY;
        return cutY;
    }

    private isDetailCoverValid(
        cap: DetailCaptureVp | null,
        vp: MapViewport,
        forRendering: boolean
    ): boolean {
        const desiredSliceY = this.currentSliceCutY;
        if (!cap) return false;
        if (vp.zoom <= 1.01 && desiredSliceY === null) return false;
        // Slice mode mismatch (sliced vs roof view) or vertical floor change on stairs.
        if ((cap.sliceY === null) !== (desiredSliceY === null)) return false;
        if (cap.sliceY !== null && desiredSliceY !== null) {
            const units = 1 / Math.max(1e-6, this.lastMetersPerSceneUnit);
            const maxVerticalDrift = (forRendering ? 1.8 : 0.75) * units;
            if (Math.abs(cap.sliceY - desiredSliceY) > maxVerticalDrift) return false;
        }
        // When checking whether to trigger a proactive offscreen back-buffer capture (`!forRendering`),
        // require a 15% inner safety margin so a fresh capture completes BEFORE the player reaches
        // the border and the front buffer never falls back to the coarse 1x overview.
        const margin = (forRendering || vp.zoom <= 1.01) ? -Math.min(1e-3, vp.viewSize * 0.02) : (vp.viewSize * 0.15);
        const contains = vp.uMin >= cap.uMin + margin &&
            vp.vMin >= cap.vMin + margin &&
            vp.uMin + vp.viewSize <= cap.uMin + cap.viewSize - margin &&
            vp.vMin + vp.viewSize <= cap.vMin + cap.viewSize - margin;
        if (!contains) return false;
        const maxRatio = forRendering ? 2.25 : 2.05;
        const minRatio = forRendering ? 0.5 : 0.85;
        return cap.viewSize <= vp.viewSize * maxRatio && cap.viewSize >= vp.viewSize * minRatio;
    }

    /**
     * Seamless double-buffered top-down detail refinement when zoomed in (`>= 2x`) or when
     * indoor horizontal Floor Slice is active: renders a fresh 1024x1024 orthographic texture into
     * the offscreen back buffer and atomically swaps it to front.
     *
     * @param vp - Active normalized map viewport.
     */
    private updateAdaptiveDetailCapture(vp: MapViewport) {
        if (this.captureState !== 'done' || !this.orthoCamEntity || this.detailRenderTargets.length < 2) return;
        if (this.detailState === 'capturing') return;

        const desiredSliceY = this.currentSliceCutY;
        if (vp.zoom <= 1.01 && desiredSliceY === null) {
            if (this.detailState === 'building') {
                this.detailState = 'idle';
                this.detailTargetVp = null;
            }
            return;
        }

        if (this.panningMap || this.draggingZone) {
            this.detailVpChangedAt = performance.now();
            return;
        }

        const sliceBucket = desiredSliceY !== null ?
            Math.round(desiredSliceY * this.lastMetersPerSceneUnit * 2) :
            'off';
        const vpKey = `${vp.zoom}|${Math.round(vp.uMin * vp.zoom * 20)}|${Math.round(vp.vMin * vp.zoom * 20)}|${sliceBucket}`;
        const nowMs = performance.now();
        if (vpKey !== this.detailLastVpKey) {
            this.detailLastVpKey = vpKey;
            this.detailVpChangedAt = nowMs;
            if (this.detailState === 'building' && !this.isDetailCoverValid(this.detailTargetVp, vp, true)) {
                this.detailState = 'idle';
                this.detailTargetVp = null;
            }
        }

        if (this.detailState === 'idle') {
            if (this.isDetailCoverValid(this.detailCapturedVp, vp, false)) return;
            const sliceSwitched = (this.detailCapturedVp?.sliceY === null) !== (desiredSliceY === null);
            // In "Follow Me" mode or right after toggling Floor Slice, kick off the offscreen
            // back-buffer capture immediately with zero settle lag.
            const settleDelayMs = (this.followPlayer || sliceSwitched) ? 0 : 180;
            if (nowMs - this.detailVpChangedAt < settleDelayMs) return;

            const padFactor = vp.zoom >= 4 ? 1.85 : (vp.zoom > 1.01 ? 1.4 : 1);
            const capSize = Math.min(1, vp.viewSize * padFactor);
            const centerU = vp.uMin + vp.viewSize * 0.5;
            const centerV = vp.vMin + vp.viewSize * 0.5;
            const uMin = Math.max(0, Math.min(1 - capSize, centerU - capSize * 0.5));
            const vMin = Math.max(0, Math.min(1 - capSize, centerV - capSize * 0.5));
            this.detailTargetVp = { uMin, vMin, viewSize: capSize, sliceY: desiredSliceY };
            this.detailState = 'building';
            this.detailFastCaptured = false;
            this.detailLastPollAt = 0;
            this.detailBuildStartedAt = nowMs;
        }

        if (this.detailState === 'building' && this.detailTargetVp) {
            if (nowMs - this.detailLastPollAt < 200) return;
            this.detailLastPollAt = nowMs;

            const d = this.detailTargetVp;
            const spanX = this.mapMaxX - this.mapMinX;
            const spanZ = this.mapMaxZ - this.mapMinZ;
            const region: XrMapRegion = {
                minX: this.mapMinX + d.uMin * spanX,
                maxX: this.mapMinX + (d.uMin + d.viewSize) * spanX,
                minZ: this.mapMinZ + d.vMin * spanZ,
                maxZ: this.mapMinZ + (d.vMin + d.viewSize) * spanZ
            };

            const cover = this.getRegionCover?.(region) ?? null;
            if (!cover) {
                // Static non-tileset model: capture 1024x1024 zoomed crop in 1 frame immediately.
                this.pendingCaptureEntities = [];
                this.pendingCaptureHide = [];
                this.detailCaptureFinal = true;
                this.detailState = 'capturing';
                this.bindCaptureHooks();
                return;
            }

            const timedOut = nowMs - this.detailBuildStartedAt >= 10000;
            if (!cover.pending || timedOut) {
                this.pendingCaptureEntities = cover.entities;
                this.pendingCaptureHide = cover.hideEntities ?? [];
                this.detailCaptureFinal = true;
                this.detailState = 'capturing';
                this.bindCaptureHooks();
            } else if (!this.detailFastCaptured && cover.entities.length > 0) {
                // Immediate Pass-1 render from tiles already in RAM while finer tiles finish loading.
                this.detailFastCaptured = true;
                this.pendingCaptureEntities = cover.entities;
                this.pendingCaptureHide = cover.hideEntities ?? [];
                this.detailCaptureFinal = false;
                this.detailState = 'capturing';
                this.bindCaptureHooks();
            }
        }
    }

    /**
     * Sync GPU emissiveMapTiling / Offset on the top-down photo quad, transparently switching to
     * the high-resolution `detailColorTexture` whenever a zoomed capture covers `vp`.
     * Accounts for PlayCanvas StandardMaterial's `uniform1[2] = 1 - tiling.y - offset.y`.
     *
     * @param vp - Active normalized map viewport.
     */
    private syncPhotoUvTransform(vp: MapViewport) {
        if (!this.photoMaterial) return;
        this.lastViewport = vp;
        const frontTex = this.detailColorTextures[this.detailFrontIndex] ?? null;
        const useDetail = !!frontTex && this.isDetailCoverValid(this.detailCapturedVp, vp, true);
        const targetTex = useDetail ? frontTex : this.photoColorTexture;
        let localSize = vp.viewSize;
        let localUMin = vp.uMin;
        let localVMin = vp.vMin;
        if (useDetail && this.detailCapturedVp) {
            const d = this.detailCapturedVp;
            localSize = vp.viewSize / d.viewSize;
            localUMin = (vp.uMin - d.uMin) / d.viewSize;
            localVMin = (vp.vMin - d.vMin) / d.viewSize;
        }

        const isWebGPU = this.app.graphicsDevice.isWebGPU;
        const tileX = localSize;
        const offX = localUMin;
        const tileY = isWebGPU ? localSize : -localSize;
        const offY = isWebGPU ? (1 - localSize - localVMin) : (localSize + localVMin);

        if (
            useDetail === this.activePhotoIsDetail &&
            targetTex === this.activePhotoTexture &&
            Math.abs(tileX - this.lastUvTileX) < 1e-4 &&
            Math.abs(tileY - this.lastUvTileY) < 1e-4 &&
            Math.abs(offX - this.lastUvOffX) < 1e-4 &&
            Math.abs(offY - this.lastUvOffY) < 1e-4
        ) {
            return;
        }
        this.activePhotoIsDetail = useDetail;
        this.activePhotoTexture = targetTex;
        this.lastUvTileX = tileX;
        this.lastUvTileY = tileY;
        this.lastUvOffX = offX;
        this.lastUvOffY = offY;

        this.photoMaterial.emissiveMap = targetTex;
        this.photoMaterial.emissiveMapTiling.set(tileX, tileY);
        this.photoMaterial.emissiveMapOffset.set(offX, offY);
        this.photoMaterial.update();
    }

    private playPokeClick() {
        try {
            const AudioCtor = window.AudioContext ||
                (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
            if (!AudioCtor) return;
            if (!this.pokeAudioCtx) {
                this.pokeAudioCtx = new AudioCtor();
            }
            const ctx = this.pokeAudioCtx;
            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }
            const now = ctx.currentTime;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(920, now);
            osc.frequency.exponentialRampToValueAtTime(420, now + 0.018);
            gain.gain.setValueAtTime(0.065, now);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.022);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now);
            osc.stop(now + 0.024);
        } catch {
            // Ignore when Web Audio is unavailable.
        }
    }

    private findButtonAt(canvasX: number, canvasY: number): MapButtonHitbox | null {
        for (let i = this.buttonHitboxes.length - 1; i >= 0; i--) {
            const b = this.buttonHitboxes[i];
            if (canvasX >= b.x && canvasX <= b.x + b.w && canvasY >= b.y && canvasY <= b.y + b.h) {
                return b;
            }
        }
        return null;
    }

    private triggerPoiTeleport(poi: XrPoiTarget) {
        this.observer.set('poi.activeId', poi.id);
        this.onJumpToPoi?.(poi);
    }

    private findPoiAt(canvasX: number, canvasY: number): MapPoiHitbox | null {
        if (
            canvasX < MAP_PLOT_LEFT ||
            canvasX > MAP_PLOT_LEFT + MAP_PLOT_INNER ||
            canvasY < MAP_PLOT_TOP ||
            canvasY > MAP_PLOT_TOP + MAP_PLOT_INNER
        ) {
            return null;
        }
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
        heightUnits: number,
        rigScale: number
    ): { canvasX: number; canvasY: number; pressed: boolean; released: boolean; proximity: number } | null {
        if (!rightSource?.hand || !rightSource.hand.tracking || !this.rootEntity) return null;
        const tip = rightSource.hand.getJointById('index-finger-tip');
        if (!tip) return null;
        const tipPos = tip.getPosition();
        if (!tipPos) return null;

        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(tipPos, tmpTipLocal);

        const halfW = widthUnits * 0.5;
        const halfH = heightUnits * 0.5;
        if (Math.abs(tmpTipLocal.x) > halfW || Math.abs(tmpTipLocal.y) > halfH) return null;

        const zMeters = tmpTipLocal.z / Math.max(1e-4, rigScale);
        if (zMeters > POKE_HOVER_MAX_Z || zMeters < POKE_MIN_Z) return null;
        const proximity = Math.max(0, Math.min(1, (zMeters - POKE_PRESS_Z) / Math.max(1e-4, POKE_HOVER_MAX_Z - POKE_PRESS_Z)));

        return {
            canvasX: ((tmpTipLocal.x / widthUnits) + 0.5) * MAP_CANVAS_W,
            canvasY: (0.5 - (tmpTipLocal.y / heightUnits)) * MAP_CANVAS_H,
            pressed: zMeters <= POKE_PRESS_Z,
            released: zMeters >= POKE_RELEASE_Z,
            proximity
        };
    }

    private intersectMapPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        widthUnits: number,
        heightUnits: number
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
        const halfW = widthUnits * 0.5;
        const halfH = heightUnits * 0.5;
        if (Math.abs(localX) > halfW || Math.abs(localY) > halfH) return null;

        tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
        return {
            canvasX: ((localX / widthUnits) + 0.5) * MAP_CANVAS_W,
            canvasY: (0.5 - (localY / heightUnits)) * MAP_CANVAS_H,
            worldPoint: tmpHitWorld
        };
    }

    private worldToMap(wx: number, wz: number, vp: MapViewport): { x: number; y: number } {
        const u = (wx - this.mapMinX) / Math.max(1e-5, this.mapMaxX - this.mapMinX);
        const v = (wz - this.mapMinZ) / Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
        return {
            x: MAP_PLOT_LEFT + ((u - vp.uMin) / vp.viewSize) * MAP_PLOT_INNER,
            y: MAP_PLOT_TOP + ((v - vp.vMin) / vp.viewSize) * MAP_PLOT_INNER
        };
    }

    private isInsideHeaderBar(cx: number, cy: number): boolean {
        return cy >= 8 && cy <= 58 && cx >= 8 && cx <= MAP_CANVAS_W - 68;
    }

    private getHandPinchPoint(source: XrInputSource | null, out: Vec3): boolean {
        if (!source?.hand?.tracking) return false;
        const btn = source.gamepad?.buttons?.[0];
        const pinching = !!source.selecting || (!!btn && (btn.pressed || btn.value > 0.5));
        if (!pinching) return false;
        const tip = source.hand.getJointById('index-finger-tip')?.getPosition();
        if (!tip) return false;
        out.copy(tip);
        return true;
    }

    private applyPinnedWorldPosition(worldPos: Vec3, rigScale: number) {
        tmpHeadPos.copy(this.cameraEntity.getPosition());
        tmpMapPos.copy(worldPos);
        const minDist = 0.32 * rigScale;
        const maxDist = 1.15 * rigScale;
        const dx = tmpMapPos.x - tmpHeadPos.x;
        const dy = tmpMapPos.y - tmpHeadPos.y;
        const dz = tmpMapPos.z - tmpHeadPos.z;
        const dist = Math.hypot(dx, dy, dz);
        if (dist > 1e-4) {
            const clampedDist = Math.max(minDist, Math.min(maxDist, dist));
            const s = clampedDist / dist;
            tmpMapPos.set(tmpHeadPos.x + dx * s, tmpHeadPos.y + dy * s, tmpHeadPos.z + dz * s);
        }

        tmpToHead.sub2(tmpHeadPos, tmpMapPos).normalize();
        tmpRight.cross(Vec3.UP, tmpToHead);
        if (tmpRight.lengthSq() < 1e-5) {
            tmpRight.set(1, 0, 0);
        } else {
            tmpRight.normalize();
        }
        tmpUp.cross(tmpToHead, tmpRight).normalize();

        tmpMat.set([
            tmpRight.x, tmpRight.y, tmpRight.z, 0,
            tmpUp.x, tmpUp.y, tmpUp.z, 0,
            tmpToHead.x, tmpToHead.y, tmpToHead.z, 0,
            0, 0, 0, 1
        ]);
        tmpRot.setFromMat4(tmpMat);

        const parent = this.cameraEntity.parent;
        if (parent) {
            tmpParentInvMat.copy(parent.getWorldTransform()).invert();
            tmpParentInvMat.transformPoint(tmpMapPos, this.pinnedLocalPos);
            tmpParentInvRot.copy(parent.getRotation()).invert();
            this.pinnedLocalRot.copy(tmpParentInvRot).mul(tmpRot);
            this.pinnedHasParent = true;
        } else {
            this.pinnedLocalPos.copy(tmpMapPos);
            this.pinnedLocalRot.copy(tmpRot);
            this.pinnedHasParent = false;
        }
        this.rootEntity?.setPosition(tmpMapPos);
        this.rootEntity?.setRotation(tmpRot);
    }

    private isInsidePlot(cx: number, cy: number): boolean {
        return cx >= MAP_PLOT_LEFT && cx <= MAP_PLOT_LEFT + MAP_PLOT_INNER &&
            cy >= MAP_PLOT_TOP && cy <= MAP_PLOT_TOP + MAP_PLOT_INNER;
    }

    private mapToWorld(cx: number, cy: number, vp: MapViewport): { x: number; z: number } {
        const clampedX = Math.max(MAP_PLOT_LEFT, Math.min(MAP_PLOT_LEFT + MAP_PLOT_INNER, cx));
        const clampedY = Math.max(MAP_PLOT_TOP, Math.min(MAP_PLOT_TOP + MAP_PLOT_INNER, cy));
        const u = vp.uMin + ((clampedX - MAP_PLOT_LEFT) / MAP_PLOT_INNER) * vp.viewSize;
        const v = vp.vMin + ((clampedY - MAP_PLOT_TOP) / MAP_PLOT_INNER) * vp.viewSize;
        return {
            x: this.mapMinX + u * (this.mapMaxX - this.mapMinX),
            z: this.mapMinZ + v * (this.mapMaxZ - this.mapMinZ)
        };
    }

    private commitPreloadZone(
        a: { x: number; z: number },
        b: { x: number; z: number },
        metersPerSceneUnit: number
    ) {
        let minX = Math.min(a.x, b.x);
        let maxX = Math.max(a.x, b.x);
        let minZ = Math.min(a.z, b.z);
        let maxZ = Math.max(a.z, b.z);
        const scale = Math.max(1e-6, metersPerSceneUnit);
        const dxMeters = (maxX - minX) * scale;
        const dzMeters = (maxZ - minZ) * scale;
        // If user clicked/tapped a single spot on a building, expand to a practical 12×12 m zone.
        if (dxMeters < 1.5 && dzMeters < 1.5) {
            const padUnits = 6 / scale;
            const cx = (minX + maxX) * 0.5;
            const cz = (minZ + maxZ) * 0.5;
            minX = cx - padUnits;
            maxX = cx + padUnits;
            minZ = cz - padUnits;
            maxZ = cz + padUnits;
        }
        this.activeZone = { minX, maxX, minZ, maxZ };
        this.selectingZone = false;
        this.draggingZone = false;
        this.dragStartWorld = null;
        this.dragCurWorld = null;
        this.lastEstimateKey = '';
        this.lastEstimateText = '';
        const maxDepth = this.zoneQuality === 'ram' ? 11 : 12;
        this.observer.set('xr.preloadZone', JSON.stringify({ ...this.activeZone, maxDepth }));
        this.onZoneSelected?.(this.activeZone);
        this.forceRedraw = true;
    }

    private clearPreloadZone() {
        this.activeZone = null;
        this.selectingZone = false;
        this.draggingZone = false;
        this.dragStartWorld = null;
        this.dragCurWorld = null;
        this.zoneIsolate = false;
        this.lastEstimateKey = '';
        this.lastEstimateText = '';
        this.observer.set('xr.preloadZoneIsolate', false);
        this.observer.set('xr.preloadZone', '');
        this.forceRedraw = true;
    }

    private pickScaleBarStepMeters(visibleSpanMeters: number): number {
        const target = visibleSpanMeters * 0.22;
        let best: number = SCALE_BAR_STEPS_M[0];
        for (const step of SCALE_BAR_STEPS_M) {
            best = step;
            if (step >= target) break;
        }
        return best;
    }

    private drawMapButton(
        ctx: CanvasRenderingContext2D,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        active: boolean,
        accent: string,
        fontSize: number,
        onClick: () => void,
        disabled = false
    ) {
        const hovered = !disabled && this.hoveredButtonId === id;
        drawRoundedRect(ctx, x, y, w, h, 10);
        if (disabled) {
            ctx.fillStyle = '#24252b';
        } else if (active) {
            ctx.fillStyle = accent;
        } else {
            ctx.fillStyle = hovered ? PCUI_BG_HOVER : PCUI_BG_BTN;
        }
        ctx.fill();
        ctx.lineWidth = hovered ? 2.5 : 1.5;
        ctx.strokeStyle = hovered ? (active ? '#ffffff' : accent) : (active ? accent : PCUI_BORDER);
        ctx.stroke();

        ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
        ctx.fillStyle = disabled ? '#5d606c' : PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (label.includes('\n')) {
            const lines = label.split('\n');
            const lineH = Math.round(fontSize * 1.22);
            const startY = y + h * 0.5 - ((lines.length - 1) * lineH) * 0.5 + 0.5;
            for (let i = 0; i < lines.length; i++) {
                ctx.fillText(lines[i], x + w * 0.5, startY + i * lineH);
            }
        } else {
            ctx.fillText(label, x + w * 0.5, y + h * 0.5 + 1);
        }

        if (!disabled) {
            this.buttonHitboxes.push({ id, x, y, w, h, onClick });
        }
    }

    private renderHud(
        ctx: CanvasRenderingContext2D,
        headPos: Vec3,
        flatFwd: Vec3,
        metersPerSceneUnit: number,
        vp: MapViewport
    ) {
        const lang = normalizeXrLang(this.observer.get('ui.language'));
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const hasPhoto = this.captureState === 'done';
        const meterUnit = xrText(lang, 'м', 'm', '米');

        this.buttonHitboxes = [];
        ctx.clearRect(0, 0, MAP_CANVAS_W, MAP_CANVAS_H);

        drawRoundedRect(ctx, 6, 6, MAP_CANVAS_W - 12, MAP_CANVAS_H - 12, 18);
        ctx.fillStyle = PCUI_BG_DARKEST;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = PCUI_BORDER;
        ctx.stroke();

        // Top header bar (draggable in pinned front-open mode).
        ctx.fillStyle = (this.pinnedOpen && (this.hoveringHeader || this.movingPinned)) ? '#343640' : PCUI_BG_DARK;
        ctx.fillRect(10, 10, MAP_CANVAS_W - 20, 46);
        if (this.pinnedOpen) {
            drawRoundedRect(ctx, MAP_CANVAS_W * 0.5 - 32, 13, 64, 5, 3);
            ctx.fillStyle = (this.hoveringHeader || this.movingPinned) ? '#e2e8f0' : 'rgba(255, 255, 255, 0.28)';
            ctx.fill();
        }
        ctx.fillStyle = accent;
        ctx.fillRect(22, 21, 6, 24);

        ctx.font = '700 19px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(xrText(lang, 'КАРТА МЕСТНОСТИ', 'FIELD MAP', '地形地图'), 38, 33);

        const totalSpanMeters = (this.mapMaxX - this.mapMinX) * metersPerSceneUnit;
        const visibleSpanMeters = totalSpanMeters * vp.viewSize;
        const spanText = visibleSpanMeters >= 10 ?
            `${Math.round(visibleSpanMeters)} ${meterUnit}` :
            `${visibleSpanMeters.toFixed(1)} ${meterUnit}`;
        const headerInfoRight = this.pinnedOpen ? MAP_CANVAS_W - 70 : MAP_CANVAS_W - 22;
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'right';
        ctx.fillText(`${vp.zoom}× · ${spanText}`, headerInfoRight, 33);

        if (this.pinnedOpen) {
            this.drawMapButton(
                ctx,
                'close',
                MAP_CANVAS_W - 58,
                15,
                40,
                36,
                '✕',
                false,
                accent,
                18,
                () => this.closeFront()
            );
        }

        // Map plot window: clear only the intersection with [0..1] map bounds so GTA follow
        // near the model border never shows stretched clamp-to-edge pixels.
        ctx.fillStyle = '#181818';
        ctx.fillRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        if (hasPhoto) {
            const imgLeft = MAP_PLOT_LEFT + ((0 - vp.uMin) / vp.viewSize) * MAP_PLOT_INNER;
            const imgRight = MAP_PLOT_LEFT + ((1 - vp.uMin) / vp.viewSize) * MAP_PLOT_INNER;
            const imgTop = MAP_PLOT_TOP + ((0 - vp.vMin) / vp.viewSize) * MAP_PLOT_INNER;
            const imgBottom = MAP_PLOT_TOP + ((1 - vp.vMin) / vp.viewSize) * MAP_PLOT_INNER;
            const clearX0 = Math.max(MAP_PLOT_LEFT, imgLeft);
            const clearY0 = Math.max(MAP_PLOT_TOP, imgTop);
            const clearX1 = Math.min(MAP_PLOT_LEFT + MAP_PLOT_INNER, imgRight);
            const clearY1 = Math.min(MAP_PLOT_TOP + MAP_PLOT_INNER, imgBottom);
            if (clearX1 > clearX0 && clearY1 > clearY0) {
                ctx.clearRect(clearX0, clearY0, clearX1 - clearX0, clearY1 - clearY0);
                ctx.fillStyle = 'rgba(16, 16, 18, 0.16)';
                ctx.fillRect(clearX0, clearY0, clearX1 - clearX0, clearY1 - clearY0);
            }
        }

        const scaleStepMeters = this.pickScaleBarStepMeters(visibleSpanMeters);
        const gridStepUnits = scaleStepMeters / Math.max(1e-6, metersPerSceneUnit);

        // Clipped plot region: world-anchored grid, trail, POIs, player marker, compass, scale bar.
        ctx.save();
        ctx.beginPath();
        ctx.rect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);
        ctx.clip();

        // World-anchored metric grid (scrolls naturally under the player in GTA follow mode).
        if (gridStepUnits > 1e-4) {
            const spanX = Math.max(1e-5, this.mapMaxX - this.mapMinX);
            const spanZ = Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
            const visMinX = this.mapMinX + vp.uMin * spanX;
            const visMaxX = visMinX + vp.viewSize * spanX;
            const visMinZ = this.mapMinZ + vp.vMin * spanZ;
            const visMaxZ = visMinZ + vp.viewSize * spanZ;

            ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
            ctx.lineWidth = 1;
            const startX = Math.ceil(visMinX / gridStepUnits) * gridStepUnits;
            for (let gx = startX; gx <= visMaxX; gx += gridStepUnits) {
                const px = this.worldToMap(gx, visMinZ, vp).x;
                ctx.beginPath();
                ctx.moveTo(px, MAP_PLOT_TOP);
                ctx.lineTo(px, MAP_PLOT_TOP + MAP_PLOT_INNER);
                ctx.stroke();
            }
            const startZ = Math.ceil(visMinZ / gridStepUnits) * gridStepUnits;
            for (let gz = startZ; gz <= visMaxZ; gz += gridStepUnits) {
                const py = this.worldToMap(visMinX, gz, vp).y;
                ctx.beginPath();
                ctx.moveTo(MAP_PLOT_LEFT, py);
                ctx.lineTo(MAP_PLOT_LEFT + MAP_PLOT_INNER, py);
                ctx.stroke();
            }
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
            this.poiHitboxes = [];
        } else {
            if (this.trail.length > 1) {
                ctx.beginPath();
                for (let i = 0; i < this.trail.length; i++) {
                    const pt = this.worldToMap(this.trail[i].x, this.trail[i].z, vp);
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
                        const pt = this.worldToMap(xz.x, xz.z, vp);
                        // Skip markers far outside the zoomed viewport.
                        if (
                            pt.x < MAP_PLOT_LEFT - 26 ||
                            pt.x > MAP_PLOT_LEFT + MAP_PLOT_INNER + 26 ||
                            pt.y < MAP_PLOT_TOP - 26 ||
                            pt.y > MAP_PLOT_TOP + MAP_PLOT_INNER + 26
                        ) {
                            continue;
                        }
                        const pinColor = parsePoiColor(item.color, accent);
                        const description = typeof item.description === 'string' ? item.description : '';
                        const teleportPin = isTeleportPoi(pinColor, description);
                        const num = Number(item.number) || i + 1;
                        const numText = String(num);
                        const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `POI ${num}`;
                        const id = String(item.id ?? i);
                        const camPos = parseVec3Like(item.camera?.position);
                        const poiPos = parseVec3Like(item.position);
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

            // Active or currently dragged preload zone rectangle (ground-to-domes 3D cache box).
            const zoneRect = (this.draggingZone && this.dragStartWorld && this.dragCurWorld) ? {
                minX: Math.min(this.dragStartWorld.x, this.dragCurWorld.x),
                maxX: Math.max(this.dragStartWorld.x, this.dragCurWorld.x),
                minZ: Math.min(this.dragStartWorld.z, this.dragCurWorld.z),
                maxZ: Math.max(this.dragStartWorld.z, this.dragCurWorld.z)
            } : this.activeZone;
            if (zoneRect) {
                const p0 = this.worldToMap(zoneRect.minX, zoneRect.minZ, vp);
                const p1 = this.worldToMap(zoneRect.maxX, zoneRect.maxZ, vp);
                const rx = Math.min(p0.x, p1.x);
                const ry = Math.min(p0.y, p1.y);
                const rw = Math.max(4, Math.abs(p1.x - p0.x));
                const rh = Math.max(4, Math.abs(p1.y - p0.y));
                ctx.save();
                ctx.fillStyle = this.draggingZone ? 'rgba(56, 189, 248, 0.28)' : 'rgba(56, 189, 248, 0.18)';
                ctx.fillRect(rx, ry, rw, rh);
                ctx.lineWidth = 3;
                ctx.strokeStyle = '#38bdf8';
                if (this.draggingZone) ctx.setLineDash([8, 5]);
                ctx.strokeRect(rx, ry, rw, rh);
                ctx.setLineDash([]);

                const wM = Math.max(1, Math.round((zoneRect.maxX - zoneRect.minX) * metersPerSceneUnit));
                const hM = Math.max(1, Math.round((zoneRect.maxZ - zoneRect.minZ) * metersPerSceneUnit));
                let estSuffix = '';
                if (this.draggingZone && this.estimateZone) {
                    const maxDepth = this.zoneQuality === 'ram' ? 11 : 12;
                    const estKey = `${wM}x${hM}:${Math.round(zoneRect.minX)}:${Math.round(zoneRect.minZ)}:${maxDepth}`;
                    if (estKey !== this.lastEstimateKey) {
                        this.lastEstimateKey = estKey;
                        const est = this.estimateZone(zoneRect, maxDepth);
                        if (est && est.estimatedMb > 0) {
                            const sizeStr = est.estimatedMb >= 1024 ?
                                `${(est.estimatedMb / 1024).toFixed(1)} ${xrText(lang, 'ГБ', 'GB', 'GB')}` :
                                `${est.estimatedMb} ${xrText(lang, 'МБ', 'MB', 'MB')}`;
                            this.lastEstimateText = ` · ~${sizeStr} (L${est.depth})`;
                        } else {
                            this.lastEstimateText = '';
                        }
                    }
                    estSuffix = this.lastEstimateText;
                }
                const dimLabel = `${wM}×${hM} ${meterUnit}${estSuffix}`;
                ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                const dimW = ctx.measureText(dimLabel).width + 14;
                const dimH = 22;
                const dimX = Math.max(MAP_PLOT_LEFT + 6, Math.min(MAP_PLOT_LEFT + MAP_PLOT_INNER - dimW - 6, rx + rw * 0.5 - dimW * 0.5));
                const dimY = ry > MAP_PLOT_TOP + 28 ? ry - dimH - 4 : ry + 6;
                drawRoundedRect(ctx, dimX, dimY, dimW, dimH, 6);
                ctx.fillStyle = 'rgba(12, 24, 36, 0.9)';
                ctx.fill();
                ctx.strokeStyle = '#38bdf8';
                ctx.lineWidth = 1.5;
                ctx.stroke();
                ctx.fillStyle = '#bae6fd';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(dimLabel, dimX + dimW * 0.5, dimY + dimH * 0.5 + 1);
                ctx.restore();
            }

            // Player position & view cone (locked dead-center in GTA follow mode).
            const player = this.worldToMap(headPos.x, headPos.z, vp);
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

            if (this.followPlayer) {
                // Subtle GTA-style center crosshair halo around player dot.
                ctx.beginPath();
                ctx.arc(player.x, player.y, 17, 0, Math.PI * 2);
                ctx.lineWidth = 2;
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
                ctx.stroke();
            }

            ctx.beginPath();
            ctx.arc(player.x, player.y, 9, 0, Math.PI * 2);
            ctx.fillStyle = accent;
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
        }

        // Compass badges.
        ctx.font = '700 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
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

        // Cartographic Scale Bar (bottom-left of map plot).
        const scalePx = Math.max(40, Math.min(200, (scaleStepMeters / Math.max(1e-4, visibleSpanMeters)) * MAP_PLOT_INNER));
        const scaleLabel = scaleStepMeters >= 1 ?
            `${scaleStepMeters} ${meterUnit}` :
            `${scaleStepMeters.toFixed(scaleStepMeters < 0.5 ? 2 : 1)} ${meterUnit}`;
        const pillW = Math.max(scalePx + 24, 92);
        const pillH = 38;
        const pillX = MAP_PLOT_LEFT + 12;
        const pillY = MAP_PLOT_TOP + MAP_PLOT_INNER - pillH - 12;
        drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 8);
        ctx.fillStyle = 'rgba(18, 19, 22, 0.84)';
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.stroke();

        const barX0 = pillX + (pillW - scalePx) * 0.5;
        const barX1 = barX0 + scalePx;
        const barY = pillY + pillH - 10;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(barX0, barY - 6);
        ctx.lineTo(barX0, barY);
        ctx.lineTo(barX1, barY);
        ctx.lineTo(barX1, barY - 6);
        ctx.stroke();

        ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(scaleLabel, pillX + pillW * 0.5, pillY + 13);

        // Subtle indoor floor-slice status badge (top-left of map plot).
        if (hasPhoto && this.lastSliceActive) {
            const autoTag = this.sliceMode === 'auto' ?
                xrText(lang, ' · авто', ' · auto', ' · 自动') :
                '';
            const sliceBadge = `${xrText(lang, 'Срез этажа', 'Floor Slice', '楼层剖面')}${autoTag}`;
            ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            const sw = ctx.measureText(sliceBadge).width + 18;
            const sh = 26;
            const sx = MAP_PLOT_LEFT + 12;
            const sy = MAP_PLOT_TOP + 12;
            drawRoundedRect(ctx, sx, sy, sw, sh, 7);
            ctx.fillStyle = 'rgba(12, 32, 48, 0.88)';
            ctx.fill();
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.fillStyle = '#bae6fd';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(sliceBadge, sx + sw * 0.5, sy + sh * 0.5 + 1);
        }

        // Subtle pan hint when zoomed in so users immediately discover drag-to-scroll.
        if (hasPhoto && vp.zoom > 1 && !this.selectingZone) {
            const hintLabel = xrText(lang, 'Тяните карту для прокрутки', 'Drag map to pan', '拖动地图平移');
            ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            const hw = ctx.measureText(hintLabel).width + 18;
            const hh = 26;
            const hx = MAP_PLOT_LEFT + MAP_PLOT_INNER - hw - 12;
            const hy = MAP_PLOT_TOP + MAP_PLOT_INNER - hh - 12;
            drawRoundedRect(ctx, hx, hy, hw, hh, 7);
            ctx.fillStyle = 'rgba(18, 19, 22, 0.78)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = '#cbd5e1';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(hintLabel, hx + hw * 0.5, hy + hh * 0.5 + 1);
        }

        ctx.restore(); // end map plot clip

        // Map plot border.
        ctx.strokeStyle = this.selectingZone ? '#38bdf8' : PCUI_BORDER;
        ctx.lineWidth = this.selectingZone ? 3 : 2;
        ctx.strokeRect(MAP_PLOT_LEFT, MAP_PLOT_TOP, MAP_PLOT_INNER, MAP_PLOT_INNER);

        // Row 1 control bar: [ - ] [ 8× ] [ + ]  [ Срез ]  [ ◎ На мне ]
        const barTop = MAP_PLOT_TOP + MAP_PLOT_INNER + 14;
        const btnH = 62;
        let bx = 20;

        this.drawMapButton(
            ctx,
            'zoom-out',
            bx,
            barTop,
            68,
            btnH,
            '−',
            false,
            accent,
            26,
            () => {
                if (this.zoomIndex > 0) {
                    this.zoomIndex--;
                    if (this.zoomIndex === 0) {
                        this.followPlayer = false;
                        this.panU = 0.5;
                        this.panV = 0.5;
                    }
                    this.forceRedraw = true;
                }
            },
            this.zoomIndex === 0
        );
        bx += 76;

        this.drawMapButton(
            ctx,
            'zoom-reset',
            bx,
            barTop,
            84,
            btnH,
            `${vp.zoom}×`,
            this.zoomIndex > 0,
            accent,
            18,
            () => {
                if (this.zoomIndex > 0) {
                    this.zoomIndex = 0;
                    this.followPlayer = false;
                    this.panU = 0.5;
                    this.panV = 0.5;
                } else {
                    this.zoomIndex = 1;
                }
                this.forceRedraw = true;
            }
        );
        bx += 92;

        const maxZoomIdx = this.getZoomLevels().length - 1;
        this.drawMapButton(
            ctx,
            'zoom-in',
            bx,
            barTop,
            68,
            btnH,
            '+',
            false,
            accent,
            26,
            () => {
                if (this.zoomIndex < maxZoomIdx) {
                    this.zoomIndex++;
                    this.forceRedraw = true;
                }
            },
            this.zoomIndex >= maxZoomIdx
        );
        bx += 78;

        this.drawMapButton(
            ctx,
            'floor-slice',
            bx,
            barTop,
            144,
            btnH,
            xrText(lang, 'Срез', 'Slice', '切层'),
            this.lastSliceActive,
            '#0284c7',
            16,
            () => {
                this.sliceMode = this.lastSliceActive ? 'off' : 'on';
                this.lastSliceActive = this.sliceMode === 'on';
                this.forceRedraw = true;
            },
            !hasPhoto
        );
        bx += 154;

        this.drawMapButton(
            ctx,
            'follow',
            bx,
            barTop,
            MAP_CANVAS_W - 20 - bx,
            btnH,
            xrText(lang, '◎ На мне', '◎ Follow Me', '◎ 跟随我'),
            this.followPlayer,
            accent,
            17,
            () => {
                this.followPlayer = !this.followPlayer;
                if (this.followPlayer) {
                    const followIdx = this.getFollowZoomIndex();
                    if (this.zoomIndex < followIdx) {
                        this.zoomIndex = followIdx;
                    }
                }
                this.forceRedraw = true;
            }
        );

        // Row 2: 3D Tiles zone preload rows (each track with its own Clear RAM / Clear Disk action
        // right at the end of the row) or Load Zone button when idle.
        // Row 3: Fixed Isolation / Unload Zone (when active) or Clear RAM / Clear Disk (when idle).
        const row2Top = barTop + btnH + 10;
        const row2H = 78;
        const row2W = MAP_CANVAS_W - 40;
        const row3Top = row2Top + row2H + 10;
        const row3H = 50;
        const isTileset = Boolean(this.observer.get('scene.isTileset'));
        const idleDiskMb = Number(this.observer.get('xr.diskCacheMb')) || 0;
        const idleRamMb = Number(this.observer.get('xr.ramCacheMb')) || 0;
        const formatMb = (val: number): string => (val >= 1000 ?
            `${(val / 1024).toFixed(1)} ${xrText(lang, 'ГБ', 'GB', 'GB')}` :
            `${val} ${xrText(lang, 'МБ', 'MB', 'MB')}`);

        if (!isTileset) {
            drawRoundedRect(ctx, 20, row2Top, row2W, row2H + 10 + row3H, 10);
            ctx.fillStyle = '#24252b';
            ctx.fill();
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = PCUI_BORDER;
            ctx.stroke();
            ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = '#6f7380';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                xrText(lang, 'Загрузка области доступна для 3D-тайлов', 'Zone loading is available for 3D Tiles', '区域加载仅适用于 3D Tiles'),
                20 + row2W * 0.5,
                row2Top + (row2H + 10 + row3H) * 0.5 + 1
            );
        } else if (this.selectingZone) {
            const qualW = 166;
            const cancelW = 114;
            const hintW = row2W - qualW - cancelW - 20;
            this.drawMapButton(
                ctx,
                'zone-quality',
                20,
                row2Top,
                qualW,
                row2H,
                this.zoneQuality === 'ram' ?
                    xrText(lang, 'L11 · ОЗУ', 'L11 · RAM', 'L11 · 内存') :
                    xrText(lang, 'L12 · Диск', 'L12 · Disk', 'L12 · 磁盘'),
                true,
                this.zoneQuality === 'ram' ? '#15803d' : '#0284c7',
                15,
                () => {
                    this.zoneQuality = this.zoneQuality === 'disk' ? 'ram' : 'disk';
                    this.lastEstimateKey = '';
                    this.forceRedraw = true;
                }
            );
            const hintX = 20 + qualW + 10;
            drawRoundedRect(ctx, hintX, row2Top, hintW, row2H, 10);
            ctx.fillStyle = 'rgba(14, 48, 72, 0.85)';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#38bdf8';
            ctx.stroke();
            ctx.font = '700 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = '#e0f2fe';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                this.draggingZone ?
                    xrText(lang, 'Отпусти курок…', 'Release trigger…', '松开扳机…') :
                    xrText(lang, 'Обведи область на карте', 'Drag a box on the map', '在地图上框选区域'),
                hintX + hintW * 0.5,
                row2Top + row2H * 0.5 + 1
            );
            this.drawMapButton(
                ctx,
                'zone-cancel',
                hintX + hintW + 10,
                row2Top,
                cancelW,
                row2H,
                xrText(lang, 'Отмена', 'Cancel', '取消'),
                false,
                accent,
                15,
                () => {
                    this.selectingZone = false;
                    this.draggingZone = false;
                    this.dragStartWorld = null;
                    this.dragCurWorld = null;
                    this.lastEstimateKey = '';
                    this.lastEstimateText = '';
                    this.forceRedraw = true;
                }
            );
            const halfW = (row2W - 10) * 0.5;
            this.drawMapButton(
                ctx,
                'zone-free-ram-sel',
                20,
                row3Top,
                halfW,
                row3H,
                idleRamMb > 0 ?
                    xrText(lang, `Очистить ОЗУ (${idleRamMb} МБ)`, `Free RAM (${idleRamMb} MB)`, `释放内存 (${idleRamMb} MB)`) :
                    xrText(lang, 'ОЗУ свободно', 'RAM Free', '内存空闲'),
                false,
                '#22c55e',
                14,
                () => {
                    this.observer.set('xr.ramCacheClear', true);
                    this.forceRedraw = true;
                },
                idleRamMb <= 5
            );
            this.drawMapButton(
                ctx,
                'zone-clear-disk-sel',
                20 + halfW + 10,
                row3Top,
                halfW,
                row3H,
                idleDiskMb > 0 ?
                    xrText(lang, `Очистить диск (${formatMb(idleDiskMb)})`, `Clear Disk (${formatMb(idleDiskMb)})`, `清除磁盘 (${formatMb(idleDiskMb)})`) :
                    xrText(lang, 'Диск пуст', 'Disk Empty', '磁盘为空'),
                false,
                accent,
                14,
                () => {
                    this.clearPreloadZone();
                    this.observer.set('xr.diskCacheClear', true);
                    this.forceRedraw = true;
                },
                idleDiskMb <= 0
            );
        } else if (this.activeZone) {
            const actionBtnW = 136;
            const actionGap = 8;
            const statusW = row2W - actionBtnW - actionGap;
            const actionBtnX = 20 + statusW + actionGap;
            const trackGap = 6;
            const trackH = (row2H - trackGap) * 0.5;
            let done = false;
            let phase: 'ram' | 'disk' | 'done' = 'ram';
            let depth = 0;
            let ready = 0;
            let total = 0;
            let ramDepth = 0;
            let ramInRam = 0;
            let ramOnDisk = 0;
            let ramTotal = 0;
            let diskDepth = 0;
            let diskInRam = 0;
            let diskOnDisk = 0;
            let diskTotal = 0;
            let mb = 0;
            let ramBudgetMb = 384;
            let zDiskMb = idleDiskMb;
            let zDiskBudgetMb = 2048;
            let zoneDiskMb = 0;
            let zoneEstTotalMb = 0;
            try {
                const rawStatus = this.observer.get('xr.preloadZoneStatus');
                if (typeof rawStatus === 'string' && rawStatus) {
                    const parsed = JSON.parse(rawStatus) as {
                        done?: boolean;
                        phase?: 'ram' | 'disk' | 'done';
                        depth?: number;
                        ready?: number;
                        total?: number;
                        ramDepth?: number;
                        ramReady?: number;
                        ramInRam?: number;
                        ramOnDisk?: number;
                        ramTotal?: number;
                        diskDepth?: number;
                        diskReady?: number;
                        diskInRam?: number;
                        diskOnDisk?: number;
                        diskTotal?: number;
                        zoneDiskMb?: number;
                        zoneEstTotalMb?: number;
                        mb?: number;
                        budgetMb?: number;
                        diskMb?: number;
                        diskBudgetMb?: number;
                    };
                    done = Boolean(parsed.done);
                    phase = parsed.phase === 'disk' || parsed.phase === 'done' ? parsed.phase : 'ram';
                    depth = Number(parsed.depth) || 0;
                    ready = Number(parsed.ready) || 0;
                    total = Number(parsed.total) || 0;
                    ramDepth = Number(parsed.ramDepth) || 0;
                    ramInRam = Number(parsed.ramInRam ?? parsed.ramReady) || 0;
                    ramOnDisk = Number(parsed.ramOnDisk) || 0;
                    ramTotal = Number(parsed.ramTotal) || 0;
                    diskDepth = Number(parsed.diskDepth) || 0;
                    diskInRam = Number(parsed.diskInRam) || 0;
                    diskOnDisk = Number(parsed.diskOnDisk ?? parsed.diskReady) || 0;
                    diskTotal = Number(parsed.diskTotal) || 0;
                    zoneDiskMb = Number(parsed.zoneDiskMb) || 0;
                    zoneEstTotalMb = Number(parsed.zoneEstTotalMb) || 0;
                    mb = Number(parsed.mb) || 0;
                    if (typeof parsed.budgetMb === 'number' && parsed.budgetMb > 0) ramBudgetMb = parsed.budgetMb;
                    if (typeof parsed.diskMb === 'number') zDiskMb = parsed.diskMb;
                    if (typeof parsed.diskBudgetMb === 'number' && parsed.diskBudgetMb > 0) zDiskBudgetMb = parsed.diskBudgetMb;
                }
            } catch {
                // Ignore malformed status payload.
            }

            const diskStr = formatMb(zDiskMb);
            const hasDiskPhase = diskDepth > 0 && diskTotal > 0;
            const liveRamMb = Math.max(idleRamMb, mb);
            const diskHigh = zDiskBudgetMb > 0 && (zDiskMb / zDiskBudgetMb) >= 0.85;

            // Clean single-color track renderer:
            // Row 2a (green) = live GPU RAM occupancy meter (never falsely says "ready").
            // Row 2b (blue)  = single monotonic 0% -> 100% zone download progress bar.
            const drawMeterTrack = (
                y: number,
                h: number,
                radius: number,
                fillFrac: number,
                fillCss: string,
                borderCss: string,
                leftLabel: string,
                rightLabel: string,
                leftColor: string,
                rightColor: string
            ) => {
                drawRoundedRect(ctx, 20, y, statusW, h, radius);
                ctx.fillStyle = '#1b2028';
                ctx.fill();

                const clamped = Math.max(0, Math.min(1, fillFrac));
                if (clamped > 0.002) {
                    ctx.save();
                    drawRoundedRect(ctx, 20, y, statusW, h, radius);
                    ctx.clip();
                    ctx.fillStyle = fillCss;
                    ctx.fillRect(20, y, statusW * clamped, h);
                    ctx.restore();
                }

                drawRoundedRect(ctx, 20, y, statusW, h, radius);
                ctx.lineWidth = 1.6;
                ctx.strokeStyle = borderCss;
                ctx.stroke();

                ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                ctx.textBaseline = 'middle';
                const midY = y + h * 0.5 + 0.5;
                ctx.textAlign = 'left';
                ctx.fillStyle = leftColor;
                ctx.fillText(leftLabel, 30, midY);
                ctx.textAlign = 'right';
                ctx.fillStyle = rightColor;
                ctx.fillText(rightLabel, 20 + statusW - 10, midY);
            };

            // Row 2a: Live GPU RAM occupancy gauge (green) + Clear RAM button right at row end.
            const ramUsageFrac = ramBudgetMb > 0 ? Math.min(1, liveRamMb / ramBudgetMb) : 0;
            const ramHigh = ramUsageFrac >= 0.88;
            drawMeterTrack(
                row2Top,
                trackH,
                8,
                ramUsageFrac,
                ramHigh ? 'rgba(245, 158, 11, 0.48)' : 'rgba(16, 185, 129, 0.50)',
                ramHigh ? '#f59e0b' : '#22c55e',
                xrText(lang, 'ОЗУ', 'RAM', '内存'),
                `${liveRamMb} / ${ramBudgetMb} ${xrText(lang, 'МБ', 'MB', 'MB')}`,
                ramHigh ? '#fef3c7' : '#d1fae5',
                PCUI_TEXT_PRIMARY
            );
            this.drawMapButton(
                ctx,
                'zone-free-ram',
                actionBtnX,
                row2Top,
                actionBtnW,
                trackH,
                xrText(lang, 'Очистить ОЗУ', 'Free RAM', '释放内存'),
                false,
                '#22c55e',
                13,
                () => {
                    if (phase === 'ram' || !hasDiskPhase) {
                        this.clearPreloadZone();
                    }
                    this.observer.set('xr.ramCacheClear', true);
                    this.forceRedraw = true;
                },
                liveRamMb <= 5 && phase !== 'ram'
            );

            // Row 2b: Single monotonic 0% -> 100% zone download progress bar (blue) + Clear Disk button.
            const row2bTop = row2Top + trackH + trackGap;
            const effDepth = ramDepth > 0 ? ramDepth : depth;
            const formatZoneProgressMb = (curMb: number, estMb: number): string => {
                const safeEst = Math.max(curMb, estMb);
                if (safeEst >= 1000) {
                    return `${formatMb(curMb)} / ~${formatMb(safeEst)}`;
                }
                return `${curMb} / ~${safeEst} ${xrText(lang, 'МБ', 'MB', 'MB')}`;
            };
            let zonePct = 0;
            let zoneLeft = xrText(lang, 'Область · оценка…', 'Zone · scanning…', '区域 · 扫描中…');
            let zoneRight = zDiskMb > 0 ?
                xrText(lang, `Диск ${diskStr}`, `Disk ${diskStr}`, `磁盘 ${diskStr}`) :
                xrText(lang, 'Диск пуст', 'Disk empty', '磁盘为空');

            if (effDepth > 0) {
                if (hasDiskPhase) {
                    const l11Done = Math.min(ramTotal, ramInRam + ramOnDisk);
                    const l12Done = Math.min(diskTotal, diskInRam + diskOnDisk);
                    const combinedTotal = ramTotal + diskTotal;
                    const combinedDone = l11Done + l12Done;
                    zonePct = done ? 100 : (combinedTotal > 0 ? Math.min(99, Math.round((combinedDone / combinedTotal) * 100)) : 0);
                    const activeDepth = phase === 'ram' && !done ? ramDepth : diskDepth;
                    zoneLeft = done ?
                        xrText(lang, `Область · L${diskDepth} · готово`, `Zone · L${diskDepth} · ready`, `区域 · L${diskDepth} · 就绪`) :
                        xrText(lang, `Область · L${activeDepth} · ${zonePct}%`, `Zone · L${activeDepth} · ${zonePct}%`, `区域 · L${activeDepth} · ${zonePct}%`);
                    if (done) {
                        zoneRight = xrText(lang, `Диск ${formatMb(zoneDiskMb > 0 ? zoneDiskMb : zDiskMb)}`, `Disk ${formatMb(zoneDiskMb > 0 ? zoneDiskMb : zDiskMb)}`, `磁盘 ${formatMb(zoneDiskMb > 0 ? zoneDiskMb : zDiskMb)}`);
                    } else if (zoneEstTotalMb > 0) {
                        zoneRight = formatZoneProgressMb(zoneDiskMb, zoneEstTotalMb);
                    }
                } else {
                    const effInRam = ramTotal > 0 ? ramInRam : ready;
                    const effTotal = ramTotal > 0 ? ramTotal : total;
                    zonePct = done ? 100 : (effTotal > 0 ? Math.min(99, Math.round((effInRam / effTotal) * 100)) : 0);
                    zoneLeft = done ?
                        xrText(lang, `Область · L${effDepth} · готово`, `Zone · L${effDepth} · ready`, `区域 · L${effDepth} · 就绪`) :
                        xrText(lang, `Область · L${effDepth} · ${zonePct}%`, `Zone · L${effDepth} · ${zonePct}%`, `区域 · L${effDepth} · ${zonePct}%`);
                    if (done) {
                        zoneRight = `${formatMb(zoneDiskMb > 0 ? zoneDiskMb : mb)}`;
                    } else if (zoneEstTotalMb > 0) {
                        zoneRight = formatZoneProgressMb(zoneDiskMb > 0 ? zoneDiskMb : mb, zoneEstTotalMb);
                    } else {
                        zoneRight = `${mb} ${xrText(lang, 'МБ', 'MB', 'MB')}`;
                    }
                }
            }

            drawMeterTrack(
                row2bTop,
                trackH,
                8,
                zonePct / 100,
                diskHigh ? 'rgba(245, 158, 11, 0.48)' : (done ? 'rgba(14, 165, 233, 0.54)' : 'rgba(14, 165, 233, 0.44)'),
                diskHigh ? '#f59e0b' : (done ? '#38bdf8' : (effDepth > 0 ? '#0ea5e9' : '#334155')),
                zoneLeft,
                zoneRight,
                diskHigh ? '#fef3c7' : '#e0f2fe',
                PCUI_TEXT_PRIMARY
            );
            this.drawMapButton(
                ctx,
                'zone-clear-disk-active',
                actionBtnX,
                row2bTop,
                actionBtnW,
                trackH,
                xrText(lang, 'Очистить диск', 'Clear Disk', '清除磁盘'),
                false,
                accent,
                13,
                () => {
                    this.clearPreloadZone();
                    this.observer.set('xr.diskCacheClear', true);
                    this.forceRedraw = true;
                },
                zDiskMb <= 0 && !hasDiskPhase
            );

            // Row 3: Clear, human-friendly Isolation toggle ("Isolate Zone" / "Exit Isolation")
            // + "Remove Zone" (stops zone preload without wiping disk cache).
            const isoW = 340;
            const gap3 = 10;
            const unloadZoneW = row2W - isoW - gap3;
            this.drawMapButton(
                ctx,
                'zone-isolate',
                20,
                row3Top,
                isoW,
                row3H,
                this.zoneIsolate ?
                    xrText(lang, 'Выйти из изоляции', 'Exit Isolation', '退出隔离') :
                    xrText(lang, 'Изолировать область', 'Isolate Zone', '隔离区域'),
                this.zoneIsolate,
                '#0284c7',
                15,
                () => {
                    this.zoneIsolate = !this.zoneIsolate;
                    this.observer.set('xr.preloadZoneIsolate', this.zoneIsolate);
                    this.forceRedraw = true;
                }
            );

            this.drawMapButton(
                ctx,
                'zone-clear',
                20 + isoW + gap3,
                row3Top,
                unloadZoneW,
                row3H,
                xrText(lang, 'Снять область', 'Clear Zone', '取消区域'),
                false,
                accent,
                15,
                () => this.clearPreloadZone()
            );
        } else {
            this.drawMapButton(
                ctx,
                'zone-select',
                20,
                row2Top,
                row2W,
                row2H,
                xrText(lang, 'Загрузить область', 'Load Zone', '加载区域'),
                false,
                '#0284c7',
                17,
                () => {
                    this.selectingZone = true;
                    this.draggingZone = false;
                    this.dragStartWorld = null;
                    this.dragCurWorld = null;
                    this.forceRedraw = true;
                },
                !hasPhoto
            );
            const halfW = (row2W - 10) * 0.5;
            this.drawMapButton(
                ctx,
                'zone-free-ram-idle',
                20,
                row3Top,
                halfW,
                row3H,
                idleRamMb > 0 ?
                    xrText(lang, `Очистить ОЗУ (${idleRamMb} МБ)`, `Free RAM (${idleRamMb} MB)`, `释放内存 (${idleRamMb} MB)`) :
                    xrText(lang, 'ОЗУ свободно', 'RAM Free', '内存空闲'),
                false,
                '#22c55e',
                14,
                () => {
                    this.observer.set('xr.ramCacheClear', true);
                    this.forceRedraw = true;
                },
                idleRamMb <= 5
            );
            this.drawMapButton(
                ctx,
                'zone-clear-disk',
                20 + halfW + 10,
                row3Top,
                halfW,
                row3H,
                idleDiskMb > 0 ?
                    xrText(lang, `Очистить диск (${formatMb(idleDiskMb)})`, `Clear Disk (${formatMb(idleDiskMb)})`, `清除磁盘 (${formatMb(idleDiskMb)})`) :
                    xrText(lang, 'Диск пуст', 'Disk Empty', '磁盘为空'),
                false,
                accent,
                14,
                () => {
                    this.clearPreloadZone();
                    this.observer.set('xr.diskCacheClear', true);
                    this.forceRedraw = true;
                },
                idleDiskMb <= 0
            );
        }

        // Draw pointer cursor dot (shrinks smoothly as fingertip approaches direct poke touch).
        if (this.cursorX >= 0 && this.cursorY >= 0) {
            const radius = this.pokeProximity === null ? 8 : (6.5 + this.pokeProximity * 5);
            ctx.beginPath();
            ctx.arc(this.cursorX, this.cursorY, radius, 0, Math.PI * 2);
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
        if (this.pokeAudioCtx) {
            this.pokeAudioCtx.close().catch(() => {});
            this.pokeAudioCtx = null;
        }
        if (!this.initialized) return;

        this.orthoCamEntity?.destroy();
        this.rootEntity?.destroy();
        this.photoMaterial?.destroy();
        this.hudMaterial?.destroy();
        this.photoRenderTarget?.destroy();
        this.detailRenderTargets.forEach(rt => rt.destroy());
        this.detailRenderTargets = [];
        this.photoColorTexture?.destroy();
        this.detailColorTextures.forEach(tex => tex.destroy());
        this.detailColorTextures = [];
        this.photoDepthTexture?.destroy();
        this.hudTexture?.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer?.id && id !== this.photoLayer?.id);
        }
        if (this.captureLayer) this.app.scene.layers.remove(this.captureLayer);
        if (this.photoLayer) this.app.scene.layers.remove(this.photoLayer);
        if (this.layer) this.app.scene.layers.remove(this.layer);
    }
}
