import type { Observer } from '@playcanvas/observer';
import {
    DEVICETYPE_WEBGL2,
    FOG_EXP2,
    FOG_NONE,
    LAYERID_SKYBOX,
    XRHAND_LEFT,
    XRHAND_RIGHT,
    XRSPACE_LOCAL,
    XRSPACE_LOCALFLOOR,
    XRTYPE_AR,
    XRTYPE_VR,
    Color,
    Entity,
    Quat,
    Vec3,
    XrManager,
    type AppBase,
    type BoundingBox,
    type LightComponent,
    type XrInputSource
} from 'playcanvas';

import { GALLERY_DARK_STUDIO_CLEAR_COLOR, XrGalleryWall, type GalleryWallInfo } from './xr-gallery-wall';
import { XrHandsVisuals, type XrMicrogestureAction } from './xr-hands';
import { XrHelpPanel } from './xr-help-panel';
import { XrLookDownMap, type XrMapOverviewState, type XrMapRegion } from './xr-map';
import { XrMarkupTool, type XrMarkupCallbacks } from './xr-markup-tool';
import { XrPoiTour } from './xr-poi-tour';
import { attachXrTrackingGuard, isXrSourceTracked } from './xr-pose-guard';
import { loadXrPrefsCookie, loadXrSceneSkyCookie, normalizeXrTurnMode, saveXrPrefsCookie, saveXrSceneSkyCookie, type XrTurnMode } from './xr-prefs-cookie';
import { getHandPalmDotUp, getScaledRayOrigin } from './xr-ray-utils';
import { XrRulerTool } from './xr-ruler';
import { XrTeleportHelper, type WalkSurfaceProbeFn } from './xr-teleport';
import { XrComfortVignette } from './xr-vignette';
import { XrWristMenu, type XrPoiTarget } from './xr-wrist-menu';

export type XrSessionMode = 'vr' | 'mr';

type XrControllerOptions = {
    app: AppBase;
    observer: Observer;
    camera: Entity;
    vrOrigin: Entity;
    probeWalkSurface: WalkSurfaceProbeFn;
    getSceneBounds: () => BoundingBox;
    getEyeHeight: () => number;
    getMetersPerSceneUnit: () => number;
    isWalkMode: () => boolean;
    getOverviewState?: () => XrMapOverviewState | null;
    getMapRegionCover?: (region: XrMapRegion) => XrMapOverviewState | null;
    estimatePreloadZone?: (
        zone: XrMapRegion,
        maxDepth: number
    ) => { tiles: number; estimatedMb: number; depth: number } | null;
    getGalleryWallInfo?: () => GalleryWallInfo | null;
    switchRepresentation?: (id: string) => void;
    markupCallbacks?: XrMarkupCallbacks;
    onSessionStart: (mode: XrSessionMode) => void;
    onSessionEnd: () => void;
    onError: (message: string) => void;
};

const STICK_DEADZONE = 0.18;
const SNAP_HIGH_THRESHOLD = 0.65;
const SNAP_LOW_THRESHOLD = 0.35;
const WALK_STEP_HEIGHT_METERS = 0.45;
const WALK_RADIUS_METERS = 0.3;
const MIN_WALKABLE_NORMAL_Y = 0.35;
const MAX_WALL_NORMAL_Y = 0.55;
const XR_HEADSET_UA_RE = /\b(?:OculusBrowser|Quest|Pico|Vive|Wolvic|OpenXR|SteamVR|HoloLens|Magic Leap|VisionOS|Apple Vision|Mobile VR|VR)\b/i;
const MOBILE_UA_RE = /\b(?:Android|iPhone|iPad|iPod|Mobile|Tablet)\b/i;

const isNonHeadsetMobile = (): boolean => {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    if (XR_HEADSET_UA_RE.test(ua)) return false;
    return MOBILE_UA_RE.test(ua);
};

const tmpForward = new Vec3();
const tmpRight = new Vec3();
const tmpMove = new Vec3();
const tmpHeadWorld = new Vec3();
const tmpProbeOrigin = new Vec3();
const tmpOriginPos = new Vec3();
const tmpRotQuat = new Quat();
const tmpRayOrigin = new Vec3();
const tmpRayDir = new Vec3();
const tmpAccentColor = new Color(1, 0.2, 0, 1);
const DOWN = new Vec3(0, -1, 0);

const readThemeAccentColor = (raw: unknown, out: Color): Color => {
    if (typeof raw === 'string') {
        const rgbMatch = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (rgbMatch) {
            out.set(Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255, 1);
            return out;
        }
        const hex = raw.trim().replace('#', '');
        if (hex.length === 6) {
            const n = parseInt(hex, 16);
            if (Number.isFinite(n)) {
                out.set(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1);
                return out;
            }
        }
    }
    out.set(1, 0.2, 0, 1);
    return out;
};

const applyStickDeadzone = (value: number) => {
    const abs = Math.abs(value);
    if (abs < STICK_DEADZONE) return 0;
    return Math.sign(value) * ((abs - STICK_DEADZONE) / (1 - STICK_DEADZONE));
};

const readStickAxes = (source: XrInputSource | null): { x: number; y: number } => {
    const axes = source?.gamepad?.axes;
    if (!axes || axes.length < 2) return { x: 0, y: 0 };
    // Standard Quest Touch Plus ("xr-standard") places primary thumbstick at axes[2], axes[3].
    const ix = axes.length >= 4 ? 2 : 0;
    const iy = axes.length >= 4 ? 3 : 1;
    return {
        x: applyStickDeadzone(axes[ix] ?? 0),
        y: applyStickDeadzone(axes[iy] ?? 0)
    };
};

const tmpFingerV1 = new Vec3();
const tmpFingerV2 = new Vec3();
const tmpPalmFwd = new Vec3();
const tmpPalmLat = new Vec3();
const tmpPalmNorm = new Vec3();
const tmpThumbDelta = new Vec3();
const tmpThumbLocal = new Vec3();
const tmpDefVec = new Vec3();
const tmpCurVec = new Vec3();
const OPEN_PALM_FINGERS = [
    ['middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-tip'],
    ['ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-tip'],
    ['pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-tip']
] as const;

const isButtonPressed = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.pressed || btn.value > 0.5);
};

// Official Meta Horizon OS `oculus-hand` WebXR Input Profile (`XR_META_hand_tracking_microgestures`):
const HAND_MICROGESTURE_BUTTONS: ReadonlyArray<readonly [XrMicrogestureAction, number]> = [
    ['swipe-left', 5],
    ['swipe-right', 6],
    ['swipe-forward', 7],
    ['swipe-backward', 8],
    ['tap-thumb', 9]
];
const MICROGESTURE_GLIDE_DURATION = 0.24;

const readThemeAccentCss = (raw: unknown): string => {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && raw.length >= 3) {
        const to255 = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)));
        return `rgb(${to255(Number(raw[0]))}, ${to255(Number(raw[1]))}, ${to255(Number(raw[2]))})`;
    }
    return '#ff3300';
};

/**
 * Meta Quest 3 WebXR controller supporting both VR (`immersive-vr`) and
 * colour Passthrough MR (`immersive-ar`) over a shared `vrOrigin -> camera` rig.
 */
export class XrSessionController {
    private readonly opts: XrControllerOptions;

    private readonly hands: XrHandsVisuals;

    private readonly ruler: XrRulerTool;

    private readonly markup: XrMarkupTool;

    private readonly lookDownMap: XrLookDownMap;

    private readonly poiTour: XrPoiTour;

    private readonly helpPanel: XrHelpPanel;

    private readonly galleryWall: XrGalleryWall;

    private readonly wristMenu: XrWristMenu;

    private readonly vignette: XrComfortVignette;

    private readonly teleport: XrTeleportHelper;

    private mrTabletop = true;

    private tabletopAnchor = new Vec3();

    private tabletopScale = 1;

    private heightOffsetMeters = 0;

    private nativeVrAvailable = false;

    private nativeArAvailable = false;

    private webglVrAvailable = false;

    private webglArAvailable = false;

    private activeMode: XrSessionMode | null = null;

    private pendingMode: XrSessionMode | null = null;

    private snapReady = true;

    private readonly prevMicrogestures: Record<'left' | 'right', Record<XrMicrogestureAction, boolean>> = {
        left: { 'swipe-left': false, 'swipe-right': false, 'swipe-forward': false, 'swipe-backward': false, 'tap-thumb': false },
        right: { 'swipe-left': false, 'swipe-right': false, 'swipe-forward': false, 'swipe-backward': false, 'tap-thumb': false }
    };

    private microGlideDir = 0;

    private microGlideTotalM = 0;

    private microGlideElapsed = 0;

    private microCruiseWalkDir: -1 | 0 | 1 = 0;

    private microCruiseTurnDir: -1 | 0 | 1 = 0;

    private microCruiseWalkBlend = 0;

    private microCruiseTurnBlend = 0;

    private microCruiseHandSide: 'left' | 'right' | null = null;

    private microCruiseOpenTimer = 0;

    private microCruiseNeutral = new Vec3();

    private microCruiseHasNeutral = false;

    private microCruisePeak = new Vec3();

    private microCruisePeakDist = 0;

    private microCruiseStartedMs = 0;

    private microCruiseNeutralTimer = 0;

    private readonly thumbHistory: Record<'left' | 'right', Array<{ t: number; x: number; y: number; z: number }>> = {
        left: [],
        right: []
    };

    private controllerTurnMode: XrTurnMode = 'smooth';

    private handTurnMode: XrTurnMode = 'snap';

    private activeInputIsHands: boolean | null = null;

    private syncingTurnMode = false;

    private lastPointingAtUi = false;

    private wasTriggerHeld = false;

    private wasExitButtonHeld = false;

    private teleportCandidate: Vec3 | null = null;

    private savedSkyboxLayerEnabled = true;

    private savedCameraClearColor = new Color(0, 0, 0, 0);

    private savedWrapperBg = '';

    private savedFogType: string = FOG_NONE;

    private savedFogDensity = 0;

    private savedFogColor = new Color(0, 0, 0);

    private savedLightShadows: Array<{ light: LightComponent; castShadows: boolean }> = [];

    private autoHzTier: 72 | 90 | 120 = 90;

    private autoFrameMsEma = 11;

    private autoWorkMsEma = 5;

    private autoFrameStartMs = 0;

    private autoOverBudgetSec = 0;

    private autoUnderBudgetSec = 0;

    private autoCooldownUntilMs = 0;

    private autoDropCount = 0;

    private readonly onAppFrameUpdate = () => {
        if (this.active) {
            this.autoFrameStartMs = performance.now();
        }
    };

    private readonly onAppFrameEnd = () => {
        if (this.active && this.autoFrameStartMs > 0) {
            const workMs = Math.min(60, Math.max(0, performance.now() - this.autoFrameStartMs));
            this.autoWorkMsEma += (workMs - this.autoWorkMsEma) * 0.1;
            this.autoFrameStartMs = 0;
        }
    };

    private disposed = false;

    private readonly xrPrefObserverHandle: { unbind: () => void } | null = null;

    private readonly detachTrackingGuard: () => void;

    constructor(opts: XrControllerOptions) {
        this.opts = opts;
        this.hands = new XrHandsVisuals(opts.app, opts.camera);
        this.ruler = new XrRulerTool(opts.app, opts.observer, opts.camera);
        this.markup = new XrMarkupTool(
            opts.app,
            opts.observer,
            opts.camera,
            {
                ...(opts.markupCallbacks ?? {
                    onDraftChange: () => {},
                    onAddPin: () => {},
                    onCommitShape: () => {},
                    onUndoLast: () => {}
                }),
                pickExistingPin: (origin, dir, scale, probe) => this.poiTour.pickPinOnRay(origin, dir, scale, probe),
                onExternalPinState: (hoveredId, dragPreview) => this.poiTour.setExternalPinState(hoveredId, dragPreview)
            }
        );
        const persistPrefs = () => {
            saveXrPrefsCookie(this.opts.observer, {
                heightOffset: this.heightOffsetMeters,
                mapEnabled: this.lookDownMap.active,
                controllerTurnMode: this.controllerTurnMode,
                handTurnMode: this.handTurnMode
            });
        };
        this.lookDownMap = new XrLookDownMap(
            opts.app,
            opts.observer,
            opts.camera,
            opts.getOverviewState,
            poi => this.jumpToPoi(poi),
            () => persistPrefs(),
            zone => this.jumpToPreloadZoneEdge(zone),
            opts.getMapRegionCover,
            opts.estimatePreloadZone
        );
        this.poiTour = new XrPoiTour(
            opts.app,
            opts.observer,
            opts.camera,
            poi => this.jumpToPoi(poi)
        );
        this.galleryWall = new XrGalleryWall(opts.app, opts.observer, opts.vrOrigin);
        const restoredPrefs = loadXrPrefsCookie(opts.observer);
        this.heightOffsetMeters = restoredPrefs.heightOffset;
        this.lookDownMap.setActive(restoredPrefs.mapEnabled);
        this.controllerTurnMode = restoredPrefs.controllerTurnMode;
        this.handTurnMode = restoredPrefs.handTurnMode;
        this.detachTrackingGuard = attachXrTrackingGuard(opts.app.xr);
        this.xrPrefObserverHandle = opts.observer.on('*:set', (path: string) => {
            if (path === 'xr.turnMode' && !this.syncingTurnMode) {
                const mode = normalizeXrTurnMode(this.opts.observer.get('xr.turnMode'), 'smooth');
                if (this.activeInputIsHands === true) {
                    this.handTurnMode = mode;
                } else {
                    this.controllerTurnMode = mode;
                }
            }
            if (path.startsWith('xr.') && !this.syncingTurnMode) persistPrefs();
            if (
                this.active &&
                (
                    path === 'skybox.value' ||
                    path === 'skybox.background' ||
                    path === 'skybox.backgroundColor' ||
                    path.startsWith('skybox.backgroundColor.') ||
                    path === 'skybox.blur' ||
                    path === 'skybox.exposure'
                )
            ) {
                saveXrSceneSkyCookie(this.opts.observer);
            }
            if (path === 'skybox.backgroundColor' || path.startsWith('skybox.backgroundColor.')) {
                this.syncVrSkyClearColor();
            }
            if (
                path === 'xr.haze' ||
                path === 'skybox.value' ||
                path === 'skybox.background' ||
                path === 'skybox.backgroundColor' ||
                path.startsWith('skybox.backgroundColor.')
            ) {
                this.syncVrHaze();
            }
            if (path === 'xr.frameRate') {
                this.syncVrFrameRate();
            }
        });
        // Create wrist menu before vignette so the menu layer renders above scene walls
        // while the comfort vignette still overlays everything during turns.
        this.wristMenu = new XrWristMenu({
            app: opts.app,
            observer: opts.observer,
            camera: opts.camera,
            onResetPosition: () => {
                if (this.galleryWall.isActive) {
                    this.galleryWall.resetRigToDefaultPose();
                } else if (this.activeMode === 'mr' && this.mrTabletop) {
                    this.placeRigForMrTabletop();
                } else {
                    this.placeRigAtStart();
                }
                this.vignette.pulse(0.5);
            },
            onExitXr: () => this.end(),
            onJumpToPoi: poi => this.jumpToPoi(poi),
            onSwitchRepresentation: opts.switchRepresentation,
            onSkyBackgroundChanged: () => this.syncVrSkyClearColor(),
            isRulerActive: () => this.ruler.active,
            hasRulerMeasurement: () => this.ruler.hasMeasurement,
            onToggleRuler: () => {
                const next = !this.ruler.active;
                if (next) this.markup.setActive(false);
                this.ruler.setActive(next);
            },
            onClearRuler: () => this.ruler.clearMeasurement(),
            isMarkupActive: () => this.markup.active,
            getMarkupDraftCount: () => this.markup.draftPointCount,
            onToggleMarkup: () => {
                const next = !this.markup.active;
                if (next) this.ruler.setActive(false);
                this.markup.setActive(next);
            },
            onSetMarkupTool: tool => this.markup.setTool(tool),
            onSetMarkupColor: hex => this.markup.setColor(hex),
            onFinishMarkup: () => this.markup.finishDraft(),
            onUndoMarkup: () => this.markup.undo(),
            isMapEnabled: () => this.lookDownMap.active,
            isMapOpen: () => this.lookDownMap.isOpenInFront,
            onToggleMap: () => {
                const rigScale = Math.max(1e-4, this.opts.vrOrigin.getLocalScale().x);
                const opened = this.lookDownMap.toggleOpenInFront(rigScale);
                if (opened && !this.lookDownMap.active) {
                    this.lookDownMap.setActive(true);
                    persistPrefs();
                }
                return opened;
            },
            isMrTabletop: () => this.mrTabletop,
            isGalleryWall: () => this.galleryWall.isActive,
            onSetMrTabletop: (tabletop: boolean) => {
                if (this.mrTabletop === tabletop) return;
                this.mrTabletop = tabletop;
                if (this.activeMode === 'mr') {
                    if (tabletop) {
                        this.placeRigForMrTabletop();
                    } else {
                        this.opts.vrOrigin.setLocalScale(1, 1, 1);
                        this.placeRigAtStart();
                    }
                    this.syncXrClipPlanes();
                }
            },
            getHeightOffset: () => this.heightOffsetMeters,
            onSetHeightOffset: (offsetMeters: number) => {
                const clamped = Math.max(-0.8, Math.min(2.0, offsetMeters));
                const delta = clamped - this.heightOffsetMeters;
                this.heightOffsetMeters = clamped;
                if (this.active && Math.abs(delta) > 1e-5 && !(this.activeMode === 'mr' && this.mrTabletop)) {
                    const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
                    const pos = this.opts.vrOrigin.getPosition();
                    this.opts.vrOrigin.setPosition(pos.x, pos.y + delta * units, pos.z);
                }
                persistPrefs();
            },
            onOpenHelp: () => {
                const rigScale = Math.max(1e-4, this.opts.vrOrigin.getLocalScale().x);
                const anyHand = this.opts.app.xr?.input.inputSources.some(s => !!s.hand) ?? false;
                this.helpPanel.toggle(rigScale, anyHand ? 'hands' : 'controllers');
            }
        });
        this.helpPanel = new XrHelpPanel(opts.app, opts.observer, opts.camera, this.wristMenu.uiLayer);
        this.vignette = new XrComfortVignette(opts.app, opts.camera);
        this.teleport = new XrTeleportHelper(opts.app);

        const xr = opts.app.xr;
        if (!xr) return;

        opts.app.on('frameupdate', this.onAppFrameUpdate);
        opts.app.on('frameend', this.onAppFrameEnd);

        this.nativeVrAvailable = xr.isAvailable(XRTYPE_VR);
        this.nativeArAvailable = xr.isAvailable(XRTYPE_AR);

        xr.on(`available:${XRTYPE_VR}`, (available: boolean) => {
            this.nativeVrAvailable = available;
            this.syncSupportObserver();
        });
        xr.on(`available:${XRTYPE_AR}`, (available: boolean) => {
            this.nativeArAvailable = available;
            this.syncSupportObserver();
        });

        // Probe WebGL 2 WebXR support asynchronously so Quest 3 running in default
        // WebGPU mode (without XRGPUBinding) still surfaces VR/MR buttons and can reload to ?webgl.
        this.probeWebGLSupport().catch(() => {});

        xr.on('start', () => {
            if (this.disposed) return;
            const mode: XrSessionMode = xr.type === XRTYPE_AR ? 'mr' : (this.pendingMode ?? 'vr');
            this.pendingMode = null;
            this.activeMode = mode;
            this.snapReady = true;
            this.resetMicrogestureState();
            this.wasTriggerHeld = false;
            this.wasExitButtonHeld = false;
            this.teleportCandidate = null;
            this.mrTabletop = mode === 'mr';
            const galleryInfo = mode === 'vr' ? (this.opts.getGalleryWallInfo?.() ?? null) : null;
            this.hands.syncExisting();
            this.ruler.reset();
            this.markup.reset();
            if (!galleryInfo) {
                this.lookDownMap.prepare(this.opts.getSceneBounds());
            }
            this.poiTour.closeCard();
            this.helpPanel.close();
            this.wristMenu.setDepthResetActive(false);
            this.wristMenu.reset();
            this.vignette.reset();

            // Thermal & GPU optimization for standalone Quest 3:
            // 1) Moderate Fixed Foveated Rendering (0.5) trims ~25-30% fragment shading on lens edges.
            // 2) Apply user's preferred WebXR refresh rate (Auto adaptive default, or fixed 72/90/120 Hz).
            try {
                if (xr.fixedFoveation !== null) {
                    xr.fixedFoveation = 0.5;
                }
            } catch {
                // Ignore unsupported browser extensions.
            }
            const isHeavyTileset = Boolean(this.opts.observer.get('scene.isTileset')) && !galleryInfo;
            this.autoHzTier = isHeavyTileset ? 90 : 120;
            this.autoFrameMsEma = 1000 / this.autoHzTier;
            this.autoWorkMsEma = 5;
            this.autoOverBudgetSec = 0;
            this.autoUnderBudgetSec = 0;
            this.autoCooldownUntilMs = performance.now() + 3000;
            this.autoDropCount = 0;
            this.syncVrFrameRate();

            if (mode === 'vr' && !galleryInfo) {
                loadXrSceneSkyCookie(this.opts.observer);
            }
            this.applyModeVisuals(mode);
            // With PlayCanvas's official single-sampled XRWebGLLayer + internal 4x MSAA backBuffer,
            // hardware Fixed Foveated Rendering works without conflict on Quest 3.
            try {
                const baseLayer = (xr.session?.renderState?.baseLayer ?? null) as { fixedFoveation?: number } | null;
                if (baseLayer && 'fixedFoveation' in baseLayer) {
                    baseLayer.fixedFoveation = 0.5;
                }
            } catch {
                // Optional WebXR property; ignore on runtimes without FFR.
            }
            if (galleryInfo) {
                this.galleryWall.activate(galleryInfo);
                this.syncVrSkyClearColor();
                this.syncVrHaze();
            } else if (mode === 'mr' && this.mrTabletop) {
                this.placeRigForMrTabletop();
            } else {
                this.opts.vrOrigin.setLocalScale(1, 1, 1);
                this.placeRigAtStart();
            }
            this.syncXrClipPlanes();
            this.wristMenu.setDepthResetActive(true);

            this.opts.observer.set('runtime.xrActive', true);
            this.opts.observer.set('runtime.xrMode', mode);
            this.opts.onSessionStart(mode);
        });

        xr.on('error', () => {
            this.pendingMode = null;
        });

        xr.on('end', () => {
            if (this.disposed) return;
            this.activeMode = null;
            this.pendingMode = null;
            this.resetMicrogestureState();
            this.teleport.clear();
            this.hands.clear();
            this.ruler.reset();
            this.markup.reset();
            this.lookDownMap.reset();
            this.poiTour.hide();
            this.helpPanel.close();
            this.wristMenu.setDepthResetActive(false);
            this.wristMenu.reset();
            this.vignette.reset();
            this.restoreVisuals();
            this.galleryWall.deactivate();
            this.resetRigTransform();

            this.opts.observer.set('runtime.xrActive', false);
            this.opts.observer.set('runtime.xrMode', null);
            this.opts.onSessionEnd();
        });

        this.syncSupportObserver();
    }

    get active(): boolean {
        return this.activeMode !== null && !!this.opts.app.xr?.active;
    }

    get mode(): XrSessionMode | null {
        return this.activeMode;
    }

    private async probeWebGLSupport() {
        try {
            const [vr, ar] = await Promise.all([
                XrManager.isDeviceSupported(DEVICETYPE_WEBGL2, XRTYPE_VR),
                XrManager.isDeviceSupported(DEVICETYPE_WEBGL2, XRTYPE_AR)
            ]);
            if (this.disposed) return;
            this.webglVrAvailable = vr;
            this.webglArAvailable = ar;
            this.syncSupportObserver();
        } catch {
            // WebXR unavailable in this browser.
        }
    }

    private syncSupportObserver() {
        const isWebGPU = this.opts.app.graphicsDevice.isWebGPU;
        const blockOnPhone = isNonHeadsetMobile();
        const vrSupported = !blockOnPhone && (this.nativeVrAvailable || this.webglVrAvailable);
        const arSupported = !blockOnPhone && (this.nativeArAvailable || this.webglArAvailable);
        const needsReload = !blockOnPhone && isWebGPU && ((!this.nativeVrAvailable && this.webglVrAvailable) || (!this.nativeArAvailable && this.webglArAvailable));

        let status: 'ready' | 'needs-webgl' | 'no-webxr' | 'iframe-blocked' | 'unsupported' = 'unsupported';
        if (typeof navigator === 'undefined' || !('xr' in navigator) || !navigator.xr) {
            status = 'no-webxr';
        } else {
            const featurePolicy = (document as Document & { featurePolicy?: { allowsFeature?: (name: string) => boolean } }).featurePolicy;
            if (featurePolicy?.allowsFeature && !featurePolicy.allowsFeature('xr-spatial-tracking')) {
                status = 'iframe-blocked';
            } else if (needsReload) {
                status = 'needs-webgl';
            } else if (vrSupported || arSupported) {
                status = 'ready';
            }
        }

        this.opts.observer.set('runtime.xrVrSupported', vrSupported);
        this.opts.observer.set('runtime.xrArSupported', arSupported);
        this.opts.observer.set('runtime.xrNeedsWebGLReload', needsReload);
        this.opts.observer.set('runtime.xrStatus', status);
    }

    /**
     * Launch VR (`immersive-vr`) or Quest 3 Passthrough MR (`immersive-ar`).
     * Must be invoked from a direct user gesture (button click).
     *
     * @param mode - Target XR session mode (`vr` or `mr`).
     */
    start(mode: XrSessionMode) {
        const xr = this.opts.app.xr;
        if (!xr || this.active || xr.active || this.pendingMode !== null) return;

        const xrType = mode === 'mr' ? XRTYPE_AR : XRTYPE_VR;
        const nativeAvailable = mode === 'mr' ? this.nativeArAvailable : this.nativeVrAvailable;
        const webglAvailable = mode === 'mr' ? this.webglArAvailable : this.webglVrAvailable;

        if (!nativeAvailable) {
            if (this.opts.app.graphicsDevice.isWebGPU && webglAvailable) {
                const nextUrl = new URL(window.location.href);
                nextUrl.searchParams.delete('webgpu');
                nextUrl.searchParams.set('webgl', '1');
                nextUrl.searchParams.set('xrPrompt', mode);
                window.location.assign(nextUrl.toString());
                return;
            }
            if (!webglAvailable) {
                this.opts.onError('WebXR is not supported on this device.');
                return;
            }
        }

        const cam = this.opts.camera.camera;
        if (!cam) return;

        this.pendingMode = mode;
        this.syncXrClipPlanes();
        const highQuality = this.opts.observer.get('xr.antiAliasing') === 'high';
        const startSession = (spaceType: string, allowLocalFallback: boolean) => {
            xr.start(cam, xrType, spaceType, {
                framebufferScaleFactor: highQuality ? 1.25 : 1.0,
                optionalFeatures: ['hand-tracking'],
                callback: (err: Error | null) => {
                    if (!err) return;
                    const msg = String(err.message || '');
                    if (/already started/i.test(msg)) {
                        this.pendingMode = null;
                        return;
                    }
                    if (allowLocalFallback && spaceType === XRSPACE_LOCALFLOOR && !/not allowed|user|cancel|denied/i.test(msg)) {
                        // PlayCanvas calls `session.end()` asynchronously on reference-space failure;
                        // wait briefly for `xr.active` to clear before retrying with `XRSPACE_LOCAL`.
                        const retry = () => {
                            if (this.disposed || this.active || xr.active) {
                                this.pendingMode = null;
                                return;
                            }
                            startSession(XRSPACE_LOCAL, false);
                        };
                        if (xr.active) {
                            window.setTimeout(retry, 180);
                        } else {
                            retry();
                        }
                        return;
                    }
                    this.pendingMode = null;
                    this.opts.onError(msg || 'Failed to start WebXR session.');
                }
            });
        };

        startSession(XRSPACE_LOCALFLOOR, true);
    }

    end() {
        this.opts.app.xr?.end();
    }

    /**
     * Synchronize VR mode when the user switches model representations / layers during an active XR session
     * (handles 2D ↔ 2D layer swaps in-place, 3D ↔ 3D swaps, and seamless 2D ↔ 3D transitions).
     */
    onRepresentationSwitched() {
        if (!this.active || this.activeMode !== 'vr') return;
        const galleryInfo = this.opts.getGalleryWallInfo?.() ?? null;
        if (galleryInfo) {
            if (this.galleryWall.isActive) {
                this.galleryWall.updateArtworkInPlace(galleryInfo);
            } else {
                this.lookDownMap.reset();
                this.galleryWall.activate(galleryInfo);
            }
            this.syncVrSkyClearColor();
            this.syncVrHaze();
            this.syncXrClipPlanes();
        } else if (this.galleryWall.isActive) {
            this.galleryWall.deactivate();
            this.opts.vrOrigin.setLocalScale(1, 1, 1);
            this.placeRigAtStart();
            this.lookDownMap.prepare(this.opts.getSceneBounds());
            this.syncVrSkyClearColor();
            this.syncVrHaze();
            this.syncXrClipPlanes();
        } else {
            this.lookDownMap.prepare(this.opts.getSceneBounds());
            this.syncXrClipPlanes();
        }
    }

    private applyModeVisuals(mode: XrSessionMode) {
        const skyboxLayer = this.opts.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        this.savedSkyboxLayerEnabled = skyboxLayer?.enabled ?? true;

        const cam = this.opts.camera.camera;
        if (cam) {
            this.savedCameraClearColor.copy(cam.clearColor);
        }
        const wrapper = document.getElementById('canvas-wrapper');
        this.savedWrapperBg = wrapper?.style.backgroundColor ?? '';

        const fog = this.opts.app.scene.fog;
        this.savedFogType = fog.type;
        this.savedFogDensity = fog.density;
        this.savedFogColor.copy(fog.color);

        if (mode === 'mr') {
            if (skyboxLayer) skyboxLayer.enabled = false;
            if (cam) cam.clearColor = new Color(0, 0, 0, 0);
            if (wrapper) wrapper.style.backgroundColor = 'transparent';
        } else if (cam && (!skyboxLayer || !skyboxLayer.enabled)) {
            this.syncVrSkyClearColor();
        }

        // Disable 2048x2048 directional shadow maps on 3D photogrammetry tilesets in VR:
        // baked photogrammetry already carries shadows, while casting shadow maps across
        // 100+ tile meshes doubles GPU draw/vertex load and overheats standalone headsets.
        this.savedLightShadows = [];
        if (this.opts.observer.get('scene.isTileset')) {
            const lights = this.opts.app.root.findComponents('light') as LightComponent[];
            for (const light of lights) {
                if (light.castShadows) {
                    this.savedLightShadows.push({ light, castShadows: true });
                    light.castShadows = false;
                }
            }
        }

        this.syncVrHaze();
        this.syncXrClipPlanes();
    }

    private getFrameRateSetting(): 'auto' | 72 | 90 | 120 {
        const raw = this.opts.observer.get('xr.frameRate');
        if (raw === 72 || raw === 90 || raw === 120) return raw;
        return 'auto';
    }

    private syncVrFrameRate() {
        if (!this.active) return;
        const xr = this.opts.app.xr;
        if (!xr) return;
        try {
            const supported = xr.supportedFrameRates;
            if (!supported || supported.length === 0) return;
            const mode = this.getFrameRateSetting();
            const desired = mode === 'auto' ? this.autoHzTier : mode;
            const target = supported.includes(desired) ?
                desired :
                (desired === 120 && supported.includes(90) ? 90 : (supported.includes(72) ? 72 : supported[0]));
            if (xr.frameRate !== target) {
                xr.updateTargetFrameRate(target);
            }
            if (this.opts.observer.get('xr.activeFrameRate') !== target) {
                this.opts.observer.set('xr.activeFrameRate', target);
            }
        } catch {
            // Ignore unsupported browser extensions.
        }
    }

    /**
     * Adaptive refresh-rate governor for `Auto` mode: steps down quickly (2.2 s) whenever
     * VSync or frame work exceeds budget to prevent Quest 3 thermal throttling / ASW stutter,
     * and steps back up conservatively with cooldown to avoid oscillation.
     *
     * @param stepDt - Clamped frame delta time in seconds.
     */
    private updateAutoFrameRate(stepDt: number) {
        if (this.getFrameRateSetting() !== 'auto') return;
        const xr = this.opts.app.xr;
        const supported = xr?.supportedFrameRates;
        if (!supported || supported.length < 2) return;

        const dtMs = stepDt * 1000;
        if (dtMs > 0 && dtMs < 90) {
            this.autoFrameMsEma += (dtMs - this.autoFrameMsEma) * 0.12;
        }

        const budgetMs = 1000 / this.autoHzTier;
        const now = performance.now();
        const overloaded = this.autoFrameMsEma > budgetMs * 1.15 || this.autoWorkMsEma > budgetMs * 0.85;

        if (overloaded) {
            this.autoOverBudgetSec += stepDt;
            this.autoUnderBudgetSec = 0;
            if (this.autoOverBudgetSec >= 2.2) {
                const nextDown: 72 | 90 | 120 = this.autoHzTier === 120 ? 90 : 72;
                if (nextDown !== this.autoHzTier) {
                    this.autoHzTier = nextDown;
                    this.autoDropCount++;
                    this.autoOverBudgetSec = 0;
                    this.autoCooldownUntilMs = now + (this.autoDropCount >= 2 ? 45000 : 15000);
                    this.syncVrFrameRate();
                } else {
                    this.autoOverBudgetSec = 0;
                }
            }
            return;
        }

        this.autoOverBudgetSec = Math.max(0, this.autoOverBudgetSec - stepDt * 2);
        if (now < this.autoCooldownUntilMs) return;

        const isHeavyTileset = Boolean(this.opts.observer.get('scene.isTileset')) && !this.galleryWall.isActive;
        const maxAutoTier: 90 | 120 = isHeavyTileset ? 90 : 120;
        if (this.autoHzTier >= maxAutoTier) return;

        const nextUp: 90 | 120 = this.autoHzTier === 72 ? 90 : 120;
        const nextBudgetMs = 1000 / nextUp;
        if (this.autoFrameMsEma <= budgetMs * 1.06 && this.autoWorkMsEma < nextBudgetMs * 0.52) {
            this.autoUnderBudgetSec += stepDt;
            if (this.autoUnderBudgetSec >= 6.0) {
                this.autoHzTier = nextUp;
                this.autoUnderBudgetSec = 0;
                this.autoCooldownUntilMs = now + 8000;
                this.syncVrFrameRate();
            }
        } else {
            this.autoUnderBudgetSec = 0;
        }
    }

    private syncVrHaze() {
        const fog = this.opts.app.scene.fog;
        const prevType = fog.type;
        const hazeDisabled = this.opts.observer.get('xr.haze') === false;
        if (this.activeMode !== 'vr' || this.galleryWall.isActive || hazeDisabled) {
            fog.type = (this.galleryWall.isActive || hazeDisabled) ? FOG_NONE : this.savedFogType;
            fog.density = (this.galleryWall.isActive || hazeDisabled) ? 0 : this.savedFogDensity;
            fog.color.copy(this.savedFogColor);
            if (fog.type !== prevType) {
                this.opts.app.scene.updateShaders = true;
            }
            return;
        }
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        fog.type = FOG_EXP2;
        fog.density = 0.0045 / units;

        const skyboxBg = String(this.opts.observer.get('skybox.background') ?? 'Solid Color');
        const skyboxVal = String(this.opts.observer.get('skybox.value') ?? '').toLowerCase();
        if (skyboxBg === 'Solid Color' || skyboxVal === 'none' || !skyboxVal) {
            const bg = this.opts.observer.get('skybox.backgroundColor') as { r?: number; g?: number; b?: number } | undefined;
            fog.color.set(
                Number.isFinite(bg?.r) ? Number(bg!.r) : 0.65,
                Number.isFinite(bg?.g) ? Number(bg!.g) : 0.65,
                Number.isFinite(bg?.b) ? Number(bg!.b) : 0.65
            );
        } else if (skyboxVal.includes('palmyra')) {
            fog.color.set(0.78, 0.72, 0.63);
        } else {
            fog.color.set(0.73, 0.77, 0.82);
        }
        if (fog.type !== prevType) {
            this.opts.app.scene.updateShaders = true;
        }
    }

    private syncVrSkyClearColor() {
        if (this.activeMode !== 'vr') return;
        const cam = this.opts.camera.camera;
        const skyboxLayer = this.opts.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        if (!cam || (skyboxLayer && skyboxLayer.enabled)) return;
        if (this.galleryWall.isActive) {
            cam.clearColor = GALLERY_DARK_STUDIO_CLEAR_COLOR.clone();
            return;
        }
        // In desktop Solid Color mode, cam.clearColor is (0,0,0,0) over CSS background.
        // In VR there is no CSS backdrop, so fill the clearColor instead of rendering pitch black.
        const bg = this.opts.observer.get('skybox.backgroundColor') as { r?: number; g?: number; b?: number } | undefined;
        const r = Number.isFinite(bg?.r) ? Number(bg!.r) : 0.5;
        const g = Number.isFinite(bg?.g) ? Number(bg!.g) : 0.5;
        const b = Number.isFinite(bg?.b) ? Number(bg!.b) : 0.5;
        cam.clearColor = new Color(r, g, b, 1);
    }

    private restoreVisuals() {
        const skyboxLayer = this.opts.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        if (skyboxLayer) {
            skyboxLayer.enabled = this.savedSkyboxLayerEnabled;
        }
        const cam = this.opts.camera.camera;
        if (cam) {
            cam.clearColor = this.savedCameraClearColor.clone();
        }
        const wrapper = document.getElementById('canvas-wrapper');
        if (wrapper) {
            wrapper.style.backgroundColor = this.savedWrapperBg;
        }
        const fog = this.opts.app.scene.fog;
        const prevFogType = fog.type;
        fog.type = this.savedFogType;
        fog.density = this.savedFogDensity;
        fog.color.copy(this.savedFogColor);
        if (fog.type !== prevFogType) {
            this.opts.app.scene.updateShaders = true;
        }

        for (const entry of this.savedLightShadows) {
            if (entry.light.entity) {
                entry.light.castShadows = entry.castShadows;
            }
        }
        this.savedLightShadows = [];
    }

    private resetRigTransform() {
        this.opts.vrOrigin.setLocalPosition(0, 0, 0);
        this.opts.vrOrigin.setLocalEulerAngles(0, 0, 0);
        this.opts.vrOrigin.setLocalScale(1, 1, 1);
    }

    private syncXrClipPlanes() {
        const cam = this.opts.camera.camera;
        const xr = this.opts.app.xr as unknown as { _setClipPlanes?: (near: number, far: number) => void } | null;
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        const rigScale = Math.max(1e-4, this.opts.vrOrigin.getLocalScale().x);
        const bounds = this.opts.getSceneBounds();
        // WebXR depthNear/depthFar are in physical headset meters (rig-local space).
        // Keeping near = 0.18 m (instead of desktop's 0.001 m) boosts depth precision ~180x
        // and minimizes photogrammetry z-fighting / seam flicker in VR.
        const near = this.galleryWall.isActive ? 0.08 : 0.18;
        const worldFar = Math.max(350 * units, Math.min(1800 * units, bounds.halfExtents.length() * 4));
        const far = this.galleryWall.isActive ? 80 : Math.max(25, Math.min(1800, worldFar / rigScale));
        if (cam) {
            cam.nearClip = near;
            cam.farClip = far;
        }
        if (xr && typeof xr._setClipPlanes === 'function') {
            xr._setClipPlanes(near, far);
        }
    }

    /**
     * Position and scale `vrOrigin` for MR Tabletop Object View («Предметный вид»):
     * places the entire model as a ~1.15 m tabletop diorama in front of the user at table height.
     */
    private placeRigForMrTabletop() {
        const bounds = this.opts.getSceneBounds();
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        const maxExtent = Math.max(
            bounds.halfExtents.x * 2,
            bounds.halfExtents.y * 2,
            bounds.halfExtents.z * 2,
            0.2 * units
        );

        // Scale the XR rig so the model spans ~1.15 m on a virtual tabletop in front of the user.
        this.tabletopScale = Math.max(units * 0.15, maxExtent / 1.15);
        this.tabletopAnchor.set(bounds.center.x, bounds.getMin().y, bounds.center.z);

        this.opts.vrOrigin.setLocalScale(this.tabletopScale, this.tabletopScale, this.tabletopScale);
        this.opts.vrOrigin.setEulerAngles(0, 0, 0);

        // In XRSPACE_LOCALFLOOR, user stands near local (0, eyeHeight, 0) facing -Z.
        // Place the model's bottom-center at physical local (0, 0.85 m, -1.15 m).
        const localTableOffset = new Vec3(0, 0.85 * this.tabletopScale, -1.15 * this.tabletopScale);
        this.opts.vrOrigin.setPosition(
            this.tabletopAnchor.x - localTableOffset.x,
            this.tabletopAnchor.y - localTableOffset.y,
            this.tabletopAnchor.z - localTableOffset.z
        );
    }

    private placeRigAtStart() {
        const camWorldPos = this.opts.camera.getPosition().clone();
        const camForward = this.opts.camera.forward.clone();
        const yaw = Math.atan2(-camForward.x, -camForward.z) * (180 / Math.PI);
        const eyeHeight = this.opts.getEyeHeight();
        const bounds = this.opts.getSceneBounds();
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        const farClip = Math.max(1000 * units, bounds.halfExtents.length() * 6, this.opts.camera.camera?.farClip ?? 1000);

        let floorPoint: Vec3 | null = null;

        if (this.opts.isWalkMode()) {
            const down = this.opts.probeWalkSurface(camWorldPos, DOWN, eyeHeight * 3);
            floorPoint = down ? down.point : new Vec3(camWorldPos.x, camWorldPos.y - eyeHeight, camWorldPos.z);
        } else {
            const down = this.opts.probeWalkSurface(camWorldPos, DOWN, farClip);
            if (down && Math.abs(down.normal.y) >= MIN_WALKABLE_NORMAL_Y) {
                floorPoint = down.point;
            } else {
                const forwardHit = this.opts.probeWalkSurface(camWorldPos, camForward, farClip);
                if (forwardHit && Math.abs(forwardHit.normal.y) >= MIN_WALKABLE_NORMAL_Y) {
                    floorPoint = forwardHit.point;
                } else if (forwardHit) {
                    // If gaze hit a vertical surface (wall/column), probe downward from above it.
                    const topY = Math.max(bounds.getMax().y, forwardHit.point.y) + 2 * units;
                    const dropHit = this.opts.probeWalkSurface(
                        new Vec3(forwardHit.point.x, topY, forwardHit.point.z),
                        DOWN,
                        bounds.halfExtents.y * 2.5 + 10 * units
                    );
                    if (dropHit && Math.abs(dropHit.normal.y) >= MIN_WALKABLE_NORMAL_Y) {
                        floorPoint = dropHit.point;
                    }
                }
            }
        }

        if (!floorPoint) {
            // Probe downward from the top of scene bounds at center so uneven terrain never spawns underground.
            const center = bounds.center;
            const topProbe = new Vec3(center.x, bounds.getMax().y + 2 * units, center.z);
            const centerFloor = this.opts.probeWalkSurface(topProbe, DOWN, bounds.halfExtents.y * 2.5 + 10 * units);
            if (centerFloor && Math.abs(centerFloor.normal.y) >= MIN_WALKABLE_NORMAL_Y) {
                floorPoint = centerFloor.point;
            } else {
                const extents = bounds.halfExtents;
                const offset = Math.max(1.5 * units, Math.min(3 * units, extents.length() * 1.4));
                floorPoint = new Vec3(center.x, bounds.getMin().y, center.z + offset);
            }
        }

        // In XRSPACE_LOCALFLOOR, the headset's local Y equals the user's real height above floor.
        // Putting vrOrigin.y at the virtual floor (+ optional user heightOffset) aligns floors 1:1.
        this.opts.vrOrigin.setPosition(floorPoint.x, floorPoint.y + this.heightOffsetMeters * units, floorPoint.z);
        this.opts.vrOrigin.setEulerAngles(0, yaw, 0);
    }

    /**
     * Per-frame Quest 3 Touch Plus locomotion, turning, floor clamping, teleport, and vignette.
     *
     * @param dt - Frame delta time in seconds.
     */
    update(dt: number) {
        if (!this.active) return;

        const xr = this.opts.app.xr;
        const stepDt = Math.max(0, Math.min(0.1, dt));
        const metersPerSceneUnit = Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        const units = 1 / metersPerSceneUnit;
        const rigScale = Math.max(1e-4, this.opts.vrOrigin.getLocalScale().x);
        const isMrTabletop = this.activeMode === 'mr' && this.mrTabletop;

        let leftSource: XrInputSource | null = null;
        let rightSource: XrInputSource | null = null;
        for (const source of xr.input.inputSources) {
            if (source.handedness === XRHAND_LEFT) leftSource = source;
            else if (source.handedness === XRHAND_RIGHT) rightSource = source;
        }

        // B (right) or Y (left) exits VR/MR cleanly (physical controllers only:
        // on bare hands buttons[5] is Meta Horizon OS `swipe-left` microgesture).
        const exitHeld =
            (!rightSource?.hand && isButtonPressed(rightSource, 5)) ||
            (!leftSource?.hand && isButtonPressed(leftSource, 5));
        if (exitHeld && !this.wasExitButtonHeld) {
            this.wasExitButtonHeld = true;
            this.end();
            return;
        }
        this.wasExitButtonHeld = exitHeld;

        const dominantHand = this.opts.observer.get('xr.dominantHand') === 'left' ? 'left' : 'right';
        const dominantSource = dominantHand === 'left' ? leftSource : rightSource;
        const offHandSource = dominantHand === 'left' ? rightSource : leftSource;
        const microgesturesEnabled = this.opts.observer.get('xr.handGestures') !== false;

        // Auto-apply the preferred turn mode per input type (hands default to 'snap', controllers to 'smooth'),
        // while preserving any explicit user toggle separately for hands and controllers.
        const hasHands = !!leftSource?.hand?.tracking || !!rightSource?.hand?.tracking;
        const hasControllers = (!!leftSource && !leftSource.hand) || (!!rightSource && !rightSource.hand);
        const usingHands: boolean | null = hasHands ? true : (hasControllers ? false : null);
        if (usingHands !== null && usingHands !== this.activeInputIsHands) {
            this.activeInputIsHands = usingHands;
            const targetTurnMode = usingHands ? this.handTurnMode : this.controllerTurnMode;
            if (this.opts.observer.get('xr.turnMode') !== targetTurnMode) {
                this.syncingTurnMode = true;
                this.opts.observer.set('xr.turnMode', targetTurnMode);
                this.syncingTurnMode = false;
            }
        }

        const aimStick = readStickAxes(dominantSource);
        const moveStick = readStickAxes(offHandSource);

        if (!microgesturesEnabled) {
            this.microGlideDir = 0;
            this.microGlideTotalM = 0;
            this.microGlideElapsed = 0;
            this.microCruiseWalkDir = 0;
            this.microCruiseTurnDir = 0;
            this.microCruiseWalkBlend = 0;
            this.microCruiseTurnBlend = 0;
            this.microCruiseHandSide = null;
            this.microCruiseOpenTimer = 0;
        }

        // Read Meta Horizon OS hand-tracking microgestures (`buttons[5..9]`) via rising-edge detection,
        // and record each hand's thumb position in rigid palm-local space so smooth mode can stop
        // automatically the moment the user brings their thumb back to neutral.
        const microNowMs = performance.now();
        for (const [side, source] of [['left', leftSource], ['right', rightSource]] as const) {
            const isActiveCruiseHand = (this.microCruiseWalkDir !== 0 || this.microCruiseTurnDir !== 0) &&
                this.microCruiseHandSide === side;
            if (!isActiveCruiseHand) {
                this.recordThumbHistory(source, side, rigScale, microNowMs);
            }
        }
        const microEvents: Array<{ side: 'left' | 'right'; action: XrMicrogestureAction }> = [];
        for (const [side, source] of [['left', leftSource], ['right', rightSource]] as const) {
            const triggered = this.readHandMicrogestureEdges(source, side);
            if (microgesturesEnabled) {
                for (const action of triggered) {
                    microEvents.push({ side, action });
                }
            }
        }

        const isGalleryWall = this.galleryWall.isActive;
        if (isGalleryWall) {
            this.galleryWall.syncSkyDome();
        }
        let angularRateDegPerSec = 0;
        let walkAmount = 0;

        if (isMrTabletop) {
            // MR Tabletop Object View («Предметный вид»):
            // Dominant stick X rotates diorama around its center, Y scales it,
            // Off-hand stick X/Y pans the diorama across the room.
            if (Math.abs(aimStick.x) > 0) {
                this.rotateRigAroundPoint(this.tabletopAnchor, aimStick.x * 95 * stepDt);
            }
            if (Math.abs(aimStick.y) > 0) {
                const factor = Math.exp(aimStick.y * 1.15 * stepDt);
                const nextScale = Math.max(units * 0.08, Math.min(units * 2500, this.tabletopScale * factor));
                const ratio = nextScale / Math.max(1e-6, this.tabletopScale);
                this.tabletopScale = nextScale;
                tmpOriginPos.copy(this.opts.vrOrigin.getPosition()).sub(this.tabletopAnchor).mulScalar(ratio).add(this.tabletopAnchor);
                this.opts.vrOrigin.setPosition(tmpOriginPos);
                this.opts.vrOrigin.setLocalScale(nextScale, nextScale, nextScale);
            }
            if (Math.hypot(moveStick.x, moveStick.y) > 0) {
                tmpForward.copy(this.opts.camera.forward);
                tmpForward.y = 0;
                if (tmpForward.lengthSq() < 1e-6) tmpForward.set(0, 0, -1);
                else tmpForward.normalize();
                tmpRight.cross(tmpForward, Vec3.UP).normalize();
                const panDist = 0.9 * this.tabletopScale * stepDt;
                tmpMove.copy(tmpForward).mulScalar(moveStick.y * panDist).add(tmpRight.clone().mulScalar(-moveStick.x * panDist));
                tmpOriginPos.copy(this.opts.vrOrigin.getPosition()).add(tmpMove);
                this.opts.vrOrigin.setPosition(tmpOriginPos);
            }
            for (const ev of microEvents) {
                if (ev.side === dominantHand && this.lastPointingAtUi) continue;
                this.hands.notifyMicrogesture(ev.side, ev.action);
                if (ev.action === 'swipe-left' || ev.action === 'swipe-right') {
                    this.rotateRigAroundPoint(this.tabletopAnchor, ev.action === 'swipe-left' ? -30 : 30);
                } else if (ev.action === 'swipe-forward' || ev.action === 'swipe-backward') {
                    const factor = ev.action === 'swipe-forward' ? 1 / 1.22 : 1.22;
                    const nextScale = Math.max(units * 0.08, Math.min(units * 2500, this.tabletopScale * factor));
                    const ratio = nextScale / Math.max(1e-6, this.tabletopScale);
                    this.tabletopScale = nextScale;
                    tmpOriginPos.copy(this.opts.vrOrigin.getPosition()).sub(this.tabletopAnchor).mulScalar(ratio).add(this.tabletopAnchor);
                    this.opts.vrOrigin.setPosition(tmpOriginPos);
                    this.opts.vrOrigin.setLocalScale(nextScale, nextScale, nextScale);
                }
            }
        } else {
            // 1. Turning & locomotion mode:
            // - 'smooth': continuous smooth walking + continuous smooth turning
            // - 'mixed':  continuous smooth walking (forward/back) + discrete snap turning (left/right)
            // - 'snap':   discrete stride walking (hands) + discrete snap turning
            const turnMode = normalizeXrTurnMode(this.opts.observer.get('xr.turnMode'), 'smooth');
            const smoothTurn = turnMode === 'smooth';
            const smoothWalk = turnMode === 'smooth' || turnMode === 'mixed';
            const turnSpeed = Math.max(20, Math.min(220, Number(this.opts.observer.get('xr.turnSpeed')) || 90));
            const snapAngle = Math.max(15, Math.min(90, Number(this.opts.observer.get('xr.snapAngle')) || 45));
            const baseSpeed = Math.max(0.4, Math.min(6, Number(this.opts.observer.get('xr.moveSpeed')) || 1.8));

            let yawDeltaDeg = 0;

            if (smoothTurn) {
                if (Math.abs(aimStick.x) > 0) {
                    angularRateDegPerSec = -aimStick.x * turnSpeed;
                    yawDeltaDeg = angularRateDegPerSec * stepDt;
                }
            } else {
                const absX = Math.abs(aimStick.x);
                if (this.snapReady && absX >= SNAP_HIGH_THRESHOLD) {
                    yawDeltaDeg = -Math.sign(aimStick.x) * snapAngle;
                    this.snapReady = false;
                    this.vignette.pulse(0.8);
                } else if (!this.snapReady && absX <= SNAP_LOW_THRESHOLD) {
                    this.snapReady = true;
                }
            }

            // Apply Meta Horizon OS hand microgestures (thumb swipes along index phalanx):
            // - 'snap':   discrete turns by `snapAngle` & fixed single-stride steps.
            // - 'mixed':  discrete turns by `snapAngle` & continuous smooth walking forward/back.
            // - 'smooth': continuous unbounded turning & walking while thumb stays deflected.
            if (!smoothTurn) {
                this.microCruiseTurnDir = 0;
            }
            if (!smoothWalk) {
                this.microCruiseWalkDir = 0;
            }
            if (!smoothTurn && !smoothWalk) {
                this.microCruiseHandSide = null;
                this.microCruiseOpenTimer = 0;
                this.microCruiseHasNeutral = false;
                this.microCruiseNeutralTimer = 0;
            }

            const beginSmoothCruiseAnchor = (side: 'left' | 'right', wasCruisingSameHand: boolean) => {
                const src = side === 'left' ? leftSource : rightSource;
                this.microCruiseHandSide = side;
                this.microCruiseOpenTimer = 0;
                this.microCruiseNeutralTimer = 0;
                this.microCruiseStartedMs = microNowMs;

                if (!wasCruisingSameHand || !this.microCruiseHasNeutral) {
                    this.microCruiseHasNeutral = this.lookupPreSwipeNeutral(side, microNowMs, this.microCruiseNeutral);
                }
                if (this.sampleThumbLocal(src, rigScale, tmpThumbLocal)) {
                    if (!this.microCruiseHasNeutral) {
                        this.microCruiseNeutral.copy(tmpThumbLocal);
                        this.microCruiseHasNeutral = true;
                    }
                    this.microCruisePeak.copy(tmpThumbLocal);
                    this.microCruisePeakDist = tmpThumbLocal.distance(this.microCruiseNeutral);
                } else {
                    this.microCruisePeakDist = 0;
                }
            };

            for (const ev of microEvents) {
                if (ev.side === dominantHand && this.lastPointingAtUi) continue;
                this.hands.notifyMicrogesture(ev.side, ev.action);
                const wasCruisingSameHand = (this.microCruiseWalkDir !== 0 || this.microCruiseTurnDir !== 0) &&
                    this.microCruiseHandSide === ev.side;

                if (ev.action === 'tap-thumb') {
                    this.microCruiseWalkDir = 0;
                    this.microCruiseTurnDir = 0;
                    this.microCruiseOpenTimer = 0;
                    this.microCruiseNeutralTimer = 0;
                } else if (ev.action === 'swipe-left' || ev.action === 'swipe-right') {
                    if (smoothTurn) {
                        const targetDir = ev.action === 'swipe-left' ? 1 : -1;
                        this.microCruiseTurnDir = this.microCruiseTurnDir === -targetDir ? 0 : targetDir;
                        if (this.microCruiseTurnDir !== 0) beginSmoothCruiseAnchor(ev.side, wasCruisingSameHand);
                    } else {
                        yawDeltaDeg += ev.action === 'swipe-left' ? snapAngle : -snapAngle;
                        this.vignette.pulse(0.75);
                    }
                } else if (ev.action === 'swipe-forward' || ev.action === 'swipe-backward') {
                    if (smoothWalk) {
                        this.microGlideDir = 0;
                        this.microGlideTotalM = 0;
                        const targetDir = ev.action === 'swipe-forward' ? -1 : 1;
                        this.microCruiseWalkDir = this.microCruiseWalkDir === -targetDir ? 0 : targetDir;
                        if (this.microCruiseWalkDir !== 0) beginSmoothCruiseAnchor(ev.side, wasCruisingSameHand);
                    } else if (ev.action === 'swipe-forward') {
                        this.startMicrogestureGlide(-1, Math.max(0.85, Math.min(2.2, baseSpeed * 0.72)));
                    } else {
                        this.startMicrogestureGlide(1, Math.max(0.75, Math.min(1.8, baseSpeed * 0.6)));
                    }
                }
            }

            // Stop smooth hand cruise automatically when the thumb returns to its neutral resting
            // position (like releasing a virtual thumbstick), when the hand opens flat, or when
            // hand tracking is lost.
            if (this.microCruiseWalkDir !== 0 || this.microCruiseTurnDir !== 0) {
                const cruiseSource = this.microCruiseHandSide === 'left' ? leftSource : rightSource;
                if (!microgesturesEnabled || !cruiseSource?.hand?.tracking) {
                    this.microCruiseWalkDir = 0;
                    this.microCruiseTurnDir = 0;
                    this.microCruiseOpenTimer = 0;
                    this.microCruiseNeutralTimer = 0;
                } else if (this.isHandClearlyOpen(cruiseSource)) {
                    this.microCruiseOpenTimer += stepDt;
                    if (this.microCruiseOpenTimer >= 0.12) {
                        this.microCruiseWalkDir = 0;
                        this.microCruiseTurnDir = 0;
                        this.microCruiseOpenTimer = 0;
                        this.microCruiseNeutralTimer = 0;
                    }
                } else {
                    this.microCruiseOpenTimer = 0;
                    if (this.microCruiseHasNeutral && this.sampleThumbLocal(cruiseSource, rigScale, tmpThumbLocal)) {
                        const curDist = tmpThumbLocal.distance(this.microCruiseNeutral);
                        if (curDist > this.microCruisePeakDist) {
                            this.microCruisePeakDist = curDist;
                            this.microCruisePeak.copy(tmpThumbLocal);
                        }
                        if (microNowMs - this.microCruiseStartedMs >= 180) {
                            tmpDefVec.sub2(this.microCruisePeak, this.microCruiseNeutral);
                            const defLen = tmpDefVec.length();
                            tmpCurVec.sub2(tmpThumbLocal, this.microCruiseNeutral);
                            const holdRatio = defLen > 0.008 ? tmpCurVec.dot(tmpDefVec) / (defLen * defLen) : 0;
                            const returnedToNeutral = curDist < 0.0115 || (defLen >= 0.014 && holdRatio < 0.50);
                            if (returnedToNeutral) {
                                this.microCruiseNeutralTimer += stepDt;
                                if (this.microCruiseNeutralTimer >= 0.06) {
                                    this.microCruiseWalkDir = 0;
                                    this.microCruiseTurnDir = 0;
                                    this.microCruiseNeutralTimer = 0;
                                }
                            } else {
                                this.microCruiseNeutralTimer = 0;
                            }
                        }
                    }
                }
            }

            // Smooth acceleration & crisp neutral-return braking for continuous hand-cruise movement.
            const turnRate = this.microCruiseTurnDir === 0 ? 18 : 9;
            this.microCruiseTurnBlend += (this.microCruiseTurnDir - this.microCruiseTurnBlend) * (1 - Math.exp(-stepDt * turnRate));
            if (Math.abs(this.microCruiseTurnBlend) < 0.005) this.microCruiseTurnBlend = 0;

            const walkRate = this.microCruiseWalkDir === 0 ? 18 : 8;
            this.microCruiseWalkBlend += (this.microCruiseWalkDir - this.microCruiseWalkBlend) * (1 - Math.exp(-stepDt * walkRate));
            if (Math.abs(this.microCruiseWalkBlend) < 0.005) this.microCruiseWalkBlend = 0;

            if (Math.abs(this.microCruiseTurnBlend) > 0.01 && Math.abs(aimStick.x) === 0) {
                const handTurnSpeed = Math.max(30, Math.min(160, turnSpeed * 0.78));
                const cruiseYawRate = this.microCruiseTurnBlend * handTurnSpeed;
                angularRateDegPerSec += cruiseYawRate;
                yawDeltaDeg += cruiseYawRate * stepDt;
            }

            if (Math.abs(yawDeltaDeg) > 1e-5) {
                if (isGalleryWall) {
                    this.galleryWall.rotateRigAroundHead(this.opts.camera.getPosition(), yawDeltaDeg);
                } else {
                    this.rotateRigAroundHead(yawDeltaDeg);
                }
            }

            // 2. Walking (Off-hand thumbstick X/Y, smooth hand cruise, or eased stride from Meta swipe-forward/backward).
            // Pressing (clicking) the walking thumbstick (buttons[3]) sprints like Shift on keyboard.
            const sprinting = !offHandSource?.hand && isButtonPressed(offHandSource, 3);
            const moveSpeed = sprinting ? baseSpeed * 2.2 : baseSpeed;
            const stickMag = Math.hypot(moveStick.x, moveStick.y);
            if (stickMag > 0) {
                this.microGlideDir = 0;
                this.microGlideTotalM = 0;
                this.microCruiseWalkDir = 0;
                this.microCruiseWalkBlend = 0;
            }
            const microStepMeters = this.consumeMicrogestureGlide(stepDt);
            const cruiseWalkMag = Math.abs(this.microCruiseWalkBlend);
            const cruiseWalkDir = this.microCruiseWalkBlend < 0 ? -1 : 1;

            if (isGalleryWall) {
                // Gallery Wall mode: walk smoothly across the flat floor + dominant stick Y glides vertically along tall artworks.
                const elevationDeltaM = Math.abs(aimStick.y) > 0 ? (-aimStick.y * 1.15 * stepDt) : 0;
                tmpMove.set(0, 0, 0);
                if (stickMag > 0) {
                    walkAmount = Math.min(1, stickMag * (sprinting ? 1.15 : 1));
                    this.computeGalleryWalkDelta(moveStick.x, moveStick.y, moveSpeed * rigScale * stepDt, tmpMove);
                } else if (cruiseWalkMag > 0.01) {
                    walkAmount = Math.min(1, cruiseWalkMag * 0.85);
                    this.computeGalleryWalkDelta(0, cruiseWalkDir, baseSpeed * cruiseWalkMag * rigScale * stepDt, tmpMove);
                } else if (microStepMeters > 1e-5 && this.microGlideDir !== 0) {
                    walkAmount = 0.65;
                    this.computeGalleryWalkDelta(0, this.microGlideDir, microStepMeters * rigScale, tmpMove);
                }
                if (tmpMove.lengthSq() > 1e-10 || Math.abs(elevationDeltaM) > 1e-6) {
                    this.galleryWall.applyGalleryMovement(tmpMove, elevationDeltaM);
                }
            } else if (stickMag > 0) {
                walkAmount = Math.min(1, stickMag * (sprinting ? 1.15 : 1));
                this.applyWalkStep(moveStick.x, moveStick.y, moveSpeed * units * stepDt, units);
            } else if (cruiseWalkMag > 0.01) {
                walkAmount = Math.min(1, cruiseWalkMag * 0.85);
                this.applyWalkStep(0, cruiseWalkDir, baseSpeed * cruiseWalkMag * units * stepDt, units);
            } else if (microStepMeters > 1e-5 && this.microGlideDir !== 0) {
                walkAmount = 0.65;
                this.applyWalkStep(0, this.microGlideDir, microStepMeters * units, units);
            }
        }

        const trackedDominantSource = isXrSourceTracked(dominantSource) ? dominantSource : null;

        // 2b. PCUI 2D wrist / floating menu (off-hand wrist or pinned in space; toggled by X/A).
        // Pass raw offHandSource so X button still works over Bluetooth when the controller is at
        // the waist; wristMenu internally gates 3D wrist placement via `isXrSourceTracked`.
        const pointingAtMenu = this.wristMenu.update(this.activeMode!, offHandSource, trackedDominantSource, rigScale);

        // 2b2. Floating IKEA-style Help Panel (if open).
        const pointingAtHelp = this.helpPanel.update(trackedDominantSource, rigScale);

        // 2c. 3D VR/MR Ruler tool (places point-to-point measurements with floating distance badge).
        const bounds = this.opts.getSceneBounds();
        const maxRulerDist = Math.max(120 * units, bounds.halfExtents.length() * 5);
        const surfaceProbe: WalkSurfaceProbeFn = isGalleryWall ?
            (o, d, m) => this.galleryWall.probePaintingSurface(o, d, m) :
            this.opts.probeWalkSurface;
        const rulerActive = this.ruler.update(
            trackedDominantSource,
            pointingAtMenu || pointingAtHelp,
            metersPerSceneUnit,
            rigScale,
            maxRulerDist,
            surfaceProbe
        );

        // 2c2. 3D/2D VR Surface Markup tool (Pin / Freehand Stroke / Polygon Area -> shared poi.list).
        const markupActive = this.markup.update(
            trackedDominantSource,
            pointingAtMenu || pointingAtHelp || rulerActive,
            rigScale,
            maxRulerDist,
            surfaceProbe,
            offHandSource
        );

        // 2d. Interactive VR field map (instant front-open tablet + Indiana Jones look-down).
        const trackedOffHandSource = isXrSourceTracked(offHandSource) ? offHandSource : null;
        const pointingAtMap = this.lookDownMap.update(
            this.activeMode === 'vr' && !isGalleryWall,
            !pointingAtMenu && !pointingAtHelp && !markupActive,
            trackedDominantSource,
            metersPerSceneUnit,
            rigScale,
            this.opts.probeWalkSurface,
            trackedOffHandSource,
            aimStick.y
        );

        // 2e. 3D VR POI Tour markers (purple = teleport, other colors = Markdown info card).
        // Keep markers visible while placing new POI pins or pointing at UI; only disable ray
        // interaction so pins never vanish when authoring new points or opening the wrist menu.
        const showPois = this.opts.observer.get('xr.showPois') !== false;
        const poisVisible = this.activeMode === 'vr' && (showPois || markupActive) && !isMrTabletop;
        const poisInteractive = poisVisible && !pointingAtMenu && !pointingAtHelp && !pointingAtMap && !rulerActive && !markupActive;
        const pointingAtPoi = this.poiTour.update(
            poisVisible,
            poisInteractive,
            trackedDominantSource,
            rigScale,
            surfaceProbe
        );

        // 3. Teleport:
        // - Physical controllers: hold Dominant Trigger immediately to aim, release on valid floor to jump.
        // - Bare hands: arm immediately on pinch when the palm faces down toward the floor
        //   (`palmDotUp < -0.30` to arm, `-0.12` hysteresis while holding) and no microgesture
        //   walk/turn is active. Sideways (microgesture) and palm-up (inverted) hands never
        //   trigger accidental teleports, while intentional floor pinches respond with zero lag.
        const handMotionActive = this.microCruiseWalkDir !== 0 || this.microCruiseTurnDir !== 0 || this.microGlideTotalM > 0;
        let handTeleportArmedNow = false;
        if (pointingAtMenu || pointingAtHelp || pointingAtMap || pointingAtPoi || rulerActive || markupActive || isMrTabletop || handMotionActive) {
            this.teleport.clear();
            this.teleportCandidate = null;
            this.wasTriggerHeld = false;
        } else {
            const rawTriggerHeld = isButtonPressed(trackedDominantSource, 0);
            const isBareHand = !!trackedDominantSource?.hand;
            let palmAllowsTeleport = true;
            if (isBareHand) {
                const palmDotUp = getHandPalmDotUp(trackedDominantSource, this.opts.camera);
                palmAllowsTeleport = palmDotUp !== null && palmDotUp < (this.wasTriggerHeld ? -0.12 : -0.30);
            }
            const triggerHeld = rawTriggerHeld && palmAllowsTeleport;

            if (triggerHeld && trackedDominantSource) {
                handTeleportArmedNow = isBareHand;
                getScaledRayOrigin(trackedDominantSource, this.opts.camera, tmpRayOrigin);
                tmpRayDir.copy(trackedDominantSource.getDirection()).normalize();
                readThemeAccentColor(this.opts.observer.get('theme.primaryColor'), tmpAccentColor);
                const teleportMetersPerUnit = isGalleryWall ? (1 / rigScale) : metersPerSceneUnit;
                const teleportProbe: WalkSurfaceProbeFn = isGalleryWall ?
                    (o, d, m) => this.galleryWall.probeFloorSurface(o, d, m) :
                    this.opts.probeWalkSurface;
                this.teleportCandidate = this.teleport.aim(
                    tmpRayOrigin,
                    tmpRayDir,
                    teleportMetersPerUnit,
                    teleportProbe,
                    tmpAccentColor,
                    isGalleryWall ? this.galleryWall.wallUp : Vec3.UP
                );
            } else {
                // Only jump when the user cleanly released the pinch (not when they turned the palm away to cancel).
                if (this.wasTriggerHeld && this.teleportCandidate && !rawTriggerHeld) {
                    if (isGalleryWall) {
                        this.galleryWall.teleportToFloorPoint(this.opts.camera.getPosition(), this.teleportCandidate);
                    } else {
                        this.teleportHeadToFloor(this.teleportCandidate);
                    }
                    this.vignette.pulse(0.75);
                }
                this.teleport.clear();
                this.teleportCandidate = null;
            }
            this.wasTriggerHeld = triggerHeld;
        }

        this.lastPointingAtUi = pointingAtMenu || pointingAtHelp;

        // 4. Controller & translucent Fresnel hand visuals + index-phalanx microgesture arrows.
        let sustainedCruiseAction: XrMicrogestureAction | null = null;
        if (this.microCruiseTurnDir === 1) sustainedCruiseAction = 'swipe-left';
        else if (this.microCruiseTurnDir === -1) sustainedCruiseAction = 'swipe-right';
        else if (this.microCruiseWalkDir === -1) sustainedCruiseAction = 'swipe-forward';
        else if (this.microCruiseWalkDir === 1) sustainedCruiseAction = 'swipe-backward';

        const suppressForTeleport = handTeleportArmedNow || (this.wasTriggerHeld && !dominantSource?.hand);
        this.hands.update(
            pointingAtMenu || pointingAtHelp || pointingAtMap || pointingAtPoi || rulerActive || markupActive || suppressForTeleport,
            rigScale,
            dominantHand,
            stepDt,
            microgesturesEnabled,
            readThemeAccentCss(this.opts.observer.get('theme.primaryColor')),
            sustainedCruiseAction,
            this.microCruiseHandSide
        );

        // 5. Comfort vignette driven by both turning and walking (disabled in MR tabletop passthrough).
        const vignetteEnabled = !isMrTabletop && this.opts.observer.get('xr.comfortVignette') !== false;
        const vignetteStrength = Number(this.opts.observer.get('xr.vignetteStrength') ?? 0.75);
        this.vignette.update(angularRateDegPerSec, walkAmount, stepDt, vignetteEnabled, vignetteStrength);

        // 6. Adaptive Auto refresh-rate scaling (steps down under heavy load, recovers when cool).
        this.updateAutoFrameRate(stepDt);
    }

    private resetMicrogestureState() {
        for (const side of ['left', 'right'] as const) {
            for (const [action] of HAND_MICROGESTURE_BUTTONS) {
                this.prevMicrogestures[side][action] = false;
            }
        }
        this.microGlideDir = 0;
        this.microGlideTotalM = 0;
        this.microGlideElapsed = 0;
        this.microCruiseWalkDir = 0;
        this.microCruiseTurnDir = 0;
        this.microCruiseWalkBlend = 0;
        this.microCruiseTurnBlend = 0;
        this.microCruiseHandSide = null;
        this.microCruiseOpenTimer = 0;
        this.microCruiseHasNeutral = false;
        this.microCruisePeakDist = 0;
        this.microCruiseStartedMs = 0;
        this.microCruiseNeutralTimer = 0;
        this.thumbHistory.left.length = 0;
        this.thumbHistory.right.length = 0;
        this.activeInputIsHands = null;
        this.lastPointingAtUi = false;
    }

    /**
     * Compute the thumb tip's physical position (meters) in the rigid palm metacarpal coordinate
     * frame so wrist rotation and arm motion do not affect thumb-deflection detection.
     *
     * @param source - Tracked WebXR hand input source.
     * @param rigScale - Active XR rig scale (world units per physical meter).
     * @param out - Destination local position vector (in physical meters).
     * @returns `true` if all required hand joints were available.
     */
    private sampleThumbLocal(source: XrInputSource | null, rigScale: number, out: Vec3): boolean {
        const hand = source?.hand;
        if (!hand || !hand.tracking) return false;
        const wrist = hand.getJointById('wrist')?.getPosition();
        const indexMcp = hand.getJointById('index-finger-metacarpal')?.getPosition();
        const middleMcp = hand.getJointById('middle-finger-metacarpal')?.getPosition();
        const pinkyMcp = hand.getJointById('pinky-finger-metacarpal')?.getPosition();
        const thumbTip = hand.getJointById('thumb-tip')?.getPosition();
        if (!wrist || !indexMcp || !middleMcp || !pinkyMcp || !thumbTip) return false;

        tmpPalmFwd.sub2(middleMcp, wrist);
        if (tmpPalmFwd.lengthSq() < 1e-10) return false;
        tmpPalmFwd.normalize();

        tmpPalmLat.sub2(indexMcp, pinkyMcp);
        if (tmpPalmLat.lengthSq() < 1e-10) return false;

        tmpPalmNorm.cross(tmpPalmFwd, tmpPalmLat);
        if (tmpPalmNorm.lengthSq() < 1e-10) return false;
        tmpPalmNorm.normalize();
        tmpPalmLat.cross(tmpPalmNorm, tmpPalmFwd).normalize();

        const invScale = 1 / Math.max(1e-4, rigScale);
        tmpThumbDelta.sub2(thumbTip, indexMcp).mulScalar(invScale);
        out.set(
            tmpThumbDelta.dot(tmpPalmLat),
            tmpThumbDelta.dot(tmpPalmFwd),
            tmpThumbDelta.dot(tmpPalmNorm)
        );
        return true;
    }

    private recordThumbHistory(source: XrInputSource | null, side: 'left' | 'right', rigScale: number, nowMs: number) {
        const list = this.thumbHistory[side];
        if (!this.sampleThumbLocal(source, rigScale, tmpThumbLocal)) {
            list.length = 0;
            return;
        }
        list.push({ t: nowMs, x: tmpThumbLocal.x, y: tmpThumbLocal.y, z: tmpThumbLocal.z });
        const cutoff = nowMs - 400;
        while (list.length > 2 && list[0].t < cutoff) {
            list.shift();
        }
    }

    private lookupPreSwipeNeutral(side: 'left' | 'right', nowMs: number, out: Vec3): boolean {
        const list = this.thumbHistory[side];
        if (list.length === 0) return false;
        // Prefer a resting thumb sample from ~240 ms before the swipe impulse fired.
        const targetT = nowMs - 240;
        let best = list[0];
        let bestDiff = Math.abs(best.t - targetT);
        for (let i = 1; i < list.length; i++) {
            const diff = Math.abs(list[i].t - targetT);
            if (diff < bestDiff) {
                bestDiff = diff;
                best = list[i];
            }
        }
        out.set(best.x, best.y, best.z);
        return true;
    }

    /**
     * Scale-invariant open-hand check: returns `true` only when all three non-index fingers
     * (middle, ring, pinky) are clearly straightened (`dot(v1, v2) > 0.88`, bend < ~28°).
     * Works identically across any hand size so relaxed half-closed fingers during smooth
     * microgesture walking/turning never trigger premature stops.
     *
     * @param source - Tracked WebXR hand input source.
     * @returns `true` if the hand is deliberately opened flat.
     */
    private isHandClearlyOpen(source: XrInputSource | null): boolean {
        const hand = source?.hand;
        if (!hand || !hand.tracking) return true;
        let straightCount = 0;
        let checked = 0;
        for (const [mcpId, pipId, tipId] of OPEN_PALM_FINGERS) {
            const mcp = hand.getJointById(mcpId)?.getPosition();
            const pip = hand.getJointById(pipId)?.getPosition();
            const tip = hand.getJointById(tipId)?.getPosition();
            if (!mcp || !pip || !tip) continue;
            tmpFingerV1.sub2(pip, mcp);
            tmpFingerV2.sub2(tip, pip);
            const len1 = tmpFingerV1.length();
            const len2 = tmpFingerV2.length();
            if (len1 < 1e-5 || len2 < 1e-5) continue;
            checked++;
            const cosAngle = tmpFingerV1.dot(tmpFingerV2) / (len1 * len2);
            if (cosAngle > 0.88) {
                straightCount++;
            }
        }
        return checked > 0 && straightCount === checked;
    }

    private readHandMicrogestureEdges(source: XrInputSource | null, side: 'left' | 'right'): XrMicrogestureAction[] {
        const prev = this.prevMicrogestures[side];
        if (!source?.hand?.tracking || !source.gamepad?.buttons) {
            for (const [action] of HAND_MICROGESTURE_BUTTONS) {
                prev[action] = false;
            }
            return [];
        }
        const triggered: XrMicrogestureAction[] = [];
        for (const [action, btnIdx] of HAND_MICROGESTURE_BUTTONS) {
            const pressed = isButtonPressed(source, btnIdx);
            if (pressed && !prev[action]) {
                triggered.push(action);
            }
            prev[action] = pressed;
        }
        return triggered;
    }

    private startMicrogestureGlide(dir: -1 | 1, distanceMeters: number) {
        this.microGlideDir = dir;
        this.microGlideTotalM = distanceMeters;
        this.microGlideElapsed = 0;
    }

    private consumeMicrogestureGlide(dt: number): number {
        if (this.microGlideDir === 0 || this.microGlideTotalM <= 0) return 0;
        const t0 = Math.min(1, this.microGlideElapsed / MICROGESTURE_GLIDE_DURATION);
        this.microGlideElapsed += dt;
        const t1 = Math.min(1, this.microGlideElapsed / MICROGESTURE_GLIDE_DURATION);
        // Cubic ease-out for a grounded, natural stride.
        const ease0 = 1 - Math.pow(1 - t0, 3);
        const ease1 = 1 - Math.pow(1 - t1, 3);
        const deltaMeters = (ease1 - ease0) * this.microGlideTotalM;
        if (t1 >= 1) {
            this.microGlideTotalM = 0;
            this.microGlideElapsed = 0;
        }
        return deltaMeters;
    }

    private rotateRigAroundPoint(pivot: Vec3, yawDeltaDeg: number) {
        tmpOriginPos.copy(this.opts.vrOrigin.getPosition()).sub(pivot);
        tmpRotQuat.setFromEulerAngles(0, yawDeltaDeg, 0);
        tmpRotQuat.transformVector(tmpOriginPos, tmpOriginPos);
        tmpOriginPos.add(pivot);
        this.opts.vrOrigin.setPosition(tmpOriginPos);
        this.opts.vrOrigin.rotate(0, yawDeltaDeg, 0);
    }

    private rotateRigAroundHead(yawDeltaDeg: number) {
        tmpHeadWorld.copy(this.opts.camera.getPosition());
        tmpOriginPos.copy(this.opts.vrOrigin.getPosition());
        tmpOriginPos.sub(tmpHeadWorld);
        tmpRotQuat.setFromEulerAngles(0, yawDeltaDeg, 0);
        tmpRotQuat.transformVector(tmpOriginPos, tmpOriginPos);
        tmpOriginPos.add(tmpHeadWorld);
        this.opts.vrOrigin.setPosition(tmpOriginPos);
        this.opts.vrOrigin.rotate(0, yawDeltaDeg, 0);
    }

    private computeGalleryWalkDelta(stickX: number, stickY: number, distance: number, out: Vec3) {
        const wallUp = this.galleryWall.wallUp;
        // Project head forward onto the museum floor plane (orthogonal to wallUp).
        tmpForward.copy(this.opts.camera.forward);
        tmpForward.addScaled(wallUp, -tmpForward.dot(wallUp));
        if (tmpForward.lengthSq() < 1e-6) {
            tmpForward.copy(this.galleryWall.wallNormal).mulScalar(-1);
        }
        tmpForward.normalize();
        tmpRight.cross(tmpForward, wallUp).normalize();

        out.copy(tmpForward).mulScalar(-stickY).addScaled(tmpRight, stickX);
        const len = out.length();
        if (len < 1e-6) {
            out.set(0, 0, 0);
            return;
        }
        out.mulScalar(distance / Math.max(1, len));
    }

    private applyWalkStep(stickX: number, stickY: number, distance: number, units: number) {
        // Project head forward onto horizontal XZ plane.
        tmpForward.copy(this.opts.camera.forward);
        tmpForward.y = 0;
        if (tmpForward.lengthSq() < 1e-6) {
            tmpForward.copy(this.opts.vrOrigin.forward);
            tmpForward.y = 0;
        }
        tmpForward.normalize();

        tmpRight.cross(tmpForward, Vec3.UP).normalize();

        // Standard gamepad stick Y is -1 when pushed forward.
        tmpMove.copy(tmpForward).mulScalar(-stickY).add(tmpRight.clone().mulScalar(stickX));
        const len = tmpMove.length();
        if (len < 1e-6) return;
        tmpMove.mulScalar(distance / Math.max(1, len));

        const stepDist = tmpMove.length();
        const walkRadius = WALK_RADIUS_METERS * units;
        const stepHeight = WALK_STEP_HEIGHT_METERS * units;
        const eyeHeight = this.opts.getEyeHeight();

        tmpHeadWorld.copy(this.opts.camera.getPosition());
        tmpOriginPos.copy(this.opts.vrOrigin.getPosition());

        // Waist-level obstacle check against near-vertical faces.
        tmpProbeOrigin.set(tmpHeadWorld.x, Math.max(tmpOriginPos.y + stepHeight + 0.1 * units, tmpHeadWorld.y - eyeHeight * 0.45), tmpHeadWorld.z);
        const obstacle = this.opts.probeWalkSurface(tmpProbeOrigin, tmpMove.clone().normalize(), stepDist + walkRadius);
        if (obstacle && Math.abs(obstacle.normal.y) < MAX_WALL_NORMAL_Y && obstacle.distance <= stepDist + walkRadius) {
            // Slide along wall normal instead of getting stuck abruptly.
            const dot = tmpMove.x * obstacle.normal.x + tmpMove.z * obstacle.normal.z;
            if (dot < 0) {
                tmpMove.x -= obstacle.normal.x * dot;
                tmpMove.z -= obstacle.normal.z * dot;
            }
        }

        const nextHeadX = tmpHeadWorld.x + tmpMove.x;
        const nextHeadZ = tmpHeadWorld.z + tmpMove.z;
        const currentFloorY = tmpOriginPos.y - this.heightOffsetMeters * units;

        const probeY = currentFloorY + stepHeight + 0.5 * units;
        const maxDrop = stepHeight + 0.5 * units + Math.max(eyeHeight, 2 * units);
        const maxClimbY = currentFloorY + stepHeight + 1e-4;
        type StepHit = NonNullable<ReturnType<WalkSurfaceProbeFn>>;
        const isValidStep = (hit: StepHit | null): hit is StepHit => {
            return Boolean(hit && Math.abs(hit.normal.y) >= MIN_WALKABLE_NORMAL_Y && hit.point.y <= maxClimbY);
        };

        // Fast path on flat ground: 1 center ray when it hits a walkable floor near current height.
        tmpProbeOrigin.set(nextHeadX, probeY, nextHeadZ);
        const centerHit = this.opts.probeWalkSurface(tmpProbeOrigin, DOWN, maxDrop);
        let floor: StepHit | null = isValidStep(centerHit) ? centerHit : null;

        // Multi-point boot footprint (R = 16 cm) whenever center ray misses, hits a vertical stair
        // riser, or drops sharply (> 18 cm) through a photogrammetry plank crack on stairs/porches.
        if (!floor || floor.point.y < currentFloorY - 0.18 * units) {
            const footR = 0.16 * units;
            const offsets: ReadonlyArray<readonly [number, number]> = [
                [footR, 0], [-footR, 0], [0, footR], [0, -footR]
            ];
            for (let i = 0; i < offsets.length; i++) {
                tmpProbeOrigin.set(nextHeadX + offsets[i][0], probeY, nextHeadZ + offsets[i][1]);
                const sample = this.opts.probeWalkSurface(tmpProbeOrigin, DOWN, maxDrop);
                if (isValidStep(sample) && (!floor || sample.point.y > floor.point.y)) {
                    floor = sample;
                }
            }
        }

        if (!floor) {
            // Do not step off into unstreamed tile void or steep cliffs.
            return;
        }

        this.opts.vrOrigin.setPosition(
            tmpOriginPos.x + tmpMove.x,
            floor.point.y + this.heightOffsetMeters * units,
            tmpOriginPos.z + tmpMove.z
        );
    }

    private teleportHeadToFloor(targetPoint: Vec3) {
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        tmpHeadWorld.copy(this.opts.camera.getPosition());
        tmpOriginPos.copy(this.opts.vrOrigin.getPosition());
        const offsetX = tmpHeadWorld.x - tmpOriginPos.x;
        const offsetZ = tmpHeadWorld.z - tmpOriginPos.z;
        this.opts.vrOrigin.setPosition(
            targetPoint.x - offsetX,
            targetPoint.y + this.heightOffsetMeters * units,
            targetPoint.z - offsetZ
        );
    }

    private jumpToPoi(poi: XrPoiTarget) {
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        const eyeHeight = this.opts.getEyeHeight();
        // Probe down from just above the ground marker; if detailed tiles there haven't streamed
        // yet, fall back to the marker's own Y directly (it sits on the terrain surface, not at eye height).
        const probeOrigin = new Vec3(poi.position.x, poi.position.y + 2.0 * units, poi.position.z);
        const down = this.opts.probeWalkSurface(probeOrigin, DOWN, Math.max(eyeHeight * 6, 30 * units));
        const floorPoint = (down && Math.abs(down.normal.y) >= MIN_WALKABLE_NORMAL_Y) ?
            down.point :
            new Vec3(poi.position.x, poi.position.y, poi.position.z);

        this.teleportHeadToFloor(floorPoint);
        if (poi.lookAt) {
            const dx = poi.lookAt.x - floorPoint.x;
            const dz = poi.lookAt.z - floorPoint.z;
            if (Math.hypot(dx, dz) > 0.2 * units) {
                const targetYaw = Math.atan2(-dx, -dz) * (180 / Math.PI);
                const headForward = this.opts.camera.forward;
                const currentYaw = Math.atan2(-headForward.x, -headForward.z) * (180 / Math.PI);
                this.rotateRigAroundHead(targetYaw - currentYaw);
            }
        }
        this.vignette.pulse(0.65);
        if (poi.id && String(this.opts.observer.get('poi.activeId') ?? '') !== poi.id) {
            this.opts.observer.set('poi.activeId', poi.id);
        }
    }

    /**
     * Safely place the user on open walkable ground just outside the nearest edge of a newly
     * selected preload zone, facing its center. Checks walkable slope, 2 m vertical headroom,
     * and 4-way horizontal wall clearance (0.75 m) so the user never lands inside walls, under
     * floors, or on top of roofs. Skips moving if already inside or within 4 m of the zone.
     *
     * @param zone - Selected world-space XZ preload rectangle.
     * @param zone.minX - Minimum X coordinate of the zone.
     * @param zone.maxX - Maximum X coordinate of the zone.
     * @param zone.minZ - Minimum Z coordinate of the zone.
     * @param zone.maxZ - Maximum Z coordinate of the zone.
     */
    private jumpToPreloadZoneEdge(zone: { minX: number; maxX: number; minZ: number; maxZ: number }) {
        const units = 1 / Math.max(1e-6, this.opts.getMetersPerSceneUnit());
        tmpHeadWorld.copy(this.opts.camera.getPosition());
        tmpOriginPos.copy(this.opts.vrOrigin.getPosition());
        const currentFloorY = tmpOriginPos.y - this.heightOffsetMeters * units;

        const zcx = (zone.minX + zone.maxX) * 0.5;
        const zcz = (zone.minZ + zone.maxZ) * 0.5;
        const clampedX = Math.max(zone.minX, Math.min(zone.maxX, tmpHeadWorld.x));
        const clampedZ = Math.max(zone.minZ, Math.min(zone.maxZ, tmpHeadWorld.z));
        const outDx = tmpHeadWorld.x - clampedX;
        const outDz = tmpHeadWorld.z - clampedZ;
        const distToBox = Math.hypot(outDx, outDz);

        // Already inside or right next to the selected building — don't yank the user unexpectedly.
        if (distToBox <= 4 * units) {
            return;
        }

        const nx = outDx / distToBox;
        const nz = outDz / distToBox;
        const tx = -nz;
        const tz = nx;

        const bounds = this.opts.getSceneBounds();
        const boundsMaxY = bounds ? bounds.getMax().y : currentFloorY + 30 * units;
        const boundsMinY = bounds ? bounds.getMin().y : currentFloorY - 20 * units;
        const upDir = new Vec3(0, 1, 0);
        const horizDirs = [
            new Vec3(1, 0, 0),
            new Vec3(-1, 0, 0),
            new Vec3(0, 0, 1),
            new Vec3(0, 0, -1)
        ];

        const outwardStepsM = [4.5, 6.5, 9, 12];
        const lateralOffsetsM = [0, 3, -3, 6, -6];
        let bestPoint: Vec3 | null = null;
        let bestScore = Number.POSITIVE_INFINITY;

        for (let oi = 0; oi < outwardStepsM.length; oi++) {
            const outDist = outwardStepsM[oi] * units;
            for (let li = 0; li < lateralOffsetsM.length; li++) {
                const latDist = lateralOffsetsM[li] * units;
                const px = clampedX + nx * outDist + tx * latDist;
                const pz = clampedZ + nz * outDist + tz * latDist;

                // Start downward probe ~10 m above current ground so we land on outdoor ground
                // rather than high roofs/tree canopies; fall back to top of scene bounds if empty.
                const lowStartY = currentFloorY + 10 * units;
                const maxDrop = Math.max(25 * units, lowStartY - boundsMinY + 5 * units);
                tmpProbeOrigin.set(px, lowStartY, pz);
                let hit = this.opts.probeWalkSurface(tmpProbeOrigin, DOWN, maxDrop);
                if (!hit && boundsMaxY + 2 * units > lowStartY) {
                    const highStartY = boundsMaxY + 2 * units;
                    tmpProbeOrigin.set(px, highStartY, pz);
                    hit = this.opts.probeWalkSurface(tmpProbeOrigin, DOWN, highStartY - boundsMinY + 5 * units);
                }
                if (!hit || Math.abs(hit.normal.y) < 0.65) continue;

                // Reject roof/upper-story landings far above outdoor ground level.
                const dyMeters = (hit.point.y - currentFloorY) / units;
                if (dyMeters > 6) continue;

                // Check 2.0 m vertical headroom above landing point (never inside hollow foundation/wall).
                tmpProbeOrigin.set(px, hit.point.y + 0.15 * units, pz);
                const ceilingHit = this.opts.probeWalkSurface(tmpProbeOrigin, upDir, 2.2 * units);
                if (ceilingHit && ceilingHit.distance < 2.0 * units) continue;

                // Check 4-way horizontal wall clearance (0.75 m) at chest height.
                tmpProbeOrigin.set(px, hit.point.y + 1.1 * units, pz);
                let wallTooClose = false;
                let minWallClearanceM = 1.0;
                for (let hi = 0; hi < horizDirs.length; hi++) {
                    const wHit = this.opts.probeWalkSurface(tmpProbeOrigin, horizDirs[hi], 0.9 * units);
                    if (wHit) {
                        const clearM = wHit.distance / units;
                        if (clearM < minWallClearanceM) minWallClearanceM = clearM;
                        if (clearM < 0.75) {
                            wallTooClose = true;
                            break;
                        }
                    }
                }
                if (wallTooClose) continue;

                const score = outwardStepsM[oi] + Math.abs(lateralOffsetsM[li]) * 0.6 +
                    Math.abs(dyMeters) * 0.5 + (1 - minWallClearanceM) * 4;
                if (score < bestScore) {
                    bestScore = score;
                    bestPoint = hit.point.clone();
                }
                // First clean open-ground landing close to the near edge is ideal — stop early.
                if (oi <= 1 && li === 0 && minWallClearanceM >= 0.9) {
                    break;
                }
            }
            if (bestPoint && oi <= 1 && bestScore < 7.5) break;
        }

        const landing = bestPoint ?? new Vec3(
            clampedX + nx * 5 * units,
            currentFloorY,
            clampedZ + nz * 5 * units
        );

        this.teleportHeadToFloor(landing);
        const lookDx = zcx - landing.x;
        const lookDz = zcz - landing.z;
        if (Math.hypot(lookDx, lookDz) > 0.2 * units) {
            const targetYaw = Math.atan2(-lookDx, -lookDz) * (180 / Math.PI);
            const headForward = this.opts.camera.forward;
            const currentYaw = Math.atan2(-headForward.x, -headForward.z) * (180 / Math.PI);
            this.rotateRigAroundHead(targetYaw - currentYaw);
        }
        this.vignette.pulse(0.65);
    }

    destroy() {
        if (this.disposed) return;
        if (this.active) {
            this.end();
        }
        this.disposed = true;
        this.opts.app.off('frameupdate', this.onAppFrameUpdate);
        this.opts.app.off('frameend', this.onAppFrameEnd);
        this.detachTrackingGuard();
        this.xrPrefObserverHandle?.unbind();
        this.hands.destroy();
        this.ruler.destroy();
        this.markup.destroy();
        this.lookDownMap.destroy();
        this.poiTour.destroy();
        this.helpPanel.destroy();
        this.galleryWall.destroy();
        this.teleport.destroy();
        this.wristMenu.destroy();
        this.vignette.destroy();
    }
}
