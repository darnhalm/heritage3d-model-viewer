import type { Observer } from '@playcanvas/observer';
import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    FUNC_ALWAYS,
    PIXELFORMAT_RGBA8,
    SORTMODE_BACK2FRONT,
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
import { DEFAULT_MARKUP_COLOR, POI_MARKUP_COLORS, type PoiDrawTool } from '../poi-shape';
import type { XrSessionMode } from './xr-controller';
import { nextXrLang, normalizeXrLang, xrLangBadge, xrText, type XrDominantHand, type XrLang } from './xr-prefs-cookie';
import { getRigUp, getScaledRayOrigin } from './xr-ray-utils';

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
    isMarkupActive: () => boolean;
    getMarkupDraftCount: () => number;
    onToggleMarkup: () => void;
    onSetMarkupTool: (tool: PoiDrawTool) => void;
    onSetMarkupColor: (hex: string) => void;
    onFinishMarkup: () => void;
    onUndoMarkup: () => void;
    isMapEnabled: () => boolean;
    onToggleMap: () => void;
    isMrTabletop: () => boolean;
    isGalleryWall?: () => boolean;
    onSetMrTabletop: (tabletop: boolean) => void;
    getHeightOffset: () => number;
    onSetHeightOffset: (offsetMeters: number) => void;
    onOpenHelp: () => void;
};

type MenuHitbox =
    | { id: string; kind?: 'rect'; x: number; y: number; w: number; h: number; onClick: () => void }
    | { id: string; kind: 'circle'; cx: number; cy: number; r: number; onClick: () => void }
    | { id: string; kind: 'sector'; cx: number; cy: number; rIn: number; rOut: number; a0: number; a1: number; onClick: () => void };

type PetalRing3Item = {
    id: string;
    label: string;
    sub?: string;
    active?: boolean;
    danger?: boolean;
    onClick: () => void;
};

type PetalRing2Item =
    | {
        id: string;
        kind: 'stepper';
        label: string;
        value: string;
        leftGlyph: string;
        rightGlyph: string;
        onDec: () => void;
        onInc: () => void;
    }
    | {
        id: string;
        kind?: 'action';
        label: string;
        sub?: string;
        active?: boolean;
        danger?: boolean;
        children?: PetalRing3Item[];
        onClick?: () => void;
    };

type PetalRing1Item = {
    id: string;
    label: string;
    icon: IconName;
    children: PetalRing2Item[];
};

type MenuStateSnapshot = {
    lang: XrLang;
    accent: string;
    mode: XrSessionMode;
    pinned: boolean;
    mrTabletop: boolean;
    rulerActive: boolean;
    hasRulerMeasurement: boolean;
    markupActive: boolean;
    markupTool: PoiDrawTool;
    markupColor: string;
    markupDraftCount: number;
    mapEnabled: boolean;
    isTileset: boolean;
    showLodStrip: boolean;
    tileStats: { loading: number; queued: number; failed: number; depthCounts: number[] };
    tileLodColor: boolean;
    tileDebug: boolean;
    tileLodFade: boolean;
    tileDebugMode: 'lod' | 'resolution' | 'quality';
    tileFreeze: boolean;
    tilePaused: boolean;
    tileLodLock: boolean;
    tileLodLevel: number;
    tilesetMaxDepth: number;
    heightOffset: number;
    dominantHand: XrDominantHand;
    haze: boolean;
    antiAliasing: 'standard' | 'high';
    handGestures: boolean;
    comfortVignette: boolean;
    vignetteStrength: number;
    turnMode: 'smooth' | 'snap';
    moveSpeed: number;
    tilePriority: 'default' | 'foveated' | 'walk';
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
    loadingRepId: string;
    variants: string[];
    selectedVariant: string;
    loadingVariant: string;
    pois: XrPoiTarget[];
    activePoiId: string;
    showPois: boolean;
};

// Material Design / PCUI dark theme palette.
const BG_SHELL = '#1b1c1f';
const BG_HEADER = '#232428';
const BG_CARD = '#26272b';
const BG_BTN = '#32343a';
const BG_HOVER = '#41444c';
const BORDER = '#383a42';
const TEXT_PRIMARY = '#f5f6f8';
const TEXT_SECONDARY = '#9ca0ab';
const PCUI_DEFAULT_ACCENT = '#ff3300';

// Official Google Material Design 24x24 SVG vector paths (zero external font dependencies).
const ICONS = {
    straighten: 'M21 6H3c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 10H3V8h2v4h2V8h2v4h2V8h2v4h2V8h2v4h2V8h2v8z',
    map: 'M20.5 3l-.16.03L15 5.1 9 3 3.36 4.9c-.21.07-.36.25-.36.48V20.5c0 .28.22.5.5.5l.16-.03L9 18.9l6 2.1 5.64-1.9c.21-.07.36-.25.36-.48V3.5c0-.28-.22-.5-.5-.5zM15 19l-6-2.11V5l6 2.11V19z',
    clay: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18V4c4.41 0 8 3.59 8 8s-3.59 8-8 8z',
    tiles: 'M3 3h8v8H3V3zm2 2v4h4V5H5zm8-2h8v8h-8V3zm2 2v4h4V5h-4zM3 13h8v8H3v-8zm2 2v4h4v-4H5zm8-2h8v8h-8v-8zm2 2v4h4v-4h-4z',
    pin: 'M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    vignette: 'M21 3H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14zm-9-2c3.87 0 7-2.24 7-5s-3.13-5-7-5-7 2.24-7 5 3.13 5 7 5z',
    turn: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    walk: 'M13.5 5.5c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM9.8 8.9L7 23h2.1l1.8-8 2.1 2v6h2v-7.5l-2.1-2 .6-3C14.8 12 16.8 13 19 13v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 8.3V13h2V9.6l1.8-.7',
    height: 'M13 6.99h3L12 3 8 6.99h3v10.02H8L12 21l4-3.99h-3z',
    layers: 'M11.99 18.54l-7.37-5.73L3 14.07l9 7 9-7-1.63-1.27-7.38 5.74zM12 16l7.36-5.73L21 9l-9-7-9 7 1.63 1.27L12 16z',
    sky: 'M6.76 4.84l-1.8-1.79-1.41 1.41 1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91l-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7l1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91l1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z',
    blur: 'M12 2c-5.33 4.55-8 8.48-8 11.8 0 4.98 3.8 8.2 8 8.2s8-3.22 8-8.2c0-3.32-2.67-7.25-8-11.8zm0 18c-3.35 0-6-2.57-6-6.2 0-2.34 1.95-5.44 6-9.14 4.05 3.7 6 6.79 6 9.14 0 3.63-2.65 6.2-6 6.2z',
    exposure: 'M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM6 7h5v1.5H6V7zm13 12H5L19 5v14zm-4.5-3v2H16v-2h2v-1.5h-2v-2h-1.5v2h-2V16h2z',
    light: 'M9 21c0 .55.45 1 1 1h4c.55 0 1-.45 1-1v-1H9v1zm3-19C8.14 2 5 5.14 5 9c0 2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 3-3.36 3-5.74 0-3.86-3.14-7-7-7z',
    poi: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z',
    reset: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    exit: 'M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z',
    palette: 'M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z',
    cube: 'M21 16.5c0 .38-.21.71-.53.88l-7.9 4.44c-.16.12-.36.18-.57.18-.21 0-.41-.06-.57-.18l-7.9-4.44A.991.991 0 013 16.5v-9c0-.38.21-.71.53-.88l7.9-4.44c.16-.12.36-.18.57-.18.21 0 .41.06.57.18l7.9 4.44c.32.17.53.5.53.88v9zM12 4.15L6.04 7.5 12 10.85l5.96-3.35L12 4.15zM5 15.91l6 3.38v-6.71L5 9.21v6.7zm14 0v-6.7l-6 3.37v6.71l6-3.38z',
    freeze: 'M22 11h-4.17l3.24-3.24-1.41-1.42L15 11h-2V9l4.66-4.66-1.42-1.41L13 6.17V2h-2v4.17L7.76 2.93 6.34 4.34 11 9v2H9L4.34 6.34 2.93 7.76 6.17 11H2v2h4.17l-3.24 3.24 1.41 1.42L9 13h2v2l-4.66 4.66 1.42 1.41L11 17.83V22h2v-4.17l3.24 3.24 1.42-1.41L13 15v-2h2l4.66 4.66 1.41-1.42L17.83 13H22z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    hand: 'M13 24c-3.26 0-6.19-1.99-7.4-5.02l-3.03-7.61a1.65 1.65 0 01.79-2.1c.76-.37 1.68-.12 2.13.59L7 12.25V4.5C7 3.67 7.67 3 8.5 3S10 3.67 10 4.5V11h1V2.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V3.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V11h1V6.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V16c0 4.42-3.58 8-8 8z',
    tools: 'M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z'
} as const;

type IconName = keyof typeof ICONS;

const iconPathCache = new Map<IconName, Path2D>();
const getIconPath = (name: IconName): Path2D => {
    let p = iconPathCache.get(name);
    if (!p) {
        p = new Path2D(ICONS[name]);
        iconPathCache.set(name, p);
    }
    return p;
};

const CANVAS_W = 1024;
const CANVAS_H = 1024;
const LOD_DOCK_W = 720;
const LOD_DOCK_H = 312;
const MARKUP_DOCK_W = 460;
const MARKUP_DOCK_H = 590;
const WRIST_WIDTH_M = 0.36;
const PINNED_WIDTH_M = 0.72;
const ASPECT = CANVAS_H / CANVAS_W;
const LOD_DOCK_ASPECT = LOD_DOCK_H / LOD_DOCK_W;
const MARKUP_DOCK_ASPECT = MARKUP_DOCK_H / MARKUP_DOCK_W;

const normAngle = (a: number): number => {
    let r = a % (Math.PI * 2);
    if (r < 0) r += Math.PI * 2;
    return r;
};

const tracePetal = (
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    rIn: number,
    rOut: number,
    a0: number,
    a1: number,
    padRad: number,
    bulge = 14
) => {
    const sa = a0 + padRad;
    const ea = a1 - padRad;
    const mid = (sa + ea) * 0.5;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(sa) * rIn, cy + Math.sin(sa) * rIn);
    ctx.lineTo(cx + Math.cos(sa) * rOut, cy + Math.sin(sa) * rOut);
    ctx.quadraticCurveTo(
        cx + Math.cos(mid) * (rOut + bulge),
        cy + Math.sin(mid) * (rOut + bulge),
        cx + Math.cos(ea) * rOut,
        cy + Math.sin(ea) * rOut
    );
    ctx.lineTo(cx + Math.cos(ea) * rIn, cy + Math.sin(ea) * rIn);
    ctx.arc(cx, cy, rIn, ea, sa, true);
    ctx.closePath();
};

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
const tmpRayOrigin = new Vec3();
const tmpRigUp = new Vec3();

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

const drawIcon = (
    ctx: CanvasRenderingContext2D,
    name: IconName,
    cx: number,
    cy: number,
    size: number,
    color: string
) => {
    ctx.save();
    ctx.translate(cx - size * 0.5, cy - size * 0.5);
    ctx.scale(size / 24, size / 24);
    ctx.fillStyle = color;
    ctx.fill(getIconPath(name));
    ctx.restore();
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
 * Flat 2D Material Design / PCUI-styled VR/MR wrist & floating menu rendered onto a HiDPI
 * canvas quad, with a separate docked Tiles Debug + LOD Status panel below it when enabled.
 */
export class XrWristMenu {
    private readonly opts: XrWristMenuOptions;

    private readonly layer: Layer;

    private readonly rootEntity: Entity;

    private readonly quadEntity: Entity;

    private readonly lodDockQuad: Entity;

    private readonly markupDockQuad: Entity;

    private readonly canvas: HTMLCanvasElement;

    private readonly ctx: CanvasRenderingContext2D;

    private readonly texture: Texture;

    private readonly material: StandardMaterial;

    private readonly lodCanvas: HTMLCanvasElement;

    private readonly lodCtx: CanvasRenderingContext2D;

    private readonly lodTexture: Texture;

    private readonly lodMaterial: StandardMaterial;

    private readonly markupCanvas: HTMLCanvasElement;

    private readonly markupCtx: CanvasRenderingContext2D;

    private readonly markupTexture: Texture;

    private readonly markupMaterial: StandardMaterial;

    private hitboxes: MenuHitbox[] = [];

    private lodHitboxes: MenuHitbox[] = [];

    private markupHitboxes: MenuHitbox[] = [];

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

    private markupHoveredId: string | null = null;

    private markupCursorX = -1;

    private markupCursorY = -1;

    private lastRenderKey = '';

    private wasToggleButtonHeld = false;

    private wasTriggerHeld = false;

    private wasFingerPoking = false;

    private showLodStrip = false;

    private bloomed = true;

    private bloomAnim = 1;

    private activeR1: string | null = null;

    private shownR1: string | null = null;

    private r2Anim = 0;

    private activeR2: string | null = null;

    private shownR2: string | null = null;

    private r3Anim = 0;

    private flowerShiftX = 0;

    private flowerShiftY = 0;

    private flowerShifting = false;

    private flowerCx = CANVAS_W * 0.5;

    private flowerCy = CANVAS_H * 0.5;

    private activeFlowerRadiusPx = 228;

    private lastAnimMs = 0;

    private lastLodRenderKey = '';

    private lastMarkupRenderKey = '';

    private lastRigScale = 1;

    private disposed = false;

    constructor(opts: XrWristMenuOptions) {
        this.opts = opts;

        this.layer = new Layer({
            name: 'XrWristMenu',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_BACK2FRONT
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
        this.material.alphaTest = 0.05;
        this.material.blendType = BLEND_NORMAL;
        // Draw over scene geometry (FUNC_ALWAYS) while still writing true 3D panel depth
        // so the subsequent XrHands layer Z-tests fingers cleanly in front of / behind the canvas.
        this.material.depthTest = true;
        this.material.depthFunc = FUNC_ALWAYS;
        this.material.depthWrite = true;
        this.material.cull = CULLFACE_NONE;
        this.material.update();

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
        this.lodMaterial.alphaTest = 0.05;
        this.lodMaterial.blendType = BLEND_NORMAL;
        this.lodMaterial.depthTest = true;
        this.lodMaterial.depthFunc = FUNC_ALWAYS;
        this.lodMaterial.depthWrite = true;
        this.lodMaterial.cull = CULLFACE_NONE;
        this.lodMaterial.update();

        this.markupCanvas = document.createElement('canvas');
        this.markupCanvas.width = MARKUP_DOCK_W;
        this.markupCanvas.height = MARKUP_DOCK_H;
        const markupCtx = this.markupCanvas.getContext('2d');
        if (!markupCtx) {
            throw new Error('Failed to create 2D context for XR markup palette.');
        }
        this.markupCtx = markupCtx;

        this.markupTexture = new Texture(opts.app.graphicsDevice, {
            name: 'XrWristMarkupDockTexture',
            width: MARKUP_DOCK_W,
            height: MARKUP_DOCK_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.markupTexture.setSource(this.markupCanvas);

        this.markupMaterial = new StandardMaterial();
        this.markupMaterial.name = 'XrWristMarkupDockMaterial';
        this.markupMaterial.useLighting = false;
        this.markupMaterial.useSkybox = false;
        this.markupMaterial.useFog = false;
        this.markupMaterial.useTonemap = false;
        this.markupMaterial.diffuse = new Color(0, 0, 0);
        this.markupMaterial.emissive = new Color(1, 1, 1);
        this.markupMaterial.emissiveMap = this.markupTexture;
        this.markupMaterial.opacityMap = this.markupTexture;
        this.markupMaterial.opacityMapChannel = 'a';
        this.markupMaterial.opacity = 0.98;
        this.markupMaterial.alphaTest = 0.05;
        this.markupMaterial.blendType = BLEND_NORMAL;
        this.markupMaterial.depthTest = true;
        this.markupMaterial.depthFunc = FUNC_ALWAYS;
        this.markupMaterial.depthWrite = true;
        this.markupMaterial.cull = CULLFACE_NONE;
        this.markupMaterial.update();

        this.rootEntity = new Entity('XrWristMenuRoot');
        this.quadEntity = new Entity('XrWristMenuQuad');
        this.quadEntity.addComponent('render', {
            type: 'plane',
            material: this.material,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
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

        this.markupDockQuad = new Entity('XrWristMarkupDockQuad');
        this.markupDockQuad.addComponent('render', {
            type: 'plane',
            material: this.markupMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.markupDockQuad.setLocalEulerAngles(90, 0, 0);
        this.markupDockQuad.enabled = false;
        this.rootEntity.addChild(this.markupDockQuad);

        this.rootEntity.enabled = false;
        opts.app.root.addChild(this.rootEntity);

        const instances = [
            ...(this.quadEntity.render?.meshInstances ?? []),
            ...(this.lodDockQuad.render?.meshInstances ?? []),
            ...(this.markupDockQuad.render?.meshInstances ?? [])
        ];
        for (const mi of instances) {
            mi.cull = false;
        }
    }

    /**
     * Shared depth-cleared VR UI layer so sibling panels sort in true 3D Z-order.
     *
     * @returns The shared VR UI layer.
     */
    get uiLayer(): Layer {
        return this.layer;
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
        this.markupHoveredId = null;
        this.markupCursorX = -1;
        this.markupCursorY = -1;
        this.lastRenderKey = '';
        this.lastLodRenderKey = '';
        this.lastMarkupRenderKey = '';
        this.bloomed = true;
        this.bloomAnim = 1;
        this.activeR1 = null;
        this.shownR1 = null;
        this.r2Anim = 0;
        this.activeR2 = null;
        this.shownR2 = null;
        this.r3Anim = 0;
        this.flowerShiftX = 0;
        this.flowerShiftY = 0;
        this.flowerShifting = false;
        this.flowerCx = CANVAS_W * 0.5;
        this.flowerCy = CANVAS_H * 0.5;
        this.activeFlowerRadiusPx = 228;
        this.lastAnimMs = 0;
        this.wasToggleButtonHeld = false;
        this.wasTriggerHeld = false;
        this.wasFingerPoking = false;
        this.lodDockQuad.enabled = false;
        this.markupDockQuad.enabled = false;
        this.rootEntity.enabled = false;
    }

    /**
     * Update menu pose, wrist auto-show / X-button toggle, raycast/poke hover, and clicks.
     *
     * @param mode - Active XR mode (`vr` or `mr`).
     * @param leftSource - Left Touch Plus controller or tracked hand.
     * @param rightSource - Right Touch Plus controller or tracked hand.
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @returns True when the right controller/hand is interacting with the menu or docked panel.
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
            this.markupHoveredId = null;
            this.markupCursorX = -1;
            this.markupCursorY = -1;
            this.wasTriggerHeld = false;
            this.wasFingerPoking = false;
            return false;
        }

        this.quadEntity.setLocalScale(widthUnits, 1, heightUnits);

        const isTilesetNow = Boolean(this.opts.observer.get('scene.isTileset'));
        const showDock = isTilesetNow && this.showLodStrip;
        const dockWidth = (this.pinned ? 0.52 : 0.24) * rigScale;
        const dockHeight = dockWidth * LOD_DOCK_ASPECT;
        const dockGap = 0.012 * rigScale;
        const dockCenterY = -(heightUnits * 0.44 + dockGap + dockHeight * 0.5);

        this.lodDockQuad.enabled = showDock;
        if (showDock) {
            this.lodDockQuad.setLocalPosition(0, dockCenterY, 0);
            this.lodDockQuad.setLocalScale(dockWidth, 1, dockHeight);
        }

        const showMarkupDock = this.opts.isMarkupActive();
        const dominantHand = this.opts.observer.get('xr.dominantHand') === 'left' ? 'left' : 'right';
        const markupWidth = (this.pinned ? 0.34 : 0.145) * rigScale;
        const markupHeight = markupWidth * MARKUP_DOCK_ASPECT;
        const sideSign = dominantHand === 'left' ? -1 : 1;
        const markupCenterX = sideSign * (widthUnits * 0.46 + dockGap + markupWidth * 0.5);
        const markupCenterY = 0;
        const markupRect = showMarkupDock ? {
            centerX: markupCenterX,
            centerY: markupCenterY,
            width: markupWidth,
            height: markupHeight
        } : null;

        this.markupDockQuad.enabled = showMarkupDock;
        if (showMarkupDock) {
            this.markupDockQuad.setLocalPosition(markupCenterX, markupCenterY, 0);
            this.markupDockQuad.setLocalScale(markupWidth, 1, markupHeight);
        }

        // 1. Direct finger poke (bare hand-tracking: right index fingertip touching main menu or docked panels).
        let pointingAtMenu = false;
        let pokedNow = false;
        this.hoveredId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        this.lodHoveredId = null;
        this.lodCursorX = -1;
        this.lodCursorY = -1;
        this.markupHoveredId = null;
        this.markupCursorX = -1;
        this.markupCursorY = -1;

        const poke = this.checkFingerPoke(
            rightSource,
            widthUnits,
            heightUnits,
            showDock ? { centerY: dockCenterY, width: dockWidth, height: dockHeight } : null,
            markupRect,
            rigScale
        );
        if (poke) {
            pointingAtMenu = true;
            const list = poke.surface === 'dock' ?
                this.lodHitboxes :
                (poke.surface === 'markup' ? this.markupHitboxes : this.hitboxes);
            const hitId = this.findHitboxIn(list, poke.canvasX, poke.canvasY);
            if (poke.surface === 'dock') {
                this.lodCursorX = poke.canvasX;
                this.lodCursorY = poke.canvasY;
                this.lodHoveredId = hitId;
            } else if (poke.surface === 'markup') {
                this.markupCursorX = poke.canvasX;
                this.markupCursorY = poke.canvasY;
                this.markupHoveredId = hitId;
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

        // 2. Ray-plane intersection with dominant controller / far hand ray.
        if (!poke && rightSource) {
            const rayOrigin = getScaledRayOrigin(rightSource, this.opts.camera, tmpRayOrigin);
            const rayDir = rightSource.getDirection();
            const hit = this.intersectMenuPlane(
                rayOrigin,
                rayDir,
                widthUnits,
                heightUnits,
                showDock ? { centerY: dockCenterY, width: dockWidth, height: dockHeight } : null,
                markupRect
            );
            if (hit) {
                pointingAtMenu = true;
                const list = hit.surface === 'dock' ?
                    this.lodHitboxes :
                    (hit.surface === 'markup' ? this.markupHitboxes : this.hitboxes);
                const hitId = this.findHitboxIn(list, hit.canvasX, hit.canvasY);
                if (hit.surface === 'dock') {
                    this.lodCursorX = hit.canvasX;
                    this.lodCursorY = hit.canvasY;
                    this.lodHoveredId = hitId;
                } else if (hit.surface === 'markup') {
                    this.markupCursorX = hit.canvasX;
                    this.markupCursorY = hit.canvasY;
                    this.markupHoveredId = hitId;
                } else {
                    this.cursorX = hit.canvasX;
                    this.cursorY = hit.canvasY;
                    this.hoveredId = hitId;
                }

                const accent = parseAccentColor(this.opts.observer.get('theme.primaryColor'));
                parseAccentToColor(accent, tmpLaserColor);
                this.opts.app.drawLine(rayOrigin, hit.worldPoint, tmpLaserColor, false, this.layer);
            }
        }

        const triggerBtn = rightSource?.gamepad?.buttons?.[0];
        const triggerHeld = !!rightSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5));
        if (!pokedNow && !poke && pointingAtMenu && triggerHeld && !this.wasTriggerHeld) {
            if (this.hoveredId) {
                const target = this.hitboxes.find(b => b.id === this.hoveredId);
                if (target) target.onClick();
            } else if (this.lodHoveredId) {
                const target = this.lodHitboxes.find(b => b.id === this.lodHoveredId);
                if (target) target.onClick();
            } else if (this.markupHoveredId) {
                const target = this.markupHitboxes.find(b => b.id === this.markupHoveredId);
                if (target) target.onClick();
            }
        }
        this.wasTriggerHeld = triggerHeld;

        // Advance smooth frame-rate-independent petal bloom animations for all 3 rings.
        const nowMs = performance.now();
        const animDt = this.lastAnimMs > 0 ? Math.min(0.05, Math.max(0.004, (nowMs - this.lastAnimMs) * 0.001)) : 0.016;
        this.lastAnimMs = nowMs;
        const alpha = 1 - Math.exp(-15 * animDt);

        const tBloom = this.bloomed ? 1 : 0;
        this.bloomAnim += (tBloom - this.bloomAnim) * alpha;
        if (Math.abs(tBloom - this.bloomAnim) < 0.004) this.bloomAnim = tBloom;

        const tR2 = this.bloomed && this.activeR1 ? 1 : 0;
        this.r2Anim += (tR2 - this.r2Anim) * alpha;
        if (Math.abs(tR2 - this.r2Anim) < 0.004) {
            this.r2Anim = tR2;
            if (tR2 === 0) this.shownR1 = null;
        }

        const tR3 = this.bloomed && this.activeR1 && this.activeR2 ? 1 : 0;
        this.r3Anim += (tR3 - this.r3Anim) * alpha;
        if (Math.abs(tR3 - this.r3Anim) < 0.004) {
            this.r3Anim = tR3;
            if (tR3 === 0) this.shownR2 = null;
        }

        const isAnimating =
            this.bloomAnim !== tBloom ||
            this.r2Anim !== tR2 ||
            this.r3Anim !== tR3 ||
            this.flowerShifting;

        const snapshot = this.readSnapshot(mode);
        const nowClock = new Date();
        const clockMin = `${nowClock.getHours()}:${nowClock.getMinutes()}`;
        const cursorKey = this.cursorX >= 0 ? `${Math.round(this.cursorX / 2)},${Math.round(this.cursorY / 2)}` : '';
        const { tileStats: _ts, ...mainState } = snapshot;
        const renderKey = isAnimating ?
            `anim-${nowMs}` :
            JSON.stringify([
                mainState,
                this.bloomed,
                this.activeR1,
                this.shownR1,
                this.activeR2,
                this.shownR2,
                Math.round(this.flowerShiftX),
                Math.round(this.flowerShiftY),
                clockMin,
                this.hoveredId,
                cursorKey
            ]);
        if (renderKey !== this.lastRenderKey) {
            this.lastRenderKey = renderKey;
            this.renderMenu(snapshot, alpha);
            this.texture.upload();
        }

        if (showDock) {
            const lodCursorKey = this.lodCursorX >= 0 ? `${Math.round(this.lodCursorX / 2)},${Math.round(this.lodCursorY / 2)}` : '';
            const lodKey = JSON.stringify([
                snapshot.tileStats,
                snapshot.tilePriority,
                snapshot.tileLodColor,
                snapshot.tileDebug,
                snapshot.tileLodFade,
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

        if (showMarkupDock) {
            const markupCursorKey = this.markupCursorX >= 0 ? `${Math.round(this.markupCursorX / 2)},${Math.round(this.markupCursorY / 2)}` : '';
            const markupKey = JSON.stringify([
                snapshot.markupTool,
                snapshot.markupColor,
                snapshot.markupDraftCount,
                snapshot.pois.length,
                snapshot.lang,
                snapshot.accent,
                this.markupHoveredId,
                markupCursorKey
            ]);
            if (markupKey !== this.lastMarkupRenderKey) {
                this.lastMarkupRenderKey = markupKey;
                this.renderMarkupDock(snapshot);
                this.markupTexture.upload();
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
        getRigUp(this.opts.camera, tmpRigUp);
        tmpForward.copy(this.opts.camera.forward);
        tmpForward.addScaled(tmpRigUp, -tmpForward.dot(tmpRigUp));
        if (tmpForward.lengthSq() < 1e-6) {
            tmpForward.copy(this.opts.camera.forward).normalize();
        } else {
            tmpForward.normalize();
        }

        const distance = 0.92 * units;
        this.pinnedPos.copy(tmpHeadPos).addScaled(tmpForward, distance).addScaled(tmpRigUp, -0.08 * units);

        tmpToHead.copy(tmpHeadPos).sub(this.pinnedPos).normalize();
        tmpRight.cross(tmpRigUp, tmpToHead);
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
        if (leftSource.hand) {
            if (!leftSource.hand.tracking) return false;
            const wrist = leftSource.hand.getJointById('wrist');
            if (!wrist) return false;
            const wPos = wrist.getPosition();
            const wRot = wrist.getRotation();
            if (!wPos || !wRot) return false;

            tmpMenuPos.copy(wPos);
            tmpWristRot.copy(wRot);

            const isRightWrist = leftSource.handedness === 'right';
            tmpWristOffset.set((isRightWrist ? 0.03 : -0.03) * rigScale, 0.055 * rigScale, 0.025 * rigScale);
            tmpWristRot.transformVector(tmpWristOffset, tmpWristOffset);
            tmpMenuPos.add(tmpWristOffset);

            // Orthonormal basis mapping menu (+X, +Y, +Z) -> wrist (-Z, -X, +Y) for left wrist,
            // or (+Z, +X, +Y) for right wrist (both det = +1, watch-dial orientation).
            if (isRightWrist) {
                tmpMat.set([
                    0, 0, 1, 0,
                    1, 0, 0, 0,
                    0, 1, 0, 0,
                    0, 0, 0, 1
                ]);
            } else {
                tmpMat.set([
                    0, 0, -1, 0,
                    -1, 0, 0, 0,
                    0, 1, 0, 0,
                    0, 0, 0, 1
                ]);
            }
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

        if (parent) {
            parent.getWorldTransform().transformPoint(pos, tmpMenuPos);
            tmpWristRot.copy(parent.getRotation()).mul(rot);
        } else {
            tmpMenuPos.copy(pos);
            tmpWristRot.copy(rot);
        }

        const isRightHand = leftSource.handedness === 'right';
        tmpWristOffset.set((isRightHand ? -0.11 : 0.11) * rigScale, 0.08 * rigScale, -0.02 * rigScale);
        tmpWristRot.transformVector(tmpWristOffset, tmpWristOffset);
        tmpMenuPos.add(tmpWristOffset);

        tmpTiltQuat.setFromEulerAngles(-52, isRightHand ? -18 : 18, 0);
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

        this.rootEntity.getRotation().transformVector(Vec3.BACK, tmpMenuNormal);
        tmpMenuNormal.normalize();
        return tmpMenuNormal.dot(tmpToHead);
    }

    private findHitboxIn(list: MenuHitbox[], canvasX: number, canvasY: number): string | null {
        for (let i = list.length - 1; i >= 0; i--) {
            const box = list[i];
            if (box.kind === 'circle') {
                if (Math.hypot(canvasX - box.cx, canvasY - box.cy) <= box.r) {
                    return box.id;
                }
            } else if (box.kind === 'sector') {
                const dx = canvasX - box.cx;
                const dy = canvasY - box.cy;
                const d = Math.hypot(dx, dy);
                if (d >= box.rIn && d <= box.rOut) {
                    const ang = normAngle(Math.atan2(dy, dx));
                    const s0 = normAngle(box.a0);
                    const s1 = normAngle(box.a1);
                    const inArc = s0 <= s1 ? (ang >= s0 && ang <= s1) : (ang >= s0 || ang <= s1);
                    if (inArc) return box.id;
                }
            } else if (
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
        dock: { centerY: number; width: number; height: number } | null,
        markupDock: { centerX: number; centerY: number; width: number; height: number } | null,
        rigScale: number
    ): { surface: 'main' | 'dock' | 'markup'; canvasX: number; canvasY: number; pressed: boolean; released: boolean } | null {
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

        if (
            markupDock &&
            Math.abs(tmpTipLocal.x - markupDock.centerX) <= markupDock.width * 0.5 &&
            Math.abs(tmpTipLocal.y - markupDock.centerY) <= markupDock.height * 0.5
        ) {
            return {
                surface: 'markup',
                canvasX: (((tmpTipLocal.x - markupDock.centerX) / markupDock.width) + 0.5) * MARKUP_DOCK_W,
                canvasY: (0.5 - ((tmpTipLocal.y - markupDock.centerY) / markupDock.height)) * MARKUP_DOCK_H,
                pressed: zMeters <= POKE_PRESS_Z,
                released: zMeters >= POKE_RELEASE_Z
            };
        }

        if (
            dock &&
            Math.abs(tmpTipLocal.x) <= dock.width * 0.5 &&
            Math.abs(tmpTipLocal.y - dock.centerY) <= dock.height * 0.5
        ) {
            return {
                surface: 'dock',
                canvasX: ((tmpTipLocal.x / dock.width) + 0.5) * LOD_DOCK_W,
                canvasY: (0.5 - ((tmpTipLocal.y - dock.centerY) / dock.height)) * LOD_DOCK_H,
                pressed: zMeters <= POKE_PRESS_Z,
                released: zMeters >= POKE_RELEASE_Z
            };
        }

        const halfW = widthUnits * 0.5;
        const halfH = heightUnits * 0.5;
        if (Math.abs(tmpTipLocal.x) <= halfW && Math.abs(tmpTipLocal.y) <= halfH) {
            const canvasX = ((tmpTipLocal.x / widthUnits) + 0.5) * CANVAS_W;
            const canvasY = (0.5 - (tmpTipLocal.y / heightUnits)) * CANVAS_H;
            const inFlower =
                this.findHitboxIn(this.hitboxes, canvasX, canvasY) !== null ||
                Math.hypot(canvasX - this.flowerCx, canvasY - this.flowerCy) <= this.activeFlowerRadiusPx;
            if (inFlower) {
                return {
                    surface: 'main',
                    canvasX,
                    canvasY,
                    pressed: zMeters <= POKE_PRESS_Z,
                    released: zMeters >= POKE_RELEASE_Z
                };
            }
        }

        return null;
    }

    private intersectMenuPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        widthUnits: number,
        heightUnits: number,
        dock: { centerY: number; width: number; height: number } | null,
        markupDock: { centerX: number; centerY: number; width: number; height: number } | null
    ): { surface: 'main' | 'dock' | 'markup'; canvasX: number; canvasY: number; worldPoint: Vec3 } | null {
        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        tmpInvMat.transformPoint(rayOrigin, tmpRayOriginLocal);
        tmpInvMat.transformVector(rayDir, tmpRayDirLocal);

        if (Math.abs(tmpRayDirLocal.z) < 1e-5) return null;
        const t = -tmpRayOriginLocal.z / tmpRayDirLocal.z;
        const maxDist = 12 * Math.max(1e-4, this.lastRigScale);
        if (t <= 0 || t > maxDist) return null;

        const localX = tmpRayOriginLocal.x + tmpRayDirLocal.x * t;
        const localY = tmpRayOriginLocal.y + tmpRayDirLocal.y * t;

        if (
            markupDock &&
            Math.abs(localX - markupDock.centerX) <= markupDock.width * 0.5 &&
            Math.abs(localY - markupDock.centerY) <= markupDock.height * 0.5
        ) {
            tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
            return {
                surface: 'markup',
                canvasX: (((localX - markupDock.centerX) / markupDock.width) + 0.5) * MARKUP_DOCK_W,
                canvasY: (0.5 - ((localY - markupDock.centerY) / markupDock.height)) * MARKUP_DOCK_H,
                worldPoint: tmpHitWorld
            };
        }

        if (
            dock &&
            Math.abs(localX) <= dock.width * 0.5 &&
            Math.abs(localY - dock.centerY) <= dock.height * 0.5
        ) {
            tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
            return {
                surface: 'dock',
                canvasX: ((localX / dock.width) + 0.5) * LOD_DOCK_W,
                canvasY: (0.5 - ((localY - dock.centerY) / dock.height)) * LOD_DOCK_H,
                worldPoint: tmpHitWorld
            };
        }

        const halfW = widthUnits * 0.5;
        const halfH = heightUnits * 0.5;
        if (Math.abs(localX) <= halfW && Math.abs(localY) <= halfH) {
            const canvasX = ((localX / widthUnits) + 0.5) * CANVAS_W;
            const canvasY = (0.5 - (localY / heightUnits)) * CANVAS_H;
            const inFlower =
                this.findHitboxIn(this.hitboxes, canvasX, canvasY) !== null ||
                Math.hypot(canvasX - this.flowerCx, canvasY - this.flowerCy) <= this.activeFlowerRadiusPx;
            if (inFlower) {
                tmpHitWorld.copy(rayOrigin).add(rayDir.clone().mulScalar(t));
                return {
                    surface: 'main',
                    canvasX,
                    canvasY,
                    worldPoint: tmpHitWorld
                };
            }
        }

        return null;
    }

    private readSnapshot(mode: XrSessionMode): MenuStateSnapshot {
        const obs = this.opts.observer;
        const lang = normalizeXrLang(obs.get('ui.language'));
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
            markupActive: this.opts.isMarkupActive(),
            markupTool: obs.get('poi.drawTool') === 'point' ?
                'point' :
                (obs.get('poi.drawTool') === 'stroke' ?
                    'stroke' :
                    (obs.get('poi.drawTool') === 'polygon' ? 'polygon' : 'pin')),
            markupColor: String(obs.get('poi.drawColor') || DEFAULT_MARKUP_COLOR),
            markupDraftCount: this.opts.getMarkupDraftCount(),
            mapEnabled: this.opts.isMapEnabled(),
            isTileset: Boolean(obs.get('scene.isTileset')),
            showLodStrip: this.showLodStrip,
            tileStats,
            tileLodColor: Boolean(obs.get('debug.tileLodColor')),
            tileDebug: Boolean(obs.get('debug.tileDebug')),
            tileLodFade: obs.get('xr.lodFade') !== false,
            tileDebugMode: obs.get('debug.tileDebugMode') === 'resolution' ?
                'resolution' :
                (obs.get('debug.tileDebugMode') === 'quality' ? 'quality' : 'lod'),
            tileFreeze: Boolean(obs.get('debug.tileFreeze')),
            tilePaused: Boolean(obs.get('debug.tilePaused')),
            tileLodLock: Boolean(obs.get('debug.tileLodLock')),
            tileLodLevel: Math.max(0, Math.round(Number(obs.get('debug.tileLodLevel') ?? 0))),
            tilesetMaxDepth: Math.max(0, Math.round(Number(obs.get('scene.tilesetMaxDepth') ?? 0))),
            heightOffset: this.opts.getHeightOffset(),
            dominantHand: obs.get('xr.dominantHand') === 'left' ? 'left' : 'right',
            haze: obs.get('xr.haze') !== false,
            antiAliasing: obs.get('xr.antiAliasing') === 'high' ? 'high' : 'standard',
            handGestures: obs.get('xr.handGestures') !== false,
            comfortVignette: obs.get('xr.comfortVignette') !== false,
            vignetteStrength: Number(obs.get('xr.vignetteStrength') ?? 0.75),
            turnMode: obs.get('xr.turnMode') === 'snap' ? 'snap' : 'smooth',
            moveSpeed: Number(obs.get('xr.moveSpeed') ?? 1.8),
            tilePriority: obs.get('camera.tilePriority') === 'walk' ?
                'walk' :
                (obs.get('camera.tilePriority') === 'foveated' ? 'foveated' : 'default'),
            renderMode: String(obs.get('debug.renderMode') ?? 'default'),
            unlitScene: Boolean(obs.get('scene.unlit')) || (Boolean(obs.get('scene.isTileset')) && obs.get('scene.tilesetLit') === false),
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
            loadingRepId: String(obs.get('scene.representations.loading') ?? ''),
            variants,
            selectedVariant: String(obs.get('scene.variant.selected') ?? ''),
            loadingVariant: String(obs.get('scene.variants.loading') ?? ''),
            pois,
            activePoiId: String(obs.get('poi.activeId') ?? ''),
            showPois: obs.get('xr.showPois') !== false
        };
    }

    private selectR1(nextId: string) {
        if (this.activeR1 === nextId) {
            this.activeR1 = null;
            this.activeR2 = null;
        } else {
            this.activeR1 = nextId;
            this.shownR1 = nextId;
            this.r2Anim = 0.05;
            this.activeR2 = null;
            this.r3Anim = 0;
        }
    }

    private selectR2(nextId: string) {
        if (this.activeR2 === nextId) {
            this.activeR2 = null;
        } else {
            this.activeR2 = nextId;
            this.shownR2 = nextId;
            this.r3Anim = 0.05;
        }
    }

    private buildPetalsTree(s: MenuStateSnapshot): PetalRing1Item[] {
        const tr = (ru: string, en: string, zh: string) => xrText(s.lang, ru, en, zh);
        const obs = this.opts.observer;
        const rigScale = this.lastRigScale;
        const isHdriSky = s.skyboxBackground !== 'Solid Color' && s.skyboxAvailable;
        const isGallery = !!this.opts.isGalleryWall?.();
        const onLabel = tr('ВКЛ', 'ON', '开');
        const offLabel = tr('ВЫКЛ', 'OFF', '关');

        const activateMarkupTool = (tool: PoiDrawTool) => {
            if (!this.opts.isMarkupActive()) this.opts.onToggleMarkup();
            this.opts.onSetMarkupTool(tool);
        };

        // 1. Tools: Ruler, Markup (-> Ring 3), Map.
        const toolsNode: PetalRing1Item = {
            id: 'tools',
            label: tr('Инструм.', 'Tools', '工具'),
            icon: 'tools',
            children: [
                {
                    id: 't-ruler',
                    label: s.hasRulerMeasurement && !s.rulerActive ? tr('Сброс м', 'Clear m', '清除') : tr('Линейка', 'Ruler', '标尺'),
                    sub: s.rulerActive ? onLabel : offLabel,
                    active: s.rulerActive,
                    onClick: () => {
                        if (s.hasRulerMeasurement && !s.rulerActive) {
                            this.opts.onClearRuler();
                        } else {
                            this.opts.onToggleRuler();
                        }
                    }
                },
                {
                    id: 't-markup',
                    label: tr('Разметка', 'Markup', '标注'),
                    sub: s.markupActive ? onLabel : tr('Выбрать', 'Tools', '工具'),
                    active: s.markupActive,
                    children: [
                        {
                            id: 'm-pin',
                            label: tr('Точка POI', 'Tour POI', '导览点'),
                            sub: tr('Тур', 'Tour', '导览'),
                            active: s.markupActive && s.markupTool === 'pin',
                            onClick: () => activateMarkupTool('pin')
                        },
                        {
                            id: 'm-pt',
                            label: tr('Точка', 'Point', '图层点'),
                            sub: tr('Слой', 'Layer', '图层'),
                            active: s.markupActive && s.markupTool === 'point',
                            onClick: () => activateMarkupTool('point')
                        },
                        {
                            id: 'm-line',
                            label: tr('Ломаная', 'Polyline', '折线'),
                            sub: tr('м', 'm', 'm'),
                            active: s.markupActive && s.markupTool === 'stroke',
                            onClick: () => activateMarkupTool('stroke')
                        },
                        {
                            id: 'm-poly',
                            label: tr('Полигон', 'Polygon', '多边形'),
                            sub: tr('м²', 'm²', 'm²'),
                            active: s.markupActive && s.markupTool === 'polygon',
                            onClick: () => activateMarkupTool('polygon')
                        },
                        {
                            id: 'm-off',
                            label: tr('Выкл', 'Off', '关闭'),
                            sub: tr('Закрыть', 'Stop', '停止'),
                            danger: true,
                            onClick: () => {
                                if (this.opts.isMarkupActive()) this.opts.onToggleMarkup();
                                this.activeR2 = null;
                            }
                        }
                    ]
                },
                {
                    id: 't-map',
                    label: tr('Карта', 'Map', '地图'),
                    sub: s.mapEnabled ? onLabel : offLabel,
                    active: s.mapEnabled,
                    onClick: () => this.opts.onToggleMap()
                }
            ]
        };

        // 2. Layers & POI (with inline ◀ / ▶ switchers directly on Ring-2 petals).
        const layersChildren: PetalRing2Item[] = [];
        const hasReps = s.representations.length > 1 && !!this.opts.onSwitchRepresentation;
        const hasVariants = s.variants.length > 0;
        const hasPois = s.pois.length > 0;

        if (hasReps) {
            const activeId = s.loadingRepId || s.selectedRepId;
            const idx = Math.max(0, s.representations.findIndex(r => r.id === activeId));
            const current = s.representations[idx] ?? s.representations[0];
            layersChildren.push({
                id: 'l-rep',
                kind: 'stepper',
                leftGlyph: '◀',
                rightGlyph: '▶',
                label: `${tr('Слой', 'Layer', '图层')} (${idx + 1}/${s.representations.length})`,
                value: s.loadingRepId ? tr('Загрузка…', 'Loading…', '加载中…') : current.label,
                onDec: () => {
                    const prev = s.representations[(idx - 1 + s.representations.length) % s.representations.length];
                    this.opts.onSwitchRepresentation?.(prev.id);
                },
                onInc: () => {
                    const next = s.representations[(idx + 1) % s.representations.length];
                    this.opts.onSwitchRepresentation?.(next.id);
                }
            });
        }

        if (hasVariants) {
            const allVariants = ['', ...s.variants];
            const activeVar = s.loadingVariant || s.selectedVariant;
            const idx = Math.max(0, allVariants.indexOf(activeVar));
            layersChildren.push({
                id: 'l-var',
                kind: 'stepper',
                leftGlyph: '◀',
                rightGlyph: '▶',
                label: `${tr('Текстура', 'Texture', '材质')} (${idx + 1}/${allVariants.length})`,
                value: s.loadingVariant ?
                    tr('Загрузка…', 'Loading…', '加载中…') :
                    (allVariants[idx] || tr('Оригинал', 'Original', '原始')),
                onDec: () => obs.set('scene.variant.selected', allVariants[(idx - 1 + allVariants.length) % allVariants.length]),
                onInc: () => obs.set('scene.variant.selected', allVariants[(idx + 1) % allVariants.length])
            });
        }

        if (hasPois) {
            layersChildren.push({
                id: 'l-show',
                label: tr('Точки 3D', '3D POIs', '3D 标记'),
                sub: s.showPois ? onLabel : offLabel,
                active: s.showPois,
                onClick: () => obs.set('xr.showPois', !s.showPois)
            });

            const idx = Math.max(0, s.pois.findIndex(p => p.id === s.activePoiId));
            const current = s.pois[idx] ?? s.pois[0];
            layersChildren.push({
                id: 'l-poi',
                kind: 'stepper',
                leftGlyph: '◀',
                rightGlyph: '▶',
                label: `${tr('Тур POI', 'Tour POI', '导览')} (${idx + 1}/${s.pois.length})`,
                value: current.label,
                onDec: () => {
                    const prev = s.pois[(idx - 1 + s.pois.length) % s.pois.length];
                    obs.set('poi.activeId', prev.id);
                    this.opts.onJumpToPoi(prev);
                },
                onInc: () => {
                    const next = s.pois[(idx + 1) % s.pois.length];
                    obs.set('poi.activeId', next.id);
                    this.opts.onJumpToPoi(next);
                }
            });
        }

        if (layersChildren.length === 0) {
            layersChildren.push({
                id: 'l-markup',
                label: tr('Разметка', 'Markup', '标注'),
                sub: s.markupActive ? onLabel : tr('Добавить', 'Add POI', '添加'),
                active: s.markupActive,
                onClick: () => this.opts.onToggleMarkup()
            });
        }

        const layersNode: PetalRing1Item = {
            id: 'layers',
            label: tr('Слои / POI', 'Layers', '图层'),
            icon: 'layers',
            children: layersChildren
        };

        // 3. Sky & Lighting.
        const skyChildren: PetalRing2Item[] = [
            {
                id: 'sky-mode',
                label: isHdriSky ? 'HDRI' : (isGallery ? tr('Сетка', 'Grid', '网格') : tr('Цвет', 'Color', '纯色')),
                sub: isHdriSky ? tr('Небо', 'Sky', '天空') : tr('Фон', 'Bg', '背景'),
                active: isHdriSky,
                onClick: () => {
                    if (isHdriSky) {
                        obs.set('skybox.background', 'Solid Color');
                        if (isGallery) obs.set('skybox.value', 'None');
                        this.opts.onSkyBackgroundChanged();
                    } else {
                        let targetVal = s.skyboxValue;
                        if (!s.skyboxAvailable || targetVal === 'None') {
                            const preferred = isGallery ?
                                (s.skyboxOptions.find(o => o.v === 'Museum Gallery') ?? s.skyboxOptions.find(o => o.v !== 'None')) :
                                s.skyboxOptions.find(o => o.v !== 'None');
                            if (preferred) {
                                targetVal = preferred.v;
                                obs.set('skybox.value', targetVal);
                            }
                        }
                        obs.set('skybox.background', (isGallery && targetVal === 'Museum Gallery') ? 'Projective Box' : 'Infinite Sphere');
                        this.opts.onSkyBackgroundChanged();
                    }
                }
            }
        ];

        if (!s.hasGsplat && s.skyboxOptions.length > 0) {
            const idx = Math.max(0, s.skyboxOptions.findIndex(o => o.v === s.skyboxValue));
            const currentSky = s.skyboxOptions[idx] ?? s.skyboxOptions[0];
            const skyLabel = (isGallery && (currentSky.v === 'None' || !isHdriSky)) ?
                tr('Чёрная сетка', 'Dark Grid', '黑色网格') :
                currentSky.t;
            const selectSky = (nextIdx: number) => {
                const chosen = s.skyboxOptions[(nextIdx + s.skyboxOptions.length) % s.skyboxOptions.length];
                obs.set('skybox.value', chosen.v);
                if (s.mode === 'vr') {
                    if (chosen.v === 'None') {
                        obs.set('skybox.background', 'Solid Color');
                    } else {
                        obs.set('skybox.background', (isGallery && chosen.v === 'Museum Gallery') ? 'Projective Box' : 'Infinite Sphere');
                    }
                    this.opts.onSkyBackgroundChanged();
                }
            };
            skyChildren.push({
                id: 'sky-hdri',
                kind: 'stepper',
                leftGlyph: '◀',
                rightGlyph: '▶',
                label: `HDRI (${idx + 1}/${s.skyboxOptions.length})`,
                value: skyLabel,
                onDec: () => selectSky(idx - 1),
                onInc: () => selectSky(idx + 1)
            });
        }

        if (s.skyboxAvailable && !s.hasGsplat) {
            skyChildren.push({
                id: 'sky-ev',
                kind: 'stepper',
                leftGlyph: '−',
                rightGlyph: '+',
                label: tr('Яркость', 'Exposure', '曝光'),
                value: `${s.skyboxExposure >= 0 ? '+' : ''}${s.skyboxExposure.toFixed(1)} EV`,
                onDec: () => obs.set('skybox.exposure', Number(clamp(s.skyboxExposure - 0.5, -4, 4).toFixed(1))),
                onInc: () => obs.set('skybox.exposure', Number(clamp(s.skyboxExposure + 0.5, -4, 4).toFixed(1)))
            });

            if (s.mode === 'vr' && s.skyboxBackground === 'Infinite Sphere') {
                skyChildren.push({
                    id: 'sky-blur',
                    kind: 'stepper',
                    leftGlyph: '−',
                    rightGlyph: '+',
                    label: tr('Размытие', 'Sky Blur', '模糊'),
                    value: `${s.skyboxBlur}`,
                    onDec: () => obs.set('skybox.blur', clamp(s.skyboxBlur - 1, 0, 5)),
                    onInc: () => obs.set('skybox.blur', clamp(s.skyboxBlur + 1, 0, 5))
                });
            }
        } else if (!s.unlitScene && !s.hasGsplat) {
            skyChildren.push({
                id: 'sky-light',
                kind: 'stepper',
                leftGlyph: '−',
                rightGlyph: '+',
                label: tr('Свет', 'Light', '灯光'),
                value: s.lightEnabled ? s.lightIntensity.toFixed(2) : offLabel,
                onDec: () => {
                    const next = Number(clamp(s.lightIntensity - 0.25, 0, 5).toFixed(2));
                    obs.set('light.enabled', next > 0);
                    obs.set('light.intensity', next);
                },
                onInc: () => {
                    const next = Number(clamp(s.lightIntensity + 0.25, 0, 5).toFixed(2));
                    obs.set('light.enabled', true);
                    obs.set('light.intensity', next);
                }
            });
        }

        if (s.mode === 'vr') {
            skyChildren.push({
                id: 'sky-haze',
                label: tr('Дымка', 'Haze', '薄雾'),
                sub: s.haze ? onLabel : offLabel,
                active: s.haze,
                onClick: () => obs.set('xr.haze', !s.haze)
            });
        }

        if (!s.hasGsplat) {
            const isClay = s.renderMode === 'clay';
            skyChildren.push({
                id: 'sky-clay',
                label: isClay ? tr('Глина', 'Clay', '白模') : tr('Финал', 'Final', '最终'),
                sub: tr('Рендер', 'Shading', '着色'),
                active: isClay,
                onClick: () => obs.set('debug.renderMode', isClay ? 'default' : 'clay')
            });
        }

        const skyNode: PetalRing1Item = {
            id: 'sky',
            label: tr('Свет', 'Sky', '光照'),
            icon: 'sky',
            children: skyChildren
        };

        // 4. Movement & Comfort.
        const moveChildren: PetalRing2Item[] = [];
        if (s.mode === 'mr') {
            moveChildren.push({
                id: 'mv-mr',
                label: s.mrTabletop ? tr('Макет', 'Tabletop', '桌面') : '1:1',
                sub: tr('Режим MR', 'MR View', 'MR 模式'),
                active: s.mrTabletop,
                onClick: () => this.opts.onSetMrTabletop(!s.mrTabletop)
            });
        }

        if (s.mode === 'vr') {
            moveChildren.push(
                {
                    id: 'mv-turn',
                    label: s.turnMode === 'smooth' ? tr('Плавный', 'Smooth', '平滑') : tr('Шаг 45°', 'Snap 45°', '分段'),
                    sub: tr('Поворот', 'Turn', '转向'),
                    active: s.turnMode === 'smooth',
                    onClick: () => obs.set('xr.turnMode', s.turnMode === 'smooth' ? 'snap' : 'smooth')
                },
                {
                    id: 'mv-spd',
                    kind: 'stepper',
                    leftGlyph: '−',
                    rightGlyph: '+',
                    label: tr('Скорость', 'Speed', '速度'),
                    value: `${s.moveSpeed.toFixed(1)} ${tr('м/с', 'm/s', 'm/s')}`,
                    onDec: () => obs.set('xr.moveSpeed', Number(clamp(s.moveSpeed - 0.4, 0.6, 5.0).toFixed(1))),
                    onInc: () => obs.set('xr.moveSpeed', Number(clamp(s.moveSpeed + 0.4, 0.6, 5.0).toFixed(1)))
                },
                {
                    id: 'mv-hgt',
                    kind: 'stepper',
                    leftGlyph: '−',
                    rightGlyph: '+',
                    label: tr('Рост', 'Height', '身高'),
                    value: `${s.heightOffset >= 0 ? '+' : ''}${s.heightOffset.toFixed(1)} ${tr('м', 'm', 'm')}`,
                    onDec: () => this.opts.onSetHeightOffset(Number(clamp(s.heightOffset - 0.1, -0.8, 2.0).toFixed(1))),
                    onInc: () => this.opts.onSetHeightOffset(Number(clamp(s.heightOffset + 0.1, -0.8, 2.0).toFixed(1)))
                },
                {
                    id: 'mv-vig',
                    label: tr('Затемн.', 'Vignette', '暗角'),
                    sub: s.comfortVignette ? `${Math.round(s.vignetteStrength * 100)}%` : offLabel,
                    active: s.comfortVignette,
                    onClick: () => obs.set('xr.comfortVignette', !s.comfortVignette)
                },
                {
                    id: 'mv-hand',
                    label: s.dominantHand === 'right' ? tr('Правша', 'Right', '右手') : tr('Левша', 'Left', '左手'),
                    sub: tr('Рука', 'Hand', '惯用手'),
                    active: s.dominantHand === 'left',
                    onClick: () => obs.set('xr.dominantHand', s.dominantHand === 'right' ? 'left' : 'right')
                },
                {
                    id: 'mv-ges',
                    label: tr('Жесты', 'Gestures', '手势'),
                    sub: s.handGestures ? onLabel : offLabel,
                    active: s.handGestures,
                    onClick: () => obs.set('xr.handGestures', !s.handGestures)
                }
            );
        }

        const moveNode: PetalRing1Item = {
            id: 'move',
            label: tr('Движение', 'Move', '移动'),
            icon: 'walk',
            children: moveChildren
        };

        // 5. Session controls.
        const sessionNode: PetalRing1Item = {
            id: 'session',
            label: tr('Сессия', 'Session', '会话'),
            icon: 'pin',
            children: [
                {
                    id: 's-reset',
                    label: tr('В начало', 'Reset', '重置'),
                    sub: tr('Поза', 'Pose', '位置'),
                    onClick: () => this.opts.onResetPosition()
                },
                {
                    id: 's-pin',
                    label: s.pinned ? tr('На руку', 'Wrist', '手腕') : tr('Закрепить', 'Pin 2D', '固定'),
                    sub: s.pinned ? tr('В воздухе', 'Floating', '悬浮') : tr('Запястье', 'Anchored', '贴手'),
                    active: s.pinned,
                    onClick: () => {
                        if (this.pinned) this.pinned = false;
                        else this.pinInFrontOfHead(rigScale);
                    }
                },
                {
                    id: 's-help',
                    label: tr('Справка', 'Help', '帮助'),
                    sub: tr('Гид', 'Guide', '指南'),
                    onClick: () => this.opts.onOpenHelp()
                },
                {
                    id: 's-lang',
                    label: xrLangBadge(s.lang),
                    sub: tr('Язык', 'Lang', '语言'),
                    onClick: () => obs.set('ui.language', nextXrLang(s.lang))
                },
                {
                    id: 's-exit',
                    label: tr('Выход', 'Exit VR', '退出'),
                    sub: s.mode === 'mr' ? 'MR' : 'VR',
                    danger: true,
                    onClick: () => this.opts.onExitXr()
                }
            ]
        };

        const tree: PetalRing1Item[] = [toolsNode, layersNode, skyNode, moveNode];

        // Optional 6th petal: Tiles (only shown when a 3D Tileset is loaded).
        if (s.isTileset) {
            tree.push({
                id: 'tiles',
                label: tr('Тайлы', 'Tiles', '瓦片'),
                icon: 'tiles',
                children: [
                    {
                        id: 'tl-strip',
                        label: tr('Статист.', 'LOD Bar', 'LOD 栏'),
                        sub: s.showLodStrip ? onLabel : offLabel,
                        active: s.showLodStrip,
                        onClick: () => {
                            this.showLodStrip = !this.showLodStrip;
                        }
                    },
                    {
                        id: 'tl-fade',
                        label: tr('Плавн. LOD', 'LOD Fade', '平滑'),
                        sub: s.tileLodFade ? onLabel : offLabel,
                        active: s.tileLodFade,
                        onClick: () => obs.set('xr.lodFade', !s.tileLodFade)
                    },
                    {
                        id: 'tl-col',
                        label: tr('Цвета LOD', 'Colors', '着色'),
                        sub: s.tileLodColor ? onLabel : offLabel,
                        active: s.tileLodColor,
                        onClick: () => obs.set('debug.tileLodColor', !s.tileLodColor)
                    },
                    {
                        id: 'tl-frz',
                        label: tr('Замороз.', 'Freeze', '冻结'),
                        sub: s.tileFreeze ? onLabel : offLabel,
                        active: s.tileFreeze,
                        onClick: () => obs.set('debug.tileFreeze', !s.tileFreeze)
                    },
                    {
                        id: 'tl-pause',
                        label: tr('Пауза', 'Pause', '暂停'),
                        sub: s.tilePaused ? onLabel : offLabel,
                        active: s.tilePaused,
                        onClick: () => obs.set('debug.tilePaused', !s.tilePaused)
                    }
                ]
            });
        }

        tree.push(sessionNode);
        return tree;
    }

    private renderMenu(s: MenuStateSnapshot, shiftAlpha: number) {
        const ctx = this.ctx;
        const tr = (ru: string, en: string, zh: string) => xrText(s.lang, ru, en, zh);
        const fontBase = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

        this.hitboxes = [];
        ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

        const tree = this.buildPetalsTree(s);
        const r1Node = this.shownR1 ? tree.find(n => n.id === this.shownR1) ?? null : null;
        if (!r1Node && this.activeR1) {
            this.activeR1 = null;
            this.shownR1 = null;
            this.activeR2 = null;
            this.shownR2 = null;
        }
        const shownR2Node = r1Node && this.shownR2 ?
            r1Node.children.find(c => c.id === this.shownR2 && c.kind !== 'stepper' && !!c.children) ?? null :
            null;

        const step1 = (Math.PI * 2) / tree.length;
        const start1 = -Math.PI * 0.5 - step1 * 0.5;

        // Gentle recenter offset away from expanded outer rings so all 3 rings fit cleanly inside 1024x1024.
        let targetShiftX = 0;
        let targetShiftY = 0;
        if (r1Node && this.r2Anim > 0.05) {
            const idx1 = tree.indexOf(r1Node);
            const ang1 = start1 + idx1 * step1 + step1 * 0.5;
            const push = 16 * this.r2Anim + 8 * this.r3Anim;
            targetShiftX = -Math.cos(ang1) * push;
            targetShiftY = -Math.sin(ang1) * push;
        }
        const shiftRate = Math.min(1, shiftAlpha * 0.85);
        this.flowerShiftX += (targetShiftX - this.flowerShiftX) * shiftRate;
        this.flowerShiftY += (targetShiftY - this.flowerShiftY) * shiftRate;
        if (Math.abs(targetShiftX - this.flowerShiftX) < 0.4 && Math.abs(targetShiftY - this.flowerShiftY) < 0.4) {
            this.flowerShiftX = targetShiftX;
            this.flowerShiftY = targetShiftY;
            this.flowerShifting = false;
        } else {
            this.flowerShifting = true;
        }

        const cx = CANVAS_W * 0.5 + this.flowerShiftX;
        const cy = CANVAS_H * 0.5 + this.flowerShiftY;

        const hubR = 84;
        const r1In = 98;
        const r1Out = 216;
        const r2In = 230;
        const r2Out = 382;
        const r3In = 396;
        const r3Out = 484;

        this.flowerCx = cx;
        this.flowerCy = cy;
        this.activeFlowerRadiusPx = hubR + (r1Out - hubR) * this.bloomAnim + 14;

        // Petal colors matching the approved dark glass Watch-Flower aesthetic.
        const BG_R1 = 'rgba(28, 30, 36, 0.94)';
        const BG_R2 = 'rgba(34, 37, 45, 0.96)';
        const BG_R3 = 'rgba(40, 44, 54, 0.97)';
        const PETAL_BORDER = 'rgba(255, 255, 255, 0.14)';

        // Subtle dark circular backdrop only under the center watch hub when collapsed/bloomed.
        if (this.bloomAnim > 0.02) {
            ctx.save();
            ctx.globalAlpha = Math.min(1, this.bloomAnim * 1.15);

            // RING 1 (blooms smoothly outward from the center watch hub).
            const aR1In = hubR + (r1In - hubR) * this.bloomAnim;
            const aR1Out = hubR + (r1Out - hubR) * this.bloomAnim;

            tree.forEach((n1, idx) => {
                const a0 = start1 + idx * step1;
                const a1 = a0 + step1;
                const mid = (a0 + a1) * 0.5;
                const active = this.activeR1 === n1.id;
                const hover = this.hoveredId === `r1-${n1.id}`;

                tracePetal(ctx, cx, cy, aR1In, aR1Out + (active ? 9 : (hover ? 6 : 0)), a0, a1, 0.032, 14);
                ctx.fillStyle = active ? s.accent : (hover ? BG_HOVER : BG_R1);
                ctx.fill();
                ctx.lineWidth = active ? 3.5 : 2.2;
                ctx.strokeStyle = active ? 'rgba(255,255,255,0.68)' : (hover ? s.accent : PETAL_BORDER);
                ctx.stroke();

                if (this.bloomAnim > 0.35) {
                    const mr = (aR1In + aR1Out) * 0.5;
                    const tx = cx + Math.cos(mid) * mr;
                    const ty = cy + Math.sin(mid) * mr;
                    drawIcon(ctx, n1.icon, tx, ty - 16, 40, active ? '#ffffff' : TEXT_PRIMARY);
                    ctx.font = `600 22px ${fontBase}`;
                    ctx.fillStyle = active ? '#ffffff' : TEXT_SECONDARY;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(truncateText(ctx, n1.label, 120), tx, ty + 24);
                }

                if (this.bloomAnim > 0.78) {
                    this.hitboxes.push({
                        id: `r1-${n1.id}`,
                        kind: 'sector',
                        cx,
                        cy,
                        rIn: aR1In - 6,
                        rOut: aR1Out + 10,
                        a0,
                        a1,
                        onClick: () => this.selectR1(n1.id)
                    });
                }
            });

            // RING 2 (blooms smoothly outward & fans open from active Ring-1 petal).
            if (r1Node && r1Node.children.length > 0 && this.r2Anim > 0.02) {
                const p2 = this.r2Anim;
                const aR2In = r1Out + (r2In - r1Out) * p2;
                const aR2Out = r1Out + (r2Out - r1Out) * p2;
                const idx1 = tree.indexOf(r1Node);
                const mid1 = start1 + idx1 * step1 + step1 * 0.5;
                const list2 = r1Node.children;
                const fullStep2 = Math.min(0.64, (Math.PI * 1.44) / list2.length);
                const step2 = fullStep2 * (0.55 + 0.45 * p2);
                const start2 = mid1 - (step2 * list2.length) * 0.5;

                ctx.save();
                ctx.globalAlpha = Math.min(1, p2 * 1.25) * Math.min(1, this.bloomAnim * 1.15);

                list2.forEach((n2, idx2) => {
                    const a0 = start2 + idx2 * step2;
                    const a1 = a0 + step2;
                    const mid = (a0 + a1) * 0.5;

                    if (n2.kind === 'stepper') {
                        const decHov = this.hoveredId === `r2-${n2.id}-dec`;
                        const incHov = this.hoveredId === `r2-${n2.id}-inc`;

                        tracePetal(ctx, cx, cy, aR2In, aR2Out + (decHov || incHov ? 7 : 0), a0, a1, 0.022, 14 * p2);
                        ctx.fillStyle = BG_R2;
                        ctx.fill();
                        ctx.lineWidth = decHov || incHov ? 3.2 : 2.2;
                        ctx.strokeStyle = decHov || incHov ? s.accent : PETAL_BORDER;
                        ctx.stroke();

                        if (p2 > 0.78) {
                            // Backing sector keeps the laser locked on the petal while moving between − / +.
                            this.hitboxes.push({
                                id: `r2-${n2.id}-bg`,
                                kind: 'sector',
                                cx,
                                cy,
                                rIn: aR2In - 10,
                                rOut: aR2Out + 8,
                                a0,
                                a1,
                                onClick: () => {}
                            });
                        }

                        if (p2 > 0.45) {
                            const mr = (aR2In + aR2Out) * 0.5;
                            const tx = cx + Math.cos(mid) * mr;
                            const ty = cy + Math.sin(mid) * mr;

                            ctx.font = `600 19px ${fontBase}`;
                            ctx.fillStyle = TEXT_SECONDARY;
                            ctx.textAlign = 'center';
                            ctx.textBaseline = 'middle';
                            ctx.fillText(truncateText(ctx, n2.label, 148), tx, ty - 40);

                            ctx.font = `700 22px ${fontBase}`;
                            ctx.fillStyle = TEXT_PRIMARY;
                            ctx.fillText(truncateText(ctx, n2.value, 148), tx, ty - 10);

                            const btnR = 25;
                            const btnY = ty + 30;
                            const decX = tx - 34;
                            const incX = tx + 34;

                            const drawMiniCircle = (
                                id: string,
                                bx: number,
                                by: number,
                                glyph: string,
                                hov: boolean,
                                onClick: () => void
                            ) => {
                                ctx.beginPath();
                                ctx.arc(bx, by, btnR, 0, Math.PI * 2);
                                ctx.fillStyle = hov ? s.accent : 'rgba(255, 255, 255, 0.14)';
                                ctx.fill();
                                ctx.lineWidth = 2.2;
                                ctx.strokeStyle = hov ? '#ffffff' : 'rgba(255, 255, 255, 0.28)';
                                ctx.stroke();

                                const isArrow = glyph === '◀' || glyph === '▶';
                                ctx.font = `700 ${isArrow ? 21 : 28}px ${fontBase}`;
                                ctx.fillStyle = '#ffffff';
                                ctx.textAlign = 'center';
                                ctx.textBaseline = 'middle';
                                ctx.fillText(glyph, bx, by + 1);

                                if (p2 > 0.78) {
                                    this.hitboxes.push({
                                        id,
                                        kind: 'circle',
                                        cx: bx,
                                        cy: by,
                                        r: btnR + 6,
                                        onClick
                                    });
                                }
                            };

                            drawMiniCircle(`r2-${n2.id}-dec`, decX, btnY, n2.leftGlyph, decHov, n2.onDec);
                            drawMiniCircle(`r2-${n2.id}-inc`, incX, btnY, n2.rightGlyph, incHov, n2.onInc);
                        }
                        return;
                    }

                    const isExpanded = this.activeR2 === n2.id && !!n2.children;
                    const isOn = !!n2.active;
                    const hover = this.hoveredId === `r2-${n2.id}`;

                    tracePetal(ctx, cx, cy, aR2In, aR2Out + (isExpanded ? 9 : (hover ? 7 : 0)), a0, a1, 0.022, 14 * p2);
                    ctx.fillStyle = n2.danger ?
                        (hover ? '#dc2626' : 'rgba(185, 28, 28, 0.92)') :
                        (isExpanded ? s.accent : (isOn ? s.accent : (hover ? BG_HOVER : BG_R2)));
                    ctx.fill();
                    ctx.lineWidth = isExpanded || isOn ? 3.5 : 2.2;
                    ctx.strokeStyle = isExpanded ? '#ffffff' : (isOn || hover ? 'rgba(255,255,255,0.55)' : PETAL_BORDER);
                    ctx.stroke();

                    if (p2 > 0.45) {
                        const mr = (aR2In + aR2Out) * 0.5;
                        const tx = cx + Math.cos(mid) * mr;
                        const ty = cy + Math.sin(mid) * mr;

                        ctx.font = `700 23px ${fontBase}`;
                        ctx.fillStyle = '#ffffff';
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'middle';
                        ctx.fillText(truncateText(ctx, n2.label, 148), tx, n2.sub ? ty - 14 : ty);

                        if (n2.sub) {
                            ctx.font = `500 19px ${fontBase}`;
                            ctx.fillStyle = isExpanded || isOn || n2.danger ? 'rgba(255,255,255,0.92)' : TEXT_SECONDARY;
                            ctx.fillText(truncateText(ctx, n2.sub, 140), tx, ty + 18);
                        }

                        if (n2.children) {
                            const dotX = cx + Math.cos(mid) * (aR2Out - 10);
                            const dotY = cy + Math.sin(mid) * (aR2Out - 10);
                            ctx.beginPath();
                            ctx.arc(dotX, dotY, 6, 0, Math.PI * 2);
                            ctx.fillStyle = isExpanded ? '#ffffff' : s.accent;
                            ctx.fill();
                        }
                    }

                    if (p2 > 0.78) {
                        this.hitboxes.push({
                            id: `r2-${n2.id}`,
                            kind: 'sector',
                            cx,
                            cy,
                            rIn: aR2In - 10,
                            rOut: aR2Out + 10,
                            a0,
                            a1,
                            onClick: () => {
                                if (n2.children) this.selectR2(n2.id);
                                else if (n2.onClick) n2.onClick();
                            }
                        });
                    }
                });

                // RING 3 (blooms smoothly outward & fans open from active Ring-2 petal, e.g. Markup tools).
                if (shownR2Node && shownR2Node.kind !== 'stepper' && shownR2Node.children && this.r3Anim > 0.02) {
                    const p3 = this.r3Anim;
                    const aR3In = r2Out + (r3In - r2Out) * p3;
                    const aR3Out = r2Out + (r3Out - r2Out) * p3;
                    const idx2 = list2.indexOf(shownR2Node);
                    const mid2 = start2 + idx2 * step2 + step2 * 0.5;
                    const list3 = shownR2Node.children;
                    const fullStep3 = Math.min(0.42, (Math.PI * 0.98) / list3.length);
                    const step3 = fullStep3 * (0.55 + 0.45 * p3);
                    const start3 = mid2 - (step3 * list3.length) * 0.5;

                    ctx.save();
                    ctx.globalAlpha = Math.min(1, p3 * 1.25) * Math.min(1, p2 * 1.25);

                    list3.forEach((n3, idx3) => {
                        const a0 = start3 + idx3 * step3;
                        const a1 = a0 + step3;
                        const mid = (a0 + a1) * 0.5;
                        const isOn = !!n3.active;
                        const hover = this.hoveredId === `r3-${n3.id}`;

                        tracePetal(ctx, cx, cy, aR3In, aR3Out + (hover ? 8 : 0), a0, a1, 0.016, 12 * p3);
                        ctx.fillStyle = n3.danger ?
                            (hover ? '#dc2626' : 'rgba(185, 28, 28, 0.92)') :
                            (isOn ? s.accent : (hover ? BG_HOVER : BG_R3));
                        ctx.fill();
                        ctx.lineWidth = isOn ? 3.5 : 2.2;
                        ctx.strokeStyle = isOn ? '#ffffff' : (hover ? s.accent : 'rgba(255,255,255,0.2)');
                        ctx.stroke();

                        if (p3 > 0.45) {
                            const mr = (aR3In + aR3Out) * 0.5;
                            const tx = cx + Math.cos(mid) * mr;
                            const ty = cy + Math.sin(mid) * mr;

                            ctx.font = `700 21px ${fontBase}`;
                            ctx.fillStyle = '#ffffff';
                            ctx.textAlign = 'center';
                            ctx.textBaseline = 'middle';
                            ctx.fillText(truncateText(ctx, n3.label, 126), tx, n3.sub ? ty - 11 : ty);

                            if (n3.sub) {
                                ctx.font = `500 18px ${fontBase}`;
                                ctx.fillStyle = isOn || n3.danger ? 'rgba(255,255,255,0.92)' : TEXT_SECONDARY;
                                ctx.fillText(truncateText(ctx, n3.sub, 118), tx, ty + 16);
                            }
                        }

                        if (p3 > 0.78) {
                            this.hitboxes.push({
                                id: `r3-${n3.id}`,
                                kind: 'sector',
                                cx,
                                cy,
                                rIn: aR3In - 10,
                                rOut: aR3Out + 10,
                                a0,
                                a1,
                                onClick: () => n3.onClick()
                            });
                        }
                    });

                    ctx.restore();
                }

                ctx.restore();
            }

            ctx.restore();
        }

        // CENTER WATCH HUB (toggles collapsed wristwatch <-> bloomed petal flower).
        const hubHover = this.hoveredId === 'hub';
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
        ctx.fillStyle = hubHover ? '#2b2d34' : '#18191d';
        ctx.fill();
        ctx.lineWidth = 4.5;
        ctx.strokeStyle = this.bloomed ? s.accent : 'rgba(255,255,255,0.52)';
        ctx.stroke();

        // 12 minimalist watch dial ticks around perimeter.
        for (let i = 0; i < 12; i++) {
            const ang = (i / 12) * Math.PI * 2;
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(ang) * (hubR - 13), cy + Math.sin(ang) * (hubR - 13));
            ctx.lineTo(cx + Math.cos(ang) * (hubR - 6), cy + Math.sin(ang) * (hubR - 6));
            ctx.strokeStyle = i % 3 === 0 ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.18)';
            ctx.lineWidth = i % 3 === 0 ? 2.6 : 1.8;
            ctx.stroke();
        }

        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        ctx.font = `700 32px ${fontBase}`;
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${hh}:${mm}`, cx, cy - 12);

        ctx.font = `600 17px ${fontBase}`;
        ctx.fillStyle = this.bloomed ? s.accent : TEXT_SECONDARY;
        const hubSub = this.bloomed ?
            tr('ЧАСЫ', 'WATCH', '手表') :
            tr('МЕНЮ VR', 'VR MENU', 'VR 菜单');
        ctx.fillText(hubSub, cx, cy + 22);
        ctx.restore();

        this.hitboxes.push({
            id: 'hub',
            kind: 'circle',
            cx,
            cy,
            r: hubR + 6,
            onClick: () => {
                this.bloomed = !this.bloomed;
                if (!this.bloomed) {
                    this.activeR1 = null;
                    this.activeR2 = null;
                }
            }
        });

        // Laser / fingertip hover dot.
        if (this.cursorX >= 0 && this.cursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.cursorX, this.cursorY, 10, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = s.accent;
            ctx.stroke();
        }
    }

    private renderLodDock(s: MenuStateSnapshot) {
        const ctx = this.lodCtx;
        const obs = this.opts.observer;
        const tr = (ru: string, en: string, zh: string) => xrText(s.lang, ru, en, zh);
        this.lodHitboxes = [];

        ctx.clearRect(0, 0, LOD_DOCK_W, LOD_DOCK_H);

        drawRoundedRect(ctx, 4, 4, LOD_DOCK_W - 8, LOD_DOCK_H - 8, 20);
        ctx.fillStyle = BG_SHELL;
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = BORDER;
        ctx.stroke();

        const padX = 20;
        const rowW = LOD_DOCK_W - padX * 2;
        const gap = 8;

        // Row 1: Tile LOD loading status strip (colored to match active debug scheme).
        this.drawTileLodStrip(
            ctx,
            padX,
            16,
            rowW,
            40,
            s.tileStats,
            s.tileDebugMode,
            s.tilesetMaxDepth,
            s.lang,
            s.accent
        );

        // Row 2: VR Tile streaming modes — Coarsest | Foveated (Gaze) | Interior (360°).
        const yPrio = 66;
        const btnH = 48;
        const thirdW = (rowW - gap * 2) / 3;
        this.drawDockButton(ctx, 'dock-prio-default', padX, yPrio, thirdW, btnH, tr('Грубые', 'Coarsest', '粗模优先'), s.tilePriority === 'default', s.accent, null, () => {
            obs.set('camera.tilePriority', 'default');
        });
        this.drawDockButton(ctx, 'dock-prio-foveated', padX + thirdW + gap, yPrio, thirdW, btnH, tr('Взгляд', 'Foveated', '注视优先'), s.tilePriority === 'foveated', s.accent, null, () => {
            obs.set('camera.tilePriority', 'foveated');
        });
        this.drawDockButton(ctx, 'dock-prio-walk', padX + (thirdW + gap) * 2, yPrio, thirdW, btnH, tr('Интерьер', 'Interior', '室内360°'), s.tilePriority === 'walk', s.accent, null, () => {
            obs.set('camera.tilePriority', 'walk');
        });

        // Row 3: Main debug toggles — Color Model | Tile Bounds (OBB) | Smooth LOD Fade.
        const y2 = yPrio + btnH + gap;
        this.drawDockButton(ctx, 'dock-lod-color', padX, y2, thirdW, btnH, tr('Цвет блоков', 'Color Model', '瓦片着色'), s.tileLodColor, s.accent, 'palette', () => {
            obs.set('debug.tileLodColor', !s.tileLodColor);
        });
        this.drawDockButton(ctx, 'dock-tile-bounds', padX + thirdW + gap, y2, thirdW, btnH, tr('Границы', 'Bounds', '包围盒'), s.tileDebug, s.accent, 'cube', () => {
            obs.set('debug.tileDebug', !s.tileDebug);
        });
        this.drawDockButton(ctx, 'dock-lod-fade', padX + (thirdW + gap) * 2, y2, thirdW, btnH, tr('Плавный LOD', 'LOD Fade', '平滑过渡'), s.tileLodFade, s.accent, 'blur', () => {
            obs.set('xr.lodFade', !s.tileLodFade);
        });

        // Row 4: Color scheme — By LOD | By Resolution | Tile Quality.
        const y3 = y2 + btnH + gap;
        this.drawDockButton(ctx, 'dock-mode-lod', padX, y3, thirdW, btnH, tr('По LOD', 'By LOD', '按 LOD'), s.tileDebugMode === 'lod', s.accent, null, () => {
            obs.set('debug.tileDebugMode', 'lod');
        });
        this.drawDockButton(ctx, 'dock-mode-res', padX + thirdW + gap, y3, thirdW, btnH, tr('Разрешение', 'Resolution', '分辨率'), s.tileDebugMode === 'resolution', s.accent, null, () => {
            obs.set('debug.tileDebugMode', 'resolution');
        });
        this.drawDockButton(ctx, 'dock-mode-qual', padX + (thirdW + gap) * 2, y3, thirdW, btnH, tr('Качество', 'Quality', '质量'), s.tileDebugMode === 'quality', s.accent, null, () => {
            obs.set('debug.tileDebugMode', 'quality');
        });

        // Row 5: Freeze | Pause | Isolate LOD (- / value / +).
        const y4 = y3 + btnH + gap;
        const actionW = 166;
        this.drawDockButton(ctx, 'dock-freeze', padX, y4, actionW, btnH, tr('Заморозка', 'Freeze', '冻结'), s.tileFreeze, s.accent, 'freeze', () => {
            obs.set('debug.tileFreeze', !s.tileFreeze);
        });
        this.drawDockButton(ctx, 'dock-pause', padX + actionW + gap, y4, actionW, btnH, tr('Пауза', 'Pause', '暂停'), s.tilePaused, s.accent, 'pause', () => {
            obs.set('debug.tilePaused', !s.tilePaused);
        });

        const isoX = padX + (actionW + gap) * 2;
        const isoW = rowW - (actionW + gap) * 2;
        const stepBtnW = 50;
        const currentIso = s.tileLodLock ? Math.min(s.tileLodLevel, s.tilesetMaxDepth) : -1;
        const setIso = (nextVal: number) => {
            const clamped = clamp(nextVal, -1, s.tilesetMaxDepth);
            if (clamped >= 0) obs.set('debug.tileLodLevel', clamped);
            obs.set('debug.tileLodLock', clamped >= 0);
        };

        drawRoundedRect(ctx, isoX, y4, isoW, btnH, 10);
        ctx.fillStyle = BG_CARD;
        ctx.fill();

        this.drawDockButton(ctx, 'dock-iso-dec', isoX + 6, y4 + 6, stepBtnW, btnH - 12, '−', false, s.accent, null, () => setIso(currentIso - 1));
        this.drawDockButton(ctx, 'dock-iso-inc', isoX + isoW - stepBtnW - 6, y4 + 6, stepBtnW, btnH - 12, '+', false, s.accent, null, () => setIso(currentIso + 1));

        ctx.font = '600 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = s.tileLodLock ? s.accent : TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const isoText = s.tileLodLock ? `LOD ${currentIso}` : tr('LOD: Все', 'LOD: All', 'LOD: 全部');
        ctx.fillText(isoText, isoX + isoW * 0.5, y4 + btnH * 0.5 + 1);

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
        icon: IconName | null,
        onClick: () => void
    ) {
        const hovered = this.lodHoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 10);
        ctx.fillStyle = active ? accent : (hovered ? BG_HOVER : BG_BTN);
        ctx.fill();

        if (hovered) {
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = active ? '#ffffff' : accent;
            ctx.stroke();
        }

        ctx.font = '600 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textBaseline = 'middle';
        if (icon) {
            const text = truncateText(ctx, label, w - 38);
            const totalW = ctx.measureText(text).width + 26;
            const startX = x + (w - totalW) * 0.5;
            drawIcon(ctx, icon, startX + 10, y + h * 0.5, 20, '#ffffff');
            ctx.textAlign = 'left';
            ctx.fillText(text, startX + 26, y + h * 0.5 + 1);
        } else {
            ctx.textAlign = 'center';
            ctx.fillText(truncateText(ctx, label, w - 12), x + w * 0.5, y + h * 0.5 + 1);
        }

        this.lodHitboxes.push({ id, x, y, w, h, onClick });
    }

    private drawTileLodStrip(
        ctx: CanvasRenderingContext2D,
        x: number,
        y: number,
        w: number,
        h: number,
        stats: { loading: number; queued: number; failed: number; depthCounts: number[] },
        debugMode: 'lod' | 'resolution' | 'quality',
        maxDepth: number,
        lang: XrLang,
        accent: string
    ) {
        const streaming = stats.loading > 0 || stats.queued > 0;
        const levels = stats.depthCounts
        .map((count, lod) => ({ lod, count }))
        .filter(item => item.count > 0);
        const total = levels.reduce((sum, item) => sum + item.count, 0);
        const effectiveMax = Math.max(maxDepth, levels.length > 0 ? levels[levels.length - 1].lod : 0);

        const colorForLod = (lod: number): { bg: string; fg: string } => {
            if (debugMode === 'quality') {
                return {
                    bg: lodColorCss(lod, effectiveMax),
                    fg: lodContrastTextColor(lod, effectiveMax)
                };
            }
            if (debugMode === 'resolution') {
                // Red (coarser) -> White (on target) -> Blue (finer), matching viewer's resolution ramp.
                const t = effectiveMax > 0 ? Math.max(0, Math.min(1, lod / effectiveMax)) : 0.5;
                let r: number;
                let g: number;
                let b: number;
                if (t < 0.5) {
                    const k = t * 2;
                    r = 0.94 + 0.06 * k;
                    g = 0.27 + 0.73 * k;
                    b = 0.27 + 0.73 * k;
                } else {
                    const k = (t - 0.5) * 2;
                    r = 1 - 0.77 * k;
                    g = 1 - 0.49 * k;
                    b = 1 - 0.04 * k;
                }
                const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                return {
                    bg: `#${hex(r)}${hex(g)}${hex(b)}`,
                    fg: lum > 0.55 ? '#101010' : '#ffffff'
                };
            }
            return {
                bg: lodColorCss(lod),
                fg: lodContrastTextColor(lod)
            };
        };

        const labelW = 148;
        const barX = x + labelW;
        const barW = w - labelW;

        drawIcon(ctx, 'tiles', x + 14, y + h * 0.5, 20, streaming ? accent : TEXT_SECONDARY);
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = streaming ? accent : TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const statusText = streaming ?
            `${xrText(lang, 'Груз.', 'Load', '加载')} · ${stats.loading + stats.queued}` :
            xrText(lang, 'Готово', 'Ready', '就绪');
        ctx.fillText(statusText, x + 32, y + h * 0.5 + 1);

        ctx.save();
        drawRoundedRect(ctx, barX, y + 4, barW, h - 8, 8);
        ctx.clip();
        ctx.fillStyle = BG_BTN;
        ctx.fillRect(barX, y + 4, barW, h - 8);

        if (total > 0) {
            let curX = barX;
            for (const { lod, count } of levels) {
                const segW = (count / total) * barW;
                const { bg, fg } = colorForLod(lod);
                ctx.fillStyle = bg;
                ctx.fillRect(curX, y + 4, segW + 0.5, h - 8);
                if (segW >= 22) {
                    ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                    ctx.fillStyle = fg;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(String(lod), curX + segW * 0.5, y + h * 0.5 + 1);
                }
                curX += segW;
            }
        }
        ctx.restore();

        drawRoundedRect(ctx, barX, y + 4, barW, h - 8, 8);
        ctx.lineWidth = streaming ? 2 : 1.5;
        ctx.strokeStyle = stats.failed > 0 ? '#ef4444' : (streaming ? accent : BORDER);
        ctx.stroke();
    }


    private renderMarkupDock(s: MenuStateSnapshot) {
        const ctx = this.markupCtx;
        const tr = (ru: string, en: string, zh: string) => xrText(s.lang, ru, en, zh);
        this.markupHitboxes = [];

        ctx.clearRect(0, 0, MARKUP_DOCK_W, MARKUP_DOCK_H);

        // Outer shell matching the main wrist menu style.
        drawRoundedRect(ctx, 4, 4, MARKUP_DOCK_W - 8, MARKUP_DOCK_H - 8, 26);
        ctx.fillStyle = BG_SHELL;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = BORDER;
        ctx.stroke();

        // Header bar.
        ctx.save();
        drawRoundedRect(ctx, 6, 6, MARKUP_DOCK_W - 12, 68, 22);
        ctx.fillStyle = BG_HEADER;
        ctx.fill();
        ctx.restore();

        // Active color dot + title.
        ctx.beginPath();
        ctx.arc(32, 40, 9, 0, Math.PI * 2);
        ctx.fillStyle = s.markupColor;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tr('РАЗМЕТКА', 'MARKUP', '表面标注'), 52, 40);

        // Close palette button (turns markup OFF).
        const closeX = MARKUP_DOCK_W - 58;
        const closeY = 18;
        const closeHovered = this.markupHoveredId === 'md-close';
        drawRoundedRect(ctx, closeX, closeY, 40, 40, 10);
        ctx.fillStyle = closeHovered ? BG_HOVER : BG_BTN;
        ctx.fill();
        ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('✕', closeX + 20, closeY + 21);
        this.markupHitboxes.push({
            id: 'md-close',
            x: closeX,
            y: closeY,
            w: 40,
            h: 40,
            onClick: () => this.opts.onToggleMarkup()
        });

        const padX = 20;
        const innerW = MARKUP_DOCK_W - padX * 2;
        let y = 88;

        // Section 1: Tool selector (Point / Polyline / Polygon).
        ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(tr('ИНСТРУМЕНТ', 'TOOL', '工具'), padX, y);
        y += 22;

        const tools: Array<{ id: PoiDrawTool; title: string; subtitle: string }> = [
            {
                id: 'pin',
                title: tr('Точка POI (Тур)', 'Tour POI', '导览点 (POI)'),
                subtitle: tr('С камерой', 'With view', '含视角')
            },
            {
                id: 'point',
                title: tr('Точка (Слой)', 'Layer Point', '图层点'),
                subtitle: tr('Метка', 'Simple dot', '标记点')
            },
            {
                id: 'stroke',
                title: tr('Ломаная', 'Polyline', '折线'),
                subtitle: tr('Длина (м)', 'Length (m)', '长度 (m)')
            },
            {
                id: 'polygon',
                title: tr('Полигон', 'Polygon', '多边形'),
                subtitle: tr('Площадь (м²)', 'Area (m²)', '面积 (m²)')
            }
        ];

        const toolRowH = 42;
        const toolGap = 7;
        tools.forEach((t) => {
            const boxId = `md-tool-${t.id}`;
            const active = s.markupTool === t.id;
            const hovered = this.markupHoveredId === boxId;
            drawRoundedRect(ctx, padX, y, innerW, toolRowH, 12);
            ctx.fillStyle = active ? s.accent : (hovered ? BG_HOVER : BG_CARD);
            ctx.fill();
            if (!active && hovered) {
                ctx.lineWidth = 1.5;
                ctx.strokeStyle = s.accent;
                ctx.stroke();
            }

            // Clean vector mini-glyph for each geometry type.
            const gx = padX + 24;
            const gy = y + toolRowH * 0.5;
            ctx.save();
            ctx.strokeStyle = active ? '#ffffff' : s.markupColor;
            ctx.fillStyle = active ? '#ffffff' : s.markupColor;
            ctx.lineWidth = 2.4;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            if (t.id === 'pin') {
                ctx.beginPath();
                ctx.arc(gx, gy - 2, 7.5, 0, Math.PI * 2);
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(gx, gy - 2, 3, 0, Math.PI * 2);
                ctx.fill();
                ctx.beginPath();
                ctx.moveTo(gx, gy + 5.5);
                ctx.lineTo(gx, gy + 10);
                ctx.stroke();
            } else if (t.id === 'point') {
                ctx.beginPath();
                ctx.arc(gx, gy, 5.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.beginPath();
                ctx.arc(gx, gy, 9.5, 0, Math.PI * 2);
                ctx.lineWidth = 1.6;
                ctx.stroke();
            } else if (t.id === 'stroke') {
                ctx.beginPath();
                ctx.moveTo(gx - 10, gy + 6);
                ctx.lineTo(gx - 2, gy - 5);
                ctx.lineTo(gx + 4, gy + 3);
                ctx.lineTo(gx + 10, gy - 6);
                ctx.stroke();
                for (const [px, py] of [[gx - 10, gy + 6], [gx - 2, gy - 5], [gx + 10, gy - 6]]) {
                    ctx.beginPath();
                    ctx.arc(px, py, 2.6, 0, Math.PI * 2);
                    ctx.fill();
                }
            } else {
                ctx.beginPath();
                ctx.moveTo(gx - 9, gy + 6);
                ctx.lineTo(gx - 5, gy - 7);
                ctx.lineTo(gx + 8, gy - 5);
                ctx.lineTo(gx + 9, gy + 7);
                ctx.closePath();
                ctx.globalAlpha = 0.28;
                ctx.fill();
                ctx.globalAlpha = 1;
                ctx.stroke();
            }
            ctx.restore();

            ctx.font = '600 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = active ? '#ffffff' : TEXT_PRIMARY;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(t.title, padX + 48, gy);

            ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = active ? 'rgba(255,255,255,0.88)' : TEXT_SECONDARY;
            ctx.textAlign = 'right';
            ctx.fillText(t.subtitle, padX + innerW - 14, gy);

            this.markupHitboxes.push({
                id: boxId,
                x: padX,
                y,
                w: innerW,
                h: toolRowH,
                onClick: () => this.opts.onSetMarkupTool(t.id)
            });
            y += toolRowH + toolGap;
        });

        y += 8;

        // Section 2: Colors & semantic category label.
        ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_SECONDARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(tr('ЦВЕТ И КАТЕГОРИЯ', 'COLOR & CATEGORY', '颜色与类别'), padX, y);
        y += 22;

        const swatchSize = 48;
        const swatchGap = (innerW - swatchSize * POI_MARKUP_COLORS.length) / Math.max(1, POI_MARKUP_COLORS.length - 1);
        let activeCatLabel = '';
        POI_MARKUP_COLORS.forEach((preset, i) => {
            const sx = padX + i * (swatchSize + swatchGap);
            const active = s.markupColor.toLowerCase() === preset.hex;
            if (active) {
                activeCatLabel = s.lang === 'ru' ? preset.ru : (s.lang === 'zh' ? preset.zh : preset.en);
            }
            const id = `md-col-${i}`;
            const hovered = this.markupHoveredId === id;
            ctx.save();
            ctx.beginPath();
            ctx.arc(sx + swatchSize * 0.5, y + swatchSize * 0.5, swatchSize * 0.46, 0, Math.PI * 2);
            ctx.fillStyle = preset.hex;
            ctx.fill();
            if (active || hovered) {
                ctx.lineWidth = active ? 4 : 2;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();
            }
            ctx.restore();
            this.markupHitboxes.push({
                id,
                x: sx,
                y,
                w: swatchSize,
                h: swatchSize,
                onClick: () => this.opts.onSetMarkupColor(preset.hex)
            });
        });
        y += swatchSize + 8;

        if (activeCatLabel) {
            ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = TEXT_PRIMARY;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillText(activeCatLabel, MARKUP_DOCK_W * 0.5, y);
        }
        y += 26;

        // Section 3: Conditional Polygon finish bar + Undo + Counter.
        if (s.markupTool === 'polygon' && s.markupDraftCount >= 3) {
            const finishId = 'md-finish';
            const finishHovered = this.markupHoveredId === finishId;
            drawRoundedRect(ctx, padX, y, innerW, 44, 12);
            ctx.fillStyle = finishHovered ? '#22c55e' : '#16a34a';
            ctx.fill();
            ctx.font = '700 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                `${tr('Замкнуть полигон', 'Close Polygon', '闭合多边形')} (${s.markupDraftCount})`,
                padX + innerW * 0.5,
                y + 22
            );
            this.markupHitboxes.push({
                id: finishId,
                x: padX,
                y,
                w: innerW,
                h: 44,
                onClick: () => this.opts.onFinishMarkup()
            });
            y += 52;
        } else if (s.markupTool === 'polygon' && s.markupDraftCount > 0) {
            drawRoundedRect(ctx, padX, y, innerW, 40, 12);
            ctx.fillStyle = BG_CARD;
            ctx.fill();
            ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = TEXT_SECONDARY;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                `${tr('Вершин', 'Vertices', '顶点数')}: ${s.markupDraftCount} · ${tr('нужно от 3', 'need 3+', '至少需要 3 点')}`,
                padX + innerW * 0.5,
                y + 20
            );
            y += 48;
        } else {
            y += 6;
        }

        const undoId = 'md-undo';
        const undoHovered = this.markupHoveredId === undoId;
        const countW = 148;
        const undoW = innerW - countW - 10;
        drawRoundedRect(ctx, padX, y, undoW, 44, 12);
        ctx.fillStyle = undoHovered ? BG_HOVER : BG_BTN;
        ctx.fill();
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const undoLabel = s.markupTool === 'polygon' && s.markupDraftCount > 0 ?
            tr('Убрать вершину', 'Undo Vertex', '撤销顶点') :
            tr('Отменить последн.', 'Undo Last', '撤销上一步');
        ctx.fillText(undoLabel, padX + undoW * 0.5, y + 22);
        this.markupHitboxes.push({
            id: undoId,
            x: padX,
            y,
            w: undoW,
            h: 44,
            onClick: () => this.opts.onUndoMarkup()
        });

        drawRoundedRect(ctx, padX + undoW + 10, y, countW, 44, 12);
        ctx.fillStyle = BG_CARD;
        ctx.fill();
        ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_SECONDARY;
        ctx.fillText(`${tr('Объектов', 'Items', '对象')}: ${s.pois.length}`, padX + undoW + 10 + countW * 0.5, y + 22);

        // Context-sensitive footer hints.
        let primaryHint: string;
        if (s.markupTool === 'stroke') {
            primaryHint = tr(
                'Зажмите курок / щипок и ведите по модели',
                'Hold trigger / pinch and drag along surface',
                '按住扳机或捏合并沿表面拖动绘制'
            );
        } else if (s.markupTool === 'polygon') {
            primaryHint = tr(
                'Кликайте вершины · Двойной клик / щипок — замкнуть',
                'Click vertices · Double-click / pinch to close',
                '依次点击顶点 · 双击或双捏合自动闭合'
            );
        } else if (s.markupTool === 'point') {
            primaryHint = tr(
                'Наведите на модель · Курок / щипок — точка в слой',
                'Aim at surface · Trigger / pinch to place layer dot',
                '瞄准表面 · 扳机或捏合放置图层点'
            );
        } else {
            primaryHint = tr(
                'Наведите на модель · Курок / щипок — точка тура POI',
                'Aim at surface · Trigger / pinch to place Tour POI',
                '瞄准表面 · 扳机或捏合放置导览点'
            );
        }

        ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(truncateText(ctx, primaryHint, innerW), MARKUP_DOCK_W * 0.5, MARKUP_DOCK_H - 34);
        ctx.font = '400 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_SECONDARY;
        ctx.fillText(
            tr('Сохраняется в Слои (POI) и экспорт GeoJSON', 'Saved to Layers (POI) & GeoJSON export', '自动同步至图层 (POI) 与 GeoJSON 导出'),
            MARKUP_DOCK_W * 0.5,
            MARKUP_DOCK_H - 14
        );

        // Hover cursor dot on the markup palette.
        if (this.markupCursorX >= 0 && this.markupCursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.markupCursorX, this.markupCursorY, 7, 0, Math.PI * 2);
            ctx.fillStyle = s.accent;
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
        }
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.rootEntity.destroy();
        this.material.destroy();
        this.texture.destroy();
        this.lodMaterial.destroy();
        this.lodTexture.destroy();
        this.markupMaterial.destroy();
        this.markupTexture.destroy();
        const cam = this.opts.camera.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.opts.app.scene.layers.remove(this.layer);
    }
}
