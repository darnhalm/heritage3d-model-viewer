import { PROJECTION_ORTHOGRAPHIC, Vec3, type Entity, type Mat4 } from 'playcanvas';

import type { EmbedImage2dView } from '../embed-scene-view';
import type { OrthoProfile } from '../tiles/ortho-profile';

export type OrthoHudState = {
    zoomPct: number;
    rotation: number;
    fitted: boolean;
    nx: number;
    ny: number;
    nw: number;
    nh: number;
    aspect: number;
};

const normalizeAngle = (deg: number): number => {
    let a = ((deg % 360) + 360) % 360;
    if (a > 180) a -= 360;
    return Math.abs(a) < 1e-6 ? 0 : a;
};

/** The canvas is front-facing. Its two screen axes also define the ray/plane intersection. */
export class OrthoCanvas {
    private readonly abort = new AbortController();

    private readonly pointers = new Map<number, [number, number]>();

    private readonly right: Vec3;

    private readonly up: Vec3;

    private readonly eye: Vec3;

    private readonly width: number;

    private readonly height: number;

    private readonly gsd: number;

    private readonly origin: Vec3;

    private readonly canvas: HTMLCanvasElement;

    private readonly camera: Entity;

    private readonly redraw: () => void;

    private readonly onViewChange?: () => void;

    private readonly resize: ResizeObserver;

    private x = 0;

    private y = 0;

    private fitted = true;

    private half = 1;

    private angle = 0;

    constructor(canvas: HTMLCanvasElement, camera: Entity, profile: OrthoProfile, transform: Mat4, center: Vec3,
        redraw: () => void, canPan: () => boolean, onViewChange?: () => void) {
        this.canvas = canvas;
        this.camera = camera;
        this.redraw = redraw;
        this.onViewChange = onViewChange;
        this.origin = center.clone();
        this.up = transform.transformVector(profile.up);
        this.gsd = profile.gsdMeters * this.up.length();
        this.up.normalize();
        this.width = profile.widthPx * this.gsd;
        this.height = profile.heightPx * this.gsd;
        this.eye = transform.transformVector(profile.normal).normalize();
        this.right = new Vec3().cross(this.up, this.eye).normalize();
        this.eye.mulScalar(Math.max(1, this.width, this.height));
        const { signal } = this.abort;
        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            if (!canPan()) return;
            const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1);
            this.zoom(e.offsetX, e.offsetY, Math.exp(-Math.max(-1, Math.min(1, delta * (e.ctrlKey ? 0.01 : 0.002)))));
        }, { signal, passive: false });
        canvas.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || !canPan() || this.pointers.size >= 2) return;
            this.pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
            canvas.setPointerCapture(e.pointerId);
        }, { signal });
        const release = (e: PointerEvent) => this.pointers.delete(e.pointerId);
        for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
            canvas.addEventListener(event, release, { signal });
        }
        canvas.addEventListener('pointermove', (e) => {
            if (!this.pointers.has(e.pointerId)) return;
            const before = this.gesture();
            this.pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
            const after = this.gesture();
            this.move(before.x, before.y, after.x, after.y, after.span / before.span);
        }, { signal });
        this.resize = new ResizeObserver(() => this.apply());
        this.resize.observe(canvas);
        this.fit();
    }

    private gesture() {
        const [a, b = a] = this.pointers.values();
        return { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, span: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])) };
    }

    private get trig() {
        const rad = this.angle * Math.PI / 180;
        return { cos: Math.cos(rad), sin: Math.sin(rad) };
    }

    private get fitHeight() {
        const { cos, sin } = this.trig;
        const rotatedWidth = this.width * Math.abs(cos) + this.height * Math.abs(sin);
        const rotatedHeight = this.width * Math.abs(sin) + this.height * Math.abs(cos);
        return Math.max(rotatedHeight, rotatedWidth * this.canvas.clientHeight / Math.max(1, this.canvas.clientWidth)) / 2;
    }

    private get nativeHeight() {
        return Math.max(1, this.canvas.height) * this.gsd / 2;
    }

    private apply() {
        if (this.camera.camera?.camera?.xrActive) return;
        if (this.fitted) this.half = this.fitHeight;
        const w = this.half * this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight);
        const { cos, sin } = this.trig;
        const boundX = Math.abs(w * cos) + Math.abs(this.half * sin);
        const boundY = Math.abs(w * sin) + Math.abs(this.half * cos);
        const clamp = (a: number, limit: number) => Math.sign(a) * Math.min(Math.abs(a), Math.max(0, limit));
        this.x = clamp(this.x, this.width / 2 - boundX);
        this.y = clamp(this.y, this.height / 2 - boundY);
        const target = this.origin.clone().addScaled(this.right, this.x).addScaled(this.up, this.y);
        const viewUp = new Vec3().addScaled(this.right, -sin).addScaled(this.up, cos).normalize();
        this.camera.camera.projection = PROJECTION_ORTHOGRAPHIC;
        this.camera.camera.orthoHeight = this.half;
        this.camera.setPosition(target.clone().add(this.eye));
        this.camera.lookAt(target, viewUp);
        this.onViewChange?.();
        this.redraw();
    }

    private move(x: number, y: number, toX: number, toY: number, factor: number) {
        const { clientWidth: w, clientHeight: h } = this.canvas;
        if (!h || !w || !Number.isFinite(factor) || factor <= 0) return;
        const next = Math.min(this.fitHeight, Math.max(this.nativeHeight / 8, this.half / factor));
        const dx = ((2 * x - w) * this.half - (2 * toX - w) * next) / h;
        const dy = ((h - 2 * y) * this.half - (h - 2 * toY) * next) / h;
        const { cos, sin } = this.trig;
        this.x += dx * cos - dy * sin;
        this.y += dx * sin + dy * cos;
        this.half = next;
        this.fitted = next === this.fitHeight;
        this.apply();
    }

    /** Re-apply the 2D orthographic camera pose (e.g. after returning from VR Gallery Wall mode). */
    reapply() {
        this.apply();
    }

    /**
     * World-space plane axes and dimensions for VR Museum Gallery Wall mode.
     *
     * @returns World-space center, orthonormal axes, and dimensions of the 2D painting.
     */
    getGalleryInfo(): { origin: Vec3; right: Vec3; up: Vec3; normal: Vec3; width: number; height: number } {
        return {
            origin: this.origin.clone(),
            right: this.right.clone(),
            up: this.up.clone(),
            normal: this.eye.clone().normalize(),
            width: this.width,
            height: this.height
        };
    }

    zoom(x: number, y: number, factor: number) {
        this.move(x, y, x, y, factor);
    }

    fit() {
        this.x = 0;
        this.y = 0;
        this.fitted = true;
        this.apply();
    }

    reset() {
        this.angle = 0;
        this.fit();
    }

    nativeSize() {
        this.half = this.nativeHeight;
        this.fitted = false;
        this.apply();
    }

    toggleFitNative() {
        if (!this.fitted && Math.abs(this.half - this.nativeHeight) <= this.nativeHeight * 0.02) {
            this.fit();
        } else {
            this.nativeSize();
        }
    }

    get rotation() {
        return this.angle;
    }

    setRotation(deg: number) {
        if (!Number.isFinite(deg)) return;
        this.angle = normalizeAngle(deg);
        this.apply();
    }

    rotateBy(deltaDeg: number) {
        this.setRotation(this.angle + deltaDeg);
    }

    resetRotation() {
        this.setRotation(0);
    }

    panToNormalized(nx: number, ny: number) {
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
        this.x = (Math.min(1, Math.max(0, nx)) - 0.5) * this.width;
        this.y = (0.5 - Math.min(1, Math.max(0, ny))) * this.height;
        this.fitted = false;
        this.apply();
    }

    clampHalfHeight(halfHeight: number) {
        return Math.min(this.fitHeight, Math.max(this.nativeHeight / 8, halfHeight));
    }

    focusWorldPoint(point: Vec3, halfHeight?: number, rotationDeg?: number) {
        if (typeof rotationDeg === 'number' && Number.isFinite(rotationDeg)) {
            this.angle = normalizeAngle(rotationDeg);
        }
        const delta = point.clone().sub(this.origin);
        this.x = delta.dot(this.right);
        this.y = delta.dot(this.up);
        if (typeof halfHeight === 'number' && Number.isFinite(halfHeight) && halfHeight > 0) {
            this.half = this.clampHalfHeight(halfHeight);
            this.fitted = false;
        }
        this.apply();
    }

    getCameraTarget() {
        return this.origin.clone().addScaled(this.right, this.x).addScaled(this.up, this.y);
    }

    /**
     * Snapshot current 2D center in world space, physical half-height, rotation and fit flag.
     *
     * @returns Captured 2D camera state in world meters.
     */
    getCameraState() {
        return {
            point: this.getCameraTarget(),
            halfHeight: this.half,
            rotation: this.angle,
            fitted: this.fitted
        };
    }

    /**
     * Restore a snapshot from another calibrated 2D layer at matching physical scale and position.
     *
     * @param state - Snapshot returned by {@link getCameraState}.
     * @param state.point - Target point on the 2D plane in world space.
     * @param state.halfHeight - Orthographic half-height in world meters.
     * @param state.rotation - Canvas roll angle in degrees.
     * @param state.fitted - Whether the source view was fit-to-screen.
     */
    restoreCameraState(state: { point: Vec3; halfHeight: number; rotation: number; fitted: boolean }) {
        this.angle = normalizeAngle(state.rotation);
        if (state.fitted) {
            this.fit();
            return;
        }
        this.focusWorldPoint(state.point, state.halfHeight);
    }

    getViewState(): EmbedImage2dView {
        const nx = Math.min(1, Math.max(0, 0.5 + this.x / Math.max(1e-9, this.width)));
        const ny = Math.min(1, Math.max(0, 0.5 - this.y / Math.max(1e-9, this.height)));
        return {
            center: [Number(nx.toFixed(6)), Number(ny.toFixed(6))],
            zoom: Number((this.nativeHeight / Math.max(1e-9, this.half)).toFixed(6)),
            ...(this.angle !== 0 ? { rotation: Number(this.angle.toFixed(3)) } : {}),
            ...(this.fitted ? { fitted: true } : {})
        };
    }

    setViewState(view: EmbedImage2dView) {
        if (typeof view.rotation === 'number' && Number.isFinite(view.rotation)) {
            this.angle = normalizeAngle(view.rotation);
        }
        if (view.fitted) {
            this.x = 0;
            this.y = 0;
            this.fitted = true;
            this.apply();
            return;
        }
        this.x = (view.center[0] - 0.5) * this.width;
        this.y = (0.5 - view.center[1]) * this.height;
        this.half = Math.min(this.fitHeight, Math.max(this.nativeHeight / 8, this.nativeHeight / view.zoom));
        this.fitted = false;
        this.apply();
    }

    getHudState(): OrthoHudState {
        const w = this.half * this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight);
        const { cos, sin } = this.trig;
        const boundX = Math.abs(w * cos) + Math.abs(this.half * sin);
        const boundY = Math.abs(w * sin) + Math.abs(this.half * cos);
        return {
            zoomPct: Math.round((this.nativeHeight / Math.max(1e-9, this.half)) * 100),
            rotation: Math.round(this.angle * 10) / 10,
            fitted: this.fitted,
            nx: Math.min(1, Math.max(0, 0.5 + this.x / Math.max(1e-9, this.width))),
            ny: Math.min(1, Math.max(0, 0.5 - this.y / Math.max(1e-9, this.height))),
            nw: Math.min(1, (2 * boundX) / Math.max(1e-9, this.width)),
            nh: Math.min(1, (2 * boundY) / Math.max(1e-9, this.height)),
            aspect: this.width / Math.max(1e-9, this.height)
        };
    }

    pick(x: number, y: number) {
        const { clientWidth: w, clientHeight: h } = this.canvas;
        if (!w || !h || x < 0 || x > w || y < 0 || y > h) return null;
        const sx = (2 * x - w) * this.half / h;
        const sy = (h - 2 * y) * this.half / h;
        const { cos, sin } = this.trig;
        const u = this.x + sx * cos - sy * sin;
        const v = this.y + sx * sin + sy * cos;
        if (Math.abs(u) > this.width / 2 || Math.abs(v) > this.height / 2) return null;
        return this.origin.clone().addScaled(this.right, u).addScaled(this.up, v);
    }

    destroy() {
        this.abort.abort();
        this.resize.disconnect();
        this.pointers.clear();
    }
}
