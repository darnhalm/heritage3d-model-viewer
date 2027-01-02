import type { Observer } from '@playcanvas/observer';
import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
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

import { formatShapeSummary, parsePoiShape, type PoiShape } from '../poi-shape';
import { normalizeXrLang, xrText, type XrLang } from './xr-prefs-cookie';
import { getHandPalmDotUp, getRigUp, getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { XrPoiTarget } from './xr-wrist-menu';

export type XrRichPoi = XrPoiTarget & {
    number: number;
    title: string;
    description: string;
    color: string;
    isTeleport: boolean;
    isVectorPoint?: boolean;
    normal?: Vec3 | null;
    shape?: PoiShape;
};

const PIN_CANVAS_SIZE = 160;
const TOOLTIP_W = 512;
const TOOLTIP_H = 88;
const CARD_W = 1024;
const CARD_H = 768;
const CARD_WORLD_W = 1.08;
const CARD_WORLD_H = CARD_WORLD_W * (CARD_H / CARD_W);

const BG_SHELL = '#1b1c1f';
const BG_HEADER = '#232428';
const BG_CARD = '#26272b';
const BG_BTN = '#32343a';
const BG_HOVER = '#41444c';
const BORDER = '#383a42';
const TEXT_PRIMARY = '#f5f6f8';
const TEXT_SECONDARY = '#9ca0ab';
const DEFAULT_ACCENT = '#ff3300';

const tmpOrigin = new Vec3();
const tmpDir = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpRigUp = new Vec3();
const tmpToCam = new Vec3();
const tmpVec = new Vec3();
const tmpHit = new Vec3();
const tmpMat = new Mat4();
const tmpInvMat = new Mat4();
const tmpRot = new Quat();
const tmpLaserColor = new Color(1, 0.2, 0);

type CardHitbox = {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    onClick: () => void;
};

type PinVisual = {
    poi: XrRichPoi;
    root: Entity;
    quad: Entity;
    texture: Texture;
    material: StandardMaterial;
    canvas: HTMLCanvasElement;
    lastKey: string;
    lastOpacity: number;
    lastBrightness: number;
};

type MdBlock =
    | { kind: 'h1' | 'h2' | 'h3'; text: string }
    | { kind: 'p'; text: string }
    | { kind: 'li'; bullet: string; text: string }
    | { kind: 'quote'; text: string }
    | { kind: 'hr' }
    | { kind: 'image'; alt: string; url: string };

type InlineRun = {
    text: string;
    bold: boolean;
    italic: boolean;
    code: boolean;
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DIM = 1024;
const MAX_CACHED_IMAGES = 14;
const IMAGE_FETCH_TIMEOUT_MS = 10000;
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

type ImageErrorReason = 'invalid-url' | 'unsupported-format' | 'too-large' | 'load-failed';

type CachedImage = {
    status: 'loading' | 'ready' | 'error';
    reason?: ImageErrorReason;
    source?: ImageBitmap | HTMLImageElement;
    width?: number;
    height?: number;
    controller?: AbortController;
};

const isSafeImageUrl = (rawUrl: string): boolean => {
    try {
        const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.href : undefined);
        if (parsed.protocol === 'https:') return true;
        if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
            return true;
        }
        return false;
    } catch {
        return false;
    }
};

const normalizeMime = (raw: string | null | undefined): string => {
    if (!raw) return '';
    return raw.split(';')[0].trim().toLowerCase();
};

const parseRgb = (css: string): [number, number, number] | null => {
    const rgbMatch = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
    }
    const hex = css.trim().replace(/^#/, '');
    if (hex.length === 3) {
        const r = parseInt(hex[0] + hex[0], 16);
        const g = parseInt(hex[1] + hex[1], 16);
        const b = parseInt(hex[2] + hex[2], 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return [r / 255, g / 255, b / 255];
        }
    }
    if (hex.length === 6) {
        const n = parseInt(hex, 16);
        if (Number.isFinite(n)) {
            return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
        }
    }
    return null;
};

/**
 * Determine whether a POI color falls in the reserved purple/violet range for teleport points
 * (e.g. `#7C3AED`, `#8B5CF6`, `#9333EA`, `#A855F7`, `#9B59B6`, `#800080`).
 *
 * @param color - CSS hex or rgb color string.
 * @param description - Optional description checked for an explicit `[teleport]` tag.
 * @returns `true` if the POI should act as a teleport point rather than an info card marker.
 */
export const isTeleportPoi = (color?: string, description?: string): boolean => {
    if (description && /\[teleport\]/i.test(description)) return true;
    if (!color) return false;
    const rgb = parseRgb(color);
    if (!rgb) return false;
    const [r, g, b] = rgb;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    if (max < 0.2 || d < 1e-4) return false;
    const s = d / max;
    if (s < 0.25) return false;
    let h = 0;
    if (max === r) {
        h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    } else if (max === g) {
        h = ((b - r) / d + 2) * 60;
    } else {
        h = ((r - g) / d + 4) * 60;
    }
    return h >= 255 && h <= 305;
};

const parseAccent = (raw: unknown): string => {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && raw.length >= 3) {
        const to255 = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)));
        return `rgb(${to255(Number(raw[0]))}, ${to255(Number(raw[1]))}, ${to255(Number(raw[2]))})`;
    }
    return DEFAULT_ACCENT;
};

const parseVec3Like = (raw: unknown): Vec3 | null => {
    if (!raw || typeof raw !== 'object') return null;
    if (Array.isArray(raw) && raw.length >= 3) {
        const x = Number(raw[0]);
        const y = Number(raw[1]);
        const z = Number(raw[2]);
        return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? new Vec3(x, y, z) : null;
    }
    const obj = raw as Record<string, unknown>;
    const x = Number(obj.x);
    const y = Number(obj.y);
    const z = Number(obj.z);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? new Vec3(x, y, z) : null;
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
        if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid;
        else hi = mid - 1;
    }
    return `${text.slice(0, Math.max(0, lo))}…`;
};

const parseMarkdown = (source: string): MdBlock[] => {
    const cleaned = source.replace(/\[teleport\]/gi, '').trim();
    if (!cleaned) return [];
    const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
    const blocks: MdBlock[] = [];
    let paragraph: string[] = [];

    const flushParagraph = () => {
        if (paragraph.length > 0) {
            blocks.push({ kind: 'p', text: paragraph.join(' ').trim() });
            paragraph = [];
        }
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            continue;
        }

        const imgMatch = line.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
        if (imgMatch) {
            flushParagraph();
            blocks.push({ kind: 'image', alt: imgMatch[1].trim(), url: imgMatch[2].trim() });
            continue;
        }

        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
            flushParagraph();
            blocks.push({ kind: 'hr' });
            continue;
        }

        const headingMatch = line.match(/^(#{1,3})\s+(\S.*)$/);
        if (headingMatch) {
            flushParagraph();
            const level = headingMatch[1].length;
            blocks.push({
                kind: level === 1 ? 'h1' : (level === 2 ? 'h2' : 'h3'),
                text: headingMatch[2].trim()
            });
            continue;
        }

        const quoteMatch = line.match(/^>\s?(.*)$/);
        if (quoteMatch) {
            flushParagraph();
            blocks.push({ kind: 'quote', text: quoteMatch[1].trim() });
            continue;
        }

        const ulMatch = line.match(/^[-*+]\s+(\S.*)$/);
        if (ulMatch) {
            flushParagraph();
            blocks.push({ kind: 'li', bullet: '•', text: ulMatch[1].trim() });
            continue;
        }

        const olMatch = line.match(/^(\d+\.)\s+(\S.*)$/);
        if (olMatch) {
            flushParagraph();
            blocks.push({ kind: 'li', bullet: olMatch[1], text: olMatch[2].trim() });
            continue;
        }

        // Inline image inside a line — split out cleanly.
        const inlineImg = line.match(/!\[([^\]]*)\]\(([^)\s]+)\)/);
        if (inlineImg) {
            const before = line.slice(0, inlineImg.index).trim();
            const after = line.slice((inlineImg.index ?? 0) + inlineImg[0].length).trim();
            if (before) paragraph.push(before);
            flushParagraph();
            blocks.push({ kind: 'image', alt: inlineImg[1].trim(), url: inlineImg[2].trim() });
            if (after) paragraph.push(after);
            continue;
        }

        paragraph.push(line);
    }

    flushParagraph();
    return blocks;
};

const parseInlineRuns = (text: string): InlineRun[] => {
    // Strip markdown links [label](url) -> label for readable VR card prose.
    const clean = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const runs: InlineRun[] = [];
    const regex = /\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*]+\*|_[^_]+_/g;
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(clean)) !== null) {
        if (match.index > lastIdx) {
            runs.push({ text: clean.slice(lastIdx, match.index), bold: false, italic: false, code: false });
        }
        const token = match[0];
        if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
            runs.push({ text: token.slice(2, -2), bold: true, italic: false, code: false });
        } else if (token.startsWith('`') && token.endsWith('`')) {
            runs.push({ text: token.slice(1, -1), bold: false, italic: false, code: true });
        } else {
            runs.push({ text: token.slice(1, -1), bold: false, italic: true, code: false });
        }
        lastIdx = match.index + token.length;
    }
    if (lastIdx < clean.length) {
        runs.push({ text: clean.slice(lastIdx), bold: false, italic: false, code: false });
    }
    return runs;
};

const setRunFont = (ctx: CanvasRenderingContext2D, run: InlineRun, baseSize: number, forceBold = false) => {
    const weight = (forceBold || run.bold) ? '700' : '400';
    const style = run.italic ? 'italic ' : '';
    const family = run.code ?
        'ui-monospace, SFMono-Regular, Menlo, monospace' :
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.font = `${style}${weight} ${baseSize}px ${family}`;
};

type WrappedLine = { runs: InlineRun[] };

const wrapInlineRuns = (
    ctx: CanvasRenderingContext2D,
    runs: InlineRun[],
    maxWidth: number,
    baseSize: number,
    forceBold = false
): WrappedLine[] => {
    const lines: WrappedLine[] = [];
    let current: InlineRun[] = [];
    let currentW = 0;

    const pushLine = () => {
        if (current.length > 0) {
            lines.push({ runs: current });
            current = [];
            currentW = 0;
        }
    };

    for (const run of runs) {
        setRunFont(ctx, run, baseSize, forceBold);
        // Split on whitespace while keeping spaces; also allow CJK character breaks.
        const tokens = run.text.match(/\s+|[\u3040-\u30ff\u3400-\u9fff]|[^\s\u3040-\u30ff\u3400-\u9fff]+/g) ?? [];
        for (const token of tokens) {
            if (/^\s+$/.test(token) && current.length === 0) continue;
            const tw = ctx.measureText(token).width;
            if (currentW + tw > maxWidth && current.length > 0) {
                pushLine();
                if (/^\s+$/.test(token)) continue;
            }
            const last = current[current.length - 1];
            if (last && last.bold === run.bold && last.italic === run.italic && last.code === run.code) {
                last.text += token;
            } else {
                current.push({ text: token, bold: run.bold, italic: run.italic, code: run.code });
            }
            currentW += tw;
        }
    }
    pushLine();
    return lines;
};

/**
 * 3D VR POI Tour overlay:
 * - Renders clickable billboarded 3D markers in the VR scene (purple = teleport beacon,
 *   all other colors = interactive info markers).
 * - Hovering an info marker shows a compact 1-line title tooltip.
 * - Clicking an info marker opens a large 3D Markdown card with images, scrolling,
 *   tour navigation (prev/next), and a teleport button.
 * - Lazy-allocated: zero GPU memory or CPU overhead on desktop outside VR.
 */
export class XrPoiTour {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly onTeleportToPoi: (poi: XrPoiTarget) => void;

    private initialized = false;

    private layer: Layer | null = null;

    private rootEntity: Entity | null = null;

    private tooltipRoot: Entity | null = null;

    private tooltipQuad: Entity | null = null;

    private tooltipCanvas: HTMLCanvasElement | null = null;

    private tooltipCtx: CanvasRenderingContext2D | null = null;

    private tooltipTexture: Texture | null = null;

    private tooltipMaterial: StandardMaterial | null = null;

    private cardRoot: Entity | null = null;

    private cardQuad: Entity | null = null;

    private cardCanvas: HTMLCanvasElement | null = null;

    private cardCtx: CanvasRenderingContext2D | null = null;

    private cardTexture: Texture | null = null;

    private cardMaterial: StandardMaterial | null = null;

    private pins: PinVisual[] = [];

    private lastPoiListRaw = '';

    private pois: XrRichPoi[] = [];

    private hoveredPinId: string | null = null;

    private openPoiId: string | null = null;

    private cardScrollY = 0;

    private cardMaxScrollY = 0;

    private cardHitboxes: CardHitbox[] = [];

    private cardHoveredId: string | null = null;

    private cardCursorX = -1;

    private cardCursorY = -1;

    private lastTooltipKey = '';

    private lastCardKey = '';

    private wasTriggerHeld = false;

    private externalHoveredPinId: string | null = null;

    private dragPreview: { id: string; position: Vec3; normal: Vec3 } | null = null;

    private readonly imageCache = new Map<string, CachedImage>();

    private imageVersion = 0;

    private disposed = false;

    constructor(
        app: AppBase,
        observer: Observer,
        cameraEntity: Entity,
        onTeleportToPoi: (poi: XrPoiTarget) => void
    ) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        this.onTeleportToPoi = onTeleportToPoi;
    }

    openPoiCard(poiId: string, rigScale: number) {
        const poi = this.pois.find(p => p.id === poiId && !p.isTeleport);
        if (!poi) return;
        this.openPoiId = poi.id;
        this.cardScrollY = 0;
        this.placeCardInFrontOfUser(rigScale);
    }

    closeCard() {
        this.openPoiId = null;
        this.cardScrollY = 0;
        this.cardHoveredId = null;
        this.cardCursorX = -1;
        this.cardCursorY = -1;
        if (this.cardRoot) this.cardRoot.enabled = false;
    }

    hide() {
        this.hoveredPinId = null;
        this.externalHoveredPinId = null;
        this.dragPreview = null;
        this.closeCard();
        if (this.rootEntity) this.rootEntity.enabled = false;
        if (this.tooltipRoot) this.tooltipRoot.enabled = false;
    }

    /**
     * External hover highlight & live drag-preview override used by XrMarkupTool when grabbing
     * and dragging existing Tour POI or Layer Point markers at 90 Hz without rebuilding poi.list.
     *
     * @param hoveredId - Currently hovered or dragged pin id, or null.
     * @param dragPreview - Live dragged world position & normal, or null.
     */
    setExternalPinState(
        hoveredId: string | null,
        dragPreview: { id: string; position: Vec3; normal: Vec3 } | null
    ) {
        this.externalHoveredPinId = hoveredId;
        this.dragPreview = dragPreview;
    }

    /**
     * Raycast against currently visible 3D Tour POI & Layer Point billboards so XrMarkupTool
     * can hover and grab existing points for drag-adjustment instead of spawning duplicates.
     *
     * @param rayOrigin - Ray origin in world space.
     * @param rayDir - Normalized ray direction in world space.
     * @param rigScale - Active XR rig scale.
     * @param probeSurface - Optional surface probe to prevent grabbing pins occluded behind walls.
     * @returns Closest unoccluded pin hit, or null.
     */
    pickPinOnRay(
        rayOrigin: Vec3,
        rayDir: Vec3,
        rigScale: number,
        probeSurface?: WalkSurfaceProbeFn
    ): { id: string; worldPos: Vec3; surfacePos: Vec3; normal: Vec3 | null; isVector: boolean } | null {
        if (this.disposed || !this.initialized || !this.rootEntity?.enabled) return null;
        const camPos = this.cameraEntity.getPosition();
        let bestPin: PinVisual | null = null;
        let bestDist = Infinity;
        let bestPinSize = 0;

        for (const pin of this.pins) {
            if (!pin.root.enabled) continue;
            const pPos = pin.root.getPosition();
            const distToCam = camPos.distance(pin.poi.position);
            const clampedDist = Math.max(0.4 * rigScale, distToCam);
            const isVectorPoint = !!pin.poi.isVectorPoint;
            const basePinSize = isVectorPoint ?
                Math.max(0.06 * rigScale, Math.min(0.75 * rigScale, clampedDist * 0.024)) :
                Math.max(0.12 * rigScale, Math.min(2.0 * rigScale, clampedDist * 0.044));

            tmpVec.set(pPos.x - rayOrigin.x, pPos.y - rayOrigin.y, pPos.z - rayOrigin.z);
            const proj = tmpVec.dot(rayDir);
            if (proj > 0.05 * rigScale && proj < bestDist) {
                const perpSq = tmpVec.lengthSq() - proj * proj;
                const hitRadius = isVectorPoint ?
                    Math.max(basePinSize * 1.25, distToCam * 0.03) :
                    Math.max(basePinSize * 1.2, distToCam * 0.045);
                if (perpSq <= hitRadius * hitRadius) {
                    bestDist = proj;
                    bestPin = pin;
                    bestPinSize = basePinSize;
                }
            }
        }

        if (bestPin && probeSurface) {
            const occludeMargin = Math.max(0.22 * rigScale, bestPinSize * 0.65);
            if (bestDist > occludeMargin) {
                const blocker = probeSurface(rayOrigin, rayDir, bestDist - occludeMargin);
                if (blocker) {
                    bestPin = null;
                }
            }
        }

        if (!bestPin) return null;
        return {
            id: bestPin.poi.id,
            worldPos: bestPin.root.getPosition().clone(),
            surfacePos: bestPin.poi.position.clone(),
            normal: bestPin.poi.normal ? bestPin.poi.normal.clone() : null,
            isVector: !!bestPin.poi.isVectorPoint
        };
    }

    /**
     * Per-frame VR update for 3D POI markers, hover tooltip, and open Markdown card.
     *
     * @param visible - Whether 3D POI markers should be rendered in the scene.
     * @param interactive - Whether the dominant ray can hover/click pins and open cards.
     * @param rightSource - Dominant XR input source (controller or hand ray).
     * @param rigScale - Current XR rig scale.
     * @param probeSurface - Optional scene surface probe to block hovering pins occluded behind walls.
     * @returns `true` if the user is pointing at a POI pin or the open Markdown card.
     */
    update(
        visible: boolean,
        interactive: boolean,
        rightSource: XrInputSource | null,
        rigScale: number,
        probeSurface?: WalkSurfaceProbeFn
    ): boolean {
        if (this.disposed) return false;
        if (!visible) {
            if (this.rootEntity?.enabled) this.hide();
            this.wasTriggerHeld = false;
            return false;
        }

        const rawList = String(this.observer.get('poi.list') ?? '');
        if (!rawList || rawList === '[]') {
            if (this.rootEntity?.enabled) this.hide();
            this.wasTriggerHeld = false;
            return false;
        }

        this.ensureInitialized();
        if (!this.rootEntity || !this.tooltipRoot || !this.cardRoot) return false;

        if (rawList !== this.lastPoiListRaw) {
            this.lastPoiListRaw = rawList;
            this.rebuildPins(rawList);
        }

        if (this.pois.length === 0) {
            this.hide();
            return false;
        }

        this.rootEntity.enabled = true;
        const lang = normalizeXrLang(this.observer.get('ui.language'));
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const camPos = this.cameraEntity.getPosition();
        const rigUp = getRigUp(this.cameraEntity, tmpRigUp);

        const activeSource = interactive ? rightSource : null;
        const palmDotUp = activeSource?.hand ? getHandPalmDotUp(activeSource, this.cameraEntity) : null;
        const handInverted = palmDotUp !== null && palmDotUp > 0.35;
        const triggerBtn = activeSource?.gamepad?.buttons?.[0];
        const triggerHeld = !handInverted && (!!activeSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5)));
        const clickedNow = interactive && triggerHeld && !this.wasTriggerHeld;
        this.wasTriggerHeld = interactive ? triggerHeld : false;

        let pointing = false;

        // 1. If a Markdown card is open, check ray intersection with it first.
        this.cardHoveredId = null;
        this.cardCursorX = -1;
        this.cardCursorY = -1;
        const openPoi = this.openPoiId ? this.pois.find(p => p.id === this.openPoiId) ?? null : null;
        if (openPoi) {
            this.cardRoot.enabled = true;
            const cardW = CARD_WORLD_W * rigScale;
            const cardH = CARD_WORLD_H * rigScale;
            this.cardQuad?.setLocalScale(cardW, 1, cardH);

            if (activeSource) {
                getScaledRayOrigin(activeSource, this.cameraEntity, tmpOrigin);
                tmpDir.copy(activeSource.getDirection()).normalize();
                const hit = this.intersectCardPlane(tmpOrigin, tmpDir, cardW, cardH);
                if (hit) {
                    pointing = true;
                    this.cardCursorX = hit.canvasX;
                    this.cardCursorY = hit.canvasY;
                    this.cardHoveredId = this.findCardHitbox(hit.canvasX, hit.canvasY);
                    const rgb = parseRgb(accent);
                    if (rgb) tmpLaserColor.set(rgb[0], rgb[1], rgb[2]);
                    this.app.drawLine(tmpOrigin, hit.worldPoint, tmpLaserColor, false, this.layer ?? undefined);

                    if (clickedNow && this.cardHoveredId) {
                        const target = this.cardHitboxes.find(b => b.id === this.cardHoveredId);
                        if (target) target.onClick();
                    }
                }
            }

            const refreshedPoi = this.openPoiId ? this.pois.find(p => p.id === this.openPoiId) ?? null : null;
            if (refreshedPoi) {
                const cursorKey = this.cardCursorX >= 0 ?
                    `${Math.round(this.cardCursorX / 3)},${Math.round(this.cardCursorY / 3)}` :
                    '';
                const cardKey = `${refreshedPoi.id}|${lang}|${accent}|${Math.round(this.cardScrollY)}|${this.cardHoveredId ?? ''}|${cursorKey}|${this.imageVersion}`;
                if (cardKey !== this.lastCardKey) {
                    this.lastCardKey = cardKey;
                    this.renderCard(refreshedPoi, lang, accent);
                    this.cardTexture?.upload();
                }
            }
        } else {
            this.cardRoot.enabled = false;
        }

        // 2. Update 3D billboarded POI pins & ray-sphere hover/click test.
        let bestPin: PinVisual | null = null;
        let bestDist = Infinity;
        let bestPinSize = 0;

        if (!pointing && activeSource) {
            getScaledRayOrigin(activeSource, this.cameraEntity, tmpOrigin);
            tmpDir.copy(activeSource.getDirection()).normalize();
        }

        const tourMaxPinDist = 120 * rigScale;
        const vectorMaxPinDist = 60 * rigScale;
        const minPinDist = 0.15 * rigScale;
        for (const pin of this.pins) {
            const isDragged = this.dragPreview?.id === pin.poi.id;
            const worldPos = isDragged ? this.dragPreview!.position : pin.poi.position;
            const distToCam = camPos.distance(worldPos);
            const isOpen = this.openPoiId === pin.poi.id;
            const maxPinDist = pin.poi.isVectorPoint ? vectorMaxPinDist : tourMaxPinDist;
            if (!isOpen && !isDragged && (distToCam > maxPinDist || distToCam < minPinDist)) {
                pin.root.enabled = false;
                continue;
            }

            const normal = isDragged ? this.dragPreview!.normal : pin.poi.normal;
            tmpToCam.sub2(camPos, worldPos);
            const toCamLen = tmpToCam.length();
            if (toCamLen > 1e-4) tmpToCam.mulScalar(1 / toCamLen);
            else tmpToCam.set(0, 0, 1);

            // Hide manually placed surface pins when viewed from the back side of the surface
            // so wall/column/statue markup never bleeds through thin geometry or tile seams.
            if (!isOpen && !isDragged && normal && normal.dot(tmpToCam) < -0.15) {
                pin.root.enabled = false;
                continue;
            }
            pin.root.enabled = true;

            // Keep pin readable while respecting true 3D depth occlusion (never pull toward camera
            // across walls/buildings, and keep manual surface layer dots compact and tight to surface).
            const clampedDist = Math.max(0.4 * rigScale, distToCam);
            const isVectorPoint = !!pin.poi.isVectorPoint;
            const basePinSize = isVectorPoint ?
                Math.max(0.06 * rigScale, Math.min(0.75 * rigScale, clampedDist * 0.024)) :
                Math.max(0.12 * rigScale, Math.min(2.0 * rigScale, clampedDist * 0.044));
            const hoverOffset = (pin.poi.isTeleport ? 0.14 : 0.22) * rigScale;

            let normPush = 0;
            let upLift = 0;
            if (isVectorPoint) {
                normPush = normal ? Math.min(0.14 * rigScale, Math.max(0.015 * rigScale, basePinSize * 0.28)) : 0;
                upLift = normal ? 0 : Math.min(0.18 * rigScale, basePinSize * 0.45);
            } else if (normal) {
                normPush = Math.min(0.20 * rigScale, Math.max(0.025 * rigScale, basePinSize * 0.20));
                upLift = Math.max(0, normal.dot(rigUp)) * Math.min(0.55 * rigScale, Math.max(hoverOffset, basePinSize * 0.42));
            } else {
                upLift = Math.max(hoverOffset, basePinSize * 0.55);
            }

            const px = worldPos.x + (normal ? normal.x * normPush : 0) + rigUp.x * upLift;
            const py = worldPos.y + (normal ? normal.y * normPush : 0) + rigUp.y * upLift;
            const pz = worldPos.z + (normal ? normal.z * normPush : 0) + rigUp.z * upLift;

            pin.root.setPosition(px, py, pz);
            this.orientBillboard(pin.root, camPos);

            if (!pointing && activeSource) {
                // Generous magnetic ray-sphere intersection so aiming at distant pins feels effortless.
                tmpVec.set(px - tmpOrigin.x, py - tmpOrigin.y, pz - tmpOrigin.z);
                const proj = tmpVec.dot(tmpDir);
                if (proj > 0.05 * rigScale && proj < bestDist) {
                    const perpSq = tmpVec.lengthSq() - proj * proj;
                    const hitRadius = isVectorPoint ?
                        Math.max(basePinSize * 1.15, distToCam * 0.028) :
                        Math.max(basePinSize * 1.15, distToCam * 0.045);
                    if (perpSq <= hitRadius * hitRadius) {
                        bestDist = proj;
                        bestPin = pin;
                        bestPinSize = basePinSize;
                    }
                }
            }

            const isHovered = (interactive && this.hoveredPinId === pin.poi.id) ||
                this.externalHoveredPinId === pin.poi.id ||
                isDragged;
            const finalSize = basePinSize * (isHovered || isOpen ? 1.24 : 1.0);
            pin.quad.setLocalScale(finalSize, 1, finalSize);

            // Smooth distance-based opacity & brightness falloff so distant POIs and layer points
            // gently recede instead of glaring from every direction; hovered/open pins stay 100% crisp.
            let targetOpacity = 0.98;
            let targetBrightness = 1.0;
            if (!isHovered && !isOpen && !isDragged) {
                const distM = distToCam / Math.max(1e-4, rigScale);
                const nearM = isVectorPoint ? 5 : 8;
                const midM = isVectorPoint ? 22 : 35;
                const farM = isVectorPoint ? 60 : 120;
                if (distM > nearM) {
                    if (distM <= midM) {
                        const t = (distM - nearM) / (midM - nearM);
                        const s = t * t * (3 - 2 * t);
                        targetOpacity = isVectorPoint ? (0.95 - 0.60 * s) : (0.96 - 0.54 * s);
                        targetBrightness = isVectorPoint ? (1.0 - 0.40 * s) : (1.0 - 0.35 * s);
                    } else {
                        const t = Math.min(1, (distM - midM) / Math.max(1, farM - midM));
                        const s = t * t * (3 - 2 * t);
                        targetOpacity = isVectorPoint ? (0.35 - 0.27 * s) : (0.42 - 0.28 * s);
                        targetBrightness = isVectorPoint ? (0.60 - 0.20 * s) : (0.65 - 0.20 * s);
                    }
                }
            }
            if (Math.abs(targetOpacity - pin.lastOpacity) >= 0.015) {
                pin.lastOpacity = targetOpacity;
                pin.material.opacity = targetOpacity;
                pin.material.setParameter('material_opacity', targetOpacity);
            }
            if (Math.abs(targetBrightness - pin.lastBrightness) >= 0.015) {
                pin.lastBrightness = targetBrightness;
                pin.material.emissive.set(targetBrightness, targetBrightness, targetBrightness);
                pin.material.setParameter('material_emissive', [targetBrightness, targetBrightness, targetBrightness]);
            }

            const pinKey = `${pin.poi.color}|${pin.poi.number}|${pin.poi.isTeleport ? 1 : 0}|${isVectorPoint ? 1 : 0}|${isHovered ? 1 : 0}|${isOpen ? 1 : 0}`;
            if (pinKey !== pin.lastKey) {
                pin.lastKey = pinKey;
                this.renderPin(pin, isHovered, isOpen);
                pin.texture.upload();
            }
        }

        // Prevent hovering / showing the un-occluded tooltip through solid walls or terrain.
        if (bestPin && activeSource && probeSurface) {
            const occludeMargin = Math.max(0.22 * rigScale, bestPinSize * 0.65);
            if (bestDist > occludeMargin) {
                const blocker = probeSurface(tmpOrigin, tmpDir, bestDist - occludeMargin);
                if (blocker) {
                    bestPin = null;
                }
            }
        }

        this.hoveredPinId = bestPin ? bestPin.poi.id : null;

        if (bestPin && activeSource) {
            pointing = true;
            const pinPos = bestPin.root.getPosition();
            const rgb = parseRgb(bestPin.poi.color || accent);
            if (rgb) tmpLaserColor.set(rgb[0], rgb[1], rgb[2]);
            this.app.drawLine(tmpOrigin, pinPos, tmpLaserColor, false, this.layer ?? undefined);

            // Show compact 1-line tooltip above the hovered pin.
            const distToCam = Math.max(0.5 * rigScale, camPos.distance(pinPos));
            const tooltipW = Math.max(0.42 * rigScale, Math.min(4.8 * rigScale, distToCam * 0.17));
            const tooltipH = tooltipW * (TOOLTIP_H / TOOLTIP_W);
            const pinSize = bestPin.quad.getLocalScale().x;

            this.tooltipRoot.enabled = true;
            this.tooltipRoot.setPosition(pinPos.x, pinPos.y + pinSize * 0.65 + tooltipH * 0.6, pinPos.z);
            this.orientBillboard(this.tooltipRoot, camPos);
            this.tooltipQuad?.setLocalScale(tooltipW, 1, tooltipH);

            const tipKey = `${bestPin.poi.id}|${bestPin.poi.isTeleport ? 1 : 0}|${lang}|${accent}`;
            if (tipKey !== this.lastTooltipKey) {
                this.lastTooltipKey = tipKey;
                this.renderTooltip(bestPin.poi, lang, accent);
                this.tooltipTexture?.upload();
            }

            if (clickedNow) {
                if (bestPin.poi.isTeleport) {
                    this.closeCard();
                    this.observer.set('poi.activeId', bestPin.poi.id);
                    this.onTeleportToPoi(bestPin.poi);
                } else {
                    this.observer.set('poi.activeId', bestPin.poi.id);
                    this.openPoiCard(bestPin.poi.id, rigScale);
                }
            }
        } else {
            this.tooltipRoot.enabled = false;
        }

        return pointing;
    }

    private ensureInitialized() {
        if (this.initialized) return;
        this.initialized = true;

        this.layer = new Layer({
            name: 'XrPoiTour',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_BACK2FRONT
        });
        const wristLayer = this.app.scene.layers.getLayerByName('XrWristMenu');
        const wristIdx = wristLayer ? this.app.scene.layers.getTransparentIndex(wristLayer) : -1;
        if (wristIdx >= 0) {
            this.app.scene.layers.insertTransparent(this.layer, wristIdx);
        } else {
            this.app.scene.layers.pushTransparent(this.layer);
        }
        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        this.rootEntity = new Entity('XrPoiTourRoot');
        this.rootEntity.enabled = false;
        this.app.root.addChild(this.rootEntity);

        // Hover tooltip quad.
        this.tooltipCanvas = document.createElement('canvas');
        this.tooltipCanvas.width = TOOLTIP_W;
        this.tooltipCanvas.height = TOOLTIP_H;
        this.tooltipCtx = this.tooltipCanvas.getContext('2d');
        this.tooltipTexture = new Texture(this.app.graphicsDevice, {
            name: 'XrPoiTooltipTexture',
            width: TOOLTIP_W,
            height: TOOLTIP_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.tooltipTexture.setSource(this.tooltipCanvas);
        this.tooltipMaterial = this.createOverlayMaterial('XrPoiTooltipMat', this.tooltipTexture);

        this.tooltipRoot = new Entity('XrPoiTooltipRoot');
        this.tooltipQuad = new Entity('XrPoiTooltipQuad');
        this.tooltipQuad.addComponent('render', {
            type: 'plane',
            material: this.tooltipMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.tooltipQuad.setLocalEulerAngles(90, 0, 0);
        this.tooltipRoot.addChild(this.tooltipQuad);
        this.tooltipRoot.enabled = false;
        this.app.root.addChild(this.tooltipRoot);

        // Large Markdown tour card quad.
        this.cardCanvas = document.createElement('canvas');
        this.cardCanvas.width = CARD_W;
        this.cardCanvas.height = CARD_H;
        this.cardCtx = this.cardCanvas.getContext('2d');
        this.cardTexture = new Texture(this.app.graphicsDevice, {
            name: 'XrPoiCardTexture',
            width: CARD_W,
            height: CARD_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.cardTexture.setSource(this.cardCanvas);
        this.cardMaterial = this.createOverlayMaterial('XrPoiCardMat', this.cardTexture);

        this.cardRoot = new Entity('XrPoiCardRoot');
        this.cardQuad = new Entity('XrPoiCardQuad');
        this.cardQuad.addComponent('render', {
            type: 'plane',
            material: this.cardMaterial,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.cardQuad.setLocalEulerAngles(90, 0, 0);
        this.cardRoot.addChild(this.cardQuad);
        this.cardRoot.enabled = false;
        this.app.root.addChild(this.cardRoot);
    }

    private createOverlayMaterial(name: string, texture: Texture, depthTest = false): StandardMaterial {
        const mat = new StandardMaterial();
        mat.name = name;
        mat.useLighting = false;
        mat.useSkybox = false;
        mat.useFog = false;
        mat.useTonemap = false;
        mat.diffuse = new Color(0, 0, 0);
        mat.emissive = new Color(1, 1, 1);
        mat.emissiveMap = texture;
        mat.opacityMap = texture;
        mat.opacityMapChannel = 'a';
        mat.opacity = 0.98;
        if (depthTest) mat.alphaTest = 0.02;
        mat.blendType = BLEND_NORMAL;
        mat.depthTest = depthTest;
        mat.depthWrite = false;
        mat.cull = CULLFACE_NONE;
        mat.update();
        return mat;
    }

    private clearPins() {
        for (const pin of this.pins) {
            pin.root.destroy();
            pin.material.destroy();
            pin.texture.destroy();
        }
        this.pins = [];
    }

    private rebuildPins(rawList: string) {
        this.clearPins();
        this.pois = [];
        if (!this.rootEntity || !this.layer) return;

        try {
            const parsed = JSON.parse(rawList) as Array<Record<string, unknown>>;
            if (!Array.isArray(parsed)) return;

            for (let i = 0; i < parsed.length; i++) {
                const item = parsed[i];
                if (!item || item.visible === false) continue;
                const camObj = item.camera as { position?: unknown; focus?: unknown } | undefined;
                const pos = parseVec3Like(item.position) ?? parseVec3Like(camObj?.position);
                if (!pos) continue;

                const num = Number(item.number) || i + 1;
                const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `POI ${num}`;
                const description = typeof item.description === 'string' ? item.description : '';
                const color = typeof item.color === 'string' && item.color.trim() ? item.color.trim() : '#f59e0b';
                const shape = parsePoiShape(item.shape) ?? undefined;
                const isVectorPoint = !shape && item.layerType === 'vector';
                const teleport = !shape && !isVectorPoint && isTeleportPoi(color, description);

                const rawNormal = parseVec3Like(item.normal);
                const normal = rawNormal && rawNormal.lengthSq() > 1e-6 ? rawNormal.normalize() : null;

                const poi: XrRichPoi = {
                    id: String(item.id ?? i),
                    number: num,
                    title,
                    label: isVectorPoint ? title : `${num}. ${title}`,
                    description,
                    color,
                    isTeleport: teleport,
                    ...(isVectorPoint ? { isVectorPoint: true } : {}),
                    position: pos,
                    normal,
                    lookAt: parseVec3Like(camObj?.focus),
                    ...(shape ? { shape } : {})
                };
                this.pois.push(poi);

                // Polylines and polygons are rendered directly on the 3D surface by PoiShapeRenderer;
                // skip spawning oversized numbered billboard circles on top of them.
                if (shape) continue;

                const canvas = document.createElement('canvas');
                canvas.width = PIN_CANVAS_SIZE;
                canvas.height = PIN_CANVAS_SIZE;
                const texture = new Texture(this.app.graphicsDevice, {
                    name: `XrPoiPinTex_${i}`,
                    width: PIN_CANVAS_SIZE,
                    height: PIN_CANVAS_SIZE,
                    format: PIXELFORMAT_RGBA8,
                    mipmaps: false,
                    flipY: false,
                    minFilter: FILTER_LINEAR,
                    magFilter: FILTER_LINEAR,
                    addressU: ADDRESS_CLAMP_TO_EDGE,
                    addressV: ADDRESS_CLAMP_TO_EDGE
                });
                texture.setSource(canvas);
                // 3D POI pins use depthTest = true so buildings/walls/terrain naturally occlude them.
                const material = this.createOverlayMaterial(`XrPoiPinMat_${i}`, texture, true);

                const root = new Entity(`XrPoiPin_${i}`);
                const quad = new Entity(`XrPoiPinQuad_${i}`);
                quad.addComponent('render', {
                    type: 'plane',
                    material,
                    castShadows: false,
                    receiveShadows: false,
                    layers: [this.layer.id]
                });
                quad.setLocalEulerAngles(90, 0, 0);
                root.addChild(quad);
                this.rootEntity.addChild(root);

                const visual: PinVisual = {
                    poi,
                    root,
                    quad,
                    texture,
                    material,
                    canvas,
                    lastKey: '',
                    lastOpacity: 0.98,
                    lastBrightness: 1.0
                };
                this.pins.push(visual);
            }
        } catch {
            this.pois = [];
        }
    }

    private orientBillboard(entity: Entity, camPos: Vec3) {
        const pos = entity.getPosition();
        tmpToCam.sub2(camPos, pos);
        if (tmpToCam.lengthSq() < 1e-6) return;
        tmpToCam.normalize();
        const rigUp = getRigUp(this.cameraEntity, tmpHit);
        tmpRight.cross(rigUp, tmpToCam);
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
        entity.setRotation(tmpRot);
    }

    private placeCardInFrontOfUser(rigScale: number) {
        if (!this.cardRoot) return;
        const camPos = this.cameraEntity.getPosition();
        const rigUp = getRigUp(this.cameraEntity, new Vec3());
        const fwd = this.cameraEntity.forward.clone();
        fwd.addScaled(rigUp, -fwd.dot(rigUp));
        if (fwd.lengthSq() < 1e-6) fwd.copy(this.cameraEntity.forward).normalize();
        else fwd.normalize();

        const dist = 1.45 * rigScale;
        this.cardRoot.setPosition(
            camPos.x + fwd.x * dist - rigUp.x * 0.04 * rigScale,
            camPos.y + fwd.y * dist - rigUp.y * 0.04 * rigScale,
            camPos.z + fwd.z * dist - rigUp.z * 0.04 * rigScale
        );
        this.orientBillboard(this.cardRoot, camPos);
    }

    private intersectCardPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        widthUnits: number,
        heightUnits: number
    ): { canvasX: number; canvasY: number; worldPoint: Vec3 } | null {
        if (!this.cardRoot) return null;
        tmpInvMat.copy(this.cardRoot.getWorldTransform()).invert();
        const localOrigin = tmpInvMat.transformPoint(rayOrigin, new Vec3());
        const localDir = tmpInvMat.transformVector(rayDir, new Vec3());
        if (Math.abs(localDir.z) < 1e-5) return null;
        const t = -localOrigin.z / localDir.z;
        if (t <= 0 || t > 18 * Math.max(1e-4, widthUnits)) return null;
        const localX = localOrigin.x + localDir.x * t;
        const localY = localOrigin.y + localDir.y * t;
        if (Math.abs(localX) > widthUnits * 0.5 || Math.abs(localY) > heightUnits * 0.5) return null;

        tmpHit.copy(rayDir).mulScalar(t).add(rayOrigin);
        return {
            canvasX: ((localX / widthUnits) + 0.5) * CARD_W,
            canvasY: (0.5 - (localY / heightUnits)) * CARD_H,
            worldPoint: tmpHit
        };
    }

    private findCardHitbox(x: number, y: number): string | null {
        for (let i = this.cardHitboxes.length - 1; i >= 0; i--) {
            const b = this.cardHitboxes[i];
            if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b.id;
        }
        return null;
    }

    private renderPin(pin: PinVisual, hovered: boolean, open: boolean) {
        const ctx = pin.canvas.getContext('2d');
        if (!ctx) return;
        const cx = PIN_CANVAS_SIZE * 0.5;
        const cy = PIN_CANVAS_SIZE * 0.5;
        ctx.clearRect(0, 0, PIN_CANVAS_SIZE, PIN_CANVAS_SIZE);

        if (hovered || open) {
            ctx.beginPath();
            ctx.arc(cx, cy, 70, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
            ctx.fill();
        }

        if (pin.poi.isTeleport) {
            // Distinctive purple diamond beacon for teleport points.
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate(Math.PI * 0.25);
            drawRoundedRect(ctx, -40, -40, 80, 80, 14);
            ctx.fillStyle = pin.poi.color;
            ctx.fill();
            ctx.lineWidth = hovered ? 8 : 6;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
            ctx.restore();

            // Teleport arrow glyph inside diamond.
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.moveTo(cx, cy - 22);
            ctx.lineTo(cx + 18, cy + 8);
            ctx.lineTo(cx + 6, cy + 8);
            ctx.lineTo(cx + 6, cy + 22);
            ctx.lineTo(cx - 6, cy + 22);
            ctx.lineTo(cx - 6, cy + 8);
            ctx.lineTo(cx - 18, cy + 8);
            ctx.closePath();
            ctx.fill();
        } else if (pin.poi.isVectorPoint) {
            // Simple vector layer point: crisp compact colored dot filling its quad tightly.
            ctx.beginPath();
            ctx.arc(cx, cy, hovered || open ? 48 : 42, 0, Math.PI * 2);
            ctx.fillStyle = pin.poi.color;
            ctx.fill();
            ctx.lineWidth = hovered || open ? 8 : 6;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
        } else {
            // Standard numbered POI pin matching the main player's style.
            ctx.beginPath();
            ctx.arc(cx, cy, 52, 0, Math.PI * 2);
            ctx.fillStyle = pin.poi.color;
            ctx.fill();
            ctx.lineWidth = hovered || open ? 8 : 6;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();

            ctx.font = '700 44px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(pin.poi.number), cx, cy + 2);
        }
    }

    private renderTooltip(poi: XrRichPoi, lang: XrLang, accent: string) {
        const ctx = this.tooltipCtx;
        if (!ctx) return;
        ctx.clearRect(0, 0, TOOLTIP_W, TOOLTIP_H);

        drawRoundedRect(ctx, 8, 8, TOOLTIP_W - 16, TOOLTIP_H - 16, 16);
        ctx.fillStyle = 'rgba(27, 28, 31, 0.94)';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = poi.color || accent;
        ctx.stroke();

        const badge = poi.isTeleport ?
            xrText(lang, 'ТЕЛЕПОРТ', 'TELEPORT', '传送点') :
            `#${poi.number}`;
        ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const badgeW = ctx.measureText(badge).width + 24;
        drawRoundedRect(ctx, 22, 22, badgeW, 44, 10);
        ctx.fillStyle = poi.color || accent;
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badge, 22 + badgeW * 0.5, 45);

        ctx.font = '600 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'left';
        const textX = 34 + badgeW;
        const metrics = poi.shape ? formatShapeSummary(poi.shape, lang) : '';
        const tooltipLabel = metrics ? `${poi.title} (${metrics})` : poi.title;
        ctx.fillText(truncateText(ctx, tooltipLabel, TOOLTIP_W - textX - 24), textX, 45);
    }

    private releaseCachedImage(entry: CachedImage) {
        entry.controller?.abort();
        entry.controller = undefined;
        if (entry.source && typeof ImageBitmap !== 'undefined' && entry.source instanceof ImageBitmap) {
            entry.source.close();
        }
        entry.source = undefined;
    }

    private evictImageCacheIfNeeded() {
        while (this.imageCache.size > MAX_CACHED_IMAGES) {
            const oldestKey = this.imageCache.keys().next().value;
            if (!oldestKey) break;
            const oldest = this.imageCache.get(oldestKey);
            this.imageCache.delete(oldestKey);
            if (oldest) this.releaseCachedImage(oldest);
        }
    }

    private requestImage(url: string): CachedImage {
        const existing = this.imageCache.get(url);
        if (existing) {
            // Refresh LRU recency.
            this.imageCache.delete(url);
            this.imageCache.set(url, existing);
            return existing;
        }

        if (!isSafeImageUrl(url)) {
            const rejected: CachedImage = { status: 'error', reason: 'invalid-url' };
            this.imageCache.set(url, rejected);
            this.evictImageCacheIfNeeded();
            return rejected;
        }

        const controller = new AbortController();
        const entry: CachedImage = { status: 'loading', controller };
        this.imageCache.set(url, entry);
        this.evictImageCacheIfNeeded();

        const timeoutId = window.setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);

        const load = async () => {
            try {
                const res = await fetch(url, { mode: 'cors', signal: controller.signal });
                if (!res.ok) {
                    throw new Error('load-failed');
                }

                const contentLength = Number(res.headers.get('content-length') ?? 0);
                if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
                    entry.status = 'error';
                    entry.reason = 'too-large';
                    return;
                }

                const headerMime = normalizeMime(res.headers.get('content-type'));
                if (headerMime && !ALLOWED_IMAGE_MIME.has(headerMime)) {
                    entry.status = 'error';
                    entry.reason = 'unsupported-format';
                    return;
                }

                const blob = await res.blob();
                if (this.disposed || this.imageCache.get(url) !== entry) return;

                if (blob.size > MAX_IMAGE_BYTES) {
                    entry.status = 'error';
                    entry.reason = 'too-large';
                    return;
                }

                const blobMime = normalizeMime(blob.type) || headerMime;
                if (!ALLOWED_IMAGE_MIME.has(blobMime)) {
                    entry.status = 'error';
                    entry.reason = 'unsupported-format';
                    return;
                }

                if (typeof createImageBitmap === 'function') {
                    const rawBitmap = await createImageBitmap(blob);
                    if (this.disposed || this.imageCache.get(url) !== entry) {
                        rawBitmap.close();
                        return;
                    }
                    let finalBitmap = rawBitmap;
                    if (rawBitmap.width > MAX_IMAGE_DIM || rawBitmap.height > MAX_IMAGE_DIM) {
                        const scale = MAX_IMAGE_DIM / Math.max(rawBitmap.width, rawBitmap.height);
                        const targetW = Math.max(1, Math.round(rawBitmap.width * scale));
                        const targetH = Math.max(1, Math.round(rawBitmap.height * scale));
                        finalBitmap = await createImageBitmap(rawBitmap, {
                            resizeWidth: targetW,
                            resizeHeight: targetH,
                            resizeQuality: 'high'
                        });
                        rawBitmap.close();
                        if (this.disposed || this.imageCache.get(url) !== entry) {
                            finalBitmap.close();
                            return;
                        }
                    }
                    entry.source = finalBitmap;
                    entry.width = finalBitmap.width;
                    entry.height = finalBitmap.height;
                    entry.status = 'ready';
                } else {
                    const objUrl = URL.createObjectURL(blob);
                    await new Promise<void>((resolve, reject) => {
                        const img = new Image();
                        img.onload = () => {
                            URL.revokeObjectURL(objUrl);
                            entry.source = img;
                            entry.width = img.naturalWidth;
                            entry.height = img.naturalHeight;
                            entry.status = 'ready';
                            resolve();
                        };
                        img.onerror = () => {
                            URL.revokeObjectURL(objUrl);
                            reject(new Error('load-failed'));
                        };
                        img.src = objUrl;
                    });
                }
            } catch {
                if (entry.status === 'loading') {
                    entry.status = 'error';
                    entry.reason = 'load-failed';
                }
            } finally {
                window.clearTimeout(timeoutId);
                if (this.imageCache.get(url) === entry) {
                    const current = entry;
                    delete current.controller;
                }
                if (!this.disposed) this.imageVersion++;
            }
        };

        load().catch(() => {});
        return entry;
    }

    private renderCard(poi: XrRichPoi, lang: XrLang, accent: string) {
        const ctx = this.cardCtx;
        if (!ctx) return;
        const tr = (ru: string, en: string, zh: string) => xrText(lang, ru, en, zh);

        this.cardHitboxes = [];
        ctx.clearRect(0, 0, CARD_W, CARD_H);

        // Outer shell.
        drawRoundedRect(ctx, 6, 6, CARD_W - 12, CARD_H - 12, 24);
        ctx.fillStyle = BG_SHELL;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = BORDER;
        ctx.stroke();

        // Header.
        ctx.save();
        drawRoundedRect(ctx, 6, 6, CARD_W - 12, 82, 24);
        ctx.clip();
        ctx.fillStyle = BG_HEADER;
        ctx.fillRect(6, 6, CARD_W - 12, 82);
        ctx.restore();

        // POI number pill.
        drawRoundedRect(ctx, 28, 25, 46, 42, 12);
        ctx.fillStyle = poi.color || accent;
        ctx.fill();
        ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(poi.number), 51, 47);

        // POI title.
        ctx.font = '700 28px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = TEXT_PRIMARY;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, poi.title, CARD_W - 180), 88, 47);

        // Close button.
        this.drawCardButton(ctx, 'close', CARD_W - 76, 22, 50, 48, '✕', false, accent, () => this.closeCard());

        // Scrollable Markdown body region.
        const bodyX = 32;
        const bodyY = 104;
        const bodyW = CARD_W - 108;
        const bodyH = CARD_H - 202;

        const blocks = parseMarkdown(poi.description);
        let contentH = 0;

        ctx.save();
        ctx.beginPath();
        ctx.rect(bodyX - 4, bodyY, bodyW + 8, bodyH);
        ctx.clip();

        let y = bodyY - this.cardScrollY + 6;
        const startY = y;

        if (blocks.length === 0) {
            ctx.font = '400 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = TEXT_SECONDARY;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.fillText(
                tr('Описание для этой точки пока не добавлено.', 'No description added for this point yet.', '该兴趣点暂无说明。'),
                bodyX,
                y + 12
            );
            y += 50;
        } else {
            for (const block of blocks) {
                if (block.kind === 'hr') {
                    y += 10;
                    ctx.fillStyle = BORDER;
                    ctx.fillRect(bodyX, y, bodyW, 2);
                    y += 16;
                    continue;
                }

                if (block.kind === 'image') {
                    const cached = this.requestImage(block.url);
                    const maxImgH = 340;
                    if (cached.status === 'ready' && cached.source && cached.width && cached.height) {
                        const aspect = cached.width / cached.height;
                        let drawW = bodyW;
                        let drawH = drawW / aspect;
                        if (drawH > maxImgH) {
                            drawH = maxImgH;
                            drawW = drawH * aspect;
                        }
                        const drawX = bodyX + (bodyW - drawW) * 0.5;
                        ctx.save();
                        drawRoundedRect(ctx, drawX, y, drawW, drawH, 12);
                        ctx.clip();
                        ctx.drawImage(cached.source, drawX, y, drawW, drawH);
                        ctx.restore();
                        y += drawH + 8;
                    } else {
                        const boxH = 110;
                        drawRoundedRect(ctx, bodyX, y, bodyW, boxH, 12);
                        ctx.fillStyle = BG_CARD;
                        ctx.fill();
                        ctx.font = '500 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                        ctx.fillStyle = TEXT_SECONDARY;
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'middle';
                        let statusMsg = tr('Не удалось загрузить изображение', 'Could not load image', '无法加载图片');
                        if (cached.status === 'loading') {
                            statusMsg = tr('Загрузка изображения…', 'Loading image…', '正在加载图片…');
                        } else if (cached.reason === 'too-large') {
                            statusMsg = tr('Изображение превышает лимит 5 МБ', 'Image exceeds 5 MB limit', '图片超过 5 MB 限制');
                        } else if (cached.reason === 'unsupported-format') {
                            statusMsg = tr('Формат не поддерживается (JPG / PNG / WebP)', 'Unsupported format (JPG / PNG / WebP)', '不支持的图片格式 (JPG / PNG / WebP)');
                        } else if (cached.reason === 'invalid-url') {
                            statusMsg = tr('Разрешены только HTTPS-ссылки', 'Only HTTPS image URLs are allowed', '仅支持 HTTPS 图片链接');
                        }
                        ctx.fillText(statusMsg, bodyX + bodyW * 0.5, y + boxH * 0.5);
                        y += boxH + 8;
                    }
                    if (block.alt) {
                        ctx.font = 'italic 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                        ctx.fillStyle = TEXT_SECONDARY;
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'top';
                        ctx.fillText(truncateText(ctx, block.alt, bodyW), bodyX + bodyW * 0.5, y);
                        y += 28;
                    }
                    y += 10;
                    continue;
                }

                const isHeading = block.kind === 'h1' || block.kind === 'h2' || block.kind === 'h3';
                const fontSize = block.kind === 'h1' ? 30 : (block.kind === 'h2' ? 25 : (block.kind === 'h3' ? 22 : 21));
                const lineHeight = Math.round(fontSize * 1.45);
                const indentX = block.kind === 'li' ? 28 : (block.kind === 'quote' ? 22 : 0);
                const runs = parseInlineRuns(block.text);
                const wrapped = wrapInlineRuns(ctx, runs, bodyW - indentX, fontSize, isHeading);

                if (block.kind === 'quote') {
                    const qHeight = Math.max(lineHeight, wrapped.length * lineHeight + 12);
                    drawRoundedRect(ctx, bodyX, y - 2, bodyW, qHeight, 8);
                    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
                    ctx.fill();
                    drawRoundedRect(ctx, bodyX, y - 2, 5, qHeight, 3);
                    ctx.fillStyle = poi.color || accent;
                    ctx.fill();
                    y += 6;
                }

                if (block.kind === 'li' && wrapped.length > 0) {
                    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                    ctx.fillStyle = poi.color || accent;
                    ctx.textAlign = 'left';
                    ctx.textBaseline = 'top';
                    ctx.fillText(block.bullet, bodyX + 4, y);
                }

                for (const line of wrapped) {
                    let curX = bodyX + indentX;
                    for (const run of line.runs) {
                        setRunFont(ctx, run, fontSize, isHeading);
                        ctx.textAlign = 'left';
                        ctx.textBaseline = 'top';
                        if (run.code) {
                            const tw = ctx.measureText(run.text).width;
                            drawRoundedRect(ctx, curX - 3, y - 2, tw + 6, fontSize + 6, 5);
                            ctx.fillStyle = BG_BTN;
                            ctx.fill();
                            ctx.fillStyle = '#ffd166';
                            ctx.fillText(run.text, curX, y);
                            curX += tw + 4;
                        } else {
                            ctx.fillStyle = isHeading ? TEXT_PRIMARY : (block.kind === 'quote' ? '#d4d8e2' : '#e4e7ee');
                            ctx.fillText(run.text, curX, y);
                            curX += ctx.measureText(run.text).width;
                        }
                    }
                    y += lineHeight;
                }

                y += isHeading ? 12 : (block.kind === 'li' ? 8 : 14);
            }
        }

        contentH = Math.max(0, y - startY);
        ctx.restore();

        this.cardMaxScrollY = Math.max(0, contentH - bodyH);
        if (this.cardScrollY > this.cardMaxScrollY) {
            this.cardScrollY = this.cardMaxScrollY;
        }

        // Scroll controls on the right rail when content overflows.
        if (this.cardMaxScrollY > 4) {
            const railX = CARD_W - 64;
            this.drawCardButton(ctx, 'scroll-up', railX, bodyY, 44, 52, '▲', false, accent, () => {
                this.cardScrollY = Math.max(0, this.cardScrollY - 180);
            });
            this.drawCardButton(ctx, 'scroll-down', railX, bodyY + bodyH - 52, 44, 52, '▼', false, accent, () => {
                this.cardScrollY = Math.min(this.cardMaxScrollY, this.cardScrollY + 180);
            });

            // Scrollbar track & thumb.
            const trackY = bodyY + 62;
            const trackH = bodyH - 124;
            drawRoundedRect(ctx, railX + 18, trackY, 8, trackH, 4);
            ctx.fillStyle = BG_CARD;
            ctx.fill();

            const thumbH = Math.max(28, trackH * (bodyH / Math.max(bodyH, contentH)));
            const ratio = this.cardMaxScrollY > 0 ? this.cardScrollY / this.cardMaxScrollY : 0;
            const thumbY = trackY + (trackH - thumbH) * ratio;
            drawRoundedRect(ctx, railX + 18, thumbY, 8, thumbH, 4);
            ctx.fillStyle = poi.color || accent;
            ctx.fill();
        }

        // Footer bar: Prev | Next | Counter | Teleport Here.
        const infoPois = this.pois.filter(p => !p.isTeleport);
        const infoIdx = Math.max(0, infoPois.findIndex(p => p.id === poi.id));
        const footerY = CARD_H - 78;
        const footerH = 54;

        ctx.fillStyle = BORDER;
        ctx.fillRect(26, footerY - 12, CARD_W - 52, 2);

        if (infoPois.length > 1) {
            this.drawCardButton(ctx, 'prev-poi', 28, footerY, 170, footerH, `← ${tr('Назад', 'Prev', '上一个')}`, false, accent, () => {
                const prev = infoPois[(infoIdx - 1 + infoPois.length) % infoPois.length];
                this.openPoiId = prev.id;
                this.cardScrollY = 0;
                this.observer.set('poi.activeId', prev.id);
            });
            this.drawCardButton(ctx, 'next-poi', 210, footerY, 170, footerH, `${tr('Далее', 'Next', '下一个')} →`, false, accent, () => {
                const next = infoPois[(infoIdx + 1) % infoPois.length];
                this.openPoiId = next.id;
                this.cardScrollY = 0;
                this.observer.set('poi.activeId', next.id);
            });

            ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            ctx.fillStyle = TEXT_SECONDARY;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(`${infoIdx + 1} / ${infoPois.length}`, 470, footerY + footerH * 0.5);
        }

        this.drawCardButton(
            ctx,
            'teleport-poi',
            CARD_W - 268,
            footerY,
            240,
            footerH,
            tr('Перейти сюда', 'Teleport Here', '传送至此'),
            true,
            poi.color || accent,
            () => {
                this.observer.set('poi.activeId', poi.id);
                this.onTeleportToPoi(poi);
                this.closeCard();
            }
        );

        // Pointer cursor dot.
        if (this.cardCursorX >= 0 && this.cardCursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.cardCursorX, this.cardCursorY, 11, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = accent;
            ctx.stroke();
        }
    }

    private drawCardButton(
        ctx: CanvasRenderingContext2D,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        label: string,
        primary: boolean,
        accent: string,
        onClick: () => void
    ) {
        const hovered = this.cardHoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 12);
        ctx.fillStyle = primary ? accent : (hovered ? BG_HOVER : BG_BTN);
        ctx.fill();
        if (hovered) {
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = primary ? '#ffffff' : accent;
            ctx.stroke();
        }

        ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, label, w - 16), x + w * 0.5, y + h * 0.5 + 1);

        this.cardHitboxes.push({ id, x, y, w, h, onClick });
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.imageCache.forEach(entry => this.releaseCachedImage(entry));
        this.imageCache.clear();
        this.clearPins();
        this.rootEntity?.destroy();
        this.tooltipRoot?.destroy();
        this.tooltipMaterial?.destroy();
        this.tooltipTexture?.destroy();
        this.cardRoot?.destroy();
        this.cardMaterial?.destroy();
        this.cardTexture?.destroy();
        if (this.layer) {
            const cam = this.cameraEntity.camera;
            if (cam) {
                cam.layers = cam.layers.filter(id => id !== this.layer!.id);
            }
            this.app.scene.layers.remove(this.layer);
            this.layer = null;
        }
    }
}
