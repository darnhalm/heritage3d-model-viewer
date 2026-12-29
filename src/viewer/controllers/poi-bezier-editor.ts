import { Vec3 } from 'playcanvas';

import {
    computeSmoothNodeHandles,
    evaluateCubicBezier3d,
    type PoiBezierNode
} from '../../poi-shape';

const SVG_NS = 'http://www.w3.org/2000/svg';

type DragTarget =
    | { kind: 'anchor'; index: number }
    | { kind: 'cp1'; index: number }
    | { kind: 'cp2'; index: number };

export type BezierEditorSession = {
    /** Unique key (`'__draft__'` or active POI id) to reset selection when switching targets. */
    key: string;
    closed: boolean;
    color: string;
    nodes: PoiBezierNode[];
    /** True while actively placing new vertices (hides midpoint-add on closing edge of open draft). */
    isDraft: boolean;
};

type PoiBezierEditorArgs = {
    canvas: HTMLCanvasElement;
    getPickRay: (x: number, y: number) => { origin: Vec3; direction: Vec3 };
    pickSurfaceSync: (x: number, y: number) => { point: Vec3; normal: Vec3; t: number } | null;
    worldToScreen: (point: Vec3) => Vec3;
    onNodesChange: (nodes: PoiBezierNode[], committing: boolean) => void;
    onFinishDraft?: () => void;
};

const roundPos = (v: Vec3): [number, number, number] => [
    Number(v.x.toFixed(5)),
    Number(v.y.toFixed(5)),
    Number(v.z.toFixed(5))
];

const roundNorm = (v: Vec3): [number, number, number] => [
    Number(v.x.toFixed(4)),
    Number(v.y.toFixed(4)),
    Number(v.z.toFixed(4))
];

const cloneNodes = (nodes: PoiBezierNode[]): PoiBezierNode[] => nodes.map(n => ({
    pos: [...n.pos] as [number, number, number],
    normal: [...n.normal] as [number, number, number],
    ...(n.cp1 ? { cp1: [...n.cp1] as [number, number, number] } : {}),
    ...(n.cp2 ? { cp2: [...n.cp2] as [number, number, number] } : {})
}));

/**
 * Snap `(cursorX, cursorY)` relative to `(originX, originY)` to 15° increments with a wider
 * ±9° magnetic zone on cardinal horizontal/vertical axes (0° / 90° / 180° / 270°).
 *
 * @param originX - Reference anchor screen X.
 * @param originY - Reference anchor screen Y.
 * @param cursorX - Raw pointer screen X.
 * @param cursorY - Raw pointer screen Y.
 * @returns Snapped screen point and display angle in degrees (0°–90° from horizontal).
 */
export const snapScreenPointToAngle = (
    originX: number,
    originY: number,
    cursorX: number,
    cursorY: number
): { x: number; y: number; displayDeg: number } => {
    const dx = cursorX - originX;
    const dy = cursorY - originY;
    if (Math.hypot(dx, dy) < 1e-3) return { x: cursorX, y: cursorY, displayDeg: 0 };

    const rawDeg = Math.atan2(dy, dx) * (180 / Math.PI);
    const nearestCardinal = Math.round(rawDeg / 90) * 90;
    const snappedDeg = Math.abs(rawDeg - nearestCardinal) <= 9 ?
        nearestCardinal :
        Math.round(rawDeg / 15) * 15;
    const rad = snappedDeg * (Math.PI / 180);
    const ux = Math.cos(rad);
    const uy = Math.sin(rad);
    const proj = Math.max(0, dx * ux + dy * uy);
    const absDeg = Math.abs(((snappedDeg % 180) + 180) % 180);
    const displayDeg = absDeg > 90 ? 180 - absDeg : absDeg;
    return {
        x: originX + ux * proj,
        y: originY + uy * proj,
        displayDeg: Math.round(displayDeg)
    };
};

/**
 * Intersect a screen pick ray with the tangent plane passing through `planePoint` with `planeNormal`.
 *
 * @param origin - Ray origin in world coordinates.
 * @param direction - Ray unit direction.
 * @param planePoint - Anchor point on the plane.
 * @param planeNormal - Plane normal vector.
 * @returns Intersection point, or `null` if ray is nearly parallel or behind origin.
 */
export const intersectRayWithPlane = (
    origin: Vec3,
    direction: Vec3,
    planePoint: Vec3,
    planeNormal: Vec3
): Vec3 | null => {
    const nLenSq = planeNormal.lengthSq();
    if (nLenSq < 1e-8) return null;
    const n = planeNormal.clone().mulScalar(1 / Math.sqrt(nLenSq));
    const denom = direction.dot(n);
    if (Math.abs(denom) < 1e-5) return null;
    const t = planePoint.clone().sub(origin).dot(n) / denom;
    if (!Number.isFinite(t) || t <= 0) return null;
    return origin.clone().addScaled(direction, t);
};

/**
 * Screen-space SVG Bézier node & tangent-handle overlay for 3D & 2D vector markup.
 *
 * Keeps rubber-band preview lines strictly in lightweight SVG DOM (zero CPU raycasting on
 * `mousemove`) and throttles live drag updates to `requestAnimationFrame` so high-triangle
 * 3D tilesets stay responsive at 60 FPS.
 */
export class PoiBezierEditor {
    private canvas: HTMLCanvasElement;

    private getPickRay: PoiBezierEditorArgs['getPickRay'];

    private pickSurfaceSync: PoiBezierEditorArgs['pickSurfaceSync'];

    private worldToScreen: PoiBezierEditorArgs['worldToScreen'];

    private onNodesChange: PoiBezierEditorArgs['onNodesChange'];

    private onFinishDraft?: () => void;

    private svg: SVGSVGElement | null = null;

    private previewGroup: SVGGElement | null = null;

    private contentGroup: SVGGElement | null = null;

    private previewLine: SVGPathElement | null = null;

    private closePreviewLine: SVGLineElement | null = null;

    private angleBadgeGroup: SVGGElement | null = null;

    private angleBadgeRect: SVGRectElement | null = null;

    private angleBadgeText: SVGTextElement | null = null;

    private marqueeRect: SVGRectElement | null = null;

    private session: BezierEditorSession | null = null;

    private selectedIndices = new Set<number>();

    private hoveredIndex: number | null = null;

    private hoverClearTimer: ReturnType<typeof setTimeout> | null = null;

    private dragTarget: DragTarget | null = null;

    private dragNarrowOnRelease: number | null = null;

    private dragCoupleSymmetry = false;

    private dragMoved = false;

    private marquee: { startX: number; startY: number; currX: number; currY: number; active: boolean } | null = null;

    private pendingDragMove: { x: number; y: number; altKey: boolean; shiftKey: boolean } | null = null;

    private dragRafId = 0;

    private lastClickInfo: { index: number; time: number } | null = null;

    private hoverPos: { x: number; y: number } | null = null;

    private hoverSnap = false;

    private lastAnchorScreen: { x: number; y: number } | null = null;

    private lastCp2Screen: { x: number; y: number } | null = null;

    private firstAnchorScreen: { x: number; y: number } | null = null;

    private lastRenderKey = '';

    private onCanvasPointerDown: ((event: PointerEvent) => void) | null = null;

    private onWindowPointerMove: ((event: PointerEvent) => void) | null = null;

    private onWindowPointerUp: ((event: PointerEvent) => void) | null = null;

    private onWindowKeyDown: ((event: KeyboardEvent) => void) | null = null;

    private onWindowKeyUp: ((event: KeyboardEvent) => void) | null = null;

    constructor(args: PoiBezierEditorArgs) {
        this.canvas = args.canvas;
        this.getPickRay = args.getPickRay;
        this.pickSurfaceSync = args.pickSurfaceSync;
        this.worldToScreen = args.worldToScreen;
        this.onNodesChange = args.onNodesChange;
        this.onFinishDraft = args.onFinishDraft;
        this.initSvg();
        this.bindEvents();
    }

    /**
     * True while the user is actively dragging an anchor, Bézier handle, or marquee selection box.
     *
     * @returns `true` if a node, control handle, or marquee box drag is in progress.
     */
    get isDragging(): boolean {
        return this.dragTarget !== null || this.marquee !== null;
    }

    /**
     * Update the lightweight SVG rubber-band preview line while sketching (no CPU raycast).
     *
     * @param x - Cursor X in canvas CSS pixels.
     * @param y - Cursor Y in canvas CSS pixels.
     * @param snapAngle - Whether polar angle snapping (`Shift`) is active.
     */
    setHoverCursor(x: number, y: number, snapAngle = false) {
        this.hoverPos = { x, y };
        this.hoverSnap = snapAngle;
        this.updatePreviewLines();
    }

    /**
     * Compute the angle-snapped screen point relative to the last placed draft vertex.
     *
     * @param x - Raw cursor X in canvas CSS pixels.
     * @param y - Raw cursor Y in canvas CSS pixels.
     * @param snapAngle - Whether polar angle snapping (`Shift`) is active.
     * @returns Snapped (or original) screen coordinates.
     */
    getSnappedDraftPoint(x: number, y: number, snapAngle: boolean): { x: number; y: number } {
        if (!snapAngle || !this.lastAnchorScreen || !this.session?.isDraft) {
            return { x, y };
        }
        const snapped = snapScreenPointToAngle(this.lastAnchorScreen.x, this.lastAnchorScreen.y, x, y);
        return { x: snapped.x, y: snapped.y };
    }

    /** Hide the rubber-band preview line (e.g. when pointer leaves canvas or draft ends). */
    clearHoverCursor() {
        this.hoverPos = null;
        this.hoverSnap = false;
        this.updatePreviewLines();
    }

    private initSvg() {
        const wrapper = this.canvas.parentElement;
        if (!wrapper) return;
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'poi-bezier-overlay');
        svg.style.display = 'none';

        const previewGroup = document.createElementNS(SVG_NS, 'g');
        previewGroup.setAttribute('class', 'poi-bezier-preview-layer');
        const previewLine = document.createElementNS(SVG_NS, 'path');
        previewLine.setAttribute('class', 'poi-bezier-preview');
        previewLine.style.display = 'none';
        const closePreviewLine = document.createElementNS(SVG_NS, 'line');
        closePreviewLine.setAttribute('class', 'poi-bezier-preview close-preview');
        closePreviewLine.style.display = 'none';

        const angleBadgeGroup = document.createElementNS(SVG_NS, 'g');
        angleBadgeGroup.setAttribute('class', 'poi-bezier-angle-badge');
        angleBadgeGroup.style.display = 'none';
        const angleBadgeRect = document.createElementNS(SVG_NS, 'rect');
        angleBadgeRect.setAttribute('rx', '4');
        angleBadgeRect.setAttribute('ry', '4');
        angleBadgeRect.setAttribute('width', '34');
        angleBadgeRect.setAttribute('height', '18');
        const angleBadgeText = document.createElementNS(SVG_NS, 'text');
        angleBadgeText.setAttribute('x', '17');
        angleBadgeText.setAttribute('y', '12.5');
        angleBadgeText.setAttribute('text-anchor', 'middle');
        angleBadgeGroup.append(angleBadgeRect, angleBadgeText);

        previewGroup.append(previewLine, closePreviewLine, angleBadgeGroup);

        const contentGroup = document.createElementNS(SVG_NS, 'g');
        contentGroup.setAttribute('class', 'poi-bezier-content');

        const marqueeRect = document.createElementNS(SVG_NS, 'rect');
        marqueeRect.setAttribute('class', 'poi-bezier-marquee');
        marqueeRect.style.display = 'none';

        svg.append(previewGroup, contentGroup, marqueeRect);
        wrapper.appendChild(svg);
        this.svg = svg;
        this.previewGroup = previewGroup;
        this.contentGroup = contentGroup;
        this.marqueeRect = marqueeRect;
        this.previewLine = previewLine;
        this.closePreviewLine = closePreviewLine;
        this.angleBadgeGroup = angleBadgeGroup;
        this.angleBadgeRect = angleBadgeRect;
        this.angleBadgeText = angleBadgeText;
    }

    private updatePreviewLines() {
        if (!this.previewLine || !this.closePreviewLine) return;
        const active = !!(
            this.session?.isDraft &&
            this.hoverPos &&
            this.lastAnchorScreen &&
            !this.dragTarget
        );
        if (!active || !this.hoverPos || !this.lastAnchorScreen || !this.session) {
            this.previewLine.style.display = 'none';
            this.closePreviewLine.style.display = 'none';
            if (this.angleBadgeGroup) this.angleBadgeGroup.style.display = 'none';
            return;
        }

        const color = this.session.color;
        let targetX = this.hoverPos.x;
        let targetY = this.hoverPos.y;
        let snappedDeg: number | null = null;
        if (this.hoverSnap) {
            const snapped = snapScreenPointToAngle(
                this.lastAnchorScreen.x,
                this.lastAnchorScreen.y,
                this.hoverPos.x,
                this.hoverPos.y
            );
            targetX = snapped.x;
            targetY = snapped.y;
            snappedDeg = snapped.displayDeg;
        }

        this.previewLine.style.display = '';
        this.previewLine.style.stroke = color;
        this.previewLine.classList.toggle('snapped', snappedDeg !== null);
        const x0 = this.lastAnchorScreen.x.toFixed(1);
        const y0 = this.lastAnchorScreen.y.toFixed(1);
        const x1 = targetX.toFixed(1);
        const y1 = targetY.toFixed(1);
        if (this.lastCp2Screen) {
            const cx = this.lastCp2Screen.x.toFixed(1);
            const cy = this.lastCp2Screen.y.toFixed(1);
            this.previewLine.setAttribute('d', `M ${x0} ${y0} C ${cx} ${cy} ${x1} ${y1} ${x1} ${y1}`);
        } else {
            this.previewLine.setAttribute('d', `M ${x0} ${y0} L ${x1} ${y1}`);
        }

        if (this.angleBadgeGroup && this.angleBadgeText && this.angleBadgeRect) {
            if (snappedDeg !== null && Math.hypot(targetX - this.lastAnchorScreen.x, targetY - this.lastAnchorScreen.y) >= 16) {
                const label = `${snappedDeg}°`;
                const bw = label.length >= 3 ? 34 : 28;
                this.angleBadgeRect.setAttribute('width', String(bw));
                this.angleBadgeText.setAttribute('x', String(bw / 2));
                this.angleBadgeText.textContent = label;
                const bx = targetX + 12;
                const by = targetY - 24;
                this.angleBadgeGroup.setAttribute('transform', `translate(${bx.toFixed(1)}, ${by.toFixed(1)})`);
                this.angleBadgeGroup.style.display = '';
            } else {
                this.angleBadgeGroup.style.display = 'none';
            }
        }

        if (this.session.closed && this.session.nodes.length >= 2 && this.firstAnchorScreen) {
            this.closePreviewLine.style.display = '';
            this.closePreviewLine.style.stroke = color;
            this.closePreviewLine.setAttribute('x1', targetX.toFixed(1));
            this.closePreviewLine.setAttribute('y1', targetY.toFixed(1));
            this.closePreviewLine.setAttribute('x2', this.firstAnchorScreen.x.toFixed(1));
            this.closePreviewLine.setAttribute('y2', this.firstAnchorScreen.y.toFixed(1));
        } else {
            this.closePreviewLine.style.display = 'none';
        }
    }

    private updateMarqueeSelection(m: NonNullable<PoiBezierEditor['marquee']>) {
        if (!this.marqueeRect || !this.session) return;
        const x = Math.min(m.startX, m.currX);
        const y = Math.min(m.startY, m.currY);
        const w = Math.abs(m.currX - m.startX);
        const h = Math.abs(m.currY - m.startY);
        this.marqueeRect.setAttribute('x', x.toFixed(1));
        this.marqueeRect.setAttribute('y', y.toFixed(1));
        this.marqueeRect.setAttribute('width', w.toFixed(1));
        this.marqueeRect.setAttribute('height', h.toFixed(1));
        this.marqueeRect.style.display = '';

        const x2 = x + w;
        const y2 = y + h;
        const nextSel = new Set<number>();
        const nodes = this.session.nodes;
        for (let i = 0; i < nodes.length; i++) {
            const s = this.worldToScreen(new Vec3(nodes[i].pos));
            if (s.z > 0 && s.x >= x && s.x <= x2 && s.y >= y && s.y <= y2) {
                nextSel.add(i);
            }
        }
        this.selectedIndices = nextSel;
        this.hoveredIndex = null;
        this.sync(this.session);
    }

    private bindEvents() {
        this.onCanvasPointerDown = (event: PointerEvent) => {
            if (event.button !== 0 || event.target !== this.canvas) return;
            if (!event.shiftKey || !this.session || this.session.isDraft || this.dragTarget) return;
            event.stopImmediatePropagation();
            event.preventDefault();
            const rect = this.canvas.getBoundingClientRect();
            const x = event.clientX - rect.left;
            const y = event.clientY - rect.top;
            this.marquee = { startX: x, startY: y, currX: x, currY: y, active: false };
        };

        this.onWindowPointerMove = (event: PointerEvent) => {
            if (this.marquee && this.session) {
                const rect = this.canvas.getBoundingClientRect();
                this.marquee.currX = event.clientX - rect.left;
                this.marquee.currY = event.clientY - rect.top;
                if (!this.marquee.active && Math.hypot(
                    this.marquee.currX - this.marquee.startX,
                    this.marquee.currY - this.marquee.startY
                ) > 3) {
                    this.marquee.active = true;
                }
                if (this.marquee.active) {
                    event.preventDefault();
                    this.updateMarqueeSelection(this.marquee);
                }
                return;
            }
            if (!this.dragTarget || !this.session) return;
            const rect = this.canvas.getBoundingClientRect();
            this.pendingDragMove = {
                x: event.clientX - rect.left,
                y: event.clientY - rect.top,
                altKey: event.altKey,
                shiftKey: event.shiftKey
            };
            this.dragMoved = true;
            event.preventDefault();
            if (!this.dragRafId) {
                this.dragRafId = requestAnimationFrame(() => {
                    this.dragRafId = 0;
                    const move = this.pendingDragMove;
                    this.pendingDragMove = null;
                    if (move && this.dragTarget && this.session) {
                        this.applyDrag(move.x, move.y, move.altKey, move.shiftKey);
                    }
                });
            }
        };

        this.onWindowPointerUp = () => {
            if (this.marquee) {
                const wasActive = this.marquee.active;
                if (wasActive && this.session) {
                    this.updateMarqueeSelection(this.marquee);
                }
                this.marquee = null;
                if (this.marqueeRect) this.marqueeRect.style.display = 'none';
                if (this.session) this.sync(this.session);
                return;
            }
            if (this.dragRafId) {
                cancelAnimationFrame(this.dragRafId);
                this.dragRafId = 0;
            }
            if (this.pendingDragMove && this.dragTarget && this.session) {
                const move = this.pendingDragMove;
                this.pendingDragMove = null;
                this.applyDrag(move.x, move.y, move.altKey, move.shiftKey);
            }
            if (!this.dragTarget) return;
            const target = this.dragTarget;
            const hadMove = this.dragMoved;
            const narrowTo = this.dragNarrowOnRelease;
            this.dragTarget = null;
            this.dragMoved = false;
            this.dragNarrowOnRelease = null;

            if (!hadMove && narrowTo !== null && this.session) {
                this.selectedIndices = new Set([narrowTo]);
                this.sync(this.session);
                return;
            }

            if (hadMove && this.session) {
                const committedNodes = cloneNodes(this.session.nodes);
                // When dragging a multi-node selection on a 3D mesh, gently snap the companion
                // nodes back onto the surface while preserving their relative handle offsets.
                if (target.kind === 'anchor' && this.selectedIndices.size > 1) {
                    this.selectedIndices.forEach((idx) => {
                        if (idx === target.index) return;
                        const moved = committedNodes[idx];
                        if (!moved) return;
                        const screen = this.worldToScreen(new Vec3(moved.pos));
                        if (screen.z <= 0) return;
                        const hit = this.pickSurfaceSync(screen.x, screen.y);
                        if (!hit) return;
                        const maxDrift = Math.max(0.25, hit.t * 0.12);
                        const prevPos = new Vec3(moved.pos);
                        if (hit.point.distance(prevPos) > maxDrift) return;
                        const sdx = hit.point.x - moved.pos[0];
                        const sdy = hit.point.y - moved.pos[1];
                        const sdz = hit.point.z - moved.pos[2];
                        moved.pos = roundPos(hit.point);
                        moved.normal = roundNorm(hit.normal);
                        if (moved.cp1) {
                            moved.cp1 = roundPos(new Vec3(moved.cp1[0] + sdx, moved.cp1[1] + sdy, moved.cp1[2] + sdz));
                        }
                        if (moved.cp2) {
                            moved.cp2 = roundPos(new Vec3(moved.cp2[0] + sdx, moved.cp2[1] + sdy, moved.cp2[2] + sdz));
                        }
                    });
                    this.session = { ...this.session, nodes: committedNodes };
                }
                this.onNodesChange(committedNodes, true);
            }
        };

        this.onWindowKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Shift' && this.session?.isDraft && this.hoverPos && !this.hoverSnap) {
                this.hoverSnap = true;
                this.updatePreviewLines();
            }
            if (!this.session || this.selectedIndices.size === 0) return;
            if (this.session.isDraft) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
            if (event.key !== 'Backspace' && event.key !== 'Delete') return;

            const minNodes = this.session.closed ? 3 : 2;
            const toDelete = Array.from(this.selectedIndices)
            .filter(idx => idx >= 0 && idx < this.session!.nodes.length)
            .sort((a, b) => b - a);
            if (!toDelete.length) return;
            if (this.session.nodes.length - toDelete.length < minNodes) return;

            event.preventDefault();
            event.stopPropagation();
            const next = cloneNodes(this.session.nodes);
            for (const idx of toDelete) {
                next.splice(idx, 1);
            }
            const lastDeleted = toDelete[toDelete.length - 1];
            this.selectedIndices = new Set([Math.min(lastDeleted, next.length - 1)]);
            this.hoveredIndex = null;
            this.session = { ...this.session, nodes: next };
            this.onNodesChange(next, true);
        };

        this.onWindowKeyUp = (event: KeyboardEvent) => {
            if (event.key === 'Shift' && this.hoverSnap) {
                this.hoverSnap = false;
                this.updatePreviewLines();
            }
        };

        this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown, true);
        window.addEventListener('pointermove', this.onWindowPointerMove);
        window.addEventListener('pointerup', this.onWindowPointerUp);
        window.addEventListener('pointercancel', this.onWindowPointerUp);
        window.addEventListener('keydown', this.onWindowKeyDown);
        window.addEventListener('keyup', this.onWindowKeyUp);
    }

    private setHoveredNode(index: number | null) {
        if (this.hoverClearTimer) {
            clearTimeout(this.hoverClearTimer);
            this.hoverClearTimer = null;
        }
        if (this.hoveredIndex === index) return;
        this.hoveredIndex = index;
        if (this.session) {
            this.sync(this.session);
        }
    }

    private scheduleHoverClear(index: number) {
        if (this.hoverClearTimer) {
            clearTimeout(this.hoverClearTimer);
        }
        this.hoverClearTimer = setTimeout(() => {
            this.hoverClearTimer = null;
            if (this.hoveredIndex === index && !this.dragTarget) {
                this.hoveredIndex = null;
                if (this.session) {
                    this.sync(this.session);
                }
            }
        }, 450);
    }

    dispose() {
        if (this.hoverClearTimer) {
            clearTimeout(this.hoverClearTimer);
            this.hoverClearTimer = null;
        }
        if (this.dragRafId) {
            cancelAnimationFrame(this.dragRafId);
            this.dragRafId = 0;
        }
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
        if (this.onWindowKeyDown) {
            window.removeEventListener('keydown', this.onWindowKeyDown);
            this.onWindowKeyDown = null;
        }
        if (this.onWindowKeyUp) {
            window.removeEventListener('keyup', this.onWindowKeyUp);
            this.onWindowKeyUp = null;
        }
        this.svg?.remove();
        this.svg = null;
        this.previewGroup = null;
        this.contentGroup = null;
        this.marqueeRect = null;
        this.previewLine = null;
        this.closePreviewLine = null;
        this.angleBadgeGroup = null;
        this.angleBadgeRect = null;
        this.angleBadgeText = null;
        this.session = null;
        this.dragTarget = null;
        this.marquee = null;
    }

    private applyDrag(canvasX: number, canvasY: number, breakSymmetry: boolean, snapAngle = false) {
        if (!this.dragTarget || !this.session) return;
        const nodes = cloneNodes(this.session.nodes);
        const node = nodes[this.dragTarget.index];
        if (!node) return;

        if (this.dragTarget.kind === 'anchor') {
            const hit = this.pickSurfaceSync(canvasX, canvasY);
            if (!hit) return;
            const dx = hit.point.x - node.pos[0];
            const dy = hit.point.y - node.pos[1];
            const dz = hit.point.z - node.pos[2];
            node.pos = roundPos(hit.point);
            node.normal = roundNorm(hit.normal);
            if (node.cp1) {
                node.cp1 = roundPos(new Vec3(node.cp1[0] + dx, node.cp1[1] + dy, node.cp1[2] + dz));
            }
            if (node.cp2) {
                node.cp2 = roundPos(new Vec3(node.cp2[0] + dx, node.cp2[1] + dy, node.cp2[2] + dz));
            }
            if (this.selectedIndices.size > 1 && this.selectedIndices.has(this.dragTarget.index)) {
                this.selectedIndices.forEach((idx) => {
                    if (idx === this.dragTarget!.index) return;
                    const other = nodes[idx];
                    if (!other) return;
                    other.pos = roundPos(new Vec3(other.pos[0] + dx, other.pos[1] + dy, other.pos[2] + dz));
                    if (other.cp1) {
                        other.cp1 = roundPos(new Vec3(other.cp1[0] + dx, other.cp1[1] + dy, other.cp1[2] + dz));
                    }
                    if (other.cp2) {
                        other.cp2 = roundPos(new Vec3(other.cp2[0] + dx, other.cp2[1] + dy, other.cp2[2] + dz));
                    }
                });
            }
        } else {
            const anchor = new Vec3(node.pos);
            const normal = new Vec3(node.normal);
            let pickX = canvasX;
            let pickY = canvasY;
            if (snapAngle) {
                const anchorScreen = this.worldToScreen(anchor);
                if (anchorScreen.z > 0) {
                    const snapped = snapScreenPointToAngle(anchorScreen.x, anchorScreen.y, canvasX, canvasY);
                    pickX = snapped.x;
                    pickY = snapped.y;
                }
            }
            const { origin, direction } = this.getPickRay(pickX, pickY);
            let targetPoint = intersectRayWithPlane(origin, direction, anchor, normal);
            if (!targetPoint) {
                const hit = this.pickSurfaceSync(pickX, pickY);
                if (!hit) return;
                targetPoint = hit.point;
            }
            const handlePos = roundPos(targetPoint);
            const mirrorPos = roundPos(new Vec3(
                2 * anchor.x - targetPoint.x,
                2 * anchor.y - targetPoint.y,
                2 * anchor.z - targetPoint.z
            ));
            if (this.dragTarget.kind === 'cp1') {
                node.cp1 = handlePos;
                if (!breakSymmetry && this.dragCoupleSymmetry && node.cp2) {
                    node.cp2 = mirrorPos;
                }
            } else {
                node.cp2 = handlePos;
                if (!breakSymmetry && this.dragCoupleSymmetry && node.cp1) {
                    node.cp1 = mirrorPos;
                }
            }
        }

        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes, false);
    }

    private isNodeSmoothCoupled(node: PoiBezierNode): boolean {
        if (!node.cp1 || !node.cp2) return false;
        const a = new Vec3(node.pos);
        const d1 = new Vec3(node.cp1).sub(a);
        const d2 = new Vec3(node.cp2).sub(a);
        const l1 = d1.length();
        const l2 = d2.length();
        if (l1 < 1e-6 || l2 < 1e-6) return false;
        return (d1.dot(d2) / (l1 * l2)) < -0.96;
    }

    private straightChordHandle(nodes: PoiBezierNode[], index: number, side: 'cp1' | 'cp2'): [number, number, number] | undefined {
        if (!this.session) return undefined;
        const n = nodes.length;
        if (n < 2) return undefined;
        const closed = this.session.closed;
        const neighborIdx = side === 'cp1' ?
            (index > 0 ? index - 1 : (closed ? n - 1 : -1)) :
            (index < n - 1 ? index + 1 : (closed ? 0 : -1));
        if (neighborIdx < 0 || neighborIdx >= n) return undefined;
        const a = new Vec3(nodes[index].pos);
        const b = new Vec3(nodes[neighborIdx].pos);
        const delta = b.sub(a);
        if (delta.lengthSq() < 1e-10) return undefined;
        // 22% along the straight chord: mathematically exact straight line (zero curvature),
        // while keeping the handle visibly grabbable right on the segment.
        return roundPos(a.addScaled(delta, 0.22));
    }

    private isHandleOnChord(nodes: PoiBezierNode[], index: number, side: 'cp1' | 'cp2'): boolean {
        const handle = nodes[index]?.[side];
        if (!handle || !this.session) return true;
        const n = nodes.length;
        const closed = this.session.closed;
        const neighborIdx = side === 'cp1' ?
            (index > 0 ? index - 1 : (closed ? n - 1 : -1)) :
            (index < n - 1 ? index + 1 : (closed ? 0 : -1));
        if (neighborIdx < 0 || neighborIdx >= n) return true;
        const a = new Vec3(nodes[index].pos);
        const hVec = new Vec3(handle).sub(a);
        const cVec = new Vec3(nodes[neighborIdx].pos).sub(a);
        const hl = hVec.length();
        const cl = cVec.length();
        if (hl < 1e-6 || cl < 1e-6) return true;
        return (hVec.dot(cVec) / (hl * cl)) > 0.995;
    }

    private straightenSingleHandle(index: number, side: 'cp1' | 'cp2') {
        if (!this.session) return;
        const nodes = cloneNodes(this.session.nodes);
        const node = nodes[index];
        if (!node) return;
        const chordPos = this.straightChordHandle(nodes, index, side);
        if (chordPos) {
            node[side] = chordPos;
        } else {
            delete node[side];
        }
        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes, true);
    }

    private toggleNodeSmooth(index: number) {
        if (!this.session) return;
        const nodes = cloneNodes(this.session.nodes);
        const node = nodes[index];
        if (!node) return;

        const hasAnyHandle = !!(node.cp1 || node.cp2);
        const hasCurvedHandle =
            (!!node.cp1 && !this.isHandleOnChord(nodes, index, 'cp1')) ||
            (!!node.cp2 && !this.isHandleOnChord(nodes, index, 'cp2'));

        if (hasAnyHandle && hasCurvedHandle) {
            // Snap handles onto the straight chords toward neighbors: exact sharp corner & straight lines,
            // while keeping both handles right on the line ready to drag anytime.
            const c1 = this.straightChordHandle(nodes, index, 'cp1');
            const c2 = this.straightChordHandle(nodes, index, 'cp2');
            if (c1) node.cp1 = c1;
            else delete node.cp1;
            if (c2) node.cp2 = c2;
            else delete node.cp2;
        } else {
            const handles = computeSmoothNodeHandles(nodes, index, this.session.closed);
            if (handles.cp1) node.cp1 = handles.cp1;
            if (handles.cp2) node.cp2 = handles.cp2;
        }
        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes, true);
    }

    private insertMidpointNode(segmentIndex: number) {
        if (!this.session) return;
        const nodes = cloneNodes(this.session.nodes);
        const n = nodes.length;
        if (n < 2 || segmentIndex < 0 || segmentIndex >= n) return;
        const a = nodes[segmentIndex];
        const b = nodes[(segmentIndex + 1) % n];
        const p0 = new Vec3(a.pos);
        const p3 = new Vec3(b.pos);
        const n0 = new Vec3(a.normal);
        const n3 = new Vec3(b.normal);
        const midNorm = new Vec3().lerp(n0, n3, 0.5);
        if (midNorm.lengthSq() > 1e-8) midNorm.normalize();
        else midNorm.copy(Vec3.UP);

        let newNode: PoiBezierNode;
        if (a.cp2 || b.cp1) {
            // Exact de Casteljau split at t = 0.5 so curve geometry stays identical.
            const p1 = a.cp2 ? new Vec3(a.cp2) : p0.clone();
            const p2 = b.cp1 ? new Vec3(b.cp1) : p3.clone();
            const q0 = new Vec3().lerp(p0, p1, 0.5);
            const q1 = new Vec3().lerp(p1, p2, 0.5);
            const q2 = new Vec3().lerp(p2, p3, 0.5);
            const r0 = new Vec3().lerp(q0, q1, 0.5);
            const r1 = new Vec3().lerp(q1, q2, 0.5);
            const mid = new Vec3().lerp(r0, r1, 0.5);
            a.cp2 = roundPos(q0);
            b.cp1 = roundPos(q2);
            newNode = {
                pos: roundPos(mid),
                normal: roundNorm(midNorm),
                cp1: roundPos(r0),
                cp2: roundPos(r1)
            };
        } else {
            const mid = new Vec3().lerp(p0, p3, 0.5);
            const tangent = p3.clone().sub(p0);
            const tLen = tangent.length();
            newNode = {
                pos: roundPos(mid),
                normal: roundNorm(midNorm),
                ...(tLen > 1e-5 ? {
                    cp1: roundPos(mid.clone().addScaled(tangent, -0.18)),
                    cp2: roundPos(mid.clone().addScaled(tangent, 0.18))
                } : {})
            };
        }

        const insertAt = segmentIndex + 1;
        nodes.splice(insertAt, 0, newNode);
        this.selectedIndices = new Set([insertAt]);
        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes, true);
    }

    /**
     * Synchronize the SVG node/handle overlay for the current camera frame.
     *
     * @param session - Active draft or selected shape session, or `null` to hide overlay.
     */
    sync(session: BezierEditorSession | null) {
        if (!this.svg || !this.contentGroup) return;
        if (!session || session.nodes.length === 0) {
            this.session = null;
            this.selectedIndices.clear();
            this.hoveredIndex = null;
            if (this.hoverClearTimer) {
                clearTimeout(this.hoverClearTimer);
                this.hoverClearTimer = null;
            }
            this.dragTarget = null;
            this.marquee = null;
            if (this.marqueeRect) this.marqueeRect.style.display = 'none';
            this.lastAnchorScreen = null;
            this.lastCp2Screen = null;
            this.firstAnchorScreen = null;
            this.lastRenderKey = '';
            this.svg.style.display = 'none';
            this.contentGroup.textContent = '';
            this.updatePreviewLines();
            return;
        }

        if (this.session?.key !== session.key) {
            this.selectedIndices.clear();
            this.hoveredIndex = null;
            if (this.hoverClearTimer) {
                clearTimeout(this.hoverClearTimer);
                this.hoverClearTimer = null;
            }
            this.dragTarget = null;
            this.marquee = null;
            if (this.marqueeRect) this.marqueeRect.style.display = 'none';
        }
        this.session = session;
        if (this.selectedIndices.size > 0) {
            const valid = new Set<number>();
            this.selectedIndices.forEach((idx) => {
                if (idx >= 0 && idx < session.nodes.length) valid.add(idx);
            });
            this.selectedIndices = valid;
        }
        if (this.hoveredIndex !== null && this.hoveredIndex >= session.nodes.length) {
            this.hoveredIndex = null;
        }

        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(1, Math.round(rect.width));
        const h = Math.max(1, Math.round(rect.height));

        const nodes = session.nodes;
        const n = nodes.length;
        const proj = nodes.map(node => this.worldToScreen(new Vec3(node.pos)));
        const firstProj = proj[0];
        const lastProj = proj[n - 1];
        this.firstAnchorScreen = firstProj && firstProj.z > 0 ? { x: firstProj.x, y: firstProj.y } : null;
        this.lastAnchorScreen = lastProj && lastProj.z > 0 ? { x: lastProj.x, y: lastProj.y } : null;
        const lastCp2 = nodes[n - 1]?.cp2;
        if (lastCp2) {
            const cp2Proj = this.worldToScreen(new Vec3(lastCp2));
            this.lastCp2Screen = cp2Proj.z > 0 ? { x: cp2Proj.x, y: cp2Proj.y } : null;
        } else {
            this.lastCp2Screen = null;
        }

        // Build compact signature to skip DOM rebuild when nothing moved on screen.
        const selectedKey = Array.from(this.selectedIndices).sort((a, b) => a - b).join(',');
        const sigParts: string[] = [
            `${w}x${h}`,
            session.key,
            session.closed ? '1' : '0',
            session.isDraft ? 'd' : 'e',
            session.color,
            selectedKey,
            String(this.hoveredIndex ?? -1)
        ];
        const multiSelected = this.selectedIndices.size > 1;
        const handleScreens: Array<{ cp1?: Vec3; cp2?: Vec3; cp1Virtual?: boolean; cp2Virtual?: boolean }> = [];
        for (let i = 0; i < n; i++) {
            const p = proj[i];
            sigParts.push(`${p.z > 0 ? `${p.x.toFixed(1)},${p.y.toFixed(1)}` : 'h'}`);
            const hs: { cp1?: Vec3; cp2?: Vec3; cp1Virtual?: boolean; cp2Virtual?: boolean } = {};
            // Show Bézier handles ONLY for the active/selected/hovered node (never clutter all
            // nodes at once), and hide handles while multiple nodes are box-selected for group move.
            const showHandlesForNode = session.isDraft ?
                (i === n - 1 || this.dragTarget?.index === i) :
                (!multiSelected && (this.selectedIndices.has(i) || i === this.hoveredIndex || this.dragTarget?.index === i));
            if (showHandlesForNode) {
                const allowVirtual = !session.isDraft && n >= 2;
                const cp1World = nodes[i].cp1 ?? (allowVirtual ? this.straightChordHandle(nodes, i, 'cp1') : undefined);
                if (cp1World) {
                    const s = this.worldToScreen(new Vec3(cp1World));
                    hs.cp1 = s;
                    hs.cp1Virtual = !nodes[i].cp1;
                    sigParts.push(s.z > 0 ? `${s.x.toFixed(1)},${s.y.toFixed(1)}${hs.cp1Virtual ? 'v' : ''}` : 'h');
                }
                const cp2World = nodes[i].cp2 ?? (allowVirtual ? this.straightChordHandle(nodes, i, 'cp2') : undefined);
                if (cp2World) {
                    const s = this.worldToScreen(new Vec3(cp2World));
                    hs.cp2 = s;
                    hs.cp2Virtual = !nodes[i].cp2;
                    sigParts.push(s.z > 0 ? `${s.x.toFixed(1)},${s.y.toFixed(1)}${hs.cp2Virtual ? 'v' : ''}` : 'h');
                }
            }
            handleScreens.push(hs);
        }
        const renderKey = sigParts.join('|');

        this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        this.svg.style.display = 'block';
        this.updatePreviewLines();

        if (renderKey === this.lastRenderKey) {
            return;
        }
        this.lastRenderKey = renderKey;
        this.contentGroup.textContent = '';

        const frag = document.createDocumentFragment();

        // 1. Midpoint insert handles (for saved shapes; skipped while sketching open drafts).
        if (!session.isDraft && n >= 2) {
            const spanCount = session.closed ? n : n - 1;
            for (let i = 0; i < spanCount; i++) {
                const a = nodes[i];
                const b = nodes[(i + 1) % n];
                const p0 = new Vec3(a.pos);
                const p3 = new Vec3(b.pos);
                const midWorld = (a.cp2 || b.cp1) ?
                    evaluateCubicBezier3d(
                        p0,
                        a.cp2 ? new Vec3(a.cp2) : p0,
                        b.cp1 ? new Vec3(b.cp1) : p3,
                        p3,
                        0.5
                    ) :
                    new Vec3().lerp(p0, p3, 0.5);
                const midScreen = this.worldToScreen(midWorld);
                if (midScreen.z <= 0) continue;

                const pa = proj[i];
                const pb = proj[(i + 1) % n];
                if (pa.z > 0 && pb.z > 0 && Math.hypot(pb.x - pa.x, pb.y - pa.y) < 34) continue;

                const dot = document.createElementNS(SVG_NS, 'circle');
                dot.setAttribute('class', 'poi-bezier-midpoint');
                dot.setAttribute('cx', midScreen.x.toFixed(1));
                dot.setAttribute('cy', midScreen.y.toFixed(1));
                dot.setAttribute('r', '4');
                dot.addEventListener('pointerdown', (event) => {
                    if (event.button !== 0) return;
                    event.stopPropagation();
                    event.preventDefault();
                    this.insertMidpointNode(i);
                });
                frag.appendChild(dot);
            }
        }

        // 2. Tangent guide lines & Bézier control handles (`cp1` & `cp2`).
        for (let i = 0; i < n; i++) {
            const anchorScreen = proj[i];
            if (anchorScreen.z <= 0) continue;
            const hs = handleScreens[i];

            (['cp1', 'cp2'] as const).forEach((handleKey) => {
                const hScreen = hs[handleKey];
                if (!hScreen || hScreen.z <= 0) return;

                const isVirtual = handleKey === 'cp1' ? !!hs.cp1Virtual : !!hs.cp2Virtual;
                const line = document.createElementNS(SVG_NS, 'line');
                line.setAttribute('class', isVirtual ? 'poi-bezier-guide virtual' : 'poi-bezier-guide');
                line.setAttribute('x1', anchorScreen.x.toFixed(1));
                line.setAttribute('y1', anchorScreen.y.toFixed(1));
                line.setAttribute('x2', hScreen.x.toFixed(1));
                line.setAttribute('y2', hScreen.y.toFixed(1));
                frag.appendChild(line);

                const knob = document.createElementNS(SVG_NS, 'circle');
                knob.setAttribute('class', isVirtual ? 'poi-bezier-handle virtual' : 'poi-bezier-handle');
                knob.setAttribute('cx', hScreen.x.toFixed(1));
                knob.setAttribute('cy', hScreen.y.toFixed(1));
                knob.setAttribute('r', '4');
                knob.addEventListener('pointerenter', () => {
                    this.setHoveredNode(i);
                });
                knob.addEventListener('pointerleave', () => {
                    this.scheduleHoverClear(i);
                });
                knob.addEventListener('pointerdown', (event) => {
                    if (event.button !== 0) return;
                    event.stopPropagation();
                    event.preventDefault();
                    this.selectedIndices = new Set([i]);
                    // Shift+Click (or Cmd/Ctrl+Click) on a single handle snaps it onto the straight chord,
                    // keeping the handle visible and grabbable right on the straight line.
                    if (event.shiftKey || event.metaKey || event.ctrlKey) {
                        this.straightenSingleHandle(i, handleKey);
                        return;
                    }
                    this.dragCoupleSymmetry = this.session ? this.isNodeSmoothCoupled(this.session.nodes[i]) : false;
                    this.dragTarget = { kind: handleKey, index: i };
                    this.dragMoved = false;
                    this.dragNarrowOnRelease = null;
                });
                frag.appendChild(knob);
            });
        }

        // 3. Anchor nodes on top.
        for (let i = 0; i < n; i++) {
            const s = proj[i];
            if (s.z <= 0) continue;
            const isSelected = this.selectedIndices.has(i);
            const isFirstCloseTarget = session.isDraft && session.closed && i === 0 && n >= 3;
            const isLastFinishTarget = session.isDraft && !session.closed && i === n - 1 && n >= 2;
            const isSmooth = !!(nodes[i].cp1 || nodes[i].cp2);

            const circle = document.createElementNS(SVG_NS, 'circle');
            const cls = [
                'poi-bezier-anchor',
                isSelected ? 'selected' : '',
                isSmooth ? 'smooth' : 'corner',
                isFirstCloseTarget ? 'close-target' : '',
                isLastFinishTarget ? 'finish-target' : ''
            ].filter(Boolean).join(' ');
            circle.setAttribute('class', cls);
            circle.setAttribute('cx', s.x.toFixed(1));
            circle.setAttribute('cy', s.y.toFixed(1));
            circle.setAttribute('r', isSelected || isFirstCloseTarget ? '6' : '5');
            circle.style.stroke = session.color;
            if (!session.isDraft) {
                circle.addEventListener('pointerenter', () => {
                    this.setHoveredNode(i);
                });
                circle.addEventListener('pointerleave', () => {
                    this.scheduleHoverClear(i);
                });
            }
            circle.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                event.stopPropagation();
                event.preventDefault();

                // Shift+Click (or Cmd/Ctrl+Click) immediately toggles smooth Bézier <-> sharp corner.
                if (event.shiftKey || event.metaKey || event.ctrlKey) {
                    this.lastClickInfo = null;
                    this.selectedIndices = new Set([i]);
                    this.toggleNodeSmooth(i);
                    return;
                }

                if (isFirstCloseTarget) {
                    this.onFinishDraft?.();
                    return;
                }

                // Clicking the last placed node again while drawing a line finishes it (QGIS/Leaflet standard
                // and catches the 2nd click of a double-click on the last vertex cleanly!).
                if (isLastFinishTarget) {
                    this.onFinishDraft?.();
                    return;
                }

                const now = Date.now();
                const isDouble = this.lastClickInfo &&
                    this.lastClickInfo.index === i &&
                    (now - this.lastClickInfo.time) < 340;
                this.lastClickInfo = { index: i, time: now };

                if (isDouble) {
                    this.lastClickInfo = null;
                    this.selectedIndices = new Set([i]);
                    this.toggleNodeSmooth(i);
                    return;
                }

                if (this.selectedIndices.size > 1 && this.selectedIndices.has(i)) {
                    // Keep multi-selection intact while dragging the group; narrow to single node on plain click.
                    this.dragNarrowOnRelease = i;
                } else {
                    this.selectedIndices = new Set([i]);
                    this.dragNarrowOnRelease = null;
                    if (this.session) this.sync(this.session);
                }

                this.dragTarget = { kind: 'anchor', index: i };
                this.dragMoved = false;
            });
            frag.appendChild(circle);
        }

        this.contentGroup.appendChild(frag);
    }
}
