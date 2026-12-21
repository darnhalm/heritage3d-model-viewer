import type { Observer } from '@playcanvas/observer';
import {
    Color,
    Entity,
    StandardMaterial,
    Vec3,
    type AppBase,
    type XrInputSource
} from 'playcanvas';

import {
    DEFAULT_MARKUP_COLOR,
    hexToColor,
    type PoiDrawTool
} from '../poi-shape';
import { getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { LiveShapeDraft } from '../viewer/poi-shape-renderer';

export type XrMarkupCallbacks = {
    onDraftChange: (draft: LiveShapeDraft | null) => void;
    onAddPin: (point: Vec3, normal: Vec3, color: string) => void;
    onCommitShape: (kind: 'stroke' | 'polygon', points: Vec3[], normals: Vec3[], color: string) => void;
    onUndoLast: () => void;
};

const tmpRayOrigin = new Vec3();
const tmpRayDir = new Vec3();
const tmpRayEnd = new Vec3();
const tmpLineA = new Vec3();
const tmpLineB = new Vec3();
const tmpColor = new Color(0.94, 0.27, 0.27, 1);

const isBtnPressed = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.pressed || btn.value > 0.5);
};

/**
 * Interactive VR surface markup tool (`Pin` / `Stroke` / `Polygon Area`) for both
 * 3D Tiles/models and 2D GeoTIFFs in Museum Wall / Dark Grid mode.
 *
 * Writes directly into the shared `poi.list` via callbacks so every mark authored in VR
 * appears identically in Desktop UI, VR POI Tour, and the universal Settings JSON export.
 */
export class XrMarkupTool {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly callbacks: XrMarkupCallbacks;

    private readonly cursorMarker: Entity;

    private readonly cursorMat: StandardMaterial;

    private enabled = false;

    private draft: LiveShapeDraft | null = null;

    private drawingStroke = false;

    private wasTriggerHeld = false;

    private wasGripHeld = false;

    private lastColorHex = DEFAULT_MARKUP_COLOR;

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity, callbacks: XrMarkupCallbacks) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        this.callbacks = callbacks;

        this.cursorMat = new StandardMaterial();
        this.cursorMat.name = 'XrMarkupCursorMat';
        this.cursorMat.useLighting = false;
        this.cursorMat.useSkybox = false;
        this.cursorMat.useFog = false;
        this.cursorMat.diffuse = new Color(0, 0, 0);
        this.cursorMat.emissive = tmpColor.clone();
        this.cursorMat.update();

        this.cursorMarker = new Entity('XrMarkupCursor');
        this.cursorMarker.addComponent('render', {
            type: 'sphere',
            material: this.cursorMat,
            castShadows: false,
            receiveShadows: false
        });
        this.cursorMarker.enabled = false;
        this.app.root.addChild(this.cursorMarker);
    }

    get active(): boolean {
        return this.enabled;
    }

    get draftPointCount(): number {
        return this.draft?.points.length ?? 0;
    }

    get tool(): PoiDrawTool {
        const raw = this.observer.get('poi.drawTool');
        if (raw === 'stroke' || raw === 'polygon') return raw;
        return 'pin';
    }

    get color(): string {
        const raw = String(this.observer.get('poi.drawColor') ?? '').trim();
        return /^#[0-9a-f]{6}$/i.test(raw) ? raw : DEFAULT_MARKUP_COLOR;
    }

    setActive(active: boolean) {
        if (this.enabled === active) return;
        this.enabled = active;
        if (!active) {
            this.cancelDraft();
            this.cursorMarker.enabled = false;
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
        }
    }

    setTool(tool: PoiDrawTool) {
        this.observer.set('poi.drawTool', tool);
        this.cancelDraft();
    }

    setColor(hex: string) {
        if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
        this.observer.set('poi.drawColor', hex);
        if (this.draft) {
            this.draft.color = hex;
            this.callbacks.onDraftChange(this.draft);
        }
    }

    /** Commit any active polygon draft with >= 3 vertices into `poi.list`. */
    finishDraft() {
        const draft = this.draft;
        this.draft = null;
        this.drawingStroke = false;
        this.callbacks.onDraftChange(null);
        if (!draft) return;
        const minPts = draft.kind === 'polygon' ? 3 : 2;
        if (draft.points.length < minPts) return;
        this.callbacks.onCommitShape(draft.kind, draft.points, draft.normals, draft.color);
    }

    /** Discard any active draft without saving. */
    cancelDraft() {
        this.drawingStroke = false;
        if (!this.draft) return;
        this.draft = null;
        this.callbacks.onDraftChange(null);
    }

    /** Undo last polygon vertex (if drawing) or remove the most recently created POI. */
    undo() {
        if (this.draft && this.draft.kind === 'polygon' && this.draft.points.length > 0) {
            this.draft.points.pop();
            this.draft.normals.pop();
            if (this.draft.points.length === 0) {
                this.draft = null;
            }
            this.callbacks.onDraftChange(this.draft);
            return;
        }
        this.callbacks.onUndoLast();
    }

    reset() {
        this.setActive(false);
    }

    /**
     * Per-frame VR markup raycast, laser indicator, and trigger/grip authoring.
     *
     * @param dominantSource - Dominant controller / tracked hand.
     * @param pointingAtUi - True when aiming at any 2D VR panel (menu, help, map).
     * @param rigScale - Active XR rig scale (world units per physical meter).
     * @param maxDistance - Max raycast distance in world units.
     * @param probeSurface - Surface probe (3D mesh/tileset or 2D painting plane).
     * @returns True while markup tool is active and consuming the dominant controller ray.
     */
    update(
        dominantSource: XrInputSource | null,
        pointingAtUi: boolean,
        rigScale: number,
        maxDistance: number,
        probeSurface: WalkSurfaceProbeFn
    ): boolean {
        if (this.disposed || !this.enabled) {
            this.cursorMarker.enabled = false;
            return false;
        }

        const colorHex = this.color;
        if (colorHex !== this.lastColorHex) {
            this.lastColorHex = colorHex;
            hexToColor(colorHex, tmpColor);
            this.cursorMat.emissive.copy(tmpColor);
            this.cursorMat.setParameter('material_emissive', [tmpColor.r, tmpColor.g, tmpColor.b]);
        } else {
            hexToColor(colorHex, tmpColor);
        }

        if (pointingAtUi || !dominantSource) {
            this.cursorMarker.enabled = false;
            if (this.drawingStroke) {
                this.finishDraft();
            }
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            return false;
        }

        getScaledRayOrigin(dominantSource, this.cameraEntity, tmpRayOrigin);
        tmpRayDir.copy(dominantSource.getDirection()).normalize();

        const hit = probeSurface(tmpRayOrigin, tmpRayDir, maxDistance);
        if (hit) {
            this.app.drawLine(tmpRayOrigin, hit.point, tmpColor);
            this.cursorMarker.enabled = true;
            this.cursorMarker.setPosition(hit.point);
            const dotSize = 0.016 * rigScale;
            this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);
        } else {
            this.cursorMarker.enabled = false;
            tmpRayEnd.copy(tmpRayOrigin).addScaled(tmpRayDir, 3.0 * rigScale);
            this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpColor);
        }

        const triggerHeld = !!dominantSource.selecting || isBtnPressed(dominantSource, 0);
        const triggerJustPressed = triggerHeld && !this.wasTriggerHeld;
        const triggerJustReleased = !triggerHeld && this.wasTriggerHeld;

        // Squeeze/grip (buttons[1]) closes an active polygon draft with >= 3 vertices.
        const gripHeld = !!dominantSource.squeezing || isBtnPressed(dominantSource, 1);
        if (gripHeld && !this.wasGripHeld && this.draft?.kind === 'polygon' && this.draft.points.length >= 3) {
            this.finishDraft();
        }
        this.wasGripHeld = gripHeld;

        const tool = this.tool;
        if (tool === 'pin') {
            if (triggerJustPressed && hit) {
                this.callbacks.onAddPin(hit.point.clone(), hit.normal.clone(), colorHex);
            }
        } else if (tool === 'stroke') {
            if (triggerJustPressed && hit) {
                this.drawingStroke = true;
                this.draft = {
                    kind: 'stroke',
                    color: colorHex,
                    points: [hit.point.clone()],
                    normals: [hit.normal.clone()]
                };
                this.callbacks.onDraftChange(this.draft);
            } else if (this.drawingStroke && triggerHeld && hit && this.draft) {
                const last = this.draft.points[this.draft.points.length - 1];
                const minStep = Math.max(0.008 * rigScale, hit.distance * 0.008);
                if (!last || last.distance(hit.point) >= minStep) {
                    this.draft.points.push(hit.point.clone());
                    this.draft.normals.push(hit.normal.clone());
                    this.callbacks.onDraftChange(this.draft);
                }
            } else if (this.drawingStroke && triggerJustReleased) {
                this.finishDraft();
            }
        } else if (tool === 'polygon') {
            if (this.draft?.kind === 'polygon') {
                this.draft.previewPoint = hit?.point.clone() ?? null;
                this.draft.previewNormal = hit?.normal.clone() ?? null;
                this.callbacks.onDraftChange(this.draft);
            }
            if (triggerJustPressed && hit) {
                if (!this.draft || this.draft.kind !== 'polygon') {
                    this.draft = {
                        kind: 'polygon',
                        color: colorHex,
                        points: [hit.point.clone()],
                        normals: [hit.normal.clone()]
                    };
                    this.callbacks.onDraftChange(this.draft);
                } else {
                    // Clicking near vertex #0 closes the polygon cleanly.
                    const closeRadius = Math.max(0.055 * rigScale, hit.distance * 0.035);
                    if (this.draft.points.length >= 3 && hit.point.distance(this.draft.points[0]) <= closeRadius) {
                        this.finishDraft();
                    } else {
                        const last = this.draft.points[this.draft.points.length - 1];
                        if (!last || last.distance(hit.point) >= 0.005 * rigScale) {
                            this.draft.points.push(hit.point.clone());
                            this.draft.normals.push(hit.normal.clone());
                            this.callbacks.onDraftChange(this.draft);
                        }
                    }
                }
            }
        }

        this.drawLiveDraftPreview(rigScale);
        this.wasTriggerHeld = triggerHeld;
        return true;
    }

    private drawLiveDraftPreview(rigScale: number) {
        if (!this.draft || this.draft.points.length === 0) return;
        const pts = this.draft.points;
        const norms = this.draft.normals;
        const lift = 0.015 * rigScale;
        for (let i = 0; i < pts.length - 1; i++) {
            const n0 = norms[i] ?? Vec3.UP;
            const n1 = norms[i + 1] ?? n0;
            tmpLineA.copy(pts[i]).addScaled(n0, lift);
            tmpLineB.copy(pts[i + 1]).addScaled(n1, lift);
            this.app.drawLine(tmpLineA, tmpLineB, tmpColor);
        }
        if (this.draft.previewPoint && pts.length > 0) {
            const lastIdx = pts.length - 1;
            const n0 = norms[lastIdx] ?? Vec3.UP;
            const n1 = this.draft.previewNormal ?? n0;
            tmpLineA.copy(pts[lastIdx]).addScaled(n0, lift);
            tmpLineB.copy(this.draft.previewPoint).addScaled(n1, lift);
            this.app.drawLine(tmpLineA, tmpLineB, tmpColor);
        }
    }

    destroy() {
        if (this.disposed) return;
        this.reset();
        this.disposed = true;
        this.cursorMarker.destroy();
        this.cursorMat.destroy();
    }
}
