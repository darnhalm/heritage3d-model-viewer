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
    evaluateCubicBezier3d,
    hexToColor,
    tessellateBezierNodes,
    type PoiBezierNode,
    type PoiDrawTool
} from '../poi-shape';
import { getHandPalmDotUp, getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import { intersectRayWithPlane } from '../viewer/controllers/poi-bezier-editor';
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
    onCommitShape: (
        kind: 'stroke' | 'polygon',
        points: Vec3[],
        normals: Vec3[],
        color: string,
        bezierNodes?: PoiBezierNode[]
    ) => void;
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
const tmpBezP0 = new Vec3();
const tmpBezP1 = new Vec3();
const tmpBezP2 = new Vec3();
const tmpBezP3 = new Vec3();
const tmpBezPrev = new Vec3();
const tmpBezCurr = new Vec3();
const tmpPlaneHit = new Vec3();
const tmpHandleVec = new Vec3();
const tmpColor = new Color(0.94, 0.27, 0.27, 1);
const tmpSnapColor = new Color(1, 1, 1, 1);
const tmpHandleColor = new Color(0.96, 0.97, 1, 0.9);
const tmpConfirmColor = new Color(0.13, 0.77, 0.37, 1);
const tmpUndoColor = new Color(0.96, 0.62, 0.04, 1);

const roundPos3 = (v: Vec3): [number, number, number] => [
    Number(v.x.toFixed(5)),
    Number(v.y.toFixed(5)),
    Number(v.z.toFixed(5))
];

const roundNorm3 = (v: Vec3): [number, number, number] => [
    Number(v.x.toFixed(4)),
    Number(v.y.toFixed(4)),
    Number(v.z.toFixed(4))
];

// Hold trigger at least 420 ms before Bézier smoothing handles engage so quick/normal clicks
// always place crisp sharp corners even with slight VR hand wobble during trigger squeeze.
const PEN_SMOOTH_HOLD_MS = 420;

type VrPenDragState = {
    nodeIndex: number;
    anchor: Vec3;
    normal: Vec3;
    distance: number;
    pressStartMs: number;
    dragged: boolean;
    filteredHandle: Vec3;
    lastTimeMs: number;
};

const isBtnPressed = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.pressed || btn.value > 0.5);
};

const isBtnTouched = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.touched || btn.pressed || btn.value > 0.15);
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

    private readonly handleCp1Marker: Entity;

    private readonly handleCp2Marker: Entity;

    private readonly handleMat: StandardMaterial;

    private enabled = false;

    private draft: LiveShapeDraft | null = null;

    private draftNodes: PoiBezierNode[] = [];

    private penDrag: VrPenDragState | null = null;

    private lastSurfaceProbe: WalkSurfaceProbeFn | null = null;

    private draggingPinId: string | null = null;

    private draggingPinPoint = new Vec3();

    private draggingPinNormal = new Vec3(0, 1, 0);

    private draggingPinMoved = false;

    private wasTriggerHeld = false;

    private wasGripHeld = false;

    private wasFinishBtnHeld = false;

    private wasUndoBtnHeld = false;

    private lastVertexClickMs = 0;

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

        this.handleMat = new StandardMaterial();
        this.handleMat.name = 'XrMarkupHandleMat';
        this.handleMat.useLighting = false;
        this.handleMat.useSkybox = false;
        this.handleMat.useFog = false;
        this.handleMat.diffuse = new Color(0, 0, 0);
        this.handleMat.emissive = new Color(1, 1, 1);
        this.handleMat.update();

        const makeHandleSphere = (name: string) => {
            const e = new Entity(name);
            e.addComponent('render', {
                type: 'sphere',
                material: this.handleMat,
                castShadows: false,
                receiveShadows: false
            });
            e.enabled = false;
            this.app.root.addChild(e);
            return e;
        };
        this.handleCp1Marker = makeHandleSphere('XrMarkupHandleCp1');
        this.handleCp2Marker = makeHandleSphere('XrMarkupHandleCp2');
    }

    get active(): boolean {
        return this.enabled;
    }

    get draftPointCount(): number {
        return this.draftNodes.length;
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
            this.handleCp1Marker.enabled = false;
            this.handleCp2Marker.enabled = false;
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.penDrag = null;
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

    private syncDraftFromNodes() {
        if (!this.draft || this.draftNodes.length === 0) {
            this.callbacks.onDraftChange(null);
            return;
        }
        const tess = tessellateBezierNodes(this.draftNodes, false);
        this.draft.points = tess.points.map(p => new Vec3(p[0], p[1], p[2]));
        this.draft.normals = tess.normals.map(n => new Vec3(n[0], n[1], n[2]));
        this.emitDraft();
    }

    finishDraft() {
        this.lastVertexClickMs = 0;
        this.penDrag = null;
        this.handleCp1Marker.enabled = false;
        this.handleCp2Marker.enabled = false;
        if (!this.draft || this.draftNodes.length === 0) {
            this.draft = null;
            this.draftNodes = [];
            this.callbacks.onDraftChange(null);
            return;
        }
        const { kind, color } = this.draft;
        const nodes = this.draftNodes.map(n => ({
            pos: [...n.pos] as [number, number, number],
            normal: [...n.normal] as [number, number, number],
            ...(n.cp1 ? { cp1: [...n.cp1] as [number, number, number] } : {}),
            ...(n.cp2 ? { cp2: [...n.cp2] as [number, number, number] } : {})
        }));
        this.draft = null;
        this.draftNodes = [];
        this.callbacks.onDraftChange(null);

        const minPts = kind === 'polygon' ? 3 : 2;
        if (nodes.length >= minPts) {
            const probe = this.lastSurfaceProbe;
            const headPos = this.cameraEntity.getPosition();
            const drape = probe ? (worldPt: Vec3, approxNorm: Vec3) => {
                const rayDir = worldPt.clone().sub(headPos);
                const dist = rayDir.length();
                if (dist > 1e-4) {
                    rayDir.mulScalar(1 / dist);
                    const hit = probe(headPos, rayDir, dist * 1.35);
                    if (hit && hit.point.distance(worldPt) <= Math.max(0.25, dist * 0.12)) {
                        return { point: hit.point, normal: hit.normal };
                    }
                }
                return { point: worldPt, normal: approxNorm };
            } : undefined;
            const tess = tessellateBezierNodes(nodes, kind === 'polygon', drape);
            const vecPts = tess.points.map(p => new Vec3(p[0], p[1], p[2]));
            const vecNorms = tess.normals.map(n => new Vec3(n[0], n[1], n[2]));
            this.callbacks.onCommitShape(kind, vecPts, vecNorms, color, nodes);
        }
    }

    cancelDraft() {
        this.lastVertexClickMs = 0;
        this.penDrag = null;
        this.draft = null;
        this.draftNodes = [];
        this.handleCp1Marker.enabled = false;
        this.handleCp2Marker.enabled = false;
        this.callbacks.onDraftChange(null);
    }

    /** Remove the last vertex of an active Bézier draft, or remove the most recently created POI/shape. */
    undo() {
        if (this.draft && this.draftNodes.length > 0) {
            this.penDrag = null;
            this.draftNodes.pop();
            if (this.draftNodes.length === 0) {
                this.cancelDraft();
            } else {
                this.syncDraftFromNodes();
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

    private drawLiveDraftPreview(rigScale: number, confirmHover = false, undoHover = false) {
        if (!this.draft || this.draftNodes.length === 0) {
            this.handleCp1Marker.enabled = false;
            this.handleCp2Marker.enabled = false;
            return;
        }
        const pts = this.draft.points;
        const norms = this.draft.normals;
        const lift = 0.008 * rigScale;
        hexToColor(this.draft.color, tmpColor);
        const strokeCol = confirmHover ? tmpConfirmColor : tmpColor;
        const undoSplitIdx = (undoHover && !confirmHover && this.draftNodes.length >= 2) ?
            Math.max(0, pts.length - 13) :
            pts.length;

        for (let i = 0; i < pts.length - 1; i++) {
            tmpLineA.copy(pts[i]).addScaled(norms[i] ?? Vec3.UP, lift);
            tmpLineB.copy(pts[i + 1]).addScaled(norms[i + 1] ?? Vec3.UP, lift);
            const segCol = i >= undoSplitIdx ? tmpUndoColor : strokeCol;
            this.app.drawLine(tmpLineA, tmpLineB, segCol);
        }

        const lastNode = this.draftNodes[this.draftNodes.length - 1];
        const headPos = this.cameraEntity.getPosition();

        // Capacitive touch preview on A button: show exact closing edge of polygon in green.
        if (confirmHover && this.draft.kind === 'polygon' && this.draftNodes.length >= 3 && lastNode) {
            const firstNode = this.draftNodes[0];
            tmpLineA.set(lastNode.pos[0], lastNode.pos[1], lastNode.pos[2])
            .addScaled(new Vec3(lastNode.normal[0], lastNode.normal[1], lastNode.normal[2]), lift);
            tmpLineB.set(firstNode.pos[0], firstNode.pos[1], firstNode.pos[2])
            .addScaled(new Vec3(firstNode.normal[0], firstNode.normal[1], firstNode.normal[2]), lift);
            this.app.drawLine(tmpLineA, tmpLineB, tmpConfirmColor);
        }

        // Draw active node Bézier handle spheres and tangent arms (only for the last placed node).
        if (lastNode && (lastNode.cp1 || lastNode.cp2)) {
            tmpBezP0.set(lastNode.pos[0], lastNode.pos[1], lastNode.pos[2]);
            tmpBezP1.set(lastNode.normal[0], lastNode.normal[1], lastNode.normal[2]);
            tmpLineA.copy(tmpBezP0).addScaled(tmpBezP1, lift);
            const distToHead = tmpBezP0.distance(headPos);
            const handleSize = Math.min(0.042 * rigScale, Math.max(0.011 * rigScale, distToHead * 0.0065));

            if (lastNode.cp1) {
                tmpLineB.set(lastNode.cp1[0], lastNode.cp1[1], lastNode.cp1[2]).addScaled(tmpBezP1, lift);
                this.app.drawLine(tmpLineA, tmpLineB, tmpHandleColor);
                this.handleCp1Marker.enabled = true;
                this.handleCp1Marker.setPosition(tmpLineB);
                this.handleCp1Marker.setLocalScale(handleSize, handleSize, handleSize);
            } else {
                this.handleCp1Marker.enabled = false;
            }
            if (lastNode.cp2) {
                tmpLineB.set(lastNode.cp2[0], lastNode.cp2[1], lastNode.cp2[2]).addScaled(tmpBezP1, lift);
                this.app.drawLine(tmpLineA, tmpLineB, tmpHandleColor);
                this.handleCp2Marker.enabled = true;
                this.handleCp2Marker.setPosition(tmpLineB);
                this.handleCp2Marker.setLocalScale(handleSize, handleSize, handleSize);
            } else {
                this.handleCp2Marker.enabled = false;
            }
        } else {
            this.handleCp1Marker.enabled = false;
            this.handleCp2Marker.enabled = false;
        }

        // Live curved cubic Bézier rubber-band from the last node to the cursor preview point
        // (hidden while finger rests on A to clearly preview the exact final shape before commit).
        if (!this.penDrag && !confirmHover && this.draft.previewPoint && lastNode) {
            const prevNorm = this.draft.previewNormal ?? Vec3.UP;
            tmpBezP0.set(lastNode.pos[0], lastNode.pos[1], lastNode.pos[2]);
            if (lastNode.cp2) tmpBezP1.set(lastNode.cp2[0], lastNode.cp2[1], lastNode.cp2[2]);
            else tmpBezP1.copy(tmpBezP0);
            tmpBezP3.copy(this.draft.previewPoint);
            tmpBezP2.copy(tmpBezP3);

            const steps = lastNode.cp2 ? 12 : 1;
            tmpBezPrev.copy(tmpBezP0).addScaled(new Vec3(lastNode.normal[0], lastNode.normal[1], lastNode.normal[2]), lift);
            for (let s = 1; s <= steps; s++) {
                const t = s / steps;
                const sample = evaluateCubicBezier3d(tmpBezP0, tmpBezP1, tmpBezP2, tmpBezP3, t);
                tmpBezCurr.copy(sample).addScaled(prevNorm, lift);
                this.app.drawLine(tmpBezPrev, tmpBezCurr, tmpColor);
                tmpBezPrev.copy(tmpBezCurr);
            }

            if (this.draft.kind === 'polygon' && this.draftNodes.length >= 2) {
                const firstNode = this.draftNodes[0];
                tmpLineA.copy(this.draft.previewPoint).addScaled(prevNorm, lift);
                tmpLineB.set(firstNode.pos[0], firstNode.pos[1], firstNode.pos[2]);
                tmpLineB.addScaled(new Vec3(firstNode.normal[0], firstNode.normal[1], firstNode.normal[2]), lift);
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
     * @param offHandSource - Off-hand controller / tracked hand (primary button X/A undoes last vertex).
     * @returns True while markup is active and consuming the dominant ray.
     */
    update(
        dominantSource: XrInputSource | null,
        pointingAtUi: boolean,
        rigScale: number,
        maxDistance: number,
        probeSurface: WalkSurfaceProbeFn,
        offHandSource: XrInputSource | null = null
    ): boolean {
        if (this.disposed || !this.enabled) {
            this.cursorMarker.enabled = false;
            this.handleCp1Marker.enabled = false;
            this.handleCp2Marker.enabled = false;
            return false;
        }
        this.lastSurfaceProbe = probeSurface;

        const activeTool = this.tool;
        const colorHex = this.color;
        hexToColor(colorHex, tmpColor);

        if (pointingAtUi || !dominantSource) {
            this.cursorMarker.enabled = false;
            this.penDrag = null;
            if (this.draggingPinId) {
                if (this.draggingPinMoved) {
                    this.callbacks.onMovePin?.(this.draggingPinId, this.draggingPinPoint.clone(), this.draggingPinNormal.clone());
                }
                this.clearPinDrag();
            } else {
                this.callbacks.onExternalPinState?.(null, null);
            }
            if (this.draft?.previewPoint) {
                this.draft.previewPoint = undefined;
                this.draft.previewNormal = undefined;
                this.emitDraft();
            }
            this.wasTriggerHeld = false;
            this.wasGripHeld = false;
            this.wasFinishBtnHeld = false;
            this.wasUndoBtnHeld = false;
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
            this.draftNodes.length >= 3 &&
            !this.penDrag
        ) {
            const firstNode = this.draftNodes[0];
            tmpBezP0.set(firstNode.pos[0], firstNode.pos[1], firstNode.pos[2]);
            const snapDist = Math.max(0.06 * rigScale, hit.distance * 0.04);
            snappingToStart = tmpBezP0.distance(hit.point) <= snapDist;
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
        const finishBtnHeld = !dominantSource.hand && isBtnPressed(dominantSource, 4);
        const finishBtnTouched = !dominantSource.hand && isBtnTouched(dominantSource, 4);
        const undoBtnHeld = !!offHandSource && !offHandSource.hand && isBtnPressed(offHandSource, 4);
        const undoBtnTouched = !!offHandSource && !offHandSource.hand && isBtnTouched(offHandSource, 4);
        const offHandGripHeld = !!offHandSource && !offHandSource.hand &&
            (!!offHandSource.squeezing || isBtnPressed(offHandSource, 1));
        const sharpCornerOnly = this.observer.get('xr.markupSharpOnly') === true || offHandGripHeld;
        const triggerJustPressed = triggerHeld && !this.wasTriggerHeld;
        const triggerJustReleased = !triggerHeld && this.wasTriggerHeld;
        const gripJustPressed = gripHeld && !this.wasGripHeld;
        const finishBtnJustPressed = finishBtnHeld && !this.wasFinishBtnHeld;
        const undoBtnJustPressed = undoBtnHeld && !this.wasUndoBtnHeld;

        if (undoBtnJustPressed && !this.penDrag && !this.draggingPinId) {
            this.undo();
        }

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

        if (activeTool === 'stroke' || activeTool === 'polygon') {
            const shapeKind: 'stroke' | 'polygon' = activeTool;
            const minPts = shapeKind === 'polygon' ? 3 : 2;

            // Update active Click-Drag Bézier handle pull with hold delay + One-Euro tremor filter.
            if (this.penDrag) {
                if (triggerHeld && this.draft && this.draftNodes[this.penDrag.nodeIndex]) {
                    const node = this.draftNodes[this.penDrag.nodeIndex];
                    const nowMs = performance.now();
                    const heldMs = nowMs - this.penDrag.pressStartMs;

                    if (sharpCornerOnly) {
                        if (node.cp1 || node.cp2) {
                            delete node.cp1;
                            delete node.cp2;
                            this.penDrag.dragged = false;
                            this.syncDraftFromNodes();
                        }
                    } else if (heldMs < PEN_SMOOTH_HOLD_MS) {
                        // Keep anchor locked during the initial hold window so normal trigger clicks
                        // always create a crisp sharp corner without accidental wobble curves.
                        this.penDrag.filteredHandle.copy(this.penDrag.anchor);
                        this.penDrag.lastTimeMs = nowMs;
                    } else {
                        const planeHit = intersectRayWithPlane(
                            tmpRayOrigin,
                            tmpRayDir,
                            this.penDrag.anchor,
                            this.penDrag.normal
                        );
                        if (planeHit) {
                            tmpPlaneHit.copy(planeHit);
                            const dtSec = Math.max(0.004, Math.min(0.1, (nowMs - this.penDrag.lastTimeMs) / 1000));
                            this.penDrag.lastTimeMs = nowMs;

                            // Adaptive smoothing: strong damping when hand is slow (kills VR laser tremor),
                            // crisp response when intentionally sweeping out a curve handle.
                            const rawDelta = tmpPlaneHit.distance(this.penDrag.filteredHandle);
                            const speedPerSec = rawDelta / (dtSec * Math.max(0.05, rigScale));
                            const alpha = Math.max(0.14, Math.min(0.72, 0.14 + speedPerSec * 0.32));
                            this.penDrag.filteredHandle.lerp(this.penDrag.filteredHandle, tmpPlaneHit, alpha);

                            tmpHandleVec.sub2(this.penDrag.filteredHandle, this.penDrag.anchor);
                            const handleLen = tmpHandleVec.length();
                            const deadzone = Math.max(0.045 * rigScale, this.penDrag.distance * 0.028);
                            if (handleLen >= deadzone) {
                                this.penDrag.dragged = true;
                                const maxLen = Math.max(1.5 * rigScale, this.penDrag.distance * 0.45);
                                if (handleLen > maxLen && handleLen > 1e-6) {
                                    tmpHandleVec.mulScalar(maxLen / handleLen);
                                }
                                const cp2Vec = this.penDrag.anchor.clone().add(tmpHandleVec);
                                const cp1Vec = this.penDrag.anchor.clone().sub(tmpHandleVec);
                                node.cp2 = roundPos3(cp2Vec);
                                node.cp1 = roundPos3(cp1Vec);
                                this.syncDraftFromNodes();
                            } else if (this.penDrag.dragged) {
                                // Pulling back near the node cleanly resets to a sharp corner.
                                this.penDrag.dragged = false;
                                delete node.cp1;
                                delete node.cp2;
                                this.syncDraftFromNodes();
                            }
                        }
                    }
                } else {
                    this.penDrag = null;
                }
            } else {
                // Live hover preview point for the next Bézier segment.
                if (this.draft && this.draft.kind === shapeKind) {
                    if (hit) {
                        const prevPt = this.draft.previewPoint;
                        const firstNode = this.draftNodes[0];
                        const targetPt = (snappingToStart && firstNode) ?
                            new Vec3(firstNode.pos[0], firstNode.pos[1], firstNode.pos[2]) :
                            hit.point;
                        const targetNorm = (snappingToStart && firstNode) ?
                            new Vec3(firstNode.normal[0], firstNode.normal[1], firstNode.normal[2]) :
                            hit.normal;
                        const moveEps = Math.max(0.002 * rigScale, hit.distance * 0.002);
                        if (!prevPt || prevPt.distance(targetPt) >= moveEps) {
                            this.draft.previewPoint = targetPt.clone();
                            this.draft.previewNormal = targetNorm.clone();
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
                    const isDoubleTap = this.lastVertexClickMs > 0 && (nowMs - this.lastVertexClickMs) <= 440;

                    if (!this.draft || this.draft.kind !== shapeKind) {
                        const firstNode: PoiBezierNode = {
                            pos: roundPos3(hit.point),
                            normal: roundNorm3(hit.normal)
                        };
                        this.draftNodes = [firstNode];
                        this.draft = {
                            kind: shapeKind,
                            color: colorHex,
                            points: [hit.point.clone()],
                            normals: [hit.normal.clone()],
                            previewPoint: hit.point.clone(),
                            previewNormal: hit.normal.clone()
                        };
                        this.penDrag = {
                            nodeIndex: 0,
                            anchor: hit.point.clone(),
                            normal: hit.normal.clone(),
                            distance: hit.distance,
                            pressStartMs: nowMs,
                            dragged: false,
                            filteredHandle: hit.point.clone(),
                            lastTimeMs: nowMs
                        };
                        this.lastVertexClickMs = nowMs;
                        this.emitDraft();
                    } else if (snappingToStart || (isDoubleTap && this.draftNodes.length >= minPts)) {
                        this.finishDraft();
                    } else {
                        const lastNode = this.draftNodes[this.draftNodes.length - 1];
                        tmpBezP0.set(lastNode.pos[0], lastNode.pos[1], lastNode.pos[2]);
                        const minVertexStep = Math.max(0.008 * rigScale, hit.distance * 0.004);
                        if (tmpBezP0.distance(hit.point) >= minVertexStep && this.draftNodes.length < 160) {
                            const nextNode: PoiBezierNode = {
                                pos: roundPos3(hit.point),
                                normal: roundNorm3(hit.normal)
                            };
                            this.draftNodes.push(nextNode);
                            this.penDrag = {
                                nodeIndex: this.draftNodes.length - 1,
                                anchor: hit.point.clone(),
                                normal: hit.normal.clone(),
                                distance: hit.distance,
                                pressStartMs: nowMs,
                                dragged: false,
                                filteredHandle: hit.point.clone(),
                                lastTimeMs: nowMs
                            };
                            this.syncDraftFromNodes();
                        }
                        this.lastVertexClickMs = nowMs;
                    }
                } else if ((gripJustPressed || finishBtnJustPressed) && this.draft && this.draft.kind === shapeKind && this.draftNodes.length >= minPts) {
                    this.finishDraft();
                }
            }
        }

        const draftMinPts = this.draft?.kind === 'polygon' ? 3 : 2;
        const confirmHover = finishBtnTouched && !this.penDrag && !!this.draft && this.draftNodes.length >= draftMinPts;
        const undoHover = undoBtnTouched && !this.penDrag && !!this.draft && this.draftNodes.length > 0;
        this.drawLiveDraftPreview(rigScale, confirmHover, undoHover);

        this.wasTriggerHeld = triggerHeld;
        this.wasGripHeld = gripHeld;
        this.wasFinishBtnHeld = finishBtnHeld;
        this.wasUndoBtnHeld = undoBtnHeld;
        return true;
    }

    destroy() {
        if (this.disposed) return;
        this.reset();
        this.disposed = true;
        this.cursorMarker.destroy();
        this.cursorMat.destroy();
        this.handleCp1Marker.destroy();
        this.handleCp2Marker.destroy();
        this.handleMat.destroy();
    }
}
