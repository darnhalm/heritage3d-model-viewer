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

import { lodColorCss, lodContrastTextColor } from '../lod-palette';
import type { XrSessionMode } from './xr-controller';

export type XrPoiTarget = {
    id: string;
    label: string;
    position: Vec3;
    lookAt: Vec3 | null;
};

type XrWristMenuOptions = {
    app: AppBase;
    observer: Observer;
    camera: Entity;
    onResetPosition: () => void;
    onExitXr: () => void;
    onJumpToPoi: (poi: XrPoiTarget) => void;
    onSwitchRepresentation?: (id: string) => void;
    onSkyBackgroundChanged: () => void;
    isRulerActive: () => boolean;
    hasRulerMeasurement: () => boolean;
    onToggleRuler: () => void;
    onClearRuler: () => void;
    isMapEnabled: () => boolean;
    onToggleMap: () => void;
    isMrTabletop: () => boolean;
    onSetMrTabletop: (tabletop: boolean) => void;
    getHeightOffset: () => number;
    onSetHeightOffset: (offsetMeters: number) => void;
};

type MenuHitbox = {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    onClick: () => void;
};

type MenuStateSnapshot = {
    lang: 'ru' | 'en';
    accent: string;
    mode: XrSessionMode;
    pinned: boolean;
    mrTabletop: boolean;
    rulerActive: boolean;
    hasRulerMeasurement: boolean;
    mapEnabled: boolean;
    isTileset: boolean;
    showLodStrip: boolean;
    tileStats: { loading: number; queued: number; failed: number; depthCounts: number[] };
    tileLodColor: boolean;
    tileDebug: boolean;
    tileDebugMode: 'lod' | 'resolution' | 'quality';
    tileFreeze: boolean;
    tilePaused: boolean;
    tileLodLock: boolean;
    tileLodLevel: number;
    tilesetMaxDepth: number;
    heightOffset: number;
    comfortVignette: boolean;
    vignetteStrength: number;
    turnMode: 'smooth' | 'snap';
    moveSpeed: number;
    tilePriority: 'default' | 'walk';
    renderMode: string;
    unlitScene: boolean;
    hasGsplat: boolean;
    lightEnabled: boolean;
    lightIntensity: number;
    skyboxValue: string;
    skyboxOptions: Array<{ v: string; t: string }>;
    skyboxAvailable: boolean;
    skyboxExposure: number;
    skyboxBackground: string;
    skyboxBlur: number;
    representations: Array<{ id: string; label: string }>;
    selectedRepId: string;
    variants: string[];
    selectedVariant: string;
    pois: XrPoiTarget[];
    activePoiId: string;
};

// Exact PCUI grey theme palette (`@playcanvas/pcui/dist/pcui-theme-grey.scss`).
const PCUI_BG_DARKEST = '#202020';
const PCUI_BG_DARK = '#282828';
const PCUI_BG_PRIMARY = '#333333';
const PCUI_BG_HOVER = '#424242';
const PCUI_BORDER = '#3c3c3c';
const PCUI_TEXT_PRIMARY = '#ffffff';
const PCUI_TEXT_SECONDARY = '#aaaaaa';
const PCUI_DEFAULT_ACCENT = '#ff3300';

const CANVAS_W = 720;
const CANVAS_H = 1100;
const LOD_DOCK_W = 720;
const LOD_DOCK_H = 264;
const WRIST_WIDTH_M = 0.205;
const PINNED_WIDTH_M = 0.52;
const ASPECT = CANVAS_H / CANVAS_W;
const LOD_DOCK_ASPECT = LOD_DOCK_H / LOD_DOCK_W;

const WRIST_SHOW_DOT = 0.48;
const WRIST_HIDE_DOT = 0.32;
// Direct finger-poke thresholds (meters along menu local +Z normal).
const POKE_HOVER_MAX_Z = 0.085;
const POKE_PRESS_Z = 0.014;
const POKE_RELEASE_Z = 0.032;
const POKE_MIN_Z = -0.045;

const tmpInvMat = new Mat4();
const tmpRayOriginLocal = new Vec3();
const tmpRayDirLocal = new Vec3();
const tmpTipLocal = new Vec3();
const tmpHitWorld = new Vec3();
const tmpMenuPos = new Vec3();
const tmpHeadPos = new Vec3();
const tmpToHead = new Vec3();
const tmpMenuNormal = new Vec3();
const tmpLaserColor = new Color(1, 0.35, 0.15, 1);
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpForward = new Vec3();
const tmpWristOffset = new Vec3();
const tmpWristRot = new Quat();
const tmpTiltQuat = new Quat();
const tmpMat = new Mat4();

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

const parseVec3Like = (raw: unknown): Vec3 | null => {
    if (Array.isArray(raw) && raw.length >= 3) {
        const x = Number(raw[0]);
        const y = Number(raw[1]);
        const z = Number(raw[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            return new Vec3(x, y, z);
        }
    } else if (raw && typeof raw === 'object') {
        const obj = raw as { x?: unknown; y?: unknown; z?: unknown };
        const x = Number(obj.x);
        const y = Number(obj.y);
        const z = Number(obj.z);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            return new Vec3(x, y, z);
        }
    }
    return null;
};

const parseAccentColor = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw.trim()) return PCUI_DEFAULT_ACCENT;
    const trimmed = raw.trim();
    if (/^#[0-9a-f]{3,8}$/i.test(trimmed) || /^rgba?\(/i.test(trimmed)) {
        return trimmed;
    }
    return PCUI_DEFAULT_ACCENT;
};

const parseAccentToColor = (css: string, out: Color) => {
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

const drawRoundedRect = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
) => {
    const radius = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
};

const truncateText = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string => {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) * 0.5);
        if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return `${text.slice(0, Math.max(0, lo))}…`;
};

/**
 * Flat 2D PCUI-styled VR/MR menu rendered onto a HiDPI canvas quad.
 * Attaches to the left controller wrist (auto-showing when tilted toward the face)
 * and can be pinned as a floating 2D window in 3D space or toggled with the left X button.
 */
export class XrWristMenu {
    private readonly opts: XrWristMenuOptions;

    private readonly layer: Layer;

    private readonly rootEntity: Entity;

    private readonly quadEntity: Entity;

    private readonly lodDockQuad: Entity;

    private readonly canvas: HTMLCanvasElement;

    private readonly ctx: CanvasRenderingContext2D;

    private readonly texture: Texture;

    private readonly material: StandardMaterial;

    private readonly lodCanvas: HTMLCanvasElement;

    private readonly lodCtx: CanvasRenderingContext2D;

    private readonly lodTexture: Texture;

    private readonly lodMaterial: StandardMaterial;

    private hitboxes: MenuHitbox[] = [];

    private lodHitboxes: MenuHitbox[] = [];

    private visible = false;

    private manuallyClosed = false;

    private manuallyOpened = false;

    private pinned = false;

    private pinnedPos = new Vec3();

    private pinnedRot = new Quat();

    private wristGazeOpen = false;

    private hoveredId: string | null = null;

    private cursorX = -1;

    private cursorY = -1;

    private lodHoveredId: string | null = null;

    private lodCursorX = -1;

    private lodCursorY = -1;

    private lastRenderKey = '';

    private wasToggleButtonHeld = false;

    private wasTriggerHeld = false;

    private wasFingerPoking = false;

    private showLodStrip = false;

    private lastLodRenderKey = '';

    private lastRigScale = 1;

    private disposed = false;

    constructor(opts: XrWristMenuOptions) {
        this.opts = opts;

        this.layer = new Layer({
            name: 'XrWristMenu',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        opts.app.scene.layers.pushTransparent(this.layer);

        const cam = opts.camera.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        this.canvas = document.createElement('canvas');
        this.canvas.width = CANVAS_W;
        this.canvas.height = CANVAS_H;
        const ctx = this.canvas.getContext('2d');
        if (!ctx) {
            throw new Error('Failed to create 2D context for XR wrist menu.');
        }
        this.ctx = ctx;

        this.texture = new Texture(opts.app.graphicsDevice, {
            name: 'XrWristMenuTexture',
            width: CANVAS_W,
            height: CANVAS_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.texture.setSource(this.canvas);

        this.material = new StandardMaterial();
        this.material.name = 'XrWristMenuMaterial';
        this.material.useLighting = false;
        this.material.useSkybox = false;
        this.material.useFog = false;
        this.material.useTonemap = false;
        this.material.diffuse = new Color(0, 0, 0);
        this.material.emissive = new Color(1, 1, 1);
        this.material.emissiveMap = this.texture;
        this.material.opacityMap = this.texture;
        this.material.opacityMapChannel = 'a';
        this.material.opacity = 0.98;
        this.material.blendType = BLEND_NORMAL;
        this.material.depthTest = false;
        this.material.depthWrite = false;
        this.material.cull = CULLFACE_NONE;
        this.material.update();

        // Separate docked Tile LOD strip below the main menu (only shown when toggled ON).
        this.lodCanvas = document.createElement('canvas');
        this.lodCanvas.width = LOD_DOCK_W;
        this.lodCanvas.height = LOD_DOCK_H;
        const lodCtx = this.lodCanvas.getContext('2d');
        if (!lodCtx) {
            throw new Error('Failed to create 2D context for XR LOD dock.');
        }
        this.lodCtx = lodCtx;

        this.lodTexture = new Texture(opts.app.graphicsDevice, {
            name: 'XrWristLodDockTexture',
            width: LOD_DOCK_W,
            height: LOD_DOCK_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.lodTexture.setSource(this.lodCanvas);

        this.lodMaterial = new StandardMaterial();
        this.lodMaterial.name = 'XrWristLodDockMaterial';
        this.lodMaterial.useLighting = false;
        this.lodMaterial.useSkybox = false;
        this.lodMaterial.useFog = false;
        this.lodMaterial.useTonemap = false;
        this.lodMaterial.diffuse = new Color(0, 0, 0);
        this.lodMaterial.emissive = new Color(1, 1, 1);
        this.lodMaterial.emissiveMap = this.lodTexture;
        this.lodMaterial.opacityMap = this.lodTexture;
        this.lodMaterial.opacityMapChannel = 'a';
        this.lodMaterial.opacity = 0.98;
        this.lodMaterial.blendType = BLEND_NORMAL;
        this.lodMaterial.depthTest = false;
        this.lodMaterial.depthWrite = false;
        this.lodMaterial.cull = CULLFACE_NONE;
        this.lodMaterial.update();

        this.rootEntity = new Entity('XrWristMenuRoot');
        this.quadEntity = new Entity('XrWristMenuQuad');
        this.quadEntity.addComponent('render', {
            type: 'plane',
            material: this.material,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        // Rotate PlaneGeometry (+Y normal, z=-0.5 -> uv.y=0) by +90° around X so
        // local +Z faces the viewer and local +Y is canvas top (y = 0).
        this.quadEntity.setLocalEulerAngles(90, 0, 0);
        this.quadEntity.setLocalScale(WRIST_WIDTH_M, 1, WRIST_WIDTH_M * ASPECT);
        this.rootEntity.addChild(this.quadEntity);

        this.lodDockQuad = new Entity('XrWristLodDockQuad');
        this.lodDockQuad.addComponent('render', {
            type: 'plane',
            material: this.lodMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.lodDockQuad.setLocalEulerAngles(90, 0, 0);
        this.lodDockQuad.enabled = false;
        this.rootEntity.addChild(this.lodDockQuad);

        this.rootEntity.enabled = false;
        opts.app.root.addChild(this.rootEntity);

        const instances = [
            ...(this.quadEntity.render?.meshInstances ?? []),
            ...(this.lodDockQuad.render?.meshInstances ?? [])
        ];
        for (const mi of instances) {
            mi.cull = false;
        }
    }

    /** Reset visibility and interaction state when starting or ending an XR session. */
    reset() {
        this.visible = false;
        this.manuallyClosed = false;
        this.manuallyOpened = false;
        this.pinned = false;
        this.wristGazeOpen = false;
        this.hoveredId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        this.lodHoveredId = null;
        this.lodCursorX = -1;
        this.lodCursorY = -1;
        this.lastRenderKey = '';
        this.lastLodRenderKey = '';
        this.wasToggleButtonHeld = false;
        this.wasTriggerHeld = false;
        this.wasFingerPoking = false;
        this.lodDockQuad.enabled = false;
        this.rootEntity.enabled = false;
    }

    /**
     * Update menu pose, wrist auto-show / X-button toggle, raycast hover, and trigger clicks.
     *
     * @param mode - Active XR mode (`vr` or `mr`).
     * @param leftSource - Left Touch Plus controller if tracked.
     * @param rightSource - Right Touch Plus controller if tracked.
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @returns True when the right controller ray is currently interacting with the menu (suppresses teleport).
     */
    update(
        mode: XrSessionMode,
        leftSource: XrInputSource | null,
        rightSource: XrInputSource | null,
        rigScale: number
    ): boolean {
        if (this.disposed) return false;
        this.lastRigScale = rigScale;

        // Left X button (buttons[4] on Quest Touch Plus) toggles the 2D menu explicitly.
        const toggleBtn = leftSource?.gamepad?.buttons?.[4];
        const toggleHeld = !!toggleBtn && (toggleBtn.pressed || toggleBtn.value > 0.5);
        if (toggleHeld && !this.wasToggleButtonHeld) {
            if (this.visible) {
                this.closeMenu();
            } else {
                this.manuallyClosed = false;
                this.manuallyOpened = true;
                if (!leftSource || !leftSource.grip) {
                    this.pinInFrontOfHead(rigScale);
                }
                this.visible = true;
            }
        }
        this.wasToggleButtonHeld = toggleHeld;

        // Update world pose: either pinned floating 2D window or attached to left wrist.
        const widthUnits = (this.pinned ? PINNED_WIDTH_M : WRIST_WIDTH_M) * rigScale;
        const heightUnits = widthUnits * ASPECT;

        if (this.pinned) {
            this.rootEntity.setPosition(this.pinnedPos);
            this.rootEntity.setRotation(this.pinnedRot);
            this.visible = !this.manuallyClosed;
        } else if (leftSource) {
            const hasPose = this.updateWristPose(leftSource, rigScale);
            if (!hasPose) {
                this.visible = false;
            } else {
                const facingHead = this.computeHeadFacingDot();
                if (this.manuallyOpened) {
                    this.visible = true;
                } else if (!this.manuallyClosed) {
                    if (!this.wristGazeOpen && facingHead >= WRIST_SHOW_DOT) {
                        this.wristGazeOpen = true;
                    } else if (this.wristGazeOpen && facingHead <= WRIST_HIDE_DOT) {
                        this.wristGazeOpen = false;
                    }
                    this.visible = this.wristGazeOpen;
                } else {
                    // Turning the wrist away resets manual close so looking at the wrist later works again.
                    if (facingHead < WRIST_HIDE_DOT * 0.5) {
                        this.manuallyClosed = false;
                    }
                    this.visible = false;
                }
            }
        } else if (!this.manuallyOpened) {
            this.visible = false;
        }

        this.rootEntity.enabled = this.visible;
        if (!this.visible) {
            this.hoveredId = null;
            this.cursorX = -1;
            this.cursorY = -1;
            this.lodHoveredId = null;
            this.lodCursorX = -1;
            this.lodCursorY = -1;
            this.wasTriggerHeld = false;
            this.wasFingerPoking = false;
            return false;
        }

        this.quadEntity.setLocalScale(widthUnits, 1, heightUnits);

        const isTilesetNow = Boolean(this.opts.observer.get('scene.isTileset'));
        const showDock = isTilesetNow && this.showLodStrip;
        const dockHeight = widthUnits * LOD_DOCK_ASPECT;
        const dockGap = 0.012 * rigScale;
        const dockCenterY = -(heightUnits * 0.5 + dockGap + dockHeight * 0.5);

        this.lodDockQuad.enabled = showDock;
        if (showDock) {
            this.lodDockQuad.setLocalPosition(0, dockCenterY, 0);
            this.lodDockQuad.setLocalScale(widthUnits, 1, dockHeight);
        }

        // 1. Direct finger poke (bare hand-tracking: right index fingertip touching main menu or docked panel).
        let pointingAtMenu = false;
        let pokedNow = false;
        this.hoveredId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        this.lodHoveredId = null;
        this.lodCursorX = -1;
        this.lodCursorY = -1;

        const poke = this.checkFingerPoke(
            rightSource,
            widthUnits,
            heightUnits,
            showDock ? { centerY: dockCenterY, height: dockHeight } : null,
            rigScale
        );
        if (poke) {
            pointingAtMenu = true;
            const list = poke.surface === 'dock' ? this.lodHitboxes : this.hitboxes;
            const hitId = this.findHitboxIn(list, poke.canvasX, poke.canvasY);
            if (poke.surface === 'dock') {
                this.lodCursorX = poke.canvasX;
                this.lodCursorY = poke.canvasY;
                this.lodHoveredId = hitId;
            } else {
                this.cursorX = poke.canvasX;
                this.cursorY = poke.canvasY;
                this.hoveredId = hitId;
            }

            if (poke.pressed && !this.wasFingerPoking && hitId) {
                pokedNow = true;
                this.wasFingerPoking = true;
                const target = list.find(b => b.id === hitId);
                if (target) target.onClick();
            } else if (poke.released) {
                this.wasFingerPoking = false;
            }
        } else {
            this.wasFingerPoking = false;
        }

        // 2. Ray-plane intersection with right controller / far hand ray (when not poking directly).
        if (!poke && rightSource) {
            const rayOrigin = rightSource.getOrigin();
            const rayDir = rightSource.getDirection();
            const hit = this.intersectMenuPlane(
                rayOrigin,
                rayDir,
                widthUnits,
                heightUnits,
                showDock ? { centerY: dockCenterY, height: dockHeight } : null
            );
            if (hit) {
                pointingAtMenu = true;
                const list = hit.surface === 'dock' ? this.lodHitboxes : this.hitboxes;
                const hitId = this.findHitboxIn(list, hit.canvasX, hit.canvasY);
                if (hit.surface === 'dock') {
                    this.lodCursorX = hit.canvasX;
                    this.lodCursorY = hit.canvasY;
                    this.lodHoveredId = hitId;
                } else {
                    this.cursorX = hit.canvasX;
                    this.cursorY = hit.canvasY;
                    this.hoveredId = hitId;
                }

                // Draw pointer ray to the 2D menu window or docked panel.
                const accent = parseAccentColor(this.opts.observer.get('theme.primaryColor'));
                parseAccentToColor(accent, tmpLaserColor);
                this.opts.app.drawLine(rayOrigin, hit.worldPoint, tmpLaserColor);
            }
        }

        // Right Trigger (controller) or right-hand pinch (`selecting`) clicks the hovered item.
        const triggerBtn = rightSource?.gamepad?.buttons?.[0];
        const triggerHeld = !!rightSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5));
        if (!pokedNow && !poke && pointingAtMenu && triggerHeld && !this.wasTriggerHeld) {
            if (this.hoveredId) {
                const target = this.hitboxes.find(b => b.id === this.hoveredId);
                if (target) target.onClick();
            } else if (this.lodHoveredId) {
                const target = this.lodHitboxes.find(b => b.id === this.lodHoveredId);
                if (target) target.onClick();
            }
        }
        this.wasTriggerHeld = triggerHeld;

        // Redraw main 2D canvas only when observed state, hover, or cursor changed.
        const snapshot = this.readSnapshot(mode);
        const cursorKey = this.cursorX >= 0 ? `${Math.round(this.cursorX / 2)},${Math.round(this.cursorY / 2)}` : '';
        const { tileStats: _ts, ...mainState } = snapshot;
        const renderKey = JSON.stringify([mainState, this.hoveredId, cursorKey]);
        if (renderKey !== this.lastRenderKey) {
            this.lastRenderKey = renderKey;
            this.renderMenu(snapshot);
            this.texture.upload();
        }

        // Redraw docked Tiles Debug + LOD Status panel when enabled and changed.
        if (showDock) {
            const lodCursorKey = this.lodCursorX >= 0 ? `${Math.round(this.lodCursorX / 2)},${Math.round(this.lodCursorY / 2)}` : '';
            const lodKey = JSON.stringify([
                snapshot.tileStats,
                snapshot.tileLodColor,
                snapshot.tileDebug,
                snapshot.tileDebugMode,
                snapshot.tileFreeze,
                snapshot.tilePaused,
                snapshot.tileLodLock,
                snapshot.tileLodLevel,
                snapshot.tilesetMaxDepth,
                snapshot.lang,
                snapshot.accent,
                this.lodHoveredId,
                lodCursorKey
            ]);
            if (lodKey !== this.lastLodRenderKey) {
                this.lastLodRenderKey = lodKey;
                this.renderLodDock(snapshot);
                this.lodTexture.upload();
            }
        }

        return pointingAtMenu;
    }

    private closeMenu() {
        this.visible = false;
        this.pinned = false;
        this.manuallyOpened = false;
        this.manuallyClosed = true;
        this.wristGazeOpen = false;
        this.rootEntity.enabled = false;
    }

    private pinInFrontOfHead(units: number) {
        tmpHeadPos.copy(this.opts.camera.getPosition());
        tmpForward.copy(this.opts.camera.forward);
        tmpForward.y = 0;
        if (tmpForward.lengthSq() < 1e-6) {
            tmpForward.set(0, 0, -1);
        } else {
            tmpForward.normalize();
        }

        const distance = 0.92 * units;
        this.pinnedPos.copy(tmpHeadPos).add(tmpForward.clone().mulScalar(distance));
        this.pinnedPos.y = tmpHeadPos.y - 0.08 * units;

        // Build orthonormal basis where +Z points from menu toward the viewer.
        tmpToHead.copy(tmpHeadPos).sub(this.pinnedPos).normalize();
        tmpRight.cross(Vec3.UP, tmpToHead);
        if (tmpRight.lengthSq() < 1e-6) {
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
        this.pinnedRot.setFromMat4(tmpMat);
        this.pinned = true;
        this.manuallyClosed = false;
        this.manuallyOpened = true;
    }

    private updateWristPose(leftSource: XrInputSource, rigScale: number): boolean {
        // In bare hand-tracking mode, align the 2D slate with the exact wristwatch dial
        // on the back of the left wrist so it never conflicts with Meta's left-palm gesture:
        // In WebXR left-wrist joint space:
        //   -Z = toward fingers (right side of watch dial, 3 o'clock)
        //   -X = toward thumb   (top of watch dial, 12 o'clock)
        //   +Y = out of back of wrist (watch face normal toward eyes)
        if (leftSource.hand) {
            if (!leftSource.hand.tracking) return false;
            const wrist = leftSource.hand.getJointById('wrist');
            if (!wrist) return false;
            const wPos = wrist.getPosition();
            const wRot = wrist.getRotation();
            if (!wPos || !wRot) return false;

            tmpMenuPos.copy(wPos);
            tmpWristRot.copy(wRot);

            // Sit right above the wristwatch strap area on the back of the left wrist.
            tmpWristOffset.set(-0.03 * rigScale, 0.055 * rigScale, 0.025 * rigScale);
            tmpWristRot.transformVector(tmpWristOffset, tmpWristOffset);
            tmpMenuPos.add(tmpWristOffset);

            // Orthonormal basis mapping menu (+X, +Y, +Z) -> wrist (-Z, -X, +Y), det = +1.
            tmpMat.set([
                0, 0, -1, 0,
                -1, 0, 0, 0,
                0, 1, 0, 0,
                0, 0, 0, 1
            ]);
            tmpTiltQuat.setFromMat4(tmpMat);
            tmpWristRot.mul(tmpTiltQuat);

            this.rootEntity.setPosition(tmpMenuPos);
            this.rootEntity.setRotation(tmpWristRot);
            return true;
        }

        const pos = leftSource.getLocalPosition();
        const rot = leftSource.getLocalRotation();
        if (!pos || !rot) return false;
        const parent = this.opts.camera.parent;

        // Transform controller pose from XR rig space into world space.
        if (parent) {
            parent.getWorldTransform().transformPoint(pos, tmpMenuPos);
            tmpWristRot.copy(parent.getRotation()).mul(rot);
        } else {
            tmpMenuPos.copy(pos);
            tmpWristRot.copy(rot);
        }

        // Offset slightly above and inward from the left controller so it sits like a wrist slate.
        tmpWristOffset.set(0.11 * rigScale, 0.08 * rigScale, -0.02 * rigScale);
        tmpWristRot.transformVector(tmpWristOffset, tmpWristOffset);
        tmpMenuPos.add(tmpWristOffset);

        // Tilt the slate comfortably toward the viewer's eyes when holding the left hand up.
        tmpTiltQuat.setFromEulerAngles(-52, 18, 0);
        tmpWristRot.mul(tmpTiltQuat);

        this.rootEntity.setPosition(tmpMenuPos);
        this.rootEntity.setRotation(tmpWristRot);
        return true;
    }

    private computeHeadFacingDot(): number {
        tmpHeadPos.copy(this.opts.camera.getPosition());
        tmpMenuPos.copy(this.rootEntity.getPosition());
        tmpToHead.copy(tmpHeadPos).sub(tmpMenuPos);
        if (tmpToHead.lengthSq() < 1e-6) return 0;
        tmpToHead.normalize();

        // Local +Z is the front normal of the menu quad.
        this.rootEntity.getRotation().transformVector(Vec3.BACK, tmpMenuNormal);
        tmpMenuNormal.normalize();
        return tmpMenuNormal.dot(tmpToHead);
    }

    private findHitboxIn(list: MenuHitbox[], canvasX: number, canvasY: number): string | null {
        for (let i = list.length - 1; i >= 0; i--) {
            const box = list[i];
            if (
                canvasX >= box.x &&
                canvasX <= box.x + box.w &&
                canvasY >= box.y &&
                canvasY <= box.y + box.h
            ) {
                return box.id;
            }
        }
        return null;
    }

    private checkFingerPoke(
        rightSource: XrInputSource | null,
        widthUnits: number,
        heightUnits: number,
        dock: { centerY: number; height: number } | null,
        rigScale: number
    ): { surface: 'main' | 'dock'; canvasX: number; canvasY: number; pressed: boolean; released: boolean } | null {
        if (!rightSource?.hand || !rightSource.hand.tracking) return null;
        const tip = rightSource.hand.getJointById('index-finger-tip');
        if (!tip) return null;
        const tipPos = tip.getPosition();
        if (!tipPos) return null;

        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(tipPos, tmpTipLocal);

        const zMeters = tmpTipLocal.z / Math.max(1e-4, rigScale);
        if (zMeters > POKE_HOVER_MAX_Z || zMeters < POKE_MIN_Z) {
            return null;
        }

        const halfW = widthUnits * 0.5;
        if (Math.abs(tmpTipLocal.x) > halfW) return null;

        const halfH = heightUnits * 0.5;
        if (Math.abs(tmpTipLocal.y) <= halfH) {
            return {
                surface: 'main',
                canvasX: ((tmpTipLocal.x / widthUnits) + 0.5) * CANVAS_W,
                canvasY: (0.5 - (tmpTipLocal.y / heightUnits)) * CANVAS_H,
                pressed: zMeters <= POKE_PRESS_Z,
                released: zMeters >= POKE_RELEASE_Z
            };
        }

        if (dock && Math.abs(tmpTipLocal.y - dock.centerY) <= dock.height * 0.5) {
            return {
                surface: 'dock',
                canvasX: ((tmpTipLocal.x / widthUnits) + 0.5) * LOD_DOCK_W,
                canvasY: (0.5 - ((tmpTipLocal.y - dock.centerY) / dock.height)) * LOD_DOCK_H,
                pressed: zMeters <= POKE_PRESS_Z,
                released: zMeters >= POKE_RELEASE_Z
            };
        }

        return null;
    }

    private intersectMenuPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        widthUnits: number,
        heightUnits: number,
        dock: { centerY: number; height: number } | null
    ): { surface: 'main' | 'dock'; canvasX: number; canvasY: number; worldPoint: Vec3 } | null {
        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(rayOrigin, tmpRayOriginLocal);
        tmpInvMat.transformVector(rayDir, tmpRayDirLocal);

        if (Math.abs(tmpRayDirLocal.z) < 1e-5) return null;
        const t = -tmpRayOriginLocal.z / tmpRayDirLocal.z;
        if (t <= 0 || t > 12) return null;

        const localX = tmpRayOriginLocal.x + tmpRayDirLocal.x * t;
        const localY = tmpRayOriginLocal.y + tmpRayDirLocal.y * t;

        const halfW = widthUnits * 0.5;
        if (Math.abs(localX) > halfW) return null;

        const halfH = heightUnits * 0.5;
        if (Math.abs(localY) <= halfH) {
            tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
            return {
                surface: 'main',
                canvasX: ((localX / widthUnits) + 0.5) * CANVAS_W,
                canvasY: (0.5 - (localY / heightUnits)) * CANVAS_H,
                worldPoint: tmpHitWorld
            };
        }

        if (dock && Math.abs(localY - dock.centerY) <= dock.height * 0.5) {
            tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
            return {
                surface: 'dock',
                canvasX: ((localX / widthUnits) + 0.5) * LOD_DOCK_W,
                canvasY: (0.5 - ((localY - dock.centerY) / dock.height)) * LOD_DOCK_H,
                worldPoint: tmpHitWorld
            };
        }

        return null;
    }

    private readSnapshot(mode: XrSessionMode): MenuStateSnapshot {
        const obs = this.opts.observer;
        const lang = obs.get('ui.language') === 'en' ? 'en' : 'ru';
        const accent = parseAccentColor(obs.get('theme.primaryColor'));

        let representations: Array<{ id: string; label: string }> = [];
        try {
            const raw = obs.get('scene.representations.list') ?? obs.get('representations.items');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                representations = parsed
                .filter((item): item is { id: string; label?: string } => !!item && typeof item.id === 'string')
                .map(item => ({ id: item.id, label: String(item.label || item.id) }));
            }
        } catch {
            representations = [];
        }

        let variants: string[] = [];
        try {
            const raw = obs.get('scene.variant.list');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                variants = parsed.map(v => String(v)).filter(Boolean);
            }
        } catch {
            variants = [];
        }

        let pois: XrPoiTarget[] = [];
        try {
            const raw = obs.get('poi.list');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                pois = parsed
                .map((item: Record<string, unknown>, idx: number): XrPoiTarget | null => {
                    const camObj = item.camera as { position?: unknown; focus?: unknown } | undefined;
                    const camPos = parseVec3Like(camObj?.position);
                    const poiPos = parseVec3Like(item.position);
                    // Prefer the ground marker position (`item.position`) over the elevated orbital camera.
                    const targetPos = poiPos ?? camPos;
                    if (!targetPos) return null;
                    const lookAt = parseVec3Like(camObj?.focus);
                    const num = Number(item.number) || idx + 1;
                    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `POI ${num}`;
                    return {
                        id: String(item.id ?? idx),
                        label: `${num}. ${title}`,
                        position: targetPos,
                        lookAt
                    };
                })
                .filter((p): p is XrPoiTarget => p !== null);
            }
        } catch {
            pois = [];
        }

        const skyVal = String(obs.get('skybox.value') ?? 'None');
        let skyboxOptions: Array<{ v: string; t: string }> = [];
        try {
            const rawOpts = obs.get('skybox.options');
            const parsedOpts = typeof rawOpts === 'string' ? JSON.parse(rawOpts) : rawOpts;
            if (Array.isArray(parsedOpts)) {
                skyboxOptions = parsedOpts
                .filter((o): o is { v: string; t?: string } => !!o && typeof o.v === 'string')
                .map(o => ({ v: o.v, t: String(o.t || o.v) }));
            }
        } catch {
            skyboxOptions = [];
        }

        let tileStats = { loading: 0, queued: 0, failed: 0, depthCounts: [] as number[] };
        try {
            const rawStats = obs.get('scene.tilesetStats');
            if (typeof rawStats === 'string' && rawStats) {
                const parsedStats = JSON.parse(rawStats) as Partial<typeof tileStats>;
                tileStats = {
                    loading: Number(parsedStats.loading) || 0,
                    queued: Number(parsedStats.queued) || 0,
                    failed: Number(parsedStats.failed) || 0,
                    depthCounts: Array.isArray(parsedStats.depthCounts) ? parsedStats.depthCounts.map(n => Number(n) || 0) : []
                };
            }
        } catch {
            // Keep default empty stats.
        }

        return {
            lang,
            accent,
            mode,
            pinned: this.pinned,
            mrTabletop: this.opts.isMrTabletop(),
            rulerActive: this.opts.isRulerActive(),
            hasRulerMeasurement: this.opts.hasRulerMeasurement(),
            mapEnabled: this.opts.isMapEnabled(),
            isTileset: Boolean(obs.get('scene.isTileset')),
            showLodStrip: this.showLodStrip,
            tileStats,
            tileLodColor: Boolean(obs.get('debug.tileLodColor')),
            tileDebug: Boolean(obs.get('debug.tileDebug')),
            tileDebugMode: obs.get('debug.tileDebugMode') === 'resolution' ?
                'resolution' :
                (obs.get('debug.tileDebugMode') === 'quality' ? 'quality' : 'lod'),
            tileFreeze: Boolean(obs.get('debug.tileFreeze')),
            tilePaused: Boolean(obs.get('debug.tilePaused')),
            tileLodLock: Boolean(obs.get('debug.tileLodLock')),
            tileLodLevel: Math.max(0, Math.round(Number(obs.get('debug.tileLodLevel') ?? 0))),
            tilesetMaxDepth: Math.max(0, Math.round(Number(obs.get('scene.tilesetMaxDepth') ?? 0))),
            heightOffset: this.opts.getHeightOffset(),
            comfortVignette: obs.get('xr.comfortVignette') !== false,
            vignetteStrength: Number(obs.get('xr.vignetteStrength') ?? 0.75),
            turnMode: obs.get('xr.turnMode') === 'snap' ? 'snap' : 'smooth',
            moveSpeed: Number(obs.get('xr.moveSpeed') ?? 1.8),
            tilePriority: obs.get('camera.tilePriority') === 'walk' ? 'walk' : 'default',
            renderMode: String(obs.get('debug.renderMode') ?? 'default'),
            unlitScene: Boolean(obs.get('scene.unlit')),
            hasGsplat: Boolean(obs.get('scene.hasGsplat')),
            lightEnabled: obs.get('light.enabled') !== false,
            lightIntensity: Number(obs.get('light.intensity') ?? 1),
            skyboxValue: skyVal,
            skyboxOptions,
            skyboxAvailable: skyVal !== 'None' && skyVal !== '',
            skyboxExposure: Number(obs.get('skybox.exposure') ?? 0),
            skyboxBackground: String(obs.get('skybox.background') ?? 'Solid Color'),
            skyboxBlur: Math.round(Number(obs.get('skybox.blur') ?? 1)),
            representations,
            selectedRepId: String(obs.get('scene.representations.selected') ?? obs.get('representations.selected') ?? ''),
            variants,
            selectedVariant: String(obs.get('scene.variant.selected') ?? ''),
            pois,
            activePoiId: String(obs.get('poi.activeId') ?? '')
        };
    }

    private renderMenu(s: MenuStateSnapshot) {
        const ctx = this.ctx;
        const ru = s.lang === 'ru';
        const obs = this.opts.observer;
        const rigScale = this.lastRigScale;

        this.hitboxes = [];
        ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

        // Outer PCUI window shell.
        drawRoundedRect(ctx, 4, 4, CANVAS_W - 8, CANVAS_H - 8, 16);
        ctx.fillStyle = PCUI_BG_DARKEST;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = PCUI_BORDER;
        ctx.stroke();

        // Top header bar.
        ctx.save();
        drawRoundedRect(ctx, 4, 4, CANVAS_W - 8, 66, 16);
        ctx.clip();
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fillRect(4, 4, CANVAS_W - 8, 66);
        ctx.restore();

        // Subtle accent bar at the very top left.
        ctx.fillStyle = s.accent;
        ctx.fillRect(20, 22, 6, 30);

        ctx.font = '700 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`HERITAGE3D · ${s.mode === 'mr' ? 'MR' : 'VR'}`, 38, 38);

        // Pin / Wrist toggle button + Close button in header.
        const pinLabel = s.pinned ? (ru ? 'На руку' : 'Wrist') : (ru ? 'Закрепить' : 'Pin 2D');
        this.drawButton(ctx, 'pin', CANVAS_W - 228, 16, 148, 42, pinLabel, s.pinned, s.accent);
        this.drawButton(ctx, 'close', CANVAS_W - 68, 16, 48, 42, '×', false, s.accent);

        this.hitboxes.push({
            id: 'pin',
            x: CANVAS_W - 228,
            y: 16,
            w: 148,
            h: 42,
            onClick: () => {
                if (this.pinned) {
                    this.pinned = false;
                } else {
                    this.pinInFrontOfHead(rigScale);
                }
            }
        });
        this.hitboxes.push({
            id: 'close',
            x: CANVAS_W - 68,
            y: 16,
            w: 48,
            h: 42,
            onClick: () => this.closeMenu()
        });

        let y = 80;
        const padX = 22;
        const rowW = CANVAS_W - padX * 2;
        const rowH = 44;
        const gap = 7;

        // Section 1: Tools & Locomotion.
        y = this.drawSectionHeader(ctx, padX, y, rowW, ru ? 'ИНСТРУМЕНТЫ И ПЕРЕДВИЖЕНИЕ' : 'TOOLS & LOCOMOTION');

        if (s.mode === 'mr') {
            this.drawSegmentedRow(
                ctx,
                'mr-mode',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Режим MR' : 'MR View',
                ru ? 'Макет' : 'Tabletop',
                '1:1',
                s.mrTabletop,
                s.accent,
                () => this.opts.onSetMrTabletop(true),
                () => this.opts.onSetMrTabletop(false)
            );
            y += rowH + gap;
        }

        // 3D Ruler toggle + Clear button when a measurement exists.
        if (s.hasRulerMeasurement) {
            this.drawSegmentedRow(
                ctx,
                'ruler',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Линейка 3D' : '3D Ruler',
                s.rulerActive ? (ru ? 'ВКЛ' : 'ON') : (ru ? 'Вкл' : 'Start'),
                ru ? 'Сброс' : 'Clear',
                s.rulerActive,
                s.accent,
                () => this.opts.onToggleRuler(),
                () => this.opts.onClearRuler()
            );
        } else {
            this.drawToggleRow(
                ctx,
                'ruler',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Линейка 3D' : '3D Ruler',
                s.rulerActive,
                s.accent,
                ru,
                () => this.opts.onToggleRuler()
            );
        }
        y += rowH + gap;

        if (s.mode === 'vr') {
            this.drawToggleRow(
                ctx,
                'look-map',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Карта при взгляде вниз' : 'Look-Down Map',
                s.mapEnabled,
                s.accent,
                ru,
                () => this.opts.onToggleMap()
            );
            y += rowH + gap;

            this.drawToggleRow(
                ctx,
                'vignette',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Затемнение при движении' : 'Motion Vignette',
                s.comfortVignette,
                s.accent,
                ru,
                () => obs.set('xr.comfortVignette', !s.comfortVignette)
            );
            y += rowH + gap;

            this.drawStepperRow(
                ctx,
                'vignette-str',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Сила затемнения' : 'Vignette Strength',
                `${Math.round(s.vignetteStrength * 100)}%`,
                s.accent,
                () => obs.set('xr.vignetteStrength', Number(clamp(s.vignetteStrength - 0.15, 0.2, 1.0).toFixed(2))),
                () => obs.set('xr.vignetteStrength', Number(clamp(s.vignetteStrength + 0.15, 0.2, 1.0).toFixed(2)))
            );
            y += rowH + gap;

            this.drawSegmentedRow(
                ctx,
                'turn-mode',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Поворот' : 'Turn Mode',
                ru ? 'Плавный' : 'Smooth',
                ru ? 'Шаг' : 'Snap',
                s.turnMode === 'smooth',
                s.accent,
                () => obs.set('xr.turnMode', 'smooth'),
                () => obs.set('xr.turnMode', 'snap')
            );
            y += rowH + gap;

            this.drawStepperRow(
                ctx,
                'move-speed',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Скорость ходьбы' : 'Walk Speed',
                `${s.moveSpeed.toFixed(1)} m/s`,
                s.accent,
                () => obs.set('xr.moveSpeed', Number(clamp(s.moveSpeed - 0.4, 0.6, 5.0).toFixed(1))),
                () => obs.set('xr.moveSpeed', Number(clamp(s.moveSpeed + 0.4, 0.6, 5.0).toFixed(1)))
            );
            y += rowH + gap;

            const heightStr = `${s.heightOffset >= 0 ? '+' : ''}${s.heightOffset.toFixed(1)} ${ru ? 'м' : 'm'}`;
            this.drawStepperRow(
                ctx,
                'height-offset',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Рост (смещение)' : 'Height Offset',
                heightStr,
                s.accent,
                () => this.opts.onSetHeightOffset(Number(clamp(s.heightOffset - 0.1, -0.8, 2.0).toFixed(1))),
                () => this.opts.onSetHeightOffset(Number(clamp(s.heightOffset + 0.1, -0.8, 2.0).toFixed(1)))
            );
            y += rowH + gap;
        }

        this.drawSegmentedRow(
            ctx,
            'tile-priority',
            padX,
            y,
            rowW,
            rowH,
            ru ? 'Тайлизация' : 'Tile Streaming',
            ru ? 'Грубые' : 'Coarsest',
            ru ? 'Интерьер' : 'Interior',
            s.tilePriority === 'default',
            s.accent,
            () => obs.set('camera.tilePriority', 'default'),
            () => obs.set('camera.tilePriority', 'walk')
        );
        y += rowH + gap;

        if (s.isTileset) {
            this.drawToggleRow(
                ctx,
                'lod-strip-toggle',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Отладка тайлов' : 'Tiles Debug',
                s.showLodStrip,
                s.accent,
                ru,
                () => {
                    this.showLodStrip = !this.showLodStrip;
                }
            );
            y += rowH + 10;
        } else {
            y += 6;
        }

        // Section 2: Scene & Lighting (curated from Left Panel).
        y = this.drawSectionHeader(ctx, padX, y, rowW, ru ? 'СЦЕНА И СВЕТ' : 'SCENE & LIGHTING');

        if (!s.hasGsplat) {
            this.drawSegmentedRow(
                ctx,
                'render-mode',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Рендер' : 'Shading',
                ru ? 'Финал' : 'Final',
                ru ? 'Глина' : 'Clay',
                s.renderMode !== 'clay',
                s.accent,
                () => obs.set('debug.renderMode', 'default'),
                () => obs.set('debug.renderMode', 'clay')
            );
            y += rowH + gap;
        }

        if (!s.unlitScene && !s.hasGsplat) {
            this.drawToggleRow(
                ctx,
                'light-enabled',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Направленный свет' : 'Scene Light',
                s.lightEnabled,
                s.accent,
                ru,
                () => obs.set('light.enabled', !s.lightEnabled)
            );
            y += rowH + gap;

            this.drawStepperRow(
                ctx,
                'light-intensity',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Яркость света' : 'Light Intensity',
                s.lightIntensity.toFixed(2),
                s.accent,
                () => obs.set('light.intensity', Number(clamp(s.lightIntensity - 0.25, 0, 5).toFixed(2))),
                () => obs.set('light.intensity', Number(clamp(s.lightIntensity + 0.25, 0, 5).toFixed(2)))
            );
            y += rowH + gap;
        }

        if (!s.hasGsplat && s.mode === 'vr') {
            const isSolid = s.skyboxBackground === 'Solid Color' || !s.skyboxAvailable;
            this.drawSegmentedRow(
                ctx,
                'sky-bg',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Фон сцены' : 'Background',
                ru ? 'Цвет' : 'Color',
                'HDRI',
                isSolid,
                s.accent,
                () => {
                    obs.set('skybox.background', 'Solid Color');
                    this.opts.onSkyBackgroundChanged();
                },
                () => {
                    if (!s.skyboxAvailable) {
                        const firstHdri = s.skyboxOptions.find(o => o.v !== 'None');
                        if (firstHdri) obs.set('skybox.value', firstHdri.v);
                    }
                    obs.set('skybox.background', 'Infinite Sphere');
                    this.opts.onSkyBackgroundChanged();
                }
            );
            y += rowH + gap;
        }

        if (!s.hasGsplat && s.skyboxOptions.length > 0) {
            const idx = Math.max(0, s.skyboxOptions.findIndex(o => o.v === s.skyboxValue));
            const currentSky = s.skyboxOptions[idx] ?? s.skyboxOptions[0];
            const selectSky = (nextIdx: number) => {
                const chosen = s.skyboxOptions[(nextIdx + s.skyboxOptions.length) % s.skyboxOptions.length];
                obs.set('skybox.value', chosen.v);
                if (s.mode === 'vr' && chosen.v === 'None') {
                    obs.set('skybox.background', 'Solid Color');
                    this.opts.onSkyBackgroundChanged();
                }
            };
            this.drawCycleRow(
                ctx,
                'sky-hdri',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Карта HDRI' : 'HDRI Map',
                currentSky.t,
                s.accent,
                () => selectSky(idx - 1),
                () => selectSky(idx + 1)
            );
            y += rowH + gap;
        }

        if (s.skyboxAvailable && !s.hasGsplat) {
            if (s.mode === 'vr' && s.skyboxBackground === 'Infinite Sphere') {
                this.drawStepperRow(
                    ctx,
                    'sky-blur',
                    padX,
                    y,
                    rowW,
                    rowH,
                    ru ? 'Размытие неба' : 'Sky Blur',
                    `${s.skyboxBlur}`,
                    s.accent,
                    () => obs.set('skybox.blur', clamp(s.skyboxBlur - 1, 0, 5)),
                    () => obs.set('skybox.blur', clamp(s.skyboxBlur + 1, 0, 5))
                );
                y += rowH + gap;
            }

            this.drawStepperRow(
                ctx,
                'env-ev',
                padX,
                y,
                rowW,
                rowH,
                ru ? 'Окружение (EV)' : 'Environment (EV)',
                `${s.skyboxExposure >= 0 ? '+' : ''}${s.skyboxExposure.toFixed(1)}`,
                s.accent,
                () => obs.set('skybox.exposure', Number(clamp(s.skyboxExposure - 0.5, -4, 4).toFixed(1))),
                () => obs.set('skybox.exposure', Number(clamp(s.skyboxExposure + 0.5, -4, 4).toFixed(1)))
            );
            y += rowH + gap;
        }

        // Section 3: Dynamic Model Content (Representations / Variants / POI).
        const hasReps = s.representations.length > 1 && !!this.opts.onSwitchRepresentation;
        const hasVariants = s.variants.length > 0;
        const hasPois = s.pois.length > 0;

        if ((hasReps || hasVariants || hasPois) && y < CANVAS_H - 170) {
            y += 6;
            y = this.drawSectionHeader(ctx, padX, y, rowW, ru ? 'МОДЕЛЬ И ТОЧКИ' : 'MODEL & POI');

            if (hasReps && y < CANVAS_H - 132) {
                const idx = Math.max(0, s.representations.findIndex(r => r.id === s.selectedRepId));
                const current = s.representations[idx] ?? s.representations[0];
                this.drawCycleRow(
                    ctx,
                    'rep',
                    padX,
                    y,
                    rowW,
                    rowH,
                    ru ? 'Модель' : 'Model',
                    current.label,
                    s.accent,
                    () => {
                        const prev = s.representations[(idx - 1 + s.representations.length) % s.representations.length];
                        this.opts.onSwitchRepresentation?.(prev.id);
                    },
                    () => {
                        const next = s.representations[(idx + 1) % s.representations.length];
                        this.opts.onSwitchRepresentation?.(next.id);
                    }
                );
                y += rowH + gap;
            }

            if (hasVariants && y < CANVAS_H - 132) {
                const allVariants = ['', ...s.variants];
                const idx = Math.max(0, allVariants.indexOf(s.selectedVariant));
                const label = allVariants[idx] || (ru ? 'Оригинал' : 'Original');
                this.drawCycleRow(
                    ctx,
                    'variant',
                    padX,
                    y,
                    rowW,
                    rowH,
                    ru ? 'Слой' : 'Layer',
                    label,
                    s.accent,
                    () => obs.set('scene.variant.selected', allVariants[(idx - 1 + allVariants.length) % allVariants.length]),
                    () => obs.set('scene.variant.selected', allVariants[(idx + 1) % allVariants.length])
                );
                y += rowH + gap;
            }

            if (hasPois && y < CANVAS_H - 132) {
                const idx = Math.max(0, s.pois.findIndex(p => p.id === s.activePoiId));
                const current = s.pois[idx] ?? s.pois[0];
                this.drawCycleRow(
                    ctx,
                    'poi',
                    padX,
                    y,
                    rowW,
                    rowH,
                    'POI',
                    current.label,
                    s.accent,
                    () => {
                        const prev = s.pois[(idx - 1 + s.pois.length) % s.pois.length];
                        obs.set('poi.activeId', prev.id);
                        this.opts.onJumpToPoi(prev);
                    },
                    () => {
                        const next = s.pois[(idx + 1) % s.pois.length];
                        obs.set('poi.activeId', next.id);
                        this.opts.onJumpToPoi(next);
                    }
                );
            }
        }

        // Footer bar: Reset position + Exit XR + subtle X-button hint.
        const footerY = CANVAS_H - 88;
        const halfBtnW = (rowW - 14) * 0.5;
        this.drawButton(ctx, 'reset', padX, footerY, halfBtnW, 48, ru ? 'В начало' : 'Reset Pose', false, s.accent);
        this.drawButton(ctx, 'exit', padX + halfBtnW + 14, footerY, halfBtnW, 48, ru ? 'Выйти из VR' : 'Exit VR', true, s.accent);

        this.hitboxes.push({
            id: 'reset',
            x: padX,
            y: footerY,
            w: halfBtnW,
            h: 48,
            onClick: () => this.opts.onResetPosition()
        });
        this.hitboxes.push({
            id: 'exit',
            x: padX + halfBtnW + 14,
            y: footerY,
            w: halfBtnW,
            h: 48,
            onClick: () => this.opts.onExitXr()
        });

        ctx.font = '500 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
            ru ? 'Левый X — открыть/скрыть меню · Правый триггер — выбор / телепорт' : 'Left X — toggle menu · Right trigger — click / teleport',
            CANVAS_W * 0.5,
            CANVAS_H - 22
        );

        // Draw crisp laser cursor dot on the 2D canvas when aimed at the menu.
        if (this.cursorX >= 0 && this.cursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.cursorX, this.cursorY, 10, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = s.accent;
            ctx.stroke();
        }
    }

    private renderLodDock(s: MenuStateSnapshot) {
        const ctx = this.lodCtx;
        const obs = this.opts.observer;
        const ru = s.lang === 'ru';
        this.lodHitboxes = [];

        ctx.clearRect(0, 0, LOD_DOCK_W, LOD_DOCK_H);

        drawRoundedRect(ctx, 4, 4, LOD_DOCK_W - 8, LOD_DOCK_H - 8, 16);
        ctx.fillStyle = PCUI_BG_DARKEST;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = PCUI_BORDER;
        ctx.stroke();

        const padX = 20;
        const rowW = LOD_DOCK_W - padX * 2;
        const gap = 8;

        // Row 1: Tile LOD loading status strip.
        this.drawTileLodStrip(ctx, padX, 16, rowW, 42, s.tileStats, ru, s.accent);

        // Row 2: Main debug toggles — Color the model | Tile Bounds (OBB).
        const y2 = 70;
        const btnH = 48;
        const halfW = (rowW - gap) * 0.5;
        this.drawDockButton(ctx, 'dock-lod-color', padX, y2, halfW, btnH, ru ? 'Цвет блоков' : 'Color Model', s.tileLodColor, s.accent, () => {
            obs.set('debug.tileLodColor', !s.tileLodColor);
        });
        this.drawDockButton(ctx, 'dock-tile-bounds', padX + halfW + gap, y2, halfW, btnH, ru ? 'Границы (OBB)' : 'Tile Bounds', s.tileDebug, s.accent, () => {
            obs.set('debug.tileDebug', !s.tileDebug);
        });

        // Row 3: Color scheme — By LOD | By Resolution | Tile Quality.
        const y3 = y2 + btnH + gap;
        const thirdW = (rowW - gap * 2) / 3;
        this.drawDockButton(ctx, 'dock-mode-lod', padX, y3, thirdW, btnH, ru ? 'По LOD' : 'By LOD', s.tileDebugMode === 'lod', s.accent, () => {
            obs.set('debug.tileDebugMode', 'lod');
        });
        this.drawDockButton(ctx, 'dock-mode-res', padX + thirdW + gap, y3, thirdW, btnH, ru ? 'Разрешение' : 'Resolution', s.tileDebugMode === 'resolution', s.accent, () => {
            obs.set('debug.tileDebugMode', 'resolution');
        });
        this.drawDockButton(ctx, 'dock-mode-qual', padX + (thirdW + gap) * 2, y3, thirdW, btnH, ru ? 'Качество' : 'Quality', s.tileDebugMode === 'quality', s.accent, () => {
            obs.set('debug.tileDebugMode', 'quality');
        });

        // Row 4: Freeze | Pause | Isolate LOD (- / value / +).
        const y4 = y3 + btnH + gap;
        const actionW = 160;
        this.drawDockButton(ctx, 'dock-freeze', padX, y4, actionW, btnH, ru ? 'Заморозка' : 'Freeze', s.tileFreeze, s.accent, () => {
            obs.set('debug.tileFreeze', !s.tileFreeze);
        });
        this.drawDockButton(ctx, 'dock-pause', padX + actionW + gap, y4, actionW, btnH, ru ? 'Пауза' : 'Pause', s.tilePaused, s.accent, () => {
            obs.set('debug.tilePaused', !s.tilePaused);
        });

        const isoX = padX + (actionW + gap) * 2;
        const isoW = rowW - (actionW + gap) * 2;
        const stepBtnW = 54;
        const currentIso = s.tileLodLock ? Math.min(s.tileLodLevel, s.tilesetMaxDepth) : -1;
        const setIso = (nextVal: number) => {
            const clamped = clamp(nextVal, -1, s.tilesetMaxDepth);
            if (clamped >= 0) obs.set('debug.tileLodLevel', clamped);
            obs.set('debug.tileLodLock', clamped >= 0);
        };

        drawRoundedRect(ctx, isoX, y4, isoW, btnH, 8);
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fill();

        this.drawDockButton(ctx, 'dock-iso-dec', isoX + 6, y4 + 6, stepBtnW, btnH - 12, '−', false, s.accent, () => setIso(currentIso - 1));
        this.drawDockButton(ctx, 'dock-iso-inc', isoX + isoW - stepBtnW - 6, y4 + 6, stepBtnW, btnH - 12, '+', false, s.accent, () => setIso(currentIso + 1));

        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = s.tileLodLock ? s.accent : PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const isoText = s.tileLodLock ? `LOD ${currentIso}` : (ru ? 'LOD: Все' : 'LOD: All');
        ctx.fillText(isoText, isoX + isoW * 0.5, y4 + btnH * 0.5 + 1);

        // Draw pointer cursor dot on the docked panel when aimed/poked.
        if (this.lodCursorX >= 0 && this.lodCursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.lodCursorX, this.lodCursorY, 10, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = s.accent;
            ctx.stroke();
        }
    }

    private drawDockButton(
        ctx: CanvasRenderingContext2D,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        active: boolean,
        accent: string,
        onClick: () => void
    ) {
        const hovered = this.lodHoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = active ? accent : (hovered ? PCUI_BG_HOVER : PCUI_BG_PRIMARY);
        ctx.fill();

        if (hovered) {
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = active ? '#ffffff' : accent;
            ctx.stroke();
        }

        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, label, w - 12), x + w * 0.5, y + h * 0.5 + 1);

        this.lodHitboxes.push({ id, x, y, w, h, onClick });
    }

    private drawTileLodStrip(
        ctx: CanvasRenderingContext2D,
        x: number,
        y: number,
        w: number,
        h: number,
        stats: { loading: number; queued: number; failed: number; depthCounts: number[] },
        ru: boolean,
        accent: string
    ) {
        const streaming = stats.loading > 0 || stats.queued > 0;
        const levels = stats.depthCounts
        .map((count, lod) => ({ lod, count }))
        .filter(item => item.count > 0);
        const total = levels.reduce((sum, item) => sum + item.count, 0);

        const labelW = 148;
        const barX = x + labelW;
        const barW = w - labelW;

        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = streaming ? accent : PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const statusText = streaming ?
            `${ru ? 'Тайлы' : 'Tiles'} · ${stats.loading + stats.queued}` :
            (ru ? 'Тайлы · Готово' : 'Tiles · Ready');
        ctx.fillText(statusText, x + 4, y + h * 0.5);

        ctx.save();
        drawRoundedRect(ctx, barX, y + 4, barW, h - 8, 7);
        ctx.clip();
        ctx.fillStyle = PCUI_BG_PRIMARY;
        ctx.fillRect(barX, y + 4, barW, h - 8);

        if (total > 0) {
            let curX = barX;
            for (const { lod, count } of levels) {
                const segW = (count / total) * barW;
                ctx.fillStyle = lodColorCss(lod);
                ctx.fillRect(curX, y + 4, segW + 0.5, h - 8);
                if (segW >= 22) {
                    ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                    ctx.fillStyle = lodContrastTextColor(lod);
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(String(lod), curX + segW * 0.5, y + h * 0.5 + 1);
                }
                curX += segW;
            }
        }
        ctx.restore();

        drawRoundedRect(ctx, barX, y + 4, barW, h - 8, 7);
        ctx.lineWidth = streaming ? 2 : 1.5;
        ctx.strokeStyle = stats.failed > 0 ? '#ef4444' : (streaming ? accent : PCUI_BORDER);
        ctx.stroke();
    }

    private drawSectionHeader(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, title: string): number {
        drawRoundedRect(ctx, x, y, w, 30, 6);
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fill();

        ctx.font = '700 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(title, x + 12, y + 15);
        return y + 38;
    }

    private drawButton(
        ctx: CanvasRenderingContext2D,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        active: boolean,
        accent: string
    ) {
        const hovered = this.hoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = active ? accent : (hovered ? PCUI_BG_HOVER : PCUI_BG_PRIMARY);
        ctx.fill();

        if (hovered) {
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = active ? '#ffffff' : accent;
            ctx.stroke();
        }

        ctx.font = '600 19px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, label, w - 14), x + w * 0.5, y + h * 0.5 + 1);
    }

    private drawToggleRow(
        ctx: CanvasRenderingContext2D,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        value: boolean,
        accent: string,
        ru: boolean,
        onClick: () => void
    ) {
        const hovered = this.hoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = hovered ? PCUI_BG_HOVER : PCUI_BG_DARK;
        ctx.fill();

        ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + 14, y + h * 0.5);

        const pillW = 104;
        const pillH = 34;
        const pillX = x + w - pillW - 10;
        const pillY = y + (h - pillH) * 0.5;
        drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 17);
        ctx.fillStyle = value ? accent : PCUI_BG_PRIMARY;
        ctx.fill();

        ctx.font = '700 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.fillText(value ? (ru ? 'ВКЛ' : 'ON') : (ru ? 'ВЫКЛ' : 'OFF'), pillX + pillW * 0.5, pillY + pillH * 0.5 + 1);

        this.hitboxes.push({ id, x, y, w, h, onClick });
    }

    private drawSegmentedRow(
        ctx: CanvasRenderingContext2D,
        idPrefix: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        leftLabel: string,
        rightLabel: string,
        leftActive: boolean,
        accent: string,
        onLeft: () => void,
        onRight: () => void
    ) {
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fill();

        ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + 14, y + h * 0.5);

        const btnW = 136;
        const btnH = 36;
        const btnY = y + (h - btnH) * 0.5;
        const rightX = x + w - btnW - 8;
        const leftX = rightX - btnW - 8;

        this.drawButton(ctx, `${idPrefix}-l`, leftX, btnY, btnW, btnH, leftLabel, leftActive, accent);
        this.drawButton(ctx, `${idPrefix}-r`, rightX, btnY, btnW, btnH, rightLabel, !leftActive, accent);

        this.hitboxes.push({ id: `${idPrefix}-l`, x: leftX, y: btnY, w: btnW, h: btnH, onClick: onLeft });
        this.hitboxes.push({ id: `${idPrefix}-r`, x: rightX, y: btnY, w: btnW, h: btnH, onClick: onRight });
    }

    private drawStepperRow(
        ctx: CanvasRenderingContext2D,
        idPrefix: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        valueText: string,
        accent: string,
        onDec: () => void,
        onInc: () => void
    ) {
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fill();

        ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + 14, y + h * 0.5);

        const btnW = 54;
        const btnH = 36;
        const btnY = y + (h - btnH) * 0.5;
        const valW = 112;
        const incX = x + w - btnW - 8;
        const valX = incX - valW - 6;
        const decX = valX - btnW - 6;

        this.drawButton(ctx, `${idPrefix}-dec`, decX, btnY, btnW, btnH, '−', false, accent);
        this.drawButton(ctx, `${idPrefix}-inc`, incX, btnY, btnW, btnH, '+', false, accent);

        ctx.font = '600 19px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(valueText, valX + valW * 0.5, y + h * 0.5 + 1);

        this.hitboxes.push({ id: `${idPrefix}-dec`, x: decX, y: btnY, w: btnW, h: btnH, onClick: onDec });
        this.hitboxes.push({ id: `${idPrefix}-inc`, x: incX, y: btnY, w: btnW, h: btnH, onClick: onInc });
    }

    private drawCycleRow(
        ctx: CanvasRenderingContext2D,
        idPrefix: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        valueText: string,
        accent: string,
        onPrev: () => void,
        onNext: () => void
    ) {
        drawRoundedRect(ctx, x, y, w, h, 8);
        ctx.fillStyle = PCUI_BG_DARK;
        ctx.fill();

        ctx.font = '500 19px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + 14, y + h * 0.5);

        const btnW = 48;
        const btnH = 36;
        const btnY = y + (h - btnH) * 0.5;
        const valW = 240;
        const nextX = x + w - btnW - 8;
        const valX = nextX - valW - 6;
        const prevX = valX - btnW - 6;

        this.drawButton(ctx, `${idPrefix}-prev`, prevX, btnY, btnW, btnH, '◀', false, accent);
        this.drawButton(ctx, `${idPrefix}-next`, nextX, btnY, btnW, btnH, '▶', false, accent);

        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, valueText, valW - 8), valX + valW * 0.5, y + h * 0.5 + 1);

        this.hitboxes.push({ id: `${idPrefix}-prev`, x: prevX, y: btnY, w: btnW, h: btnH, onClick: onPrev });
        this.hitboxes.push({ id: `${idPrefix}-next`, x: nextX, y: btnY, w: btnW, h: btnH, onClick: onNext });
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.rootEntity.destroy();
        this.material.destroy();
        this.texture.destroy();
        this.lodMaterial.destroy();
        this.lodTexture.destroy();
        const cam = this.opts.camera.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.opts.app.scene.layers.remove(this.layer);
    }
}
