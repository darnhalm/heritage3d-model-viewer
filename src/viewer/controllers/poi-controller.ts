import { Observer } from '@playcanvas/observer';
import { MeshInstance, Vec3 } from 'playcanvas';

import { CachedMeshGeometry, intersectMeshTrianglesDetailed } from './mesh-raycast';
import { intersectRayWithPlane, PoiBezierEditor, snapScreenPointToAngle } from './poi-bezier-editor';
import { t } from '../../i18n/translations';
import { Picker } from '../../picker';
import { DEFAULT_POI_DURATION_SECONDS, DEFAULT_POI_HOLD_TIME_SECONDS } from '../../poi-defaults';
import { renderPoiMarkdown } from '../../poi-markdown';
import {
    bezierNodesFromShape,
    computeShapeAnchor,
    computeShapeMetrics,
    DEFAULT_MARKUP_COLOR,
    formatShapeSummary,
    parsePoiShape,
    simplifySurfaceStroke,
    tessellateBezierNodes,
    type PoiBezierNode,
    type PoiDrawTool,
    type PoiShape
} from '../../poi-shape';
import type { LiveShapeDraft } from '../poi-shape-renderer';

const POI_CLICK_DRAG_THRESHOLD = 5;
const POI_MARKER_HIT_RADIUS = 18;
const POI_TITLE_MAX_LENGTH = 80;
const POI_DESCRIPTION_MAX_LENGTH = 636;

type PoiEntry = {
    id: string;
    number: number;
    title?: string;
    description?: string;
    color?: string;
    visible?: boolean;
    duration?: number;
    holdTime?: number;
    // Точка-триггер: без анимации/туров; systemName — системное имя (напр. нота "C#4").
    trigger?: boolean;
    systemName?: string;
    animClip?: string;
    animFrom?: number;
    animTo?: number;
    animFps?: number;
    camera?: {
        position: [number, number, number];
        focus: [number, number, number];
        fov?: number;
        roll?: number;
    };
    position: [number, number, number];
    normal: [number, number, number];
    shape?: PoiShape;
    layer?: string;
    layerType?: 'tour' | 'vector';
};

type PoiControllerArgs = {
    canvas: HTMLCanvasElement;
    observer: Observer;
    picker: Picker;
    getMeshInstances: () => Array<MeshInstance>;
    getPickRay: (x: number, y: number) => { origin: Vec3; direction: Vec3 };
    getCameraView: () => { position: [number, number, number]; focus: [number, number, number]; fov?: number } | null;
    applyCameraView: (view: { position: [number, number, number]; focus: [number, number, number]; fov?: number }, duration?: number, onComplete?: () => void) => void;
    getMetersPerSceneUnit?: () => number;
    getSurfaceNormal2d?: () => Vec3 | null;
    worldToScreen?: (point: Vec3) => Vec3;
    onDraftChange?: (draft: LiveShapeDraft | null) => void;
    renderNextFrame: () => void;
};

class PoiController {
    private canvas: HTMLCanvasElement;

    private observer: Observer;

    private picker: Picker;

    private getMeshInstances: () => Array<MeshInstance>;

    private getPickRay: (x: number, y: number) => { origin: Vec3; direction: Vec3 };

    private getCameraView: () => { position: [number, number, number]; focus: [number, number, number]; fov?: number } | null;

    private applyCameraView: (view: { position: [number, number, number]; focus: [number, number, number]; fov?: number }, duration?: number, onComplete?: () => void) => void;

    private getMetersPerSceneUnit?: () => number;

    private getSurfaceNormal2d?: () => Vec3 | null;

    private worldToScreen?: (point: Vec3) => Vec3;

    private onDraftChange?: (draft: LiveShapeDraft | null) => void;

    private renderNextFrame: () => void;

    private draft: LiveShapeDraft | null = null;

    private draftNodes: PoiBezierNode[] = [];

    private draftUndoStack: Array<{ kind: 'stroke' | 'polygon'; color: string; nodes: PoiBezierNode[] }> = [];

    private draftRedoStack: Array<{ kind: 'stroke' | 'polygon'; color: string; nodes: PoiBezierNode[] }> = [];

    private pendingDraftDragSnapshot: { kind: 'stroke' | 'polygon'; color: string; nodes: PoiBezierNode[] } | null = null;

    private vectorUndoStack: Array<{ listRaw: string; activeId: string }> = [];

    private vectorRedoStack: Array<{ listRaw: string; activeId: string }> = [];

    private pendingDragUndoSnapshot: { listRaw: string; activeId: string } | null = null;

    private bezierEditor: PoiBezierEditor | null = null;

    private onDblClick: ((event: MouseEvent) => void) | null = null;

    private onKeyDown: ((event: KeyboardEvent) => void) | null = null;

    private onKeyUp: ((event: KeyboardEvent) => void) | null = null;

    private onWindowBlur: (() => void) | null = null;

    private onCanvasPointerDown: ((event: PointerEvent) => void) | null = null;

    private onWindowPointerMove: ((event: PointerEvent) => void) | null = null;

    private onWindowPointerUp: ((event: PointerEvent) => void) | null = null;

    private spaceOrbitHeld = false;

    private penSuppressClickUntil = 0;

    private penDragState: {
        kind: 'stroke' | 'polygon';
        nodeIndex: number;
        startClientX: number;
        startClientY: number;
        anchor: Vec3;
        normal: Vec3;
        dragged: boolean;
        altFrozenCp1: [number, number, number] | undefined | null;
        pendingMove: { canvasX: number; canvasY: number; altKey: boolean; shiftKey: boolean } | null;
        rafId: number;
    } | null = null;

    private onContextMenu: ((event: MouseEvent) => void) | null = null;

    private onCanvasLeave: (() => void) | null = null;

    private rightClickDown: { clientX: number; clientY: number } | null = null;

    private suppressNextContextMenu = false;

    private lastVertexClick: { time: number; x: number; y: number } | null = null;

    private poiClickDown: { clientX: number; clientY: number; canvasX: number; canvasY: number; shiftKey: boolean } | null = null;

    private poiIsPotentialClick = false;

    private meshGeometryCache = new WeakMap<object, CachedMeshGeometry | null>();

    private overlay: HTMLDivElement | null = null;

    private markerEls = new Map<string, HTMLButtonElement>();

    private draggingPoiId: string | null = null;

    private poiScreenPositions = new Map<string, { x: number; y: number; visible: boolean }>();

    private hoverLabelEl: HTMLDivElement | null = null;

    private hoverLabelTitleEl: HTMLSpanElement | null = null;

    private descriptionToggle: HTMLButtonElement | null = null;

    private expandedPoiId: string | null = null;

    private hoverLabelDescriptionEl: HTMLDivElement | null = null;

    private lastRenderedDescription = '';

    private hoveredPoiId: string | null = null;

    private pinnedPoiId: string | null = null;

    private pinnedCardReady = false;

    private focusRequest = 0;

    private pulseUntil = 0;

    private pulsePoiId: string | null = null;

    private poiListCacheRaw: string | null = null;

    private poiListCache: PoiEntry[] = [];

    private onMouseDown: ((event: MouseEvent) => void) | null = null;

    private onMouseMove: ((event: MouseEvent) => void) | null = null;

    private onMouseUp: ((event: MouseEvent) => void) | null = null;

    constructor(args: PoiControllerArgs) {
        this.canvas = args.canvas;
        this.observer = args.observer;
        this.picker = args.picker;
        this.getMeshInstances = args.getMeshInstances;
        this.getPickRay = args.getPickRay;
        this.getCameraView = args.getCameraView;
        this.applyCameraView = args.applyCameraView;
        this.getMetersPerSceneUnit = args.getMetersPerSceneUnit;
        this.getSurfaceNormal2d = args.getSurfaceNormal2d;
        this.worldToScreen = args.worldToScreen;
        this.onDraftChange = args.onDraftChange;
        this.renderNextFrame = args.renderNextFrame;
        this.initOverlay();
        this.initBezierEditor();
        this.bindEvents();
        this.observer.on('poi.enabled:set', () => {
            if (this.observer.get('poi.enabled')) {
                this.pulseUntil = Date.now() + 650;
            } else {
                this.cancelActiveShape();
            }
            this.updateDrawingCursor();
            this.renderNextFrame();
        });
        this.observer.on('poi.drawTool:set', () => {
            this.cancelActiveShape();
            this.updateDrawingCursor();
            this.renderNextFrame();
        });
        this.observer.on('poi.activeId:set', () => {
            this.renderNextFrame();
        });
        this.observer.on('poi.subTab:set', () => {
            this.cancelActiveShape();
            this.updateDrawingCursor();
            this.renderNextFrame();
        });
        this.observer.on('poi.drawColor:set', () => {
            if (this.draft) {
                this.draft.color = this.getDrawColor();
                this.emitDraft();
            }
        });
        this.updateDrawingCursor();
    }

    /**
     * True while the user is actively dragging a Pen Tool handle, Bézier node, or POI marker pin.
     *
     * @returns `true` if a POI/shape drag gesture owns pointer input.
     */
    isDraggingInteraction(): boolean {
        return !!(this.penDragState || this.draggingPoiId || this.bezierEditor?.isDragging);
    }

    private isPenToolArmed(): boolean {
        if (!this.observer.get('poi.enabled') || this.observer.get('ui.poiMarkersVisible') === false) return false;
        if (this.observer.get('measure.enabled')) return false;
        const tool = this.getDrawTool();
        return tool === 'stroke' || tool === 'polygon';
    }

    private updateDrawingCursor() {
        const armed = !!this.observer.get('poi.enabled') &&
            this.observer.get('poi.subTab') === 'layers' &&
            this.getDrawTool() !== 'none';
        const spaceOrbit = this.spaceOrbitHeld && this.isPenToolArmed();
        this.canvas.classList.toggle('poi-drawing-cursor', armed && !spaceOrbit);
        this.canvas.classList.toggle('poi-space-orbit-cursor', spaceOrbit);
    }

    private clearPenDragState() {
        if (!this.penDragState) return;
        if (this.penDragState.rafId) {
            cancelAnimationFrame(this.penDragState.rafId);
        }
        this.penDragState = null;
    }

    private applyPenHandleDrag(
        state: NonNullable<PoiController['penDragState']>,
        move: { canvasX: number; canvasY: number; altKey: boolean; shiftKey: boolean }
    ) {
        const node = this.draftNodes[state.nodeIndex];
        if (!node || !this.draft) return;

        let pickX = move.canvasX;
        let pickY = move.canvasY;
        if (move.shiftKey && this.worldToScreen) {
            const anchorScreen = this.worldToScreen(state.anchor);
            if (anchorScreen.z > 0) {
                const snapped = snapScreenPointToAngle(anchorScreen.x, anchorScreen.y, pickX, pickY);
                pickX = snapped.x;
                pickY = snapped.y;
            }
        }

        const { origin, direction } = this.getPickRay(pickX, pickY);
        let targetPoint = intersectRayWithPlane(origin, direction, state.anchor, state.normal);
        if (!targetPoint) {
            targetPoint = this.pickSurfaceSync(pickX, pickY)?.point ?? null;
        }
        if (!targetPoint) return;

        const cp2: [number, number, number] = [
            Number(targetPoint.x.toFixed(5)),
            Number(targetPoint.y.toFixed(5)),
            Number(targetPoint.z.toFixed(5))
        ];

        if (move.altKey) {
            if (state.altFrozenCp1 === null) {
                state.altFrozenCp1 = node.cp1 ? [...node.cp1] as [number, number, number] : undefined;
            }
            if (state.altFrozenCp1) {
                node.cp1 = [...state.altFrozenCp1] as [number, number, number];
            } else {
                delete node.cp1;
            }
            node.cp2 = cp2;
        } else {
            state.altFrozenCp1 = null;
            node.cp1 = [
                Number((2 * state.anchor.x - targetPoint.x).toFixed(5)),
                Number((2 * state.anchor.y - targetPoint.y).toFixed(5)),
                Number((2 * state.anchor.z - targetPoint.z).toFixed(5))
            ];
            node.cp2 = cp2;
        }

        this.rebuildDraftFromNodes(false);
    }

    private initBezierEditor() {
        if (!this.worldToScreen) return;
        this.bezierEditor = new PoiBezierEditor({
            canvas: this.canvas,
            getPickRay: this.getPickRay,
            pickSurfaceSync: (x, y) => this.pickSurfaceSync(x, y),
            worldToScreen: this.worldToScreen,
            onNodesChange: (nodes, committing) => this.handleBezierNodesEdited(nodes, committing),
            onFinishDraft: () => this.finishActiveShape()
        });
    }

    private createBudgetedDrape(budgetMs: number) {
        if (this.picker.planePick || !this.worldToScreen) return undefined;
        const deadline = performance.now() + budgetMs;
        let exhausted = false;
        return (worldPoint: Vec3): { point: Vec3; normal: Vec3 } | null => {
            if (exhausted) return null;
            if (performance.now() > deadline) {
                exhausted = true;
                return null;
            }
            if (!this.worldToScreen) return null;
            const screen = this.worldToScreen(worldPoint);
            if (screen.z <= 0) return null;
            const hit = this.pickSurfaceSync(screen.x, screen.y);
            if (!hit) return null;
            const maxDrift = Math.max(0.15, hit.t * 0.08);
            if (hit.point.distance(worldPoint) > maxDrift) return null;
            return { point: hit.point, normal: hit.normal };
        };
    }

    private rebuildDraftFromNodes(drape = false) {
        if (!this.draft) return;
        if (this.draftNodes.length === 0) {
            this.draft = null;
            this.bezierEditor?.clearHoverCursor();
            this.emitDraft();
            return;
        }
        const tess = tessellateBezierNodes(this.draftNodes, false, drape ? this.createBudgetedDrape(8) : undefined);
        this.draft.points = tess.points.map(p => new Vec3(p[0], p[1], p[2]));
        this.draft.normals = tess.normals.map(n => new Vec3(n[0], n[1], n[2]));
        this.emitDraft();
    }

    private cloneBezierNodes(nodes: PoiBezierNode[]): PoiBezierNode[] {
        return nodes.map(n => ({
            pos: [...n.pos] as [number, number, number],
            normal: [...n.normal] as [number, number, number],
            ...(n.cp1 ? { cp1: [...n.cp1] as [number, number, number] } : {}),
            ...(n.cp2 ? { cp2: [...n.cp2] as [number, number, number] } : {})
        }));
    }

    private pushVectorUndoSnapshot(snapshot?: { listRaw: string; activeId: string }) {
        const entry = snapshot ?? {
            listRaw: String(this.observer.get('poi.list') ?? '[]'),
            activeId: String(this.observer.get('poi.activeId') ?? '')
        };
        const top = this.vectorUndoStack[this.vectorUndoStack.length - 1];
        if (top && top.listRaw === entry.listRaw && top.activeId === entry.activeId) return;
        this.vectorUndoStack.push(entry);
        if (this.vectorUndoStack.length > 50) this.vectorUndoStack.shift();
        this.vectorRedoStack.length = 0;
    }

    private restoreVectorSnapshot(entry: { listRaw: string; activeId: string }) {
        this.poiListCacheRaw = null;
        this.observer.set('poi.list', entry.listRaw);
        this.setActivePoi(entry.activeId || null);
        this.renderNextFrame();
    }

    /**
     * Undo the last draft vertex or committed vector shape edit.
     *
     * @returns `true` if a step was undone.
     */
    undoVectorEdit(): boolean {
        if (this.draft && this.draftUndoStack.length > 0) {
            const prev = this.draftUndoStack.pop()!;
            this.draftRedoStack.push({
                kind: this.draft.kind,
                color: this.draft.color,
                nodes: this.cloneBezierNodes(this.draftNodes)
            });
            this.draftNodes = this.cloneBezierNodes(prev.nodes);
            if (this.draftNodes.length === 0) {
                this.draft = null;
                this.bezierEditor?.clearHoverCursor();
                this.emitDraft();
            } else {
                this.draft = {
                    kind: prev.kind,
                    color: prev.color,
                    points: [],
                    normals: []
                };
                this.rebuildDraftFromNodes(false);
            }
            return true;
        }

        if (!this.draft && this.vectorUndoStack.length > 0) {
            const current = {
                listRaw: String(this.observer.get('poi.list') ?? '[]'),
                activeId: String(this.observer.get('poi.activeId') ?? '')
            };
            const prev = this.vectorUndoStack.pop()!;
            this.vectorRedoStack.push(current);
            if (this.vectorRedoStack.length > 50) this.vectorRedoStack.shift();
            this.restoreVectorSnapshot(prev);
            return true;
        }
        return false;
    }

    /**
     * Redo the last undone draft vertex or vector shape edit.
     *
     * @returns `true` if a step was redone.
     */
    redoVectorEdit(): boolean {
        if (this.draftRedoStack.length > 0 && (this.draft || this.getDrawTool() === 'stroke' || this.getDrawTool() === 'polygon')) {
            const next = this.draftRedoStack.pop()!;
            this.draftUndoStack.push({
                kind: this.draft?.kind ?? next.kind,
                color: this.draft?.color ?? next.color,
                nodes: this.cloneBezierNodes(this.draftNodes)
            });
            this.draftNodes = this.cloneBezierNodes(next.nodes);
            this.draft = {
                kind: next.kind,
                color: next.color,
                points: [],
                normals: []
            };
            this.rebuildDraftFromNodes(false);
            return true;
        }

        if (!this.draft && this.vectorRedoStack.length > 0) {
            const current = {
                listRaw: String(this.observer.get('poi.list') ?? '[]'),
                activeId: String(this.observer.get('poi.activeId') ?? '')
            };
            const next = this.vectorRedoStack.pop()!;
            this.vectorUndoStack.push(current);
            if (this.vectorUndoStack.length > 50) this.vectorUndoStack.shift();
            this.restoreVectorSnapshot(next);
            return true;
        }
        return false;
    }

    private handleBezierNodesEdited(nodes: PoiBezierNode[], committing: boolean) {
        if (this.draft && this.draftNodes.length > 0) {
            if (!committing) {
                if (!this.pendingDraftDragSnapshot) {
                    this.pendingDraftDragSnapshot = {
                        kind: this.draft.kind,
                        color: this.draft.color,
                        nodes: this.cloneBezierNodes(this.draftNodes)
                    };
                }
            } else {
                const snap = this.pendingDraftDragSnapshot ?? {
                    kind: this.draft.kind,
                    color: this.draft.color,
                    nodes: this.cloneBezierNodes(this.draftNodes)
                };
                this.pendingDraftDragSnapshot = null;
                this.draftUndoStack.push(snap);
                if (this.draftUndoStack.length > 50) this.draftUndoStack.shift();
                this.draftRedoStack.length = 0;
            }
            this.draftNodes = nodes;
            this.rebuildDraftFromNodes(committing);
            return;
        }

        const activeId = String(this.observer.get('poi.activeId') ?? '');
        if (!activeId) return;
        const list = this.getPoiList();
        const target = list.find(p => p.id === activeId);
        if (!target?.shape) return;

        const closed = target.shape.kind === 'polygon';
        const minNodes = closed ? 3 : 2;
        if (nodes.length < minNodes) return;

        if (!committing) {
            if (!this.pendingDragUndoSnapshot) {
                this.pendingDragUndoSnapshot = {
                    listRaw: String(this.observer.get('poi.list') ?? '[]'),
                    activeId
                };
            }
        } else {
            const snap = this.pendingDragUndoSnapshot ?? {
                listRaw: String(this.observer.get('poi.list') ?? '[]'),
                activeId
            };
            this.pendingDragUndoSnapshot = null;
            this.pushVectorUndoSnapshot(snap);
        }

        const tess = tessellateBezierNodes(nodes, closed, committing ? this.createBudgetedDrape(12) : undefined);
        if (tess.points.length < minNodes) return;

        const metersPerUnit = this.getMetersPerSceneUnit?.() ?? (Number(this.observer.get('measure.unitScale')) || 1);
        const metrics = computeShapeMetrics(target.shape.kind, tess.points, metersPerUnit);
        const anchor = computeShapeAnchor(tess.points, tess.normals);

        const nextShape: PoiShape = {
            kind: target.shape.kind,
            points: tess.points,
            normals: tess.normals,
            bezier: nodes,
            lengthM: metrics.lengthM,
            ...(metrics.areaM2 !== undefined ? { areaM2: metrics.areaM2 } : {})
        };
        const updated = list.map((poi) => {
            if (poi.id !== activeId) return poi;
            return {
                ...poi,
                position: anchor.position,
                normal: anchor.normal,
                shape: nextShape
            };
        });
        this.setPoiList(updated);
    }

    private syncBezierEditor(pois: PoiEntry[]) {
        if (!this.bezierEditor) return;
        const editEnabled = !!this.observer.get('poi.enabled');
        const isLayersTab = this.observer.get('poi.subTab') === 'layers';
        if (!editEnabled || !isLayersTab) {
            this.bezierEditor.sync(null);
            return;
        }

        if (this.draft && this.draftNodes.length > 0) {
            this.bezierEditor.sync({
                key: '__draft__',
                closed: this.draft.kind === 'polygon',
                color: this.draft.color,
                nodes: this.draftNodes,
                isDraft: true
            });
            return;
        }

        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const activePoi = activeId ? pois.find(p => p.id === activeId && this.isVectorEntry(p) && !!p.shape && p.visible !== false) : null;
        if (!activePoi?.shape) {
            this.bezierEditor.sync(null);
            return;
        }

        const parsedShape = parsePoiShape(activePoi.shape);
        if (!parsedShape) {
            this.bezierEditor.sync(null);
            return;
        }

        this.bezierEditor.sync({
            key: activePoi.id,
            closed: parsedShape.kind === 'polygon',
            color: activePoi.color || DEFAULT_MARKUP_COLOR,
            nodes: bezierNodesFromShape(parsedShape),
            isDraft: false
        });
    }

    private getDrawTool(): PoiDrawTool {
        if (this.observer.get('poi.subTab') !== 'layers') {
            return 'pin';
        }
        const raw = this.observer.get('poi.drawTool');
        if (raw === 'pin' || raw === 'stroke' || raw === 'polygon') return raw;
        return 'none';
    }

    private getDrawColor(): string {
        const raw = String(this.observer.get('poi.drawColor') ?? '').trim();
        return /^#[0-9a-f]{6}$/i.test(raw) ? raw : DEFAULT_MARKUP_COLOR;
    }

    private emitDraft() {
        const count = this.draftNodes.length > 0 ? this.draftNodes.length : (this.draft ? this.draft.points.length : 0);
        this.observer.set('poi.draftCount', count);
        this.onDraftChange?.(this.draft);
        this.renderNextFrame();
    }

    private shouldShowOverlay(poiCount: number) {
        if (poiCount === 0 || this.observer.get('ui.poiMarkersVisible') === false) return false;
        if (this.observer.get('ui.spinner')) return false;
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        if (embed?.enabled && !embed.poi) return false;

        const leftPanel = document.getElementById('panel-left');
        const panelExpanded = leftPanel?.classList.contains('expanded') ?? false;
        const editEnabled = !!this.observer.get('poi.enabled');

        return !panelExpanded || editEnabled;
    }

    private initOverlay() {
        const wrapper = this.canvas.parentElement;
        if (!wrapper) return;

        this.overlay = document.createElement('div');
        this.overlay.id = 'poi-overlay';
        this.overlay.className = 'poi-overlay';
        this.hoverLabelEl = document.createElement('div');
        this.hoverLabelEl.className = 'poi-hover-label';
        this.hoverLabelTitleEl = document.createElement('span');
        this.hoverLabelTitleEl.className = 'poi-hover-label-title';
        this.descriptionToggle = document.createElement('button');
        this.descriptionToggle.type = 'button';
        this.descriptionToggle.className = 'poi-description-toggle';
        this.descriptionToggle.hidden = true;
        this.descriptionToggle.setAttribute('aria-controls', 'poi-card-description');
        this.descriptionToggle.addEventListener('click', () => {
            this.expandedPoiId = this.expandedPoiId === this.pinnedPoiId ? null : this.pinnedPoiId;
            this.renderNextFrame();
        });
        this.hoverLabelDescriptionEl = document.createElement('div');
        this.hoverLabelDescriptionEl.className = 'poi-hover-label-description';
        this.hoverLabelDescriptionEl.id = 'poi-card-description';
        this.hoverLabelEl.style.display = 'none';
        this.hoverLabelEl.append(this.hoverLabelTitleEl, this.descriptionToggle);
        this.hoverLabelEl.appendChild(this.hoverLabelDescriptionEl);
        this.overlay.appendChild(this.hoverLabelEl);
        wrapper.appendChild(this.overlay);
    }

    private bindEvents() {
        this.onMouseDown = (event: MouseEvent) => {
            const onCanvasOrOverlay = event.target === this.canvas ||
                (event.target instanceof Element && !!event.target.closest('.poi-bezier-overlay'));

            // Short right-click (without drag) finishes the active line/polygon or exits draw mode
            // (QGIS / AutoCAD / Metashape standard; right-drag still pans the 3D camera normally).
            if (event.button === 2) {
                if (!onCanvasOrOverlay) return;
                if (!this.observer.get('poi.enabled') || this.observer.get('measure.enabled')) return;
                const tool = this.getDrawTool();
                if (this.draft || tool === 'stroke' || tool === 'polygon') {
                    this.rightClickDown = { clientX: event.clientX, clientY: event.clientY };
                }
                return;
            }

            if (event.button !== 0 || (event.target !== this.canvas && !(event.target instanceof Element && event.target.closest('.poi-marker')))) return;
            if (!this.observer.get('poi.enabled') || this.observer.get('ui.poiMarkersVisible') === false) return;
            if (this.observer.get('measure.enabled')) return;

            const rect = this.canvas.getBoundingClientRect();
            const canvasX = event.clientX - rect.left;
            const canvasY = event.clientY - rect.top;
            const tool = this.getDrawTool();

            if (tool === 'pin' || tool === 'none') {
                const grabbedPoiId = this.findPoiNearScreenPoint(canvasX, canvasY);
                if (grabbedPoiId) {
                    this.draggingPoiId = grabbedPoiId;
                    // Select in list immediately — event.preventDefault() below will
                    // suppress the subsequent click event in most browsers.
                    this.setActivePoi(grabbedPoiId);
                    this.poiIsPotentialClick = false;
                    this.poiClickDown = null;
                    event.preventDefault();
                    return;
                }
            }

            if (event.target !== this.canvas) return;
            if (this.bezierEditor?.isDragging || this.spaceOrbitHeld || this.penDragState || Date.now() < this.penSuppressClickUntil) return;

            this.poiClickDown = {
                clientX: event.clientX,
                clientY: event.clientY,
                canvasX,
                canvasY,
                shiftKey: event.shiftKey || event.metaKey || event.ctrlKey
            };
            this.poiIsPotentialClick = true;
        };

        // Classic Pen Tool: capture LMB pointerdown on the canvas while Line/Polygon is armed
        // BEFORE PlayCanvas KeyboardMouseSource starts orbiting. Short click places a sharp
        // corner; click-and-drag pulls symmetric Bézier handles in the surface tangent plane.
        // Holding Space temporarily lets pointerdown pass through to orbit the 3D camera.
        this.onCanvasPointerDown = (event: PointerEvent) => {
            if (event.button !== 0 || event.target !== this.canvas) return;
            if (!this.observer.get('poi.enabled') || this.observer.get('ui.poiMarkersVisible') === false) return;
            if (this.observer.get('measure.enabled') || this.spaceOrbitHeld || this.bezierEditor?.isDragging) return;

            const tool = this.getDrawTool();
            const rect = this.canvas.getBoundingClientRect();
            const canvasX = event.clientX - rect.left;
            const canvasY = event.clientY - rect.top;

            // Block camera/surface-pivot pointerdown when grabbing an existing POI pin so
            // pin dragging in onMouseDown never starts an orbit gesture underneath.
            if (tool === 'pin' || tool === 'none') {
                if (this.findPoiNearScreenPoint(canvasX, canvasY)) {
                    event.stopImmediatePropagation();
                }
                return;
            }
            if (tool !== 'stroke' && tool !== 'polygon') return;

            const now = Date.now();
            const minNodes = tool === 'polygon' ? 3 : 2;

            // Rapid second click on the same spot finishes the active line/polygon.
            const prev = this.lastVertexClick;
            const isRapidSecondClick = !!prev &&
                (now - prev.time) < 340 &&
                Math.hypot(canvasX - prev.x, canvasY - prev.y) <= 10;
            if (isRapidSecondClick && this.draft?.kind === tool && this.draftNodes.length >= minNodes) {
                event.stopImmediatePropagation();
                event.preventDefault();
                this.penSuppressClickUntil = now + 120;
                this.lastVertexClick = null;
                this.finishActiveShape();
                return;
            }

            // Clicking near vertex #0 closes an active polygon cleanly.
            if (tool === 'polygon' && this.draft?.kind === 'polygon' && this.draftNodes.length >= 3 && this.worldToScreen) {
                const firstScreen = this.worldToScreen(new Vec3(this.draftNodes[0].pos));
                if (firstScreen.z > 0 && Math.hypot(firstScreen.x - canvasX, firstScreen.y - canvasY) <= 18) {
                    event.stopImmediatePropagation();
                    event.preventDefault();
                    this.penSuppressClickUntil = now + 120;
                    this.finishActiveShape();
                    return;
                }
            }

            const snapPoint = this.bezierEditor ?
                this.bezierEditor.getSnappedDraftPoint(canvasX, canvasY, event.shiftKey) :
                { x: canvasX, y: canvasY };
            const hit = this.pickSurfaceSync(snapPoint.x, snapPoint.y);
            if (!hit) return;

            event.stopImmediatePropagation();
            event.preventDefault();
            this.penSuppressClickUntil = now + 400;
            this.poiIsPotentialClick = false;
            this.poiClickDown = null;
            this.lastVertexClick = { time: now, x: snapPoint.x, y: snapPoint.y };

            const newNode: PoiBezierNode = {
                pos: [
                    Number(hit.point.x.toFixed(5)),
                    Number(hit.point.y.toFixed(5)),
                    Number(hit.point.z.toFixed(5))
                ],
                normal: [
                    Number(hit.normal.x.toFixed(4)),
                    Number(hit.normal.y.toFixed(4)),
                    Number(hit.normal.z.toFixed(4))
                ]
            };

            if (!this.draft || this.draft.kind !== tool) {
                this.draftUndoStack = [{ kind: tool, color: this.getDrawColor(), nodes: [] }];
                this.draftRedoStack = [];
                this.pendingDraftDragSnapshot = null;
                this.draftNodes = [newNode];
                this.draft = {
                    kind: tool,
                    color: this.getDrawColor(),
                    points: [hit.point.clone()],
                    normals: [hit.normal.clone()]
                };
                this.emitDraft();
            } else {
                const lastNode = this.draftNodes[this.draftNodes.length - 1];
                if (lastNode && Math.hypot(
                    lastNode.pos[0] - newNode.pos[0],
                    lastNode.pos[1] - newNode.pos[1],
                    lastNode.pos[2] - newNode.pos[2]
                ) < 1e-5) {
                    return;
                }
                this.draftUndoStack.push({
                    kind: tool,
                    color: this.draft.color,
                    nodes: this.cloneBezierNodes(this.draftNodes)
                });
                if (this.draftUndoStack.length > 50) this.draftUndoStack.shift();
                this.draftRedoStack.length = 0;
                this.draftNodes.push(newNode);
                this.rebuildDraftFromNodes(false);
            }

            this.clearPenDragState();
            this.penDragState = {
                kind: tool,
                nodeIndex: this.draftNodes.length - 1,
                startClientX: event.clientX,
                startClientY: event.clientY,
                anchor: hit.point.clone(),
                normal: hit.normal.clone(),
                dragged: false,
                altFrozenCp1: null,
                pendingMove: null,
                rafId: 0
            };
        };

        this.onWindowPointerMove = (event: PointerEvent) => {
            const state = this.penDragState;
            if (!state) return;
            const dist = Math.hypot(event.clientX - state.startClientX, event.clientY - state.startClientY);
            if (!state.dragged) {
                if (dist <= POI_CLICK_DRAG_THRESHOLD) return;
                state.dragged = true;
                this.bezierEditor?.clearHoverCursor();
            }
            const rect = this.canvas.getBoundingClientRect();
            state.pendingMove = {
                canvasX: event.clientX - rect.left,
                canvasY: event.clientY - rect.top,
                altKey: event.altKey,
                shiftKey: event.shiftKey
            };
            event.preventDefault();
            if (!state.rafId) {
                state.rafId = requestAnimationFrame(() => {
                    state.rafId = 0;
                    const move = state.pendingMove;
                    state.pendingMove = null;
                    if (move && this.penDragState === state) {
                        this.applyPenHandleDrag(state, move);
                    }
                });
            }
        };

        this.onWindowPointerUp = (event: PointerEvent) => {
            const state = this.penDragState;
            if (!state) return;
            if (state.rafId) {
                cancelAnimationFrame(state.rafId);
                state.rafId = 0;
            }
            if (state.pendingMove) {
                const move = state.pendingMove;
                state.pendingMove = null;
                this.applyPenHandleDrag(state, move);
            }
            this.penDragState = null;
            this.penSuppressClickUntil = Date.now() + 80;
            if (this.draft && this.draftNodes.length >= 2) {
                this.rebuildDraftFromNodes(true);
            }
            const rect = this.canvas.getBoundingClientRect();
            const canvasX = event.clientX - rect.left;
            const canvasY = event.clientY - rect.top;
            if (this.draft && canvasX >= 0 && canvasY >= 0 && canvasX <= rect.width && canvasY <= rect.height) {
                this.bezierEditor?.setHoverCursor(canvasX, canvasY, event.shiftKey);
            }
        };

        this.onMouseMove = (event: MouseEvent) => {
            if (this.bezierEditor?.isDragging || this.penDragState) return;
            const rect = this.canvas.getBoundingClientRect();
            const canvasX = event.clientX - rect.left;
            const canvasY = event.clientY - rect.top;

            if (this.draft && !this.spaceOrbitHeld && (this.draft.kind === 'polygon' || this.draft.kind === 'stroke') && this.observer.get('poi.enabled')) {
                // Lightweight screen-space SVG rubber-band preview: zero CPU raycast, zero GPU rebuild.
                this.bezierEditor?.setHoverCursor(canvasX, canvasY, event.shiftKey);
            }

            if (this.draggingPoiId) {
                this.movePoiTo(this.draggingPoiId, canvasX, canvasY).catch(() => {});
                return;
            }
            if (!this.poiIsPotentialClick || !this.poiClickDown) return;
            const dx = event.clientX - this.poiClickDown.clientX;
            const dy = event.clientY - this.poiClickDown.clientY;
            if (Math.hypot(dx, dy) > POI_CLICK_DRAG_THRESHOLD) {
                this.poiIsPotentialClick = false;
            }
        };

        this.onMouseUp = (event: MouseEvent) => {
            if (event.button === 2) {
                const down = this.rightClickDown;
                this.rightClickDown = null;
                if (down && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) <= POI_CLICK_DRAG_THRESHOLD) {
                    this.suppressNextContextMenu = true;
                    if (this.draft) {
                        const minNodes = this.draft.kind === 'polygon' ? 3 : 2;
                        if (this.draftNodes.length >= minNodes) {
                            this.finishActiveShape();
                        } else {
                            this.cancelActiveShape();
                            if (this.observer.get('poi.subTab') === 'layers') {
                                this.observer.set('poi.drawTool', 'none');
                            }
                        }
                    } else if (this.observer.get('poi.subTab') === 'layers' && this.getDrawTool() !== 'none') {
                        this.observer.set('poi.drawTool', 'none');
                    }
                }
                return;
            }

            if (event.button !== 0) return;
            if (this.draggingPoiId) {
                this.draggingPoiId = null;
                this.renderNextFrame();
            }
            if (this.poiIsPotentialClick && this.poiClickDown && !this.spaceOrbitHeld && !this.penDragState && Date.now() >= this.penSuppressClickUntil && !this.bezierEditor?.isDragging && this.observer.get('poi.enabled') && !this.observer.get('measure.enabled')) {
                const tool = this.getDrawTool();
                if (tool === 'polygon' || tool === 'stroke') {
                    const now = Date.now();
                    const prev = this.lastVertexClick;
                    const minNodes = tool === 'polygon' ? 3 : 2;
                    const isRapidSecondClick = !!prev &&
                        (now - prev.time) < 340 &&
                        Math.hypot(this.poiClickDown.canvasX - prev.x, this.poiClickDown.canvasY - prev.y) <= 10;
                    if (isRapidSecondClick && this.draft?.kind === tool && this.draftNodes.length >= minNodes) {
                        this.lastVertexClick = null;
                        this.finishActiveShape();
                    } else {
                        const snapPoint = this.bezierEditor ?
                            this.bezierEditor.getSnappedDraftPoint(this.poiClickDown.canvasX, this.poiClickDown.canvasY, this.poiClickDown.shiftKey) :
                            { x: this.poiClickDown.canvasX, y: this.poiClickDown.canvasY };
                        this.lastVertexClick = { time: now, x: snapPoint.x, y: snapPoint.y };
                        this.addShapeVertexAt(tool, snapPoint.x, snapPoint.y).catch(() => {});
                    }
                } else if (tool === 'pin') {
                    this.addPoiAt(this.poiClickDown.canvasX, this.poiClickDown.canvasY).catch(() => {});
                } else if (tool === 'none' && this.observer.get('poi.subTab') === 'layers') {
                    // Clicking empty model canvas while in edit/view mode hides active Bézier handles.
                    if (this.observer.get('poi.activeId')) {
                        this.setActivePoi(null);
                    }
                }
            }
            this.poiIsPotentialClick = false;
            this.poiClickDown = null;
        };

        this.onContextMenu = (event: MouseEvent) => {
            if (!this.suppressNextContextMenu) return;
            this.suppressNextContextMenu = false;
            event.preventDefault();
            event.stopPropagation();
        };

        this.onCanvasLeave = () => {
            this.bezierEditor?.clearHoverCursor();
        };

        this.onDblClick = (event: MouseEvent) => {
            const onCanvasOrOverlay = event.target === this.canvas ||
                (event.target instanceof Element && !!event.target.closest('.poi-bezier-overlay'));
            if (!onCanvasOrOverlay) return;
            if (!this.observer.get('poi.enabled')) return;
            const tool = this.getDrawTool();
            if (tool !== 'polygon' && tool !== 'stroke') return;
            const minNodes = tool === 'polygon' ? 3 : 2;
            if (this.draft?.kind === tool && this.draftNodes.length >= minNodes) {
                event.preventDefault();
                event.stopPropagation();
                this.finishActiveShape();
            }
        };

        this.onKeyDown = (event: KeyboardEvent) => {
            if (!this.observer.get('poi.enabled')) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;

            if (event.code === 'Space' && this.isPenToolArmed() && !this.penDragState) {
                event.preventDefault();
                if (!this.spaceOrbitHeld) {
                    this.spaceOrbitHeld = true;
                    this.bezierEditor?.clearHoverCursor();
                    this.updateDrawingCursor();
                }
                return;
            }

            // Standard Undo (Ctrl/Cmd+Z) and Redo (Ctrl/Cmd+Shift+Z / Ctrl+Y) using physical key codes
            // so shortcuts work identically on English and Russian keyboard layouts.
            const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
            if (mod && this.observer.get('poi.subTab') === 'layers') {
                const isUndo = event.code === 'KeyZ' && !event.shiftKey;
                const isRedo = (event.code === 'KeyZ' && event.shiftKey) || (event.code === 'KeyY' && !event.shiftKey);
                if (isUndo) {
                    if (this.undoVectorEdit()) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
                if (isRedo) {
                    if (this.redoVectorEdit()) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
            }

            if (this.draft) {
                const minNodes = this.draft.kind === 'polygon' ? 3 : 2;
                if (event.key === 'Escape') {
                    event.preventDefault();
                    this.cancelActiveShape();
                    return;
                }
                if (event.key === 'Enter' && this.draftNodes.length >= minNodes) {
                    event.preventDefault();
                    this.finishActiveShape();
                    return;
                }
                if (event.key === 'Backspace' && this.draftNodes.length > 0) {
                    event.preventDefault();
                    if (!this.undoVectorEdit()) {
                        this.draftNodes.pop();
                        if (this.draftNodes.length === 0) {
                            this.draft = null;
                            this.bezierEditor?.clearHoverCursor();
                            this.emitDraft();
                        } else {
                            this.rebuildDraftFromNodes(false);
                        }
                    }
                }
                return;
            }

            if (event.key === 'Escape' && this.observer.get('poi.subTab') === 'layers') {
                if (this.getDrawTool() !== 'none') {
                    event.preventDefault();
                    this.observer.set('poi.drawTool', 'none');
                } else if (this.observer.get('poi.activeId')) {
                    event.preventDefault();
                    this.setActivePoi(null);
                }
            }
        };

        this.onKeyUp = (event: KeyboardEvent) => {
            if (event.code === 'Space' && this.spaceOrbitHeld) {
                this.spaceOrbitHeld = false;
                this.updateDrawingCursor();
            }
        };

        this.onWindowBlur = () => {
            if (this.spaceOrbitHeld) {
                this.spaceOrbitHeld = false;
                this.updateDrawingCursor();
            }
            this.clearPenDragState();
        };

        this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown, true);
        window.addEventListener('pointermove', this.onWindowPointerMove);
        window.addEventListener('pointerup', this.onWindowPointerUp);
        window.addEventListener('pointercancel', this.onWindowPointerUp);
        document.addEventListener('mousedown', this.onMouseDown, true);
        document.addEventListener('mousemove', this.onMouseMove);
        document.addEventListener('mouseup', this.onMouseUp);
        document.addEventListener('dblclick', this.onDblClick, true);
        document.addEventListener('contextmenu', this.onContextMenu, true);
        document.addEventListener('keydown', this.onKeyDown);
        document.addEventListener('keyup', this.onKeyUp);
        window.addEventListener('blur', this.onWindowBlur);
        this.canvas.addEventListener('mouseleave', this.onCanvasLeave);
    }

    dispose() {
        this.cancelActiveShape();
        this.clearPenDragState();
        this.spaceOrbitHeld = false;
        this.canvas.classList.remove('poi-drawing-cursor');
        this.canvas.classList.remove('poi-space-orbit-cursor');
        this.bezierEditor?.dispose();
        this.bezierEditor = null;
        if (this.onCanvasPointerDown) {
            this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDown, true);
            this.onCanvasPointerDown = null;
        }
        if (this.onWindowPointerMove) {
            window.removeEventListener('pointermove', this.onWindowPointerMove);
            this.onWindowPointerMove = null;
        }
        if (this.onWindowPointerUp) {
            window.removeEventListener('pointerup', this.onWindowPointerUp);
            window.removeEventListener('pointercancel', this.onWindowPointerUp);
            this.onWindowPointerUp = null;
        }
        if (this.onMouseDown) {
            document.removeEventListener('mousedown', this.onMouseDown, true);
            this.onMouseDown = null;
        }
        if (this.onMouseMove) {
            document.removeEventListener('mousemove', this.onMouseMove);
            this.onMouseMove = null;
        }
        if (this.onMouseUp) {
            document.removeEventListener('mouseup', this.onMouseUp);
            this.onMouseUp = null;
        }
        if (this.onDblClick) {
            document.removeEventListener('dblclick', this.onDblClick, true);
            this.onDblClick = null;
        }
        if (this.onContextMenu) {
            document.removeEventListener('contextmenu', this.onContextMenu, true);
            this.onContextMenu = null;
        }
        if (this.onKeyDown) {
            document.removeEventListener('keydown', this.onKeyDown);
            this.onKeyDown = null;
        }
        if (this.onKeyUp) {
            document.removeEventListener('keyup', this.onKeyUp);
            this.onKeyUp = null;
        }
        if (this.onWindowBlur) {
            window.removeEventListener('blur', this.onWindowBlur);
            this.onWindowBlur = null;
        }
        if (this.onCanvasLeave) {
            this.canvas.removeEventListener('mouseleave', this.onCanvasLeave);
            this.onCanvasLeave = null;
        }
        this.markerEls.forEach(marker => marker.remove());
        this.markerEls.clear();
        this.poiScreenPositions.clear();
        this.overlay?.remove();
        this.overlay = null;
        this.hoverLabelEl = null;
        this.hoverLabelTitleEl = null;
        this.descriptionToggle = null;
        this.hoverLabelDescriptionEl = null;
    }

    private getPoiList() {
        const raw = String(this.observer.get('poi.list') ?? '[]');
        if (this.poiListCacheRaw === raw) {
            return this.poiListCache;
        }

        try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed as PoiEntry[] : [];
            this.poiListCacheRaw = raw;
            this.poiListCache = list;
            return list;
        } catch {
            this.poiListCacheRaw = raw;
            this.poiListCache = [];
            return this.poiListCache;
        }
    }

    private isVectorEntry(poi: PoiEntry): boolean {
        return poi.layerType === 'vector' || !!poi.shape;
    }

    private getDefaultVectorLayerName(): string {
        const lang = this.observer.get('ui.language');
        return lang === 'ru' ? 'Слой 1' : (lang === 'zh' ? '图层 1' : 'Layer 1');
    }

    private getDefaultTourName(): string {
        const lang = this.observer.get('ui.language');
        return lang === 'ru' ? 'Тур 1' : (lang === 'zh' ? '导览 1' : 'Tour 1');
    }

    private getActiveTourName(list?: PoiEntry[]): string {
        const explicit = String(this.observer.get('poi.activeTour') ?? '').trim();
        if (explicit) return explicit;
        const source = list ?? this.getPoiList();
        const firstTour = source.find(p => !this.isVectorEntry(p));
        if (firstTour?.layer?.trim()) return firstTour.layer.trim();
        const extras = this.observer.get('poi.extraTours');
        if (Array.isArray(extras) && typeof extras[0] === 'string' && extras[0].trim()) {
            return extras[0].trim();
        }
        return this.getDefaultTourName();
    }

    private getExtraTours(): string[] {
        const raw = this.observer.get('poi.extraTours');
        return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
    }

    private setPoiList(list: PoiEntry[]) {
        // Каждый тур нумеруется отдельно (1, 2, 3…). Триггеры (0) и векторные слои
        // (линии/полигоны/метки слоя) не сбивают нумерацию и последовательность туров.
        const defaultTour = this.getDefaultTourName();
        const tourCounts = new Map<string, number>();
        let vecN = 0;
        const renumbered = list.map((poi) => {
            if (poi.trigger) return { ...poi, number: 0 };
            if (this.isVectorEntry(poi)) return { ...poi, number: ++vecN };
            const tourKey = poi.layer?.trim() || defaultTour;
            const nextN = (tourCounts.get(tourKey) ?? 0) + 1;
            tourCounts.set(tourKey, nextN);
            return { ...poi, number: nextN };
        });
        const raw = JSON.stringify(renumbered);
        this.poiListCacheRaw = raw;
        this.poiListCache = renumbered;
        this.observer.set('poi.list', raw);
        this.renderNextFrame();
    }

    private setActivePoi(id: string | null) {
        this.observer.set('poi.activeId', id || '');
    }

    private findPoiNearScreenPoint(x: number, y: number) {
        let bestId: string | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;

        this.poiScreenPositions.forEach((screen, id) => {
            if (!screen.visible) return;
            const distance = Math.hypot(screen.x - x, screen.y - y);
            if (distance <= POI_MARKER_HIT_RADIUS && distance < bestDistance) {
                bestDistance = distance;
                bestId = id;
            }
        });

        return bestId;
    }

    private pickSurfaceHit(x: number, y: number) {
        const { origin, direction } = this.getPickRay(x, y);
        let bestHit: ReturnType<typeof intersectMeshTrianglesDetailed> = null;

        this.getMeshInstances().forEach((mi) => {
            const aabb = mi.aabb;
            if (!aabb) return;

            const min = aabb.getMin();
            const max = aabb.getMax();
            let tMin = -Infinity;
            let tMax = Infinity;

            const testAxis = (originValue: number, dirValue: number, minValue: number, maxValue: number) => {
                if (Math.abs(dirValue) <= 1e-8) {
                    return originValue >= minValue && originValue <= maxValue;
                }
                const invDir = 1 / dirValue;
                let t1 = (minValue - originValue) * invDir;
                let t2 = (maxValue - originValue) * invDir;
                if (t1 > t2) {
                    const tmp = t1;
                    t1 = t2;
                    t2 = tmp;
                }
                tMin = Math.max(tMin, t1);
                tMax = Math.min(tMax, t2);
                return tMax >= tMin;
            };

            if (!testAxis(origin.x, direction.x, min.x, max.x) ||
                !testAxis(origin.y, direction.y, min.y, max.y) ||
                !testAxis(origin.z, direction.z, min.z, max.z)) {
                return;
            }

            const hit = intersectMeshTrianglesDetailed(mi, origin, direction, bestHit?.t ?? Number.POSITIVE_INFINITY, this.meshGeometryCache);
            if (!hit) return;
            bestHit = hit;
        });

        return bestHit;
    }

    private async pickPoiPlacement(x: number, y: number) {
        if (!this.picker.planePick) {
            const hit = this.pickSurfaceHit(x, y);
            if (hit) {
                const offset = Math.max(0.001, Math.min(0.02, hit.t * 0.0005));
                return {
                    point: hit.point.clone().add(hit.normal.clone().mulScalar(offset)),
                    normal: hit.normal.clone()
                };
            }
        }

        const pickedPoint = await this.picker.pick(x, y);
        if (!pickedPoint) {
            return null;
        }

        const { direction } = this.getPickRay(x, y);
        const normal = direction.clone().mulScalar(-1).normalize();
        const anchored = pickedPoint.clone().add(normal.clone().mulScalar(0.002));
        return { point: anchored, normal };
    }

    private pickSurfaceSync(x: number, y: number): { point: Vec3; normal: Vec3; t: number } | null {
        if (this.picker.planePick) {
            const p = this.picker.planePick(x, y);
            if (!p) return null;
            const n2d = this.getSurfaceNormal2d?.();
            const normal = n2d ? n2d.clone().normalize() : this.getPickRay(x, y).direction.clone().mulScalar(-1).normalize();
            return { point: p.clone(), normal, t: 1 };
        }
        const hit = this.pickSurfaceHit(x, y);
        if (!hit) return null;
        return { point: hit.point.clone(), normal: hit.normal.clone(), t: hit.t };
    }

    private async addShapeVertexAt(kind: 'stroke' | 'polygon', x: number, y: number) {
        const placement = this.pickSurfaceSync(x, y) ?? await this.pickPoiPlacement(x, y);
        if (!placement) return;

        const newNode: PoiBezierNode = {
            pos: [
                Number(placement.point.x.toFixed(5)),
                Number(placement.point.y.toFixed(5)),
                Number(placement.point.z.toFixed(5))
            ],
            normal: [
                Number(placement.normal.x.toFixed(4)),
                Number(placement.normal.y.toFixed(4)),
                Number(placement.normal.z.toFixed(4))
            ]
        };

        if (!this.draft || this.draft.kind !== kind) {
            this.draftUndoStack = [{ kind, color: this.getDrawColor(), nodes: [] }];
            this.draftRedoStack = [];
            this.pendingDraftDragSnapshot = null;
            this.draftNodes = [newNode];
            this.draft = {
                kind,
                color: this.getDrawColor(),
                points: [placement.point],
                normals: [placement.normal]
            };
            this.emitDraft();
            return;
        }

        // Clicking near vertex #0 closes the polygon cleanly when >= 3 vertices exist.
        if (kind === 'polygon' && this.draftNodes.length >= 3 && this.worldToScreen) {
            const firstScreen = this.worldToScreen(new Vec3(this.draftNodes[0].pos));
            if (firstScreen.z > 0 && Math.hypot(firstScreen.x - x, firstScreen.y - y) <= 18) {
                this.finishActiveShape();
                return;
            }
        }

        const lastNode = this.draftNodes[this.draftNodes.length - 1];
        if (lastNode && Math.hypot(
            lastNode.pos[0] - newNode.pos[0],
            lastNode.pos[1] - newNode.pos[1],
            lastNode.pos[2] - newNode.pos[2]
        ) < 1e-5) return;

        this.draftUndoStack.push({
            kind,
            color: this.draft.color,
            nodes: this.cloneBezierNodes(this.draftNodes)
        });
        if (this.draftUndoStack.length > 50) this.draftUndoStack.shift();
        this.draftRedoStack.length = 0;

        this.draftNodes.push(newNode);
        this.rebuildDraftFromNodes(true);
    }

    /** Commit the active surface stroke or polygon into `poi.list`. */
    finishActiveShape() {
        this.clearPenDragState();
        const draft = this.draft;
        const nodes = this.draftNodes.length > 0 ? this.draftNodes.map(n => ({
            pos: [...n.pos] as [number, number, number],
            normal: [...n.normal] as [number, number, number],
            ...(n.cp1 ? { cp1: [...n.cp1] as [number, number, number] } : {}),
            ...(n.cp2 ? { cp2: [...n.cp2] as [number, number, number] } : {})
        })) : [];
        this.draft = null;
        this.draftNodes = [];
        this.draftUndoStack = [];
        this.draftRedoStack = [];
        this.pendingDraftDragSnapshot = null;
        this.lastVertexClick = null;
        this.bezierEditor?.clearHoverCursor();
        this.emitDraft();

        if (!draft) return;
        const minPts = draft.kind === 'polygon' ? 3 : 2;
        let committedId: string | null = null;
        if (nodes.length >= minPts) {
            const closed = draft.kind === 'polygon';
            const tess = tessellateBezierNodes(nodes, closed, this.createBudgetedDrape(18));
            const vecPts = tess.points.map(p => new Vec3(p[0], p[1], p[2]));
            const vecNorms = tess.normals.map(n => new Vec3(n[0], n[1], n[2]));
            this.pushVectorUndoSnapshot();
            committedId = this.commitShapeAsPoi(draft.kind, vecPts, vecNorms, draft.color, undefined, nodes);
        } else if (draft.points.length >= minPts) {
            this.pushVectorUndoSnapshot();
            committedId = this.commitShapeAsPoi(draft.kind, draft.points, draft.normals, draft.color);
        }

        // Exit active drawing mode so the user can immediately tweak Bézier nodes without
        // accidentally spawning new lines on every subsequent click.
        if (committedId && this.observer.get('poi.subTab') === 'layers') {
            this.observer.set('poi.drawTool', 'none');
        }
    }

    /** Discard any in-progress stroke or polygon without modifying `poi.list`. */
    cancelActiveShape() {
        this.clearPenDragState();
        this.lastVertexClick = null;
        this.draftUndoStack = [];
        this.draftRedoStack = [];
        this.pendingDraftDragSnapshot = null;
        this.bezierEditor?.clearHoverCursor();
        if (!this.draft && this.draftNodes.length === 0) return;
        this.draft = null;
        this.draftNodes = [];
        this.emitDraft();
    }

    /**
     * Save a surface contour (`stroke`) or closed region (`polygon`) as a standard `PoiEntry`
     * in `poi.list` (shared across Desktop, VR, and Settings JSON export).
     *
     * @param kind - `'stroke'` or `'polygon'`.
     * @param rawPoints - World-space surface points.
     * @param rawNormals - Matching outward surface normals.
     * @param color - Hex color string.
     * @param customCamera - Optional camera view to attach.
     * @param bezierNodes - Optional cubic Bézier control nodes (when authored with Pen-tool).
     * @returns Created POI id, or `null` if shape had too few points.
     */
    commitShapeAsPoi(
        kind: 'stroke' | 'polygon',
        rawPoints: Vec3[],
        rawNormals: Vec3[],
        color?: string,
        customCamera?: PoiEntry['camera'],
        bezierNodes?: PoiBezierNode[]
    ): string | null {
        const minPts = kind === 'polygon' ? 3 : 2;
        if (rawPoints.length < minPts) return null;

        let points: [number, number, number][];
        let normals: [number, number, number][];
        if (kind === 'stroke' && !bezierNodes) {
            let totalLen = 0;
            for (let i = 1; i < rawPoints.length; i++) {
                totalLen += rawPoints[i].distance(rawPoints[i - 1]);
            }
            const eps = Math.max(1e-4, totalLen * 0.004);
            const simplified = simplifySurfaceStroke(rawPoints, rawNormals, eps, 96);
            points = simplified.points;
            normals = simplified.normals;
        } else {
            points = rawPoints.map(p => [Number(p.x.toFixed(5)), Number(p.y.toFixed(5)), Number(p.z.toFixed(5))]);
            normals = rawNormals.map(n => [Number(n.x.toFixed(4)), Number(n.y.toFixed(4)), Number(n.z.toFixed(4))]);
        }

        if (points.length < minPts) return null;

        const metersPerUnit = this.getMetersPerSceneUnit?.() ?? (Number(this.observer.get('measure.unitScale')) || 1);
        const metrics = computeShapeMetrics(kind, points, metersPerUnit);
        const anchor = computeShapeAnchor(points, normals);
        const list = this.getPoiList();
        const nextNumber = list.filter(p => !p.trigger).length + 1;
        const hex = /^#[0-9a-f]{6}$/i.test(color ?? '') ? color! : this.getDrawColor();
        const camView = customCamera ?? this.getCameraView() ?? undefined;

        const shape: PoiShape = {
            kind,
            points,
            normals,
            ...(bezierNodes && bezierNodes.length >= minPts ? { bezier: bezierNodes } : {}),
            lengthM: metrics.lengthM,
            ...(metrics.areaM2 !== undefined ? { areaM2: metrics.areaM2 } : {})
        };

        const nextPoi: PoiEntry = {
            id: `poi-${Date.now()}-${nextNumber}`,
            number: nextNumber,
            title: kind === 'polygon' ?
                `${t('Area', this.observer.get('ui.language'))} ${nextNumber}` :
                `${t('Line', this.observer.get('ui.language'))} ${nextNumber}`,
            color: hex,
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            ...(camView ? { camera: camView } : {}),
            position: anchor.position,
            normal: anchor.normal,
            shape,
            layer: this.getDefaultVectorLayerName(),
            layerType: 'vector'
        };
        this.setActivePoi(nextPoi.id);
        this.setPoiList([...list, nextPoi]);
        return nextPoi.id;
    }

    /**
     * Batch-import completed 3D measurements as vector lines and polygons in a dedicated
     * "Measurements" layer group, using each measurement's formatted dimension as its title.
     *
     * @param items - Shapes converted from `MeasurementController.getMeasurementsForLayers()`.
     * @returns Number of created vector layer entries.
     */
    importMeasurementShapes(items: Array<{
        kind: 'stroke' | 'polygon';
        title: string;
        description?: string;
        points: Vec3[];
    }>): number {
        if (!items.length) return 0;

        const lang = this.observer.get('ui.language');
        const layerName = lang === 'ru' ? 'Измерения' : (lang === 'zh' ? '测量' : 'Measurements');
        const measureColor = '#f59e0b';
        const metersPerUnit = this.getMetersPerSceneUnit?.() ?? (Number(this.observer.get('measure.unitScale')) || 1);
        const camView = this.getCameraView() ?? undefined;
        const camPos = camView ? new Vec3(camView.position) : null;
        const list = this.getPoiList();
        const baseNumber = list.filter(p => !p.trigger).length;
        const created: PoiEntry[] = [];
        const now = Date.now();

        const resolveVertexNormal = (pt: Vec3): Vec3 => {
            if (this.worldToScreen) {
                const screen = this.worldToScreen(pt);
                if (screen.z > 0) {
                    const hit = this.pickSurfaceSync(screen.x, screen.y);
                    if (hit && hit.point.distance(pt) <= Math.max(0.2, hit.t * 0.1)) {
                        return hit.normal.clone();
                    }
                }
            }
            if (camPos) {
                const toCam = camPos.clone().sub(pt);
                if (toCam.lengthSq() > 1e-8) return toCam.normalize();
            }
            return Vec3.UP.clone();
        };

        items.forEach((item, idx) => {
            const minPts = item.kind === 'polygon' ? 3 : 2;
            if (item.points.length < minPts) return;

            const bezierNodes: PoiBezierNode[] = item.points.map((pt) => {
                const norm = resolveVertexNormal(pt);
                return {
                    pos: [
                        Number(pt.x.toFixed(5)),
                        Number(pt.y.toFixed(5)),
                        Number(pt.z.toFixed(5))
                    ],
                    normal: [
                        Number(norm.x.toFixed(4)),
                        Number(norm.y.toFixed(4)),
                        Number(norm.z.toFixed(4))
                    ]
                };
            });

            const closed = item.kind === 'polygon';
            const tess = tessellateBezierNodes(bezierNodes, closed, this.createBudgetedDrape(12));
            if (tess.points.length < minPts) return;

            const metrics = computeShapeMetrics(item.kind, tess.points, metersPerUnit);
            const anchor = computeShapeAnchor(tess.points, tess.normals);
            const nextNumber = baseNumber + created.length + 1;

            const shape: PoiShape = {
                kind: item.kind,
                points: tess.points,
                normals: tess.normals,
                bezier: bezierNodes,
                lengthM: metrics.lengthM,
                ...(metrics.areaM2 !== undefined ? { areaM2: metrics.areaM2 } : {})
            };

            created.push({
                id: `poi-${now}-${idx + 1}`,
                number: nextNumber,
                title: item.title,
                ...(item.description ? { description: item.description } : {}),
                color: measureColor,
                duration: DEFAULT_POI_DURATION_SECONDS,
                holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
                ...(camView ? { camera: camView } : {}),
                position: anchor.position,
                normal: anchor.normal,
                shape,
                layer: layerName,
                layerType: 'vector'
            });
        });

        if (!created.length) return 0;
        this.pushVectorUndoSnapshot();
        this.setActivePoi(created[created.length - 1].id);
        this.setPoiList([...list, ...created]);
        return created.length;
    }

    /**
     * Place a Tour POI pin or a simple Vector Layer Point at an explicit 3D surface hit (used by VR Markup tool).
     *
     * @param point - World-space surface hit point.
     * @param normal - Outward surface normal.
     * @param color - Hex color string.
     * @param customCamera - Optional camera view (used for Tour POIs).
     * @param layerType - `'tour'` for a full Tour POI, or `'vector'` for a simple Layer Point.
     * @returns Created entry id.
     */
    addPoiAtWorldPoint(
        point: Vec3,
        normal: Vec3,
        color?: string,
        customCamera?: PoiEntry['camera'],
        layerType: 'tour' | 'vector' = 'tour'
    ): string {
        const list = this.getPoiList();
        const isVector = layerType === 'vector';
        const activeTour = isVector ? '' : this.getActiveTourName(list);
        const defaultTour = this.getDefaultTourName();
        const nextNumber = isVector ?
            list.filter(p => !p.trigger && this.isVectorEntry(p)).length + 1 :
            list.filter(p => !p.trigger && !this.isVectorEntry(p) && (p.layer?.trim() || defaultTour) === activeTour).length + 1;
        const hex = /^#[0-9a-f]{6}$/i.test(color ?? '') ? color! : this.getDrawColor();
        const nextPoi: PoiEntry = {
            id: `poi-${Date.now()}-${nextNumber}`,
            number: nextNumber,
            title: isVector ? `${t('Point', this.observer.get('ui.language'))} ${nextNumber}` : `POI ${nextNumber}`,
            color: hex,
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            ...(!isVector && customCamera ? { camera: customCamera } : {}),
            position: [Number(point.x.toFixed(5)), Number(point.y.toFixed(5)), Number(point.z.toFixed(5))],
            normal: [Number(normal.x.toFixed(4)), Number(normal.y.toFixed(4)), Number(normal.z.toFixed(4))],
            ...(isVector ? { layer: this.getDefaultVectorLayerName(), layerType: 'vector' as const } : { layer: activeTour, layerType: 'tour' as const })
        };
        if (!isVector) {
            this.observer.set('poi.activeTour', activeTour);
        }
        this.setActivePoi(nextPoi.id);
        this.setPoiList([...list, nextPoi]);
        return nextPoi.id;
    }

    async addPoiAt(x: number, y: number) {
        const placement = await this.pickPoiPlacement(x, y);
        if (!placement) return false;

        const list = this.getPoiList();
        const isVectorTab = this.observer.get('poi.subTab') === 'layers';
        const activeTour = isVectorTab ? '' : this.getActiveTourName(list);
        const defaultTour = this.getDefaultTourName();
        const nextNumber = isVectorTab ?
            list.filter(p => !p.trigger && this.isVectorEntry(p)).length + 1 :
            list.filter(p => !p.trigger && !this.isVectorEntry(p) && (p.layer?.trim() || defaultTour) === activeTour).length + 1;
        const nextPoi: PoiEntry = {
            id: `poi-${Date.now()}-${nextNumber}`,
            number: nextNumber,
            title: isVectorTab ? `${t('Point', this.observer.get('ui.language'))} ${nextNumber}` : `POI ${nextNumber}`,
            color: this.getDrawColor(),
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            position: [placement.point.x, placement.point.y, placement.point.z],
            normal: [placement.normal.x, placement.normal.y, placement.normal.z],
            ...(isVectorTab ? { layer: this.getDefaultVectorLayerName(), layerType: 'vector' as const } : { layer: activeTour, layerType: 'tour' as const })
        };
        if (!isVectorTab) {
            this.observer.set('poi.activeTour', activeTour);
        }
        this.setActivePoi(nextPoi.id);
        this.setPoiList([...list, nextPoi]);
        return true;
    }

    createTour(customName?: string): string {
        const lang = this.observer.get('ui.language');
        const prefix = lang === 'ru' ? 'Тур' : (lang === 'zh' ? '导览' : 'Tour');
        const defaultTour = this.getDefaultTourName();
        const existingNames = new Set<string>(this.getExtraTours());
        this.getPoiList().forEach((poi) => {
            if (!this.isVectorEntry(poi)) {
                existingNames.add(poi.layer?.trim() || defaultTour);
            }
        });
        let name = String(customName ?? '').trim();
        if (!name || existingNames.has(name)) {
            let n = existingNames.size + 1;
            while (existingNames.has(`${prefix} ${n}`)) n++;
            name = `${prefix} ${n}`;
        }
        const extras = this.getExtraTours();
        if (!extras.includes(name)) {
            this.observer.set('poi.extraTours', [...extras, name]);
        }
        this.observer.set('poi.activeTour', name);
        this.observer.set('poi.playing', false);
        return name;
    }

    setTourVisibility(tourName: string, visible: boolean) {
        const defaultTour = this.getDefaultTourName();
        const updated = this.getPoiList().map((poi) => {
            if (this.isVectorEntry(poi)) return poi;
            const name = poi.layer?.trim() || defaultTour;
            return name === tourName ? { ...poi, visible } : poi;
        });
        this.setPoiList(updated);
    }

    renameTour(oldName: string, newName: string) {
        const trimmed = String(newName ?? '').trim().slice(0, POI_TITLE_MAX_LENGTH);
        if (!trimmed || trimmed === oldName) return;
        const defaultTour = this.getDefaultTourName();
        const updated = this.getPoiList().map((poi) => {
            if (this.isVectorEntry(poi)) return poi;
            const name = poi.layer?.trim() || defaultTour;
            return name === oldName ? { ...poi, layer: trimmed } : poi;
        });
        const extras = this.getExtraTours().map(item => (item === oldName ? trimmed : item));
        const dedupedExtras = Array.from(new Set(extras));
        this.observer.set('poi.extraTours', dedupedExtras);
        if (this.observer.get('poi.activeTour') === oldName) {
            this.observer.set('poi.activeTour', trimmed);
        }
        if (this.observer.get('poi.defaultTour') === oldName) {
            this.observer.set('poi.defaultTour', trimmed);
        }
        this.setPoiList(updated);
    }

    removeTour(tourName: string) {
        const defaultTour = this.getDefaultTourName();
        const updated = this.getPoiList().filter((poi) => {
            if (this.isVectorEntry(poi)) return true;
            const name = poi.layer?.trim() || defaultTour;
            return name !== tourName;
        });
        const extras = this.getExtraTours().filter(item => item !== tourName);
        this.observer.set('poi.extraTours', extras);
        if (this.observer.get('poi.activeTour') === tourName) {
            const firstRemaining = updated.find(p => !this.isVectorEntry(p));
            const nextTour = firstRemaining ? (firstRemaining.layer?.trim() || defaultTour) : (extras[0] ?? '');
            this.observer.set('poi.activeTour', nextTour);
            this.observer.set('poi.playing', false);
        }
        if (this.observer.get('poi.defaultTour') === tourName) {
            this.observer.set('poi.defaultTour', '');
        }
        this.setPoiList(updated);
    }

    setLayerVisibility(layerName: string, visible: boolean) {
        const updated = this.getPoiList().map((poi) => {
            if (!this.isVectorEntry(poi)) return poi;
            const name = poi.layer || this.getDefaultVectorLayerName();
            return name === layerName ? { ...poi, visible } : poi;
        });
        this.setPoiList(updated);
    }

    removeLayer(layerName: string) {
        const updated = this.getPoiList().filter((poi) => {
            if (!this.isVectorEntry(poi)) return true;
            const name = poi.layer || this.getDefaultVectorLayerName();
            return name !== layerName;
        });
        this.setPoiList(updated);
    }

    private async movePoiTo(id: string, x: number, y: number) {
        const placement = await this.pickPoiPlacement(x, y);
        if (!placement) return false;
        return this.movePoiToWorldPoint(id, placement.point, placement.normal);
    }

    /**
     * Relocate an existing Tour POI or Layer Point to a new world surface coordinate & normal.
     *
     * @param id - Target POI entry id.
     * @param point - New world surface position.
     * @param normal - New outward surface normal.
     * @returns True if a matching entry was updated.
     */
    movePoiToWorldPoint(id: string, point: Vec3, normal: Vec3): boolean {
        const list = this.getPoiList();
        let found = false;
        const nextPos: [number, number, number] = [
            Number(point.x.toFixed(5)),
            Number(point.y.toFixed(5)),
            Number(point.z.toFixed(5))
        ];
        const nextNorm: [number, number, number] = [
            Number(normal.x.toFixed(4)),
            Number(normal.y.toFixed(4)),
            Number(normal.z.toFixed(4))
        ];
        const updated = list.map((poi) => {
            if (poi.id !== id) return poi;
            found = true;
            return {
                ...poi,
                position: nextPos,
                normal: nextNorm,
                ...(poi.camera ? { camera: { ...poi.camera, focus: nextPos } } : {})
            };
        });
        if (!found) return false;
        this.setActivePoi(id);
        this.setPoiList(updated);
        return true;
    }

    removePoi(id: string) {
        const list = this.getPoiList();
        const target = list.find(poi => poi.id === id);
        if (target && this.isVectorEntry(target)) {
            this.pushVectorUndoSnapshot();
        }
        if (this.pinnedPoiId === id) {
            this.pinnedPoiId = null;
            this.expandedPoiId = null;
        }
        if (this.observer.get('poi.activeId') === id) {
            this.setActivePoi(null);
        }
        const remaining = list
        .filter(poi => poi.id !== id)
        .map((poi, index) => ({ ...poi, number: index + 1, title: poi.title || `POI ${index + 1}` }));
        this.setPoiList(remaining);
    }

    /** Remove the most recently added POI (used by VR Markup Undo). */
    removeLastPoi() {
        const list = this.getPoiList();
        if (list.length === 0) return;
        this.removePoi(list[list.length - 1].id);
    }

    updatePoiTitle(id: string, title: string) {
        const trimmedTitle = String(title ?? '').slice(0, POI_TITLE_MAX_LENGTH).trim();
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                title: trimmedTitle || `POI ${poi.number}`
            };
        });
        this.setPoiList(updated);
    }

    updatePoiDescription(id: string, description: string) {
        const nextDescription = String(description ?? '').slice(0, POI_DESCRIPTION_MAX_LENGTH);
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                description: nextDescription
            };
        });
        this.setPoiList(updated);
    }

    updatePoiColor(id: string, color: string) {
        const hex = /^#[0-9a-f]{6}$/i.test(color) ? color : '#000000';
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                color: hex
            };
        });
        this.setPoiList(updated);
    }

    updatePoiDuration(id: string, duration: number) {
        const safeDuration = Number.isFinite(duration) ? Math.max(0, Math.min(10, duration)) : DEFAULT_POI_DURATION_SECONDS;
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                duration: safeDuration
            };
        });
        this.setPoiList(updated);
    }

    updatePoiHoldTime(id: string, holdTime: number) {
        const safeHold = Number.isFinite(holdTime) ? Math.max(0, Math.min(60, holdTime)) : DEFAULT_POI_HOLD_TIME_SECONDS;
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                holdTime: safeHold
            };
        });
        this.setPoiList(updated);
    }

    updatePoiTrigger(id: string, trigger: boolean) {
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return { ...poi, trigger: !!trigger };
        });
        this.setPoiList(updated);
    }

    updatePoiSystemName(id: string, systemName: string) {
        const value = String(systemName ?? '').slice(0, 64).trim();
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return { ...poi, systemName: value };
        });
        this.setPoiList(updated);
    }

    updatePoiAnimClip(id: string, value: string) {
        const clip = String(value ?? '').slice(0, 256);
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animClip: clip || undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimFrom(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animFrom: value ?? undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimTo(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animTo: value ?? undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimFps(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animFps: value ?? undefined }));
        this.setPoiList(updated);
    }

    capturePoiCameraView(id: string) {
        const cameraView = this.getCameraView();
        if (!cameraView) {
            return;
        }

        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                camera: cameraView
            };
        });
        this.setPoiList(updated);
    }

    clearPoiCameraView(id: string) {
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            const nextPoi = { ...poi };
            delete nextPoi.camera;
            return nextPoi;
        });
        this.setPoiList(updated);
    }

    focusPoi(id: string) {
        const poi = this.getPoiList().find(entry => entry.id === id);
        if (!poi) {
            return;
        }

        const request = ++this.focusRequest;
        this.expandedPoiId = null;
        this.pinnedPoiId = poi.id;
        this.pinnedCardReady = !poi.camera;
        if (this.hoverLabelEl) this.hoverLabelEl.style.display = 'none';
        this.setActivePoi(poi.id);
        if (poi.camera) {
            this.applyCameraView(poi.camera, poi.duration, () => {
                if (request !== this.focusRequest || this.pinnedPoiId !== poi.id) return;
                this.pinnedCardReady = true;
                this.renderNextFrame();
            });
        } else {
            this.renderNextFrame();
        }
    }

    clearFocusedPoi() {
        this.focusRequest++;
        this.pinnedCardReady = false;
        this.pinnedPoiId = null;
        this.expandedPoiId = null;
        this.setActivePoi(null);
        this.renderNextFrame();
    }

    focusNextPoi() {
        // Туры/навигация пропускают точки-триггеры и векторные слои.
        const list = this.getPoiList().filter(poi => !poi.trigger && !this.isVectorEntry(poi));
        if (list.length === 0) return;
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const activeIndex = list.findIndex(poi => poi.id === activeId);
        const nextIndex = activeIndex >= 0 ? (activeIndex + 1) % list.length : 0;
        this.focusPoi(list[nextIndex].id);
    }

    focusPrevPoi() {
        const list = this.getPoiList().filter(poi => !poi.trigger && !this.isVectorEntry(poi));
        if (list.length === 0) return;
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const activeIndex = list.findIndex(poi => poi.id === activeId);
        const prevIndex = activeIndex >= 0 ? (activeIndex - 1 + list.length) % list.length : list.length - 1;
        this.focusPoi(list[prevIndex].id);
    }

    reorderPoi(sourceId: string, targetId: string) {
        if (!sourceId || !targetId || sourceId === targetId) {
            return;
        }

        const list = this.getPoiList();
        const sourceIndex = list.findIndex(poi => poi.id === sourceId);
        const targetIndex = list.findIndex(poi => poi.id === targetId);
        if (sourceIndex === -1 || targetIndex === -1) {
            return;
        }

        const reordered = [...list];
        const target = reordered[targetIndex];
        const [moved] = reordered.splice(sourceIndex, 1);
        const bothVector = this.isVectorEntry(moved) && this.isVectorEntry(target);
        const bothTour = !this.isVectorEntry(moved) && !this.isVectorEntry(target);
        const defaultTour = this.getDefaultTourName();
        let nextMoved = moved;
        if (bothVector && moved.layer !== target.layer) {
            nextMoved = { ...moved, layer: target.layer };
        } else if (bothTour) {
            const targetTour = target.layer?.trim() || defaultTour;
            const movedTour = moved.layer?.trim() || defaultTour;
            if (movedTour !== targetTour) {
                nextMoved = { ...moved, layer: targetTour };
                this.observer.set('poi.activeTour', targetTour);
            }
        }
        reordered.splice(targetIndex, 0, nextMoved);
        this.setPoiList(reordered.map((poi, index) => ({
            ...poi,
            title: poi.title || (this.isVectorEntry(poi) ? poi.title : `POI ${index + 1}`)
        })));
    }

    pulseMarkers() {
        this.pulsePoiId = null;
        this.pulseUntil = Date.now() + 650;
        this.renderNextFrame();
    }

    pulsePoi(id: string) {
        this.pulsePoiId = id;
        this.pulseUntil = Date.now() + 650;
        // Принудительно перезапускаем CSS-анимацию (иначе повторный пульс не виден).
        const marker = this.markerEls.get(id);
        if (marker) {
            marker.classList.remove('poi-marker-pulse');
            // Форсируем reflow, чтобы CSS-анимация перезапускалась при ПОВТОРНОМ клике.
            // ВАЖНО: через вызов МЕТОДА (getBoundingClientRect), а не `void el.offsetWidth`
            // — минификатор считает чтение свойства «без побочек» и выкидывает строку,
            // из-за чего в прод-сборке пульс срабатывал только с первого раза.
            marker.getBoundingClientRect();
            marker.classList.add('poi-marker-pulse');
        }
        this.renderNextFrame();
    }

    clearPois() {
        this.focusRequest++;
        this.pinnedCardReady = false;
        this.hoveredPoiId = null;
        this.pinnedPoiId = null;
        this.expandedPoiId = null;
        this.setActivePoi(null);
        this.setPoiList([]);
    }

    updateOverlay(worldToScreen: (point: Vec3) => Vec3) {
        if (!this.overlay) return;

        const pois = this.getPoiList();
        this.syncBezierEditor(pois);
        const editEnabled = !!this.observer.get('poi.enabled');
        const showOverlay = this.shouldShowOverlay(pois.length);
        this.overlay.style.display = showOverlay ? '' : 'none';
        if (!showOverlay) {
            this.hoveredPoiId = null;
            if (this.hoverLabelEl) {
                this.hoverLabelEl.style.display = 'none';
            }
            return;
        }

        const pulseActive = this.pulseUntil > Date.now();
        const activeIds = new Set<string>();
        const is2d = Boolean(this.getSurfaceNormal2d?.());
        const camView = !is2d ? this.getCameraView() : null;
        const activePoiId = String(this.observer.get('poi.activeId') ?? '');
        const focusDist = camView ?
            Math.max(0.5, Math.hypot(
                camView.position[0] - camView.focus[0],
                camView.position[1] - camView.focus[1],
                camView.position[2] - camView.focus[2]
            )) :
            0;

        pois.forEach((poi) => {
            activeIds.add(poi.id);
            let marker = this.markerEls.get(poi.id);
            if (!marker) {
                marker = document.createElement('button');
                marker.type = 'button';
                marker.className = 'poi-marker';
                marker.setAttribute('aria-label', `POI ${poi.number}`);
                marker.draggable = false;
                marker.addEventListener('mouseenter', () => {
                    this.hoveredPoiId = poi.id;
                    this.renderNextFrame();
                });
                marker.addEventListener('mouseleave', () => {
                    if (this.hoveredPoiId === poi.id) {
                        this.hoveredPoiId = null;
                        this.renderNextFrame();
                    }
                });
                marker.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    // In edit mode mousedown on a marker starts a model-surface drag and
                    // selects the POI immediately. Some browsers still emit click after
                    // mouseup even when mousedown was prevented, which used to start the
                    // POI camera/clip animation at the end of every drag.
                    if (this.observer.get('poi.enabled')) {
                        this.setActivePoi(poi.id);
                        this.renderNextFrame();
                        return;
                    }
                    const cur = this.getPoiList().find(x => x.id === poi.id);
                    if (cur?.trigger) {
                        // Каждый клик по триггеру — отдельный «хит» (нота играется КАЖДЫЙ
                        // раз, даже повторно), мимо дедупликации по activeId.
                        // Анимационный диапазон точки кладём прямо в хит, чтобы плеер
                        // проиграл его сам, не завися от внешнего хоста.
                        this.observer.set('poi.triggerHit', JSON.stringify({
                            id: cur.id,
                            systemName: cur.systemName ?? '',
                            animClip: cur.animClip ?? null,
                            animFrom: cur.animFrom ?? null,
                            animTo: cur.animTo ?? null,
                            animFps: cur.animFps ?? null,
                            ts: Date.now()
                        }));
                        this.pulsePoi(cur.id);
                    } else {
                        this.focusPoi(poi.id);
                    }
                });
                this.overlay?.appendChild(marker);
                this.markerEls.set(poi.id, marker);
            }
            // Триггер-точки показывают короткое имя (его интерпретирует хост —
            // в нашем случае это нота), обычные точки — номер.
            const hasShortName = !!(poi.trigger && poi.systemName);
            // Обычные точки — номер тура; триггеры — короткое имя; векторные слои — компактный символ.
            const isVector = this.isVectorEntry(poi);
            marker.textContent = hasShortName ?
                String(poi.systemName) :
                (poi.trigger ? '♪' : (isVector ? (poi.shape?.kind === 'polygon' ? '⬠' : (poi.shape?.kind === 'stroke' ? '╱' : '•')) : String(poi.number)));
            marker.classList.toggle('poi-marker-trigger', !!poi.trigger);
            marker.style.cursor = editEnabled ? 'grab' : 'default';
            marker.style.backgroundColor = poi.color || '#111111';
            marker.classList.toggle('poi-marker-pulse', pulseActive && (!this.pulsePoiId || this.pulsePoiId === poi.id));

            const screen = worldToScreen(new Vec3(poi.position[0], poi.position[1], poi.position[2]));
            const isEditingThisShape = editEnabled &&
                this.observer.get('poi.subTab') === 'layers' &&
                !!poi.shape &&
                String(this.observer.get('poi.activeId') ?? '') === poi.id;
            const visible = screen.z > 0 && poi.visible !== false && !isEditingThisShape;
            this.poiScreenPositions.set(poi.id, { x: screen.x, y: screen.y, visible });
            marker.style.display = visible ? 'flex' : 'none';
            if (visible) {
                marker.style.transform = `translate(${screen.x}px, ${screen.y}px) translate(-50%, -50%)`;
                let markerOpacity = 1;
                const keepFull = this.hoveredPoiId === poi.id ||
                    this.pinnedPoiId === poi.id ||
                    activePoiId === poi.id ||
                    pulseActive;
                if (camView && focusDist > 0 && !keepFull) {
                    const dist = Math.hypot(
                        poi.position[0] - camView.position[0],
                        poi.position[1] - camView.position[1],
                        poi.position[2] - camView.position[2]
                    );
                    const nearD = focusDist * (isVector ? 0.70 : 0.85);
                    const midD = focusDist * (isVector ? 1.75 : 2.2);
                    const farD = focusDist * (isVector ? 3.5 : 4.5);
                    if (dist > nearD) {
                        if (dist <= midD) {
                            const t = (dist - nearD) / Math.max(1e-4, midD - nearD);
                            const s = t * t * (3 - 2 * t);
                            markerOpacity = isVector ? (1 - 0.65 * s) : (1 - 0.56 * s);
                        } else {
                            const t = Math.min(1, (dist - midD) / Math.max(1e-4, farD - midD));
                            const s = t * t * (3 - 2 * t);
                            markerOpacity = isVector ? (0.35 - 0.23 * s) : (0.44 - 0.26 * s);
                        }
                    }
                }
                marker.style.opacity = markerOpacity >= 0.99 ? '' : markerOpacity.toFixed(2);
            }
        });

        [...this.markerEls.entries()].forEach(([id, marker]) => {
            if (activeIds.has(id)) return;
            marker.remove();
            this.markerEls.delete(id);
            this.poiScreenPositions.delete(id);
        });

        if (!this.hoverLabelEl) return;

        // Selection updates immediately, but its description belongs to the arrived view.
        // Hover-only hints retain their immediate behaviour when no point is pinned.
        const cardId = this.pinnedPoiId ? (this.pinnedCardReady ? this.pinnedPoiId : null) : this.hoveredPoiId;
        const activePoi = pois.find(poi => poi.id === cardId);
        const activeScreen = activePoi ? this.poiScreenPositions.get(activePoi.id) : null;
        if (!activePoi || !activeScreen?.visible) {
            this.hoverLabelEl.style.display = 'none';
            return;
        }

        const description = String(activePoi.description ?? '').trim();
        const canExpand = !!description && activePoi.id === this.pinnedPoiId;
        const expanded = canExpand && activePoi.id === this.expandedPoiId;
        if (this.hoverLabelTitleEl && this.descriptionToggle) {
            const baseTitle = activePoi.title || `POI ${activePoi.number}`;
            const parsedShape = parsePoiShape(activePoi.shape);
            const metricsSummary = parsedShape ? formatShapeSummary(parsedShape, String(this.observer.get('ui.language') ?? 'en')) : '';
            const title = metricsSummary ? `${baseTitle} (${metricsSummary})` : baseTitle;
            if (this.hoverLabelTitleEl.textContent !== title) this.hoverLabelTitleEl.textContent = title;
            const parent = canExpand ? this.descriptionToggle : this.hoverLabelEl;
            if (this.hoverLabelTitleEl.parentElement !== parent) parent.prepend(this.hoverLabelTitleEl);
            if (canExpand) this.descriptionToggle.setAttribute('aria-label', `${title} — ${t('Description', this.observer.get('ui.language'))}`);
            this.descriptionToggle.hidden = !canExpand;
            this.descriptionToggle.setAttribute('aria-expanded', String(expanded));
        }
        if (this.hoverLabelDescriptionEl) {
            this.hoverLabelDescriptionEl.hidden = !expanded;
            if (expanded && this.lastRenderedDescription !== description) {
                this.lastRenderedDescription = description;
                renderPoiMarkdown(this.hoverLabelDescriptionEl, description);
            }
        }
        this.hoverLabelEl.classList.toggle('expanded', expanded);
        this.hoverLabelEl.style.display = 'block';
        // Imported descriptions can be longer than hand-authored captions. Keep the whole
        // scrollable card within the viewport, above the central navigation buttons.
        const width = this.hoverLabelEl.offsetWidth;
        const height = this.hoverLabelEl.offsetHeight;
        const desiredX = activeScreen.x + 22 + width <= this.canvas.clientWidth - 8 ?
            activeScreen.x + 22 : activeScreen.x - width - 22;
        const x = Math.max(8, Math.min(this.canvas.clientWidth - width - 8, desiredX));
        const y = Math.max(8, Math.min(this.canvas.clientHeight - height - 90, activeScreen.y - height / 2));
        this.hoverLabelEl.style.transform = `translate(${x}px, ${y}px)`;
    }
}

export { PoiController };
