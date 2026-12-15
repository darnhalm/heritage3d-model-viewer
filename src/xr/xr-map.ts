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
    type BoundingBox
} from 'playcanvas';

import type { WalkSurfaceProbeFn } from './xr-teleport';

const MAP_CANVAS_SIZE = 640;
const MAP_WORLD_WIDTH_M = 0.44;
// Head pitch thresholds (camera.forward.y): ~-0.76 ≈ looking down 50°+.
const LOOK_DOWN_SHOW_Y = -0.75;
const LOOK_DOWN_HIDE_Y = -0.58;
const GRID_RES = 22;
const RAYS_PER_FRAME = 32;
const MAX_TRAIL_POINTS = 160;

const PCUI_BG_DARKEST = '#202020';
const PCUI_BG_DARK = '#282828';
const PCUI_BORDER = '#3c3c3c';
const PCUI_TEXT_PRIMARY = '#ffffff';
const PCUI_TEXT_SECONDARY = '#aaaaaa';
const PCUI_DEFAULT_ACCENT = '#ff3300';

const DOWN = new Vec3(0, -1, 0);
const tmpProbeOrigin = new Vec3();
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
 * Automatically appears in front of the user when tilting the head far downward,
 * rendering a real sampled topographic footprint, walked trail, POI markers, and live heading.
 */
export class XrLookDownMap {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly layer: Layer;

    private readonly rootEntity: Entity;

    private readonly quadEntity: Entity;

    private readonly canvas: HTMLCanvasElement;

    private readonly ctx: CanvasRenderingContext2D;

    private readonly texture: Texture;

    private readonly material: StandardMaterial;

    private enabled = true;

    private shown = false;

    private mapMinX = -10;

    private mapMaxX = 10;

    private mapMinZ = -10;

    private mapMaxZ = 10;

    private mapMinY = 0;

    private mapMaxY = 1;

    private heightSamples: Float32Array = new Float32Array(GRID_RES * GRID_RES);

    private sampleCursor = 0;

    private sampledAny = false;

    private trail: Array<{ x: number; z: number }> = [];

    private lastDrawTime = 0;

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;

        this.layer = new Layer({
            name: 'XrLookDownMap',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.layer);

        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        this.canvas = document.createElement('canvas');
        this.canvas.width = MAP_CANVAS_SIZE;
        this.canvas.height = MAP_CANVAS_SIZE;
        const ctx = this.canvas.getContext('2d');
        if (!ctx) throw new Error('Failed to create 2D context for XR look-down map.');
        this.ctx = ctx;

        this.texture = new Texture(app.graphicsDevice, {
            name: 'XrLookDownMapTexture',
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
        this.texture.setSource(this.canvas);

        this.material = new StandardMaterial();
        this.material.name = 'XrLookDownMapMaterial';
        this.material.useLighting = false;
        this.material.useSkybox = false;
        this.material.useFog = false;
        this.material.useTonemap = false;
        this.material.diffuse = new Color(0, 0, 0);
        this.material.emissive = new Color(1, 1, 1);
        this.material.emissiveMap = this.texture;
        this.material.opacityMap = this.texture;
        this.material.opacityMapChannel = 'a';
        this.material.opacity = 0.96;
        this.material.blendType = BLEND_NORMAL;
        this.material.depthTest = false;
        this.material.depthWrite = false;
        this.material.cull = CULLFACE_NONE;
        this.material.update();

        this.rootEntity = new Entity('XrLookDownMapRoot');
        this.quadEntity = new Entity('XrLookDownMapQuad');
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

        for (const mi of this.quadEntity.render?.meshInstances ?? []) {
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
     * Initialize map bounds and reset breadcrumb trail & relief sampling on XR start.
     *
     * @param bounds - Current scene bounding box.
     */
    prepare(bounds: BoundingBox) {
        const min = bounds.getMin();
        const max = bounds.getMax();
        const spanX = Math.max(1, max.x - min.x);
        const spanZ = Math.max(1, max.z - min.z);
        const halfSpan = Math.max(spanX, spanZ) * 0.56;
        const cx = (min.x + max.x) * 0.5;
        const cz = (min.z + max.z) * 0.5;

        this.mapMinX = cx - halfSpan;
        this.mapMaxX = cx + halfSpan;
        this.mapMinZ = cz - halfSpan;
        this.mapMaxZ = cz + halfSpan;
        this.mapMinY = min.y;
        this.mapMaxY = Math.max(min.y + 0.1, max.y);

        this.heightSamples.fill(Number.NaN);
        this.sampleCursor = 0;
        this.sampledAny = false;
        this.trail = [];
        this.shown = false;
        this.rootEntity.enabled = false;
    }

    reset() {
        this.shown = false;
        this.rootEntity.enabled = false;
        this.trail = [];
    }

    /**
     * Incrementally sample terrain footprint, record walked trail, and display map when looking down.
     *
     * @param allowDisplay - True in VR mode when menu is not blocking the view.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     * @param rigScale - Active XR rig scale (scene units per physical meter).
     * @param probeSurface - Surface raycast function for topographic relief sampling.
     */
    update(
        allowDisplay: boolean,
        metersPerSceneUnit: number,
        rigScale: number,
        probeSurface: WalkSurfaceProbeFn
    ) {
        if (this.disposed) return;

        // Incremental topographic relief sampling (~32 rays/frame for ~15 frames).
        if (this.sampleCursor < GRID_RES * GRID_RES) {
            const topY = this.mapMaxY + Math.max(2, (this.mapMaxY - this.mapMinY) * 0.25);
            const maxDrop = (topY - this.mapMinY) + 10;
            const end = Math.min(GRID_RES * GRID_RES, this.sampleCursor + RAYS_PER_FRAME);
            for (let idx = this.sampleCursor; idx < end; idx++) {
                const gx = idx % GRID_RES;
                const gz = Math.floor(idx / GRID_RES);
                const wx = this.mapMinX + ((gx + 0.5) / GRID_RES) * (this.mapMaxX - this.mapMinX);
                const wz = this.mapMinZ + ((gz + 0.5) / GRID_RES) * (this.mapMaxZ - this.mapMinZ);
                tmpProbeOrigin.set(wx, topY, wz);
                const hit = probeSurface(tmpProbeOrigin, DOWN, maxDrop);
                if (hit) {
                    this.heightSamples[idx] = hit.point.y;
                    this.sampledAny = true;
                }
            }
            this.sampleCursor = end;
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
        this.quadEntity.setLocalScale(w, 1, w);

        // Redraw map at ~15 Hz while visible to keep Quest 3 GPU overhead negligible.
        const now = performance.now();
        if (now - this.lastDrawTime >= 66) {
            this.lastDrawTime = now;
            this.renderMap(tmpHeadPos, tmpFlatFwd, metersPerSceneUnit);
            this.texture.upload();
        }
    }

    private worldToMap(wx: number, wz: number, pad: number, inner: number): { x: number; y: number } {
        const u = (wx - this.mapMinX) / Math.max(1e-5, this.mapMaxX - this.mapMinX);
        const v = (wz - this.mapMinZ) / Math.max(1e-5, this.mapMaxZ - this.mapMinZ);
        return {
            x: pad + Math.max(0, Math.min(1, u)) * inner,
            y: pad + Math.max(0, Math.min(1, v)) * inner
        };
    }

    private renderMap(headPos: Vec3, flatFwd: Vec3, metersPerSceneUnit: number) {
        const ctx = this.ctx;
        const ru = this.observer.get('ui.language') !== 'en';
        const accent = parseAccent(this.observer.get('theme.primaryColor'));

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
        ctx.fillRect(10, 10, MAP_CANVAS_SIZE - 20, 46);
        ctx.fillStyle = accent;
        ctx.fillRect(22, 22, 6, 22);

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

        // Map viewport area.
        const pad = 28;
        const topOffset = 66;
        const inner = MAP_CANVAS_SIZE - pad * 2 - 44;
        const mapLeft = (MAP_CANVAS_SIZE - inner) * 0.5;
        const mapTop = topOffset;

        ctx.fillStyle = '#181818';
        ctx.fillRect(mapLeft, mapTop, inner, inner);

        // Draw sampled topographic relief footprint.
        if (this.sampledAny) {
            const cell = inner / GRID_RES;
            const yRange = Math.max(0.1, this.mapMaxY - this.mapMinY);
            for (let gz = 0; gz < GRID_RES; gz++) {
                for (let gx = 0; gx < GRID_RES; gx++) {
                    const h = this.heightSamples[gz * GRID_RES + gx];
                    if (!Number.isFinite(h)) continue;
                    const t = Math.max(0, Math.min(1, (h - this.mapMinY) / yRange));
                    const shade = Math.round(48 + t * 72);
                    ctx.fillStyle = `rgb(${shade}, ${shade + 4}, ${shade + 8})`;
                    ctx.fillRect(mapLeft + gx * cell, mapTop + gz * cell, cell + 0.8, cell + 0.8);
                }
            }
        }

        // Subtle tactical grid lines.
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.lineWidth = 1;
        for (let i = 1; i < 6; i++) {
            const p = (i / 6) * inner;
            ctx.beginPath();
            ctx.moveTo(mapLeft + p, mapTop);
            ctx.lineTo(mapLeft + p, mapTop + inner);
            ctx.moveTo(mapLeft, mapTop + p);
            ctx.lineTo(mapLeft + inner, mapTop + p);
            ctx.stroke();
        }

        // Border around map plot.
        ctx.strokeStyle = PCUI_BORDER;
        ctx.lineWidth = 2;
        ctx.strokeRect(mapLeft, mapTop, inner, inner);

        // Compass labels (N / S / E / W).
        ctx.font = '700 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = PCUI_TEXT_SECONDARY;
        ctx.textAlign = 'center';
        ctx.fillText('N', mapLeft + inner * 0.5, mapTop + 16);
        ctx.fillText('S', mapLeft + inner * 0.5, mapTop + inner - 14);
        ctx.fillText('W', mapLeft + 16, mapTop + inner * 0.5);
        ctx.fillText('E', mapLeft + inner - 16, mapTop + inner * 0.5);

        // Walked breadcrumb trail.
        if (this.trail.length > 1) {
            ctx.beginPath();
            for (let i = 0; i < this.trail.length; i++) {
                const pt = this.worldToMap(this.trail[i].x, this.trail[i].z, 0, inner);
                const px = mapLeft + pt.x;
                const py = mapTop + pt.y;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
            ctx.lineWidth = 3;
            ctx.stroke();
        }

        // Numbered POI pins if present.
        try {
            const raw = this.observer.get('poi.list');
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed)) {
                for (let i = 0; i < parsed.length; i++) {
                    const item = parsed[i] as { position?: unknown; number?: unknown };
                    const p = Array.isArray(item?.position) ? item.position : null;
                    if (!p || p.length < 3) continue;
                    const wx = Number(p[0]);
                    const wz = Number(p[2]);
                    if (!Number.isFinite(wx) || !Number.isFinite(wz)) continue;
                    const mp = this.worldToMap(wx, wz, 0, inner);
                    const px = mapLeft + mp.x;
                    const py = mapTop + mp.y;

                    ctx.beginPath();
                    ctx.arc(px, py, 10, 0, Math.PI * 2);
                    ctx.fillStyle = PCUI_BG_DARK;
                    ctx.fill();
                    ctx.lineWidth = 2.5;
                    ctx.strokeStyle = '#ffffff';
                    ctx.stroke();

                    ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
                    ctx.fillStyle = '#ffffff';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(String(Number(item.number) || i + 1), px, py + 1);
                }
            }
        } catch {
            // Ignore malformed POI list.
        }

        // Live player marker + directional FOV cone.
        const player = this.worldToMap(headPos.x, headPos.z, 0, inner);
        const px = mapLeft + player.x;
        const py = mapTop + player.y;
        const angle = Math.atan2(flatFwd.z, flatFwd.x);

        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(angle);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, 42, -0.45, 0.45);
        ctx.closePath();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
        ctx.fill();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(px, py, 9, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.rootEntity.destroy();
        this.material.destroy();
        this.texture.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.app.scene.layers.remove(this.layer);
    }
}
