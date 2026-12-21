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

type HelpArtKey = 'controllers' | 'handsBasics' | 'handsMicro';

const HELP_ART_URLS: Record<HelpArtKey, string> = {
    controllers: './static/xr-help/controllers.jpg',
    handsBasics: './static/xr-help/hands-basics.jpg',
    handsMicro: './static/xr-help/hands-micro.jpg'
};

type CropRect = {
    u0: number;
    v0: number;
    u1: number;
    v1: number;
};

/**
 * Draw a cropped region from a dark-backdrop technical illustration into a destination box
 * while preserving exact aspect ratio and blending seamlessly into dark panels via `lighten`.
 *
 * @param ctx - 2D canvas context.
 * @param img - Loaded HTMLImageElement.
 * @param crop - Normalized source crop rect (`0..1`).
 * @param dx - Destination box X.
 * @param dy - Destination box Y.
 * @param dw - Destination box width.
 * @param dh - Destination box height.
 * @param flipX - Optional horizontal mirror (e.g. for left-handed wrist illustration).
 */
const drawTechnicalArt = (
    ctx: CanvasRenderingContext2D,
    img: HTMLImageElement,
    crop: CropRect,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    flipX = false
) => {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    if (iw <= 0 || ih <= 0) return;

    const sx = crop.u0 * iw;
    const sy = crop.v0 * ih;
    const sw = (crop.u1 - crop.u0) * iw;
    const sh = (crop.v1 - crop.v0) * ih;
    if (sw <= 0 || sh <= 0) return;

    const scale = Math.min(dw / sw, dh / sh);
    const rw = sw * scale;
    const rh = sh * scale;
    const rx = dx + (dw - rw) * 0.5;
    const ry = dy + (dh - rh) * 0.5;

    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy, dw, dh);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighten';
    if (flipX) {
        ctx.translate(rx + rw, ry);
        ctx.scale(-1, 1);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, rw, rh);
    } else {
        ctx.drawImage(img, sx, sy, sw, sh, rx, ry, rw, rh);
    }
    ctx.restore();
};

const drawArtCard = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    img: HTMLImageElement | null,
    crop: CropRect,
    title: string,
    caption: string,
    flipX = false
) => {
    drawRoundedRect(ctx, x, y, w, h, 16);
    ctx.fillStyle = BG_CARD;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = BORDER;
    ctx.stroke();

    if (img && img.complete && img.naturalWidth > 0) {
        drawTechnicalArt(ctx, img, crop, x + 8, y + 6, w - 16, h - 72, flipX);
    }

    const cx = x + w * 0.5;
    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = INK;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, cx, y + h - 48);

    ctx.font = '500 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = INK_DIM;
    ctx.fillText(caption, cx, y + h - 22);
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

    private readonly artImages: Record<HelpArtKey, HTMLImageElement | null> = {
        controllers: null,
        handsBasics: null,
        handsMicro: null
    };

    private artVersion = 0;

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
        const key = `${this.activeTab}|${lang}|${dominantHand}|${accent}|${this.hoveredId ?? ''}|${cursorKey}|${this.artVersion}`;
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

        this.loadArtImages();
    }

    private loadArtImages() {
        for (const key of ['controllers', 'handsBasics', 'handsMicro'] as const) {
            const img = new Image();
            img.decoding = 'async';
            img.onload = () => {
                if (this.disposed) return;
                this.artVersion++;
            };
            img.src = HELP_ART_URLS[key];
            this.artImages[key] = img;
        }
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
            this.renderHandsTab(ctx, lang, dominantHand);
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

        const crop: CropRect = { u0: 0.21, v0: 0.11, u1: 0.79, v1: 0.89 };
        const artX = 264;
        const artY = 160;
        const artW = 496;
        const artH = 375;

        const pt = (u: number, v: number): [number, number] => [
            artX + ((u - crop.u0) / (crop.u1 - crop.u0)) * artW,
            artY + ((v - crop.v0) / (crop.v1 - crop.v0)) * artH
        ];

        const [leftCenterX] = pt(0.36, 0.5);
        const [rightCenterX] = pt(0.64, 0.5);

        // Clean IKEA step titles above each physical controller.
        ctx.font = '700 17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = INK_DIM;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
            `${tr('ЛЕВЫЙ', 'LEFT', '左手柄')} · ${leftIsAim ? tr('ПРИЦЕЛ И ПОВОРОТ', 'AIM & TURN', '瞄准与转向') : tr('ХОДЬБА И МЕНЮ', 'WALK & MENU', '移动与菜单')}`,
            leftCenterX,
            126
        );
        ctx.fillText(
            `${tr('ПРАВЫЙ', 'RIGHT', '右手柄')} · ${leftIsAim ? tr('ХОДЬБА И МЕНЮ', 'WALK & MENU', '移动与菜单') : tr('ПРИЦЕЛ И ПОВОРОТ', 'AIM & TURN', '瞄准与转向')}`,
            rightCenterX,
            126
        );

        const ctrlImg = this.artImages.controllers;
        if (ctrlImg && ctrlImg.complete && ctrlImg.naturalWidth > 0) {
            drawTechnicalArt(ctx, ctrlImg, crop, artX, artY, artW, artH);
        }

        // Exact real-hardware Quest 3 Touch Plus anchor coordinates on `controllers.jpg`:
        // Left: Stick (upper-left), Y (upper-inner), X (lower-inner), Trigger (top edge), Grip (inner handle).
        const [lTrigX, lTrigY] = pt(0.368, 0.165);
        const [lStickX, lStickY] = pt(0.302, 0.285);
        const [lYX, lYY] = pt(0.365, 0.285);
        const [lXX, lXY] = pt(0.339, 0.358);
        const [lGripX, lGripY] = pt(0.402, 0.525);
        const [lBotX, lBotY] = pt(0.360, 0.750);

        // Right (exact mirror): Stick (upper-right), B (upper-inner), A (lower-inner), Trigger, Grip.
        const [rTrigX, rTrigY] = pt(0.632, 0.165);
        const [rStickX, rStickY] = pt(0.698, 0.285);
        const [rBX, rBY] = pt(0.635, 0.285);
        const [rAX, rAY] = pt(0.661, 0.358);
        const [rGripX, rGripY] = pt(0.598, 0.525);
        const [rBotX, rBotY] = pt(0.640, 0.750);

        // Left controller callouts (strictly top-to-bottom so leader lines never cross).
        if (!leftIsAim) {
            drawCallout(ctx, lStickX, lStickY, 250, 228, 'left', tr('Стик — Ходьба', 'Stick — Walk', '摇杆 — 移动'), tr('Клик стика — бег ×2.2', 'Click stick — sprint ×2.2', '按下加速 ×2.2'), accent);
            drawCallout(ctx, lYX, lYY, 250, 326, 'left', tr('Y — Выйти из VR', 'Y — Exit VR', 'Y — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, lXX, lXY, 250, 424, 'left', tr('X — Меню', 'X — Menu', 'X — 菜单'), tr('Показать / скрыть панель', 'Show / hide VR panel', '显示 / 隐藏面板'), accent);
            drawCallout(ctx, lBotX, lBotY, 250, 526, 'left', tr('Взгляд вниз — Карта', 'Look down — Map', '低头 — 地图'), tr('Клик по точке = телепорт', 'Click pin to teleport', '点击标记传送'), accent);
        } else {
            drawCallout(ctx, lTrigX, lTrigY, 250, 224, 'left', tr('Триггер — Телепорт / Клик', 'Trigger — Teleport / Click', '扳机 — 传送 / 点击'), tr('Удерживать для дуги', 'Hold to aim teleport arc', '按住瞄准传送'), accent);
            drawCallout(ctx, lStickX, lStickY, 250, 324, 'left', tr('Стик — Поворот', 'Stick — Turn', '摇杆 — 转向'), tr('Плавный или шаговый', 'Smooth or snap turning', '平滑或分段转向'), accent);
            drawCallout(ctx, lYX, lYY, 250, 424, 'left', tr('Y — Выйти из VR', 'Y — Exit VR', 'Y — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, lGripX, lGripY, 250, 526, 'left', tr('Хват — Замкнуть область', 'Grip — Close Polygon', '握持 — 闭合区域'), tr('В режиме разметки модели', 'While drawing surface markup', '在标注模式下闭合多边形'), accent);
        }

        // Right controller callouts (strictly top-to-bottom).
        if (!leftIsAim) {
            drawCallout(ctx, rTrigX, rTrigY, HELP_W - 250, 224, 'right', tr('Триггер — Телепорт / Клик', 'Trigger — Teleport / Click', '扳机 — 传送 / 点击'), tr('Удерживать для дуги', 'Hold to aim teleport arc', '按住瞄准传送'), accent);
            drawCallout(ctx, rStickX, rStickY, HELP_W - 250, 324, 'right', tr('Стик — Поворот', 'Stick — Turn', '摇杆 — 转向'), tr('Плавный или шаговый', 'Smooth or snap turning', '平滑或分段转向'), accent);
            drawCallout(ctx, rBX, rBY, HELP_W - 250, 424, 'right', tr('B — Выйти из VR', 'B — Exit VR', 'B — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, rGripX, rGripY, HELP_W - 250, 526, 'right', tr('Хват — Замкнуть область', 'Grip — Close Polygon', '握持 — 闭合区域'), tr('В режиме разметки модели', 'While drawing surface markup', '在标注模式下闭合多边形'), accent);
        } else {
            drawCallout(ctx, rStickX, rStickY, HELP_W - 250, 228, 'right', tr('Стик — Ходьба', 'Stick — Walk', '摇杆 — 移动'), tr('Клик стика — бег ×2.2', 'Click stick — sprint ×2.2', '按下加速 ×2.2'), accent);
            drawCallout(ctx, rBX, rBY, HELP_W - 250, 326, 'right', tr('B — Выйти из VR', 'B — Exit VR', 'B — 退出 VR'), tr('Возврат в обычный плеер', 'Return to 2D viewer', '返回普通视图'), accent);
            drawCallout(ctx, rAX, rAY, HELP_W - 250, 424, 'right', tr('A — Меню', 'A — Menu', 'A — 菜单'), tr('Показать / скрыть панель', 'Show / hide VR panel', '显示 / 隐藏面板'), accent);
            drawCallout(ctx, rBotX, rBotY, HELP_W - 250, 526, 'right', tr('Взгляд вниз — Карта', 'Look down — Map', '低头 — 地图'), tr('Клик по точке = телепорт', 'Click pin to teleport', '点击标记传送'), accent);
        }
    }

    private renderHandsTab(
        ctx: CanvasRenderingContext2D,
        lang: XrLang,
        dominantHand: XrDominantHand
    ) {
        const tr = (ru: string, en: string, zh: string) => xrText(lang, ru, en, zh);
        const leftIsAim = dominantHand === 'left';
        const menuHand = leftIsAim ? tr('правое запястье', 'right wrist', '右手腕') : tr('левое запястье', 'left wrist', '左手腕');
        const pokeHand = leftIsAim ? tr('левый палец', 'left finger', '左手食指') : tr('правый палец', 'right finger', '右手食指');

        const padX = 30;
        const gap = 16;
        const cardW3 = (HELP_W - padX * 2 - gap * 2) / 3;
        const cardH = 224;
        const y1 = 114;
        const y2 = y1 + cardH + gap;

        const basicsImg = this.artImages.handsBasics;
        const microImg = this.artImages.handsMicro;

        drawArtCard(
            ctx, padX, y1, cardW3, cardH, basicsImg,
            { u0: 0.03, v0: 0.24, u1: 0.34, v1: 0.74 },
            tr('1. Меню «как часы»', '1. Wrist-Watch Menu', '1. 手腕菜单'),
            tr(`Посмотрите на ${menuHand}`, `Glance at ${menuHand}`, `看一眼${menuHand}`),
            leftIsAim
        );
        drawArtCard(
            ctx, padX + cardW3 + gap, y1, cardW3, cardH, basicsImg,
            { u0: 0.36, v0: 0.24, u1: 0.63, v1: 0.74 },
            tr('2. Нажатие пальцем', '2. Direct Finger Poke', '2. 手指直触'),
            tr(`Касайтесь кнопок (${pokeHand})`, `Tap buttons (${pokeHand})`, `用${pokeHand}点击按钮`),
            leftIsAim
        );
        drawArtCard(
            ctx, padX + (cardW3 + gap) * 2, y1, cardW3, cardH, basicsImg,
            { u0: 0.66, v0: 0.24, u1: 0.96, v1: 0.74 },
            tr('3. Карта под ногами', '3. Look-Down Map', '3. 低头看地图'),
            tr('Опустите голову вниз', 'Tilt head down to open', '低头打开地形地图')
        );

        const cardW2 = (HELP_W - padX * 2 - gap) / 2;
        drawArtCard(
            ctx, padX, y2, cardW2, cardH, microImg,
            { u0: 0.04, v0: 0.14, u1: 0.48, v1: 0.88 },
            tr('4. Поворот ◀ ▶ (микрожест Meta)', '4. Snap Turn ◀ ▶ (Meta Microgesture)', '4. 转向 ◀ ▶（Meta 微手势）'),
            tr('Свайп большим пальцем влево/вправо по фаланге', 'Swipe thumb left/right on index finger', '拇指沿食指左右轻滑')
        );
        drawArtCard(
            ctx, padX + cardW2 + gap, y2, cardW2, cardH, microImg,
            { u0: 0.52, v0: 0.14, u1: 0.96, v1: 0.88 },
            tr('5. Шаг ▲ ▼ (микрожест Meta)', '5. Step ▲ ▼ (Meta Microgesture)', '5. 前进/后退 ▲ ▼（Meta 微手势）'),
            tr('Свайп большим пальцем вперёд/назад по фаланге', 'Swipe thumb forward/back on index finger', '拇指沿食指前后轻滑')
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
