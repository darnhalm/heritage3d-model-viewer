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
import { getHandPalmDotUp, getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { LiveShapeDraft } from '../viewer/poi-shape-renderer';

export type XrExistingPinHit = {
    id: string;
    worldPos: Vec3;
    surfacePos: Vec3;
    normal: Vec3 | null;
    isVector: boolean;
};

export type XrMarkupCallbacks = {
    onDraftChange: (draft: LiveShapeDraft | null) => void;
    onAddPin: (point: Vec3, normal: Vec3, color: string, layerType?: 'tour' | 'vector') => void;
    onMovePin?: (id: string, point: Vec3, normal: Vec3) => void;
    onCommitShape: (kind: 'stroke' | 'polygon', points: Vec3[], normals: Vec3[], color: string) => void;
    onUndoLast: () => void;
    pickExistingPin?: (
        rayOrigin: Vec3,
        rayDir: Vec3,
        rigScale: number,
        probeSurface: WalkSurfaceProbeFn
    ) => XrExistingPinHit | null;
    onExternalPinState?: (
        hoveredId: string | null,
        dragPreview: { id: string; position: Vec3; normal: Vec3 } | null
    ) => void;
};

const tmpRayOrigin = new Vec3();
const tmpRayDir = new Vec3();
const tmpRayEnd = new Vec3();
const tmpLineA = new Vec3();
const tmpLineB = new Vec3();
const tmpColor = new Color(0.94, 0.27, 0.27, 1);
const tmpSnapColor = new Color(1, 1, 1, 1);

const isBtnPressed = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.pressed || btn.value > 0.5);
};

/**
 * Interactive VR surface markup tool (Point POI, Polyline, Polygon) for both 3D Tiles/models
 * and 2D GeoTIFFs in Museum Wall / Dark Grid mode.
 *
 * Writes directly into the shared `poi.list` via callbacks so every pin, polyline, or polygon
 * authored in VR appears identically in Desktop UI (Tours / Layers), VR POI Tour, Settings JSON,
 * and Geoscan GeoJSON export.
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

    private draggingPinId: string | null = null;

    private draggingPinPoint = new Vec3();

    private draggingPinNormal = new Vec3(0, 1, 0);

    private draggingPinMoved = false;

    private wasTriggerHeld = false;

    private wasGripHeld = false;

    private lastPolygonClickMs = 0;

    private lastColorHex = DEFAULT_MARKUP_COLOR;

    private cursorHighlighted = false;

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
        return this.draft ? this.draft.points.length : 0;
    }

    get tool(): PoiDrawTool {
        const raw = this.observer.get('poi.drawTool');
        if (raw === 'point') return 'point';
        if (raw === 'stroke') return 'stroke';
        if (raw === 'polygon') return 'polygon';
        return 'pin';
    }

    get color(): string {
        const raw = String(this.observer.get('poi.drawColor') ?? '').trim();
        return /^#[0-9a-f]{6}$/i.test(raw) ? raw : DEFAULT_MARKUP_COLOR;
    }

    setActive(active: boolean) {
        if (this.enabled === active) return;
        this.enabled = active;
        if (active) {
            if (this.observer.get('xr.showPois') === false) {
                this.observer.set('xr.showPois', true);
            }
            const cur = this.observer.get('poi.drawTool');
            if (cur !== 'pin' && cur !== 'point' && cur !== 'stroke' && cur !== 'polygon') {
                this.observer.set('poi.drawTool', 'pin');
            }
        } else {
            this.cancelDraft();
            this.clearPinDrag();
            this.cursorMarker.enabled = false;
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.drawingStroke = false;
        }
    }

    private clearPinDrag() {
        this.draggingPinId = null;
        this.draggingPinMoved = false;
        this.callbacks.onExternalPinState?.(null, null);
    }

    setTool(tool: PoiDrawTool) {
        this.cancelDraft();
        this.clearPinDrag();
        this.observer.set('poi.drawTool', tool);
    }

    setColor(hex: string) {
        if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
        this.observer.set('poi.drawColor', hex);
        if (this.draft) {
            this.draft.color = hex;
            this.emitDraft();
        }
    }

    finishDraft() {
        this.lastPolygonClickMs = 0;
        if (!this.draft) {
            this.drawingStroke = false;
            this.callbacks.onDraftChange(null);
            return;
        }
        const { kind, points, normals, color } = this.draft;
        this.draft = null;
        this.drawingStroke = false;
        this.callbacks.onDraftChange(null);

        const minPts = kind === 'polygon' ? 3 : 2;
        if (points.length >= minPts) {
            this.callbacks.onCommitShape(kind, points, normals, color);
        }
    }

    cancelDraft() {
        this.lastPolygonClickMs = 0;
        this.draft = null;
        this.drawingStroke = false;
        this.callbacks.onDraftChange(null);
    }

    /** Remove the last vertex of an active polygon draft, or remove the most recently created POI/shape. */
    undo() {
        if (this.draft && this.draft.kind === 'polygon' && this.draft.points.length > 0) {
            this.draft.points.pop();
            this.draft.normals.pop();
            if (this.draft.points.length === 0) {
                this.cancelDraft();
            } else {
                this.emitDraft();
            }
            return;
        }
        this.callbacks.onUndoLast();
    }

    reset() {
        this.setActive(false);
    }

    private emitDraft() {
        if (!this.draft) {
            this.callbacks.onDraftChange(null);
            return;
        }
        this.callbacks.onDraftChange({
            kind: this.draft.kind,
            color: this.draft.color,
            points: this.draft.points,
            normals: this.draft.normals,
            previewPoint: this.draft.previewPoint,
            previewNormal: this.draft.previewNormal
        });
    }

    private drawLiveDraftPreview(rigScale: number) {
        if (!this.draft || this.draft.points.length === 0) return;
        const pts = this.draft.points;
        const norms = this.draft.normals;
        const lift = 0.008 * rigScale;
        hexToColor(this.draft.color, tmpColor);

        for (let i = 0; i < pts.length - 1; i++) {
            tmpLineA.copy(pts[i]).addScaled(norms[i] ?? Vec3.UP, lift);
            tmpLineB.copy(pts[i + 1]).addScaled(norms[i + 1] ?? Vec3.UP, lift);
            this.app.drawLine(tmpLineA, tmpLineB, tmpColor);
        }

        if (this.draft.kind === 'polygon' && this.draft.previewPoint) {
            const lastIdx = pts.length - 1;
            const prevNorm = this.draft.previewNormal ?? norms[lastIdx] ?? Vec3.UP;
            tmpLineA.copy(pts[lastIdx]).addScaled(norms[lastIdx] ?? Vec3.UP, lift);
            tmpLineB.copy(this.draft.previewPoint).addScaled(prevNorm, lift);
            this.app.drawLine(tmpLineA, tmpLineB, tmpColor);

            if (pts.length >= 2) {
                tmpLineA.copy(this.draft.previewPoint).addScaled(prevNorm, lift);
                tmpLineB.copy(pts[0]).addScaled(norms[0] ?? Vec3.UP, lift);
                this.app.drawLine(tmpLineA, tmpLineB, tmpSnapColor);
            }
        }
    }

    /**
     * Per-frame VR surface markup raycast, laser indicator, and Point / Polyline / Polygon authoring.
     *
     * @param dominantSource - Dominant controller / tracked hand.
     * @param pointingAtUi - True when aiming at any 2D VR panel (menu, help, map).
     * @param rigScale - Active XR rig scale (world units per physical meter).
     * @param maxDistance - Max raycast distance in world units.
     * @param probeSurface - Surface probe (3D mesh/tileset or 2D painting plane).
     * @returns True while markup is active and consuming the dominant ray.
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

        const activeTool = this.tool;
        const colorHex = this.color;
        hexToColor(colorHex, tmpColor);

        if (pointingAtUi || !dominantSource) {
            this.cursorMarker.enabled = false;
            if (this.draggingPinId) {
                if (this.draggingPinMoved) {
                    this.callbacks.onMovePin?.(this.draggingPinId, this.draggingPinPoint.clone(), this.draggingPinNormal.clone());
                }
                this.clearPinDrag();
            } else {
                this.callbacks.onExternalPinState?.(null, null);
            }
            if (this.drawingStroke) {
                this.finishDraft();
            } else if (this.draft?.previewPoint) {
                this.draft.previewPoint = undefined;
                this.draft.previewNormal = undefined;
                this.emitDraft();
            }
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.drawLiveDraftPreview(rigScale);
            return false;
        }

        // If tool changed externally (e.g. from desktop UI), discard incompatible draft / drag.
        if (this.draft && this.draft.kind !== activeTool) {
            this.cancelDraft();
        }
        if (this.draggingPinId && activeTool !== 'pin' && activeTool !== 'point') {
            this.clearPinDrag();
        }

        getScaledRayOrigin(dominantSource, this.cameraEntity, tmpRayOrigin);
        tmpRayDir.copy(dominantSource.getDirection()).normalize();

        const isPointTool = activeTool === 'pin' || activeTool === 'point';
        const hoveredExistingPin = (isPointTool && !this.draggingPinId) ?
            (this.callbacks.pickExistingPin?.(tmpRayOrigin, tmpRayDir, rigScale, probeSurface) ?? null) :
            null;

        const hit = probeSurface(tmpRayOrigin, tmpRayDir, maxDistance);
        let snappingToStart = false;
        if (
            hit &&
            activeTool === 'polygon' &&
            this.draft &&
            this.draft.kind === 'polygon' &&
            this.draft.points.length >= 3
        ) {
            const snapDist = Math.max(0.06 * rigScale, hit.distance * 0.04);
            snappingToStart = this.draft.points[0].distance(hit.point) <= snapDist;
        }

        const highlightWhite = snappingToStart || !!hoveredExistingPin || !!this.draggingPinId;
        if (colorHex !== this.lastColorHex || highlightWhite !== this.cursorHighlighted) {
            this.lastColorHex = colorHex;
            this.cursorHighlighted = highlightWhite;
            const matCol = highlightWhite ? tmpSnapColor : tmpColor;
            this.cursorMat.emissive.copy(matCol);
            this.cursorMat.setParameter('material_emissive', [matCol.r, matCol.g, matCol.b]);
        }

        const palmDotUp = dominantSource.hand ? getHandPalmDotUp(dominantSource, this.cameraEntity) : null;
        const handInverted = palmDotUp !== null && palmDotUp > 0.35;
        const triggerHeld = !handInverted && (!!dominantSource.selecting || isBtnPressed(dominantSource, 0));
        const gripHeld = !dominantSource.hand && (!!dominantSource.squeezing || isBtnPressed(dominantSource, 1));
        const triggerJustPressed = triggerHeld && !this.wasTriggerHeld;
        const triggerJustReleased = !triggerHeld && this.wasTriggerHeld;
        const gripJustPressed = gripHeld && !this.wasGripHeld;

        if (isPointTool) {
            if (this.draggingPinId) {
                if (hit) {
                    this.draggingPinPoint.copy(hit.point);
                    this.draggingPinNormal.copy(hit.normal);
                    this.draggingPinMoved = true;
                }
                this.callbacks.onExternalPinState?.(this.draggingPinId, {
                    id: this.draggingPinId,
                    position: this.draggingPinPoint,
                    normal: this.draggingPinNormal
                });

                const dragDist = tmpRayOrigin.distance(this.draggingPinPoint);
                this.app.drawLine(tmpRayOrigin, this.draggingPinPoint, tmpSnapColor);
                this.cursorMarker.enabled = true;
                this.cursorMarker.setPosition(this.draggingPinPoint);
                const dotSize = Math.min(0.06 * rigScale, Math.max(0.015 * rigScale, dragDist * 0.008)) * 1.45;
                this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);

                if (triggerJustReleased || !triggerHeld) {
                    if (this.draggingPinMoved) {
                        this.callbacks.onMovePin?.(
                            this.draggingPinId,
                            this.draggingPinPoint.clone(),
                            this.draggingPinNormal.clone()
                        );
                    }
                    this.clearPinDrag();
                }
            } else if (hoveredExistingPin) {
                this.callbacks.onExternalPinState?.(hoveredExistingPin.id, null);
                this.app.drawLine(tmpRayOrigin, hoveredExistingPin.worldPos, tmpSnapColor);
                this.cursorMarker.enabled = true;
                this.cursorMarker.setPosition(hoveredExistingPin.surfacePos);
                const pinDist = tmpRayOrigin.distance(hoveredExistingPin.worldPos);
                const dotSize = Math.min(0.06 * rigScale, Math.max(0.015 * rigScale, pinDist * 0.008)) * 1.35;
                this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);

                if (triggerJustPressed) {
                    this.draggingPinId = hoveredExistingPin.id;
                    this.draggingPinPoint.copy(hoveredExistingPin.surfacePos);
                    this.draggingPinNormal.copy(hoveredExistingPin.normal ?? Vec3.UP);
                    this.draggingPinMoved = false;
                    this.callbacks.onExternalPinState?.(this.draggingPinId, {
                        id: this.draggingPinId,
                        position: this.draggingPinPoint,
                        normal: this.draggingPinNormal
                    });
                }
            } else {
                this.callbacks.onExternalPinState?.(null, null);
                if (hit) {
                    this.app.drawLine(tmpRayOrigin, hit.point, tmpColor);
                    this.cursorMarker.enabled = true;
                    this.cursorMarker.setPosition(hit.point);
                    const dotSize = Math.min(0.06 * rigScale, Math.max(0.015 * rigScale, hit.distance * 0.008));
                    this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);
                } else {
                    this.cursorMarker.enabled = false;
                    tmpRayEnd.copy(tmpRayOrigin).addScaled(tmpRayDir, 3.0 * rigScale);
                    this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpColor);
                }

                if (triggerJustPressed && hit) {
                    this.callbacks.onAddPin(
                        hit.point.clone(),
                        hit.normal.clone(),
                        colorHex,
                        activeTool === 'point' ? 'vector' : 'tour'
                    );
                }
            }
        } else {
            this.callbacks.onExternalPinState?.(null, null);
            if (hit) {
                const displayPoint = snappingToStart && this.draft ? this.draft.points[0] : hit.point;
                this.app.drawLine(tmpRayOrigin, displayPoint, snappingToStart ? tmpSnapColor : tmpColor);
                this.cursorMarker.enabled = true;
                this.cursorMarker.setPosition(displayPoint);
                const baseDot = Math.min(0.06 * rigScale, Math.max(0.015 * rigScale, hit.distance * 0.008));
                const dotSize = snappingToStart ? baseDot * 1.55 : baseDot;
                this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);
            } else {
                this.cursorMarker.enabled = false;
                tmpRayEnd.copy(tmpRayOrigin).addScaled(tmpRayDir, 3.0 * rigScale);
                this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpColor);
            }
        }

        if (activeTool === 'stroke') {
            if (triggerJustPressed && hit) {
                this.draft = {
                    kind: 'stroke',
                    color: colorHex,
                    points: [hit.point.clone()],
                    normals: [hit.normal.clone()]
                };
                this.drawingStroke = true;
                this.emitDraft();
            } else if (triggerHeld && this.drawingStroke && hit && this.draft) {
                const lastPt = this.draft.points[this.draft.points.length - 1];
                const minStep = Math.max(0.012 * rigScale, hit.distance * 0.01);
                if (lastPt && lastPt.distance(hit.point) >= minStep && this.draft.points.length < 400) {
                    this.draft.points.push(hit.point.clone());
                    this.draft.normals.push(hit.normal.clone());
                    this.emitDraft();
                }
            } else if (triggerJustReleased && this.drawingStroke) {
                this.finishDraft();
            }
        } else if (activeTool === 'polygon') {
            if (this.draft && this.draft.kind === 'polygon') {
                if (hit) {
                    const prevPt = this.draft.previewPoint;
                    const targetPt = snappingToStart ? this.draft.points[0] : hit.point;
                    const moveEps = Math.max(0.002 * rigScale, hit.distance * 0.002);
                    if (!prevPt || prevPt.distance(targetPt) >= moveEps) {
                        this.draft.previewPoint = targetPt.clone();
                        this.draft.previewNormal = (snappingToStart ? this.draft.normals[0] : hit.normal).clone();
                        this.emitDraft();
                    }
                } else if (this.draft.previewPoint) {
                    this.draft.previewPoint = undefined;
                    this.draft.previewNormal = undefined;
                    this.emitDraft();
                }
            }

            if (triggerJustPressed && hit) {
                const nowMs = performance.now();
                const isDoubleTap = this.lastPolygonClickMs > 0 && (nowMs - this.lastPolygonClickMs) <= 460;

                if (!this.draft || this.draft.kind !== 'polygon') {
                    this.draft = {
                        kind: 'polygon',
                        color: colorHex,
                        points: [hit.point.clone()],
                        normals: [hit.normal.clone()],
                        previewPoint: hit.point.clone(),
                        previewNormal: hit.normal.clone()
                    };
                    this.lastPolygonClickMs = nowMs;
                    this.emitDraft();
                } else if (snappingToStart || (isDoubleTap && this.draft.points.length >= 3)) {
                    this.finishDraft();
                } else {
                    const lastPt = this.draft.points[this.draft.points.length - 1];
                    const minVertexStep = Math.max(0.008 * rigScale, hit.distance * 0.004);
                    if (!lastPt || lastPt.distance(hit.point) >= minVertexStep) {
                        this.draft.points.push(hit.point.clone());
                        this.draft.normals.push(hit.normal.clone());
                        this.emitDraft();
                    }
                    this.lastPolygonClickMs = nowMs;
                }
            } else if (gripJustPressed && this.draft && this.draft.kind === 'polygon' && this.draft.points.length >= 3) {
                this.finishDraft();
            }
        }

        this.drawLiveDraftPreview(rigScale);

        this.wasTriggerHeld = triggerHeld;
        this.wasGripHeld = gripHeld;
        return true;
    }

    destroy() {
        if (this.disposed) return;
        this.reset();
        this.disposed = true;
        this.cursorMarker.destroy();
        this.cursorMat.destroy();
    }
}
