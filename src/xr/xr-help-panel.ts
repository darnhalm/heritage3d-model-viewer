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

import { normalizeXrLang, xrText, type XrDominantHand, type XrLang } from './xr-prefs-cookie';
import { getRigUp, getScaledRayOrigin } from './xr-ray-utils';

const HELP_W = 1024;
const HELP_H = 740;
const HELP_WORLD_W = 1.06;
const HELP_WORLD_H = HELP_WORLD_W * (HELP_H / HELP_W);

const BG_SHELL = '#1b1c1f';
const BG_HEADER = '#232428';
const BG_CARD = '#24262b';
const BG_BTN = '#32343a';
const BG_HOVER = '#41444c';
const BORDER = '#383a42';
const INK = '#f1f3f7';
const INK_DIM = '#9ca0ab';
const DEFAULT_ACCENT = '#ff3300';

const tmpOrigin = new Vec3();
const tmpDir = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpToCam = new Vec3();
const tmpHit = new Vec3();
const tmpMat = new Mat4();
const tmpInvMat = new Mat4();
const tmpRot = new Quat();
const tmpLaserColor = new Color(1, 0.2, 0);

type HelpTab = 'controllers' | 'hands';

type HelpHitbox = {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    onClick: () => void;
};

const parseAccent = (raw: unknown): string => {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && raw.length >= 3) {
        const to255 = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)));
        return `rgb(${to255(Number(raw[0]))}, ${to255(Number(raw[1]))}, ${to255(Number(raw[2]))})`;
    }
    return DEFAULT_ACCENT;
};

const parseRgb = (css: string): [number, number, number] | null => {
    const m = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
    const hex = css.trim().replace(/^#/, '');
    if (hex.length === 6) {
        const n = parseInt(hex, 16);
        if (Number.isFinite(n)) return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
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
    const radius = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
};

const drawCallout = (
    ctx: CanvasRenderingContext2D,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    align: 'left' | 'right',
    title: string,
    sub: string,
    accent: string
) => {
    ctx.save();
    // IKEA-style crisp leader line with dot anchor.
    ctx.strokeStyle = 'rgba(241, 243, 247, 0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    const midX = align === 'left' ? x2 + 12 : x2 - 12;
    ctx.lineTo(midX, y2);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x1, y1, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();

    const tx = align === 'left' ? x2 - 8 : x2 + 8;
    ctx.textAlign = align === 'left' ? 'right' : 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = INK;
    ctx.fillText(title, tx, y2 - 8);
    if (sub) {
        ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK_DIM;
        ctx.fillText(sub, tx, y2 + 12);
    }
    ctx.restore();
};

/**
 * Draw a clean IKEA-style technical line-art diagram of a ringless Meta Quest 3 Touch Plus controller.
 *
 * @param ctx - 2D canvas context.
 * @param cx - Center X.
 * @param cy - Center Y.
 * @param side - `'left'` or `'right'` physical controller.
 * @param accent - Active theme accent color.
 */
const drawTouchPlusController = (
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    side: 'left' | 'right',
    accent: string
) => {
    const dir = side === 'left' ? -1 : 1;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Handle silhouette (slight ergonomic tilt outward).
    ctx.beginPath();
    ctx.moveTo(dir * -26, 20);
    ctx.quadraticCurveTo(dir * -42, 95, dir * -20, 155);
    ctx.quadraticCurveTo(dir * 2, 168, dir * 24, 152);
    ctx.quadraticCurveTo(dir * 38, 95, dir * 32, 22);
    ctx.stroke();

    // Index trigger outline tucked behind top edge.
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(dir * -14, -76);
    ctx.quadraticCurveTo(dir * 4, -98, dir * 24, -74);
    ctx.stroke();
    ctx.restore();

    // Grip button notch on inner handle side.
    ctx.beginPath();
    ctx.moveTo(dir * -32, 48);
    ctx.lineTo(dir * -40, 62);
    ctx.lineTo(dir * -35, 96);
    ctx.lineTo(dir * -26, 102);
    ctx.stroke();

    // Iconic ringless Touch Plus flat oval faceplate.
    ctx.beginPath();
    ctx.ellipse(0, -18, 56, 62, dir * -0.18, 0, Math.PI * 2);
    ctx.fillStyle = '#1e2025';
    ctx.fill();
    ctx.stroke();

    // Subtle inner rim on faceplate.
    ctx.beginPath();
    ctx.ellipse(0, -18, 46, 51, dir * -0.18, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(241, 243, 247, 0.25)';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Thumbstick (outer-upper position).
    const stickX = dir * -14;
    const stickY = -36;
    ctx.beginPath();
    ctx.arc(stickX, stickY, 18, 0, Math.PI * 2);
    ctx.fillStyle = '#2a2d34';
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(stickX, stickY, 9, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(241, 243, 247, 0.45)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Two face buttons: X/Y on left controller, A/B on right controller.
    const btnTopX = dir * 22;
    const btnTopY = -38;
    const btnBotX = dir * 18;
    const btnBotY = -6;
    const topLabel = side === 'left' ? 'Y' : 'B';
    const botLabel = side === 'left' ? 'X' : 'A';

    for (const [bx, by, lbl] of [[btnTopX, btnTopY, topLabel], [btnBotX, btnBotY, botLabel]] as const) {
        ctx.beginPath();
        ctx.arc(bx, by, 12.5, 0, Math.PI * 2);
        ctx.fillStyle = '#2a2d34';
        ctx.fill();
        ctx.strokeStyle = INK;
        ctx.lineWidth = 2.4;
        ctx.stroke();
        ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lbl, bx, by + 1);
    }

    // Menu / Meta flat button near lower center of faceplate.
    ctx.beginPath();
    ctx.arc(dir * -12, 10, 8, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(241, 243, 247, 0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.restore();
};

/**
 * Draw an IKEA-style minimalist hand-tracking gesture card (line-art icon + title + caption).
 *
 * @param ctx - 2D canvas context.
 * @param x - Card left X.
 * @param y - Card top Y.
 * @param w - Card width.
 * @param h - Card height.
 * @param kind - Gesture diagram type.
 * @param title - Card title.
 * @param caption - Short instruction text.
 * @param accent - Active theme accent color.
 */
const drawHandGestureCard = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    kind: 'wrist' | 'poke' | 'swipe-turn' | 'swipe-walk' | 'map',
    title: string,
    caption: string,
    accent: string
) => {
    drawRoundedRect(ctx, x, y, w, h, 16);
    ctx.fillStyle = BG_CARD;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = BORDER;
    ctx.stroke();

    const cx = x + w * 0.5;
    const cy = y + 76;
    ctx.save();
    ctx.strokeStyle = INK;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (kind === 'wrist') {
        // Forearm + wrist-watch dial facing viewer.
        ctx.beginPath();
        ctx.moveTo(cx - 58, cy + 28);
        ctx.lineTo(cx + 42, cy + 28);
        ctx.moveTo(cx - 58, cy - 8);
        ctx.lineTo(cx + 42, cy - 8);
        ctx.stroke();
        // Watch face floating above wrist.
        drawRoundedRect(ctx, cx - 22, cy - 42, 44, 30, 6);
        ctx.fillStyle = '#1b1c1f';
        ctx.fill();
        ctx.strokeStyle = accent;
        ctx.stroke();
        // Gaze eye rays down to watch.
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = INK_DIM;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy - 58);
        ctx.lineTo(cx, cy - 44);
        ctx.stroke();
        ctx.setLineDash([]);
    } else if (kind === 'poke') {
        // Button quad + extended index finger poking it.
        drawRoundedRect(ctx, cx + 12, cy - 32, 34, 64, 8);
        ctx.strokeStyle = accent;
        ctx.stroke();
        // Finger silhouette.
        ctx.strokeStyle = INK;
        ctx.beginPath();
        ctx.moveTo(cx - 52, cy + 16);
        ctx.lineTo(cx - 18, cy + 16);
        ctx.lineTo(cx - 18, cy - 8);
        ctx.lineTo(cx + 12, cy - 8);
        ctx.lineTo(cx + 12, cy + 6);
        ctx.lineTo(cx - 12, cy + 6);
        ctx.stroke();
        // Tap ripple.
        ctx.beginPath();
        ctx.arc(cx + 16, cy - 1, 10, -1.1, 1.1);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2.5;
        ctx.stroke();
    } else if (kind === 'swipe-turn' || kind === 'swipe-walk') {
        // Meta Horizon OS Microgestures: index-finger phalanx with thumb swipe arrows.
        const col = kind === 'swipe-turn' ? accent : '#38bdf8';
        // Minimalist curled index-finger phalanx silhouette.
        drawRoundedRect(ctx, cx - 22, cy - 10, 44, 24, 11);
        ctx.fillStyle = 'rgba(138, 186, 245, 0.18)';
        ctx.fill();
        ctx.strokeStyle = INK;
        ctx.lineWidth = 2.8;
        ctx.stroke();

        // Thumb contact dot on the phalanx.
        ctx.beginPath();
        ctx.arc(cx, cy + 2, 6, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();

        // Bold directional microgesture arrows (left/right for turn, up/down for walk).
        ctx.strokeStyle = col;
        ctx.lineWidth = 3.8;
        if (kind === 'swipe-turn') {
            // Left chevron ◀
            ctx.beginPath();
            ctx.moveTo(cx - 38, cy - 12);
            ctx.lineTo(cx - 52, cy + 2);
            ctx.lineTo(cx - 38, cy + 16);
            ctx.stroke();
            // Right chevron ▶
            ctx.beginPath();
            ctx.moveTo(cx + 38, cy - 12);
            ctx.lineTo(cx + 52, cy + 2);
            ctx.lineTo(cx + 38, cy + 16);
            ctx.stroke();
        } else {
            // Forward chevron ▲
            ctx.beginPath();
            ctx.moveTo(cx - 14, cy - 24);
            ctx.lineTo(cx, cy - 38);
            ctx.lineTo(cx + 14, cy - 24);
            ctx.stroke();
            // Backward chevron ▼
            ctx.beginPath();
            ctx.moveTo(cx - 14, cy + 28);
            ctx.lineTo(cx, cy + 42);
            ctx.lineTo(cx + 14, cy + 28);
            ctx.stroke();
        }
    } else {
        // Head tilted down + floating field map quad.
        ctx.beginPath();
        ctx.arc(cx - 24, cy - 22, 18, 0, Math.PI * 2);
        ctx.stroke();
        // Downward gaze arrow.
        ctx.strokeStyle = accent;
        ctx.beginPath();
        ctx.moveTo(cx - 12, cy - 8);
        ctx.lineTo(cx + 16, cy + 18);
        ctx.stroke();
        // Map rectangle below.
        drawRoundedRect(ctx, cx + 6, cy + 16, 46, 30, 5);
        ctx.strokeStyle = INK;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cx + 29, cy + 31, 4, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
    }
    ctx.restore();

    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = INK;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, cx, y + 148);

    ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = INK_DIM;
    ctx.fillText(caption, cx, y + 174);
};

/**
 * Floating 3D VR Help Panel styled like IKEA technical documentation.
 * Displays crisp vector diagrams for Quest 3 Touch Plus controllers and Hand Tracking gestures,
 * automatically mirroring left/right callouts for right-handed and left-handed users.
 * Lazy-allocated: zero GPU memory on desktop outside VR.
 */
export class XrHelpPanel {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private initialized = false;

    private visible = false;

    private activeTab: HelpTab = 'controllers';

    private layer: Layer | null = null;

    private ownsLayer = false;

    private rootEntity: Entity | null = null;

    private quadEntity: Entity | null = null;

    private canvas: HTMLCanvasElement | null = null;

    private ctx: CanvasRenderingContext2D | null = null;

    private texture: Texture | null = null;

    private material: StandardMaterial | null = null;

    private hitboxes: HelpHitbox[] = [];

    private hoveredId: string | null = null;

    private cursorX = -1;

    private cursorY = -1;

    private lastRenderKey = '';

    private wasTriggerHeld = false;

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity, sharedUiLayer?: Layer) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        if (sharedUiLayer) {
            this.layer = sharedUiLayer;
            this.ownsLayer = false;
        }
    }

    get isOpen(): boolean {
        return this.visible;
    }

    open(rigScale: number, defaultTab?: HelpTab) {
        if (this.disposed) return;
        this.ensureInitialized();
        if (defaultTab) this.activeTab = defaultTab;
        this.visible = true;
        this.placeInFrontOfUser(rigScale);
        if (this.rootEntity) this.rootEntity.enabled = true;
    }

    close() {
        this.visible = false;
        this.hoveredId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        if (this.rootEntity) this.rootEntity.enabled = false;
    }

    toggle(rigScale: number, defaultTab?: HelpTab) {
        if (this.visible) this.close();
        else this.open(rigScale, defaultTab);
    }

    /**
     * Per-frame VR update for ray intersection, button clicks, and canvas redraw.
     *
     * @param dominantSource - Dominant hand XR input source for pointing & clicking.
     * @param rigScale - Current XR rig scale.
     * @returns `true` if the user is pointing at the help panel.
     */
    update(dominantSource: XrInputSource | null, rigScale: number): boolean {
        if (this.disposed || !this.visible || !this.rootEntity) {
            this.wasTriggerHeld = false;
            return false;
        }

        const w = HELP_WORLD_W * rigScale;
        const h = HELP_WORLD_H * rigScale;
        this.quadEntity?.setLocalScale(w, 1, h);

        const lang = normalizeXrLang(this.observer.get('ui.language'));
        const accent = parseAccent(this.observer.get('theme.primaryColor'));
        const dominantHand: XrDominantHand = this.observer.get('xr.dominantHand') === 'left' ? 'left' : 'right';

        this.hoveredId = null;
        this.cursorX = -1;
        this.cursorY = -1;
        let pointing = false;

        if (dominantSource) {
            getScaledRayOrigin(dominantSource, this.cameraEntity, tmpOrigin);
            tmpDir.copy(dominantSource.getDirection()).normalize();
            const hit = this.intersectPlane(tmpOrigin, tmpDir, w, h);
            if (hit) {
                pointing = true;
                this.cursorX = hit.canvasX;
                this.cursorY = hit.canvasY;
                this.hoveredId = this.findHitbox(hit.canvasX, hit.canvasY);
                const rgb = parseRgb(accent);
                if (rgb) tmpLaserColor.set(rgb[0], rgb[1], rgb[2]);
                this.app.drawLine(tmpOrigin, hit.worldPoint, tmpLaserColor, false, this.layer ?? undefined);
            }
        }

        const triggerBtn = dominantSource?.gamepad?.buttons?.[0];
        const triggerHeld = !!dominantSource?.selecting || (!!triggerBtn && (triggerBtn.pressed || triggerBtn.value > 0.5));
        if (pointing && triggerHeld && !this.wasTriggerHeld && this.hoveredId) {
            const target = this.hitboxes.find(b => b.id === this.hoveredId);
            if (target) target.onClick();
        }
        this.wasTriggerHeld = triggerHeld;

        if (!this.visible) return pointing;

        const cursorKey = this.cursorX >= 0 ? `${Math.round(this.cursorX / 3)},${Math.round(this.cursorY / 3)}` : '';
        const key = `${this.activeTab}|${lang}|${dominantHand}|${accent}|${this.hoveredId ?? ''}|${cursorKey}`;
        if (key !== this.lastRenderKey) {
            this.lastRenderKey = key;
            this.render(lang, dominantHand, accent);
            this.texture?.upload();
        }

        return pointing;
    }

    private ensureInitialized() {
        if (this.initialized) return;
        this.initialized = true;

        if (!this.layer) {
            this.layer = new Layer({
                name: 'XrHelpPanel',
                opaqueSortMode: SORTMODE_NONE,
                transparentSortMode: SORTMODE_NONE
            });
            this.ownsLayer = true;
            this.app.scene.layers.pushTransparent(this.layer);
            const cam = this.cameraEntity.camera;
            if (cam && !cam.layers.includes(this.layer.id)) {
                cam.layers = [...cam.layers, this.layer.id];
            }
        }

        this.canvas = document.createElement('canvas');
        this.canvas.width = HELP_W;
        this.canvas.height = HELP_H;
        this.ctx = this.canvas.getContext('2d');

        this.texture = new Texture(this.app.graphicsDevice, {
            name: 'XrHelpPanelTex',
            width: HELP_W,
            height: HELP_H,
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
        this.material.name = 'XrHelpPanelMat';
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
        this.material.depthTest = true;
        this.material.depthWrite = true;
        this.material.cull = CULLFACE_NONE;
        this.material.update();

        this.rootEntity = new Entity('XrHelpPanelRoot');
        this.quadEntity = new Entity('XrHelpPanelQuad');
        this.quadEntity.addComponent('render', {
            type: 'plane',
            material: this.material,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });
        this.quadEntity.setLocalEulerAngles(90, 0, 0);
        this.rootEntity.addChild(this.quadEntity);
        this.rootEntity.enabled = false;
        this.app.root.addChild(this.rootEntity);
    }

    private placeInFrontOfUser(rigScale: number) {
        if (!this.rootEntity) return;
        const camPos = this.cameraEntity.getPosition();
        const rigUp = getRigUp(this.cameraEntity, new Vec3());
        const fwd = this.cameraEntity.forward.clone();
        fwd.addScaled(rigUp, -fwd.dot(rigUp));
        if (fwd.lengthSq() < 1e-6) fwd.copy(this.cameraEntity.forward).normalize();
        else fwd.normalize();

        const dist = 1.42 * rigScale;
        this.rootEntity.setPosition(
            camPos.x + fwd.x * dist - rigUp.x * 0.03 * rigScale,
            camPos.y + fwd.y * dist - rigUp.y * 0.03 * rigScale,
            camPos.z + fwd.z * dist - rigUp.z * 0.03 * rigScale
        );

        tmpToCam.sub2(camPos, this.rootEntity.getPosition()).normalize();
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
        this.rootEntity.setRotation(tmpRot);
    }

    private intersectPlane(
        rayOrigin: Vec3,
        rayDir: Vec3,
        w: number,
        h: number
    ): { canvasX: number; canvasY: number; worldPoint: Vec3 } | null {
        if (!this.rootEntity) return null;
        tmpInvMat.copy(this.rootEntity.getWorldTransform()).invert();
        const lo = tmpInvMat.transformPoint(rayOrigin, new Vec3());
        const ld = tmpInvMat.transformVector(rayDir, new Vec3());
        if (Math.abs(ld.z) < 1e-5) return null;
        const t = -lo.z / ld.z;
        if (t <= 0 || t > 18 * Math.max(1e-4, w)) return null;
        const lx = lo.x + ld.x * t;
        const ly = lo.y + ld.y * t;
        if (Math.abs(lx) > w * 0.5 || Math.abs(ly) > h * 0.5) return null;
        tmpHit.copy(rayDir).mulScalar(t).add(rayOrigin);
        return {
            canvasX: ((lx / w) + 0.5) * HELP_W,
            canvasY: (0.5 - (ly / h)) * HELP_H,
            worldPoint: tmpHit
        };
    }

    private findHitbox(x: number, y: number): string | null {
        for (let i = this.hitboxes.length - 1; i >= 0; i--) {
            const b = this.hitboxes[i];
            if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b.id;
        }
        return null;
    }

    private render(lang: XrLang, dominantHand: XrDominantHand, accent: string) {
        const ctx = this.ctx;
        if (!ctx) return;
        const tr = (ru: string, en: string, zh: string) => xrText(lang, ru, en, zh);
        this.hitboxes = [];
        ctx.clearRect(0, 0, HELP_W, HELP_H);

        // Outer shell.
        drawRoundedRect(ctx, 6, 6, HELP_W - 12, HELP_H - 12, 24);
        ctx.fillStyle = BG_SHELL;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = BORDER;
        ctx.stroke();

        // Header bar.
        ctx.save();
        drawRoundedRect(ctx, 6, 6, HELP_W - 12, 80, 24);
        ctx.clip();
        ctx.fillStyle = BG_HEADER;
        ctx.fillRect(6, 6, HELP_W - 12, 80);
        ctx.restore();

        drawRoundedRect(ctx, 28, 28, 7, 34, 3);
        ctx.fillStyle = accent;
        ctx.fill();

        ctx.font = '700 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tr('Как управлять в VR', 'VR Controls Guide', 'VR 操作指南'), 48, 45);

        // Tabs: Controllers | Hands.
        this.drawBtn(ctx, 'tab-ctrl', 410, 22, 220, 46, tr('Контроллеры', 'Controllers', '手柄控制'), this.activeTab === 'controllers', accent, () => {
            this.activeTab = 'controllers';
        });
        this.drawBtn(ctx, 'tab-hands', 642, 22, 220, 46, tr('Руки (жесты)', 'Hand Tracking', '手势追踪'), this.activeTab === 'hands', accent, () => {
            this.activeTab = 'hands';
        });
        this.drawBtn(ctx, 'close', HELP_W - 76, 22, 50, 46, '✕', false, accent, () => this.close());

        if (this.activeTab === 'controllers') {
            this.renderControllersTab(ctx, lang, dominantHand, accent);
        } else {
            this.renderHandsTab(ctx, lang, dominantHand, accent);
        }

        // Footer bar showing active handedness + quick toggle.
        const footerY = HELP_H - 68;
        ctx.fillStyle = BORDER;
        ctx.fillRect(28, footerY - 12, HELP_W - 56, 2);

        const handText = dominantHand === 'left' ?
            tr('Режим: Левша (зеркально)', 'Mode: Left-Handed (mirrored)', '模式：左手习惯（镜像）') :
            tr('Режим: Правша (стандарт)', 'Mode: Right-Handed (default)', '模式：右手习惯（默认）');
        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK_DIM;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(handText, 32, footerY + 22);

        this.drawBtn(
            ctx,
            'swap-hand',
            HELP_W - 290,
            footerY,
            260,
            44,
            tr('Поменять руку', 'Swap Hand', '切换左右手'),
            false,
            accent,
            () => this.observer.set('xr.dominantHand', dominantHand === 'left' ? 'right' : 'left')
        );

        if (this.cursorX >= 0 && this.cursorY >= 0) {
            ctx.beginPath();
            ctx.arc(this.cursorX, this.cursorY, 11, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = accent;
            ctx.stroke();
        }
    }

    private renderControllersTab(
        ctx: CanvasRenderingContext2D,
        lang: XrLang,
        dominantHand: XrDominantHand,
        accent: string
    ) {
        const tr = (ru: string, en: string, zh: string) => xrText(lang, ru, en, zh);
        const leftIsAim = dominantHand === 'left';

        const leftCx = 355;
        const rightCx = HELP_W - 355;
        const ctrlCy = 385;

        // Subtle IKEA step titles above each controller.
        ctx.font = '700 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK_DIM;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
            `${tr('ЛЕВЫЙ', 'LEFT', '左手柄')} · ${leftIsAim ? tr('ПРИЦЕЛ И ПОВОРОТ', 'AIM & TURN', '瞄准与转向') : tr('ХОДЬБА И МЕНЮ', 'WALK & MENU', '移动与菜单')}`,
            leftCx,
            132
        );
        ctx.fillText(
            `${tr('ПРАВЫЙ', 'RIGHT', '右手柄')} · ${leftIsAim ? tr('ХОДЬБА И МЕНЮ', 'WALK & MENU', '移动与菜单') : tr('ПРИЦЕЛ И ПОВОРОТ', 'AIM & TURN', '瞄准与转向')}`,
            rightCx,
            132
        );

        drawTouchPlusController(ctx, leftCx, ctrlCy, 'left', accent);
        drawTouchPlusController(ctx, rightCx, ctrlCy, 'right', accent);

        // Callouts for Left controller (pointing outward to left margin x=255).
        if (!leftIsAim) {
            drawCallout(ctx, leftCx + 14, ctrlCy - 36, 250, 250, 'left', tr('Стик — Ходьба', 'Stick — Walk', '摇杆 — 移动'), tr('Клик стика — бег ×2.2', 'Click stick — sprint ×2.2', '按下加速 ×2.2'), accent);
            drawCallout(ctx, leftCx - 18, ctrlCy - 6, 250, 350, 'left', tr('X — Меню', 'X — Menu', 'X — 菜单'), tr('Показать / скрыть панель', 'Show / hide VR panel', '显示 / 隐藏面板'), accent);
            drawCallout(ctx, leftCx - 22, ctrlCy - 38, 250, 445, 'left', tr('Y — Выйти из VR', 'Y — Exit VR', 'Y — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, leftCx, ctrlCy + 110, 250, 540, 'left', tr('Взгляд вниз — Карта', 'Look down — Map', '低头 — 地图'), tr('Клик по точке = телепорт', 'Click pin to teleport', '点击标记传送'), accent);
        } else {
            drawCallout(ctx, leftCx + 10, ctrlCy - 86, 250, 240, 'left', tr('Триггер — Телепорт / Клик', 'Trigger — Teleport / Click', '扳机 — 传送 / 点击'), tr('Удерживать для дуги', 'Hold to aim teleport arc', '按住瞄准传送'), accent);
            drawCallout(ctx, leftCx + 14, ctrlCy - 36, 250, 340, 'left', tr('Стик — Поворот', 'Stick — Turn', '摇杆 — 转向'), tr('Плавный или шаговый', 'Smooth or snap turning', '平滑或分段转向'), accent);
            drawCallout(ctx, leftCx - 22, ctrlCy - 38, 250, 445, 'left', tr('Y — Выйти из VR', 'Y — Exit VR', 'Y — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, leftCx, ctrlCy + 110, 250, 540, 'left', tr('Клик по маркеру POI', 'Click POI Pin', '点击导览点'), tr('Открыть карточку / телепорт', 'Open info card / teleport', '打开卡片 / 传送'), accent);
        }

        // Callouts for Right controller (pointing outward to right margin x=HELP_W-255).
        if (!leftIsAim) {
            drawCallout(ctx, rightCx - 10, ctrlCy - 86, HELP_W - 250, 240, 'right', tr('Триггер — Телепорт / Клик', 'Trigger — Teleport / Click', '扳机 — 传送 / 点击'), tr('Удерживать для дуги', 'Hold to aim teleport arc', '按住瞄准传送'), accent);
            drawCallout(ctx, rightCx - 14, ctrlCy - 36, HELP_W - 250, 340, 'right', tr('Стик — Поворот', 'Stick — Turn', '摇杆 — 转向'), tr('Плавный или шаговый', 'Smooth or snap turning', '平滑或分段转向'), accent);
            drawCallout(ctx, rightCx + 22, ctrlCy - 38, HELP_W - 250, 445, 'right', tr('B — Выйти из VR', 'B — Exit VR', 'B — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, rightCx, ctrlCy + 110, HELP_W - 250, 540, 'right', tr('Клик по маркеру POI', 'Click POI Pin', '点击导览点'), tr('Открыть карточку / телепорт', 'Open info card / teleport', '打开卡片 / 传送'), accent);
        } else {
            drawCallout(ctx, rightCx - 14, ctrlCy - 36, HELP_W - 250, 250, 'right', tr('Стик — Ходьба', 'Stick — Walk', '摇杆 — 移动'), tr('Клик стика — бег ×2.2', 'Click stick — sprint ×2.2', '按下加速 ×2.2'), accent);
            drawCallout(ctx, rightCx + 18, ctrlCy - 6, HELP_W - 250, 350, 'right', tr('A — Меню', 'A — Menu', 'A — 菜单'), tr('Показать / скрыть панель', 'Show / hide VR panel', '显示 / 隐藏面板'), accent);
            drawCallout(ctx, rightCx + 22, ctrlCy - 38, HELP_W - 250, 445, 'right', tr('B — Выйти из VR', 'B — Exit VR', 'B — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, rightCx, ctrlCy + 110, HELP_W - 250, 540, 'right', tr('Взгляд вниз — Карта', 'Look down — Map', '低头 — 地图'), tr('Клик по точке = телепорт', 'Click pin to teleport', '点击标记传送'), accent);
        }
    }

    private renderHandsTab(
        ctx: CanvasRenderingContext2D,
        lang: XrLang,
        dominantHand: XrDominantHand,
        accent: string
    ) {
        const tr = (ru: string, en: string, zh: string) => xrText(lang, ru, en, zh);
        const menuHand = dominantHand === 'left' ? tr('правое запястье', 'right wrist', '右手腕') : tr('левое запястье', 'left wrist', '左手腕');
        const pokeHand = dominantHand === 'left' ? tr('левый палец', 'left finger', '左手食指') : tr('правый палец', 'right finger', '右手食指');

        const padX = 32;
        const gap = 18;
        const cardW3 = (HELP_W - padX * 2 - gap * 2) / 3;
        const cardH = 212;
        const y1 = 122;
        const y2 = y1 + cardH + gap;

        drawHandGestureCard(
            ctx, padX, y1, cardW3, cardH, 'wrist',
            tr('1. Меню «как часы»', '1. Wrist-Watch Menu', '1. 手腕菜单'),
            tr(`Посмотрите на ${menuHand}`, `Glance at ${menuHand}`, `看一眼${menuHand}`),
            accent
        );
        drawHandGestureCard(
            ctx, padX + cardW3 + gap, y1, cardW3, cardH, 'poke',
            tr('2. Нажатие пальцем', '2. Direct Finger Poke', '2. 手指直触'),
            tr(`Касайтесь кнопок (${pokeHand})`, `Tap buttons (${pokeHand})`, `用${pokeHand}点击按钮`),
            accent
        );
        drawHandGestureCard(
            ctx, padX + (cardW3 + gap) * 2, y1, cardW3, cardH, 'map',
            tr('3. Карта под ногами', '3. Look-Down Map', '3. 低头看地图'),
            tr('Опустите голову вниз', 'Tilt head down to open', '低头打开地形地图'),
            accent
        );

        const cardW2 = (HELP_W - padX * 2 - gap) / 2;
        drawHandGestureCard(
            ctx, padX, y2, cardW2, cardH, 'swipe-turn',
            tr('4. Поворот ◀ ▶ (микрожест Meta)', '4. Snap Turn ◀ ▶ (Meta Microgesture)', '4. 转向 ◀ ▶（Meta 微手势）'),
            tr('Свайп большим пальцем влево/вправо по фаланге', 'Swipe thumb left/right on index finger', '拇指沿食指左右轻滑'),
            accent
        );
        drawHandGestureCard(
            ctx, padX + cardW2 + gap, y2, cardW2, cardH, 'swipe-walk',
            tr('5. Шаг ▲ ▼ (микрожест Meta)', '5. Step ▲ ▼ (Meta Microgesture)', '5. 前进/后退 ▲ ▼（Meta 微手势）'),
            tr('Свайп большим пальцем вперёд/назад по фаланге', 'Swipe thumb forward/back on index finger', '拇指沿食指前后轻滑'),
            accent
        );
    }

    private drawBtn(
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
        const hovered = this.hoveredId === id;
        drawRoundedRect(ctx, x, y, w, h, 12);
        ctx.fillStyle = active ? accent : (hovered ? BG_HOVER : BG_BTN);
        ctx.fill();
        if (hovered) {
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = active ? '#ffffff' : accent;
            ctx.stroke();
        }

        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + w * 0.5, y + h * 0.5 + 1);

        this.hitboxes.push({ id, x, y, w, h, onClick });
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.rootEntity?.destroy();
        this.material?.destroy();
        this.texture?.destroy();
        if (this.layer && this.ownsLayer) {
            const cam = this.cameraEntity.camera;
            if (cam) {
                cam.layers = cam.layers.filter(id => id !== this.layer!.id);
            }
            this.app.scene.layers.remove(this.layer);
        }
        this.layer = null;
    }
}
