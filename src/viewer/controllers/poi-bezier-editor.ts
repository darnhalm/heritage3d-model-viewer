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
    onNodesChange: (nodes: PoiBezierNode[]) => void;
    onClosePolygonDraft?: () => void;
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
 * Intersect a screen pick ray with the tangent plane passing through `planePoint` with `planeNormal`.
 *
 * @param origin - Ray origin in world coordinates.
 * @param direction - Ray unit direction.
 * @param planePoint - Anchor point on the plane.
 * @param planeNormal - Plane normal vector.
 * @returns Intersection point, or `null` if ray is nearly parallel or behind origin.
 */
const intersectRayWithPlane = (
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
 * Mirrors the anchor/handle editing UX from 2Dviewer's `SvgContourEditor` while operating
 * directly on 3D world-space cubic Bézier nodes projected via `worldToScreen`.
 */
export class PoiBezierEditor {
    private canvas: HTMLCanvasElement;

    private getPickRay: PoiBezierEditorArgs['getPickRay'];

    private pickSurfaceSync: PoiBezierEditorArgs['pickSurfaceSync'];

    private worldToScreen: PoiBezierEditorArgs['worldToScreen'];

    private onNodesChange: PoiBezierEditorArgs['onNodesChange'];

    private onClosePolygonDraft?: () => void;

    private svg: SVGSVGElement | null = null;

    private session: BezierEditorSession | null = null;

    private selectedIndex: number | null = null;

    private dragTarget: DragTarget | null = null;

    private dragMoved = false;

    private lastClickInfo: { index: number; time: number } | null = null;

    private onWindowPointerMove: ((event: PointerEvent) => void) | null = null;

    private onWindowPointerUp: ((event: PointerEvent) => void) | null = null;

    private onWindowKeyDown: ((event: KeyboardEvent) => void) | null = null;

    constructor(args: PoiBezierEditorArgs) {
        this.canvas = args.canvas;
        this.getPickRay = args.getPickRay;
        this.pickSurfaceSync = args.pickSurfaceSync;
        this.worldToScreen = args.worldToScreen;
        this.onNodesChange = args.onNodesChange;
        this.onClosePolygonDraft = args.onClosePolygonDraft;
        this.initSvg();
        this.bindEvents();
    }

    /**
     * True while the user is actively dragging an anchor or Bézier handle.
     *
     * @returns `true` if a node or control handle drag is in progress.
     */
    get isDragging(): boolean {
        return this.dragTarget !== null;
    }

    private initSvg() {
        const wrapper = this.canvas.parentElement;
        if (!wrapper) return;
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'poi-bezier-overlay');
        svg.style.display = 'none';
        wrapper.appendChild(svg);
        this.svg = svg;
    }

    private bindEvents() {
        this.onWindowPointerMove = (event: PointerEvent) => {
            if (!this.dragTarget || !this.session) return;
            const rect = this.canvas.getBoundingClientRect();
            const x = event.clientX - rect.left;
            const y = event.clientY - rect.top;
            this.dragMoved = true;
            this.applyDrag(x, y, event.altKey);
            event.preventDefault();
        };

        this.onWindowPointerUp = () => {
            if (!this.dragTarget) return;
            this.dragTarget = null;
        };

        this.onWindowKeyDown = (event: KeyboardEvent) => {
            if (!this.session || this.selectedIndex === null) return;
            if (this.session.isDraft) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
            if (event.key !== 'Backspace' && event.key !== 'Delete') return;

            const minNodes = this.session.closed ? 3 : 2;
            if (this.session.nodes.length <= minNodes) return;
            if (this.selectedIndex < 0 || this.selectedIndex >= this.session.nodes.length) return;

            event.preventDefault();
            event.stopPropagation();
            const next = cloneNodes(this.session.nodes);
            next.splice(this.selectedIndex, 1);
            this.selectedIndex = Math.min(this.selectedIndex, next.length - 1);
            this.session = { ...this.session, nodes: next };
            this.onNodesChange(next);
        };

        window.addEventListener('pointermove', this.onWindowPointerMove);
        window.addEventListener('pointerup', this.onWindowPointerUp);
        window.addEventListener('pointercancel', this.onWindowPointerUp);
        window.addEventListener('keydown', this.onWindowKeyDown);
    }

    dispose() {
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
        this.svg?.remove();
        this.svg = null;
        this.session = null;
        this.dragTarget = null;
    }

    private applyDrag(canvasX: number, canvasY: number, breakSymmetry: boolean) {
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
        } else {
            const anchor = new Vec3(node.pos);
            const normal = new Vec3(node.normal);
            const { origin, direction } = this.getPickRay(canvasX, canvasY);
            let targetPoint = intersectRayWithPlane(origin, direction, anchor, normal);
            if (!targetPoint) {
                const hit = this.pickSurfaceSync(canvasX, canvasY);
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
                if (!breakSymmetry && node.cp2) {
                    node.cp2 = mirrorPos;
                }
            } else {
                node.cp2 = handlePos;
                if (!breakSymmetry && node.cp1) {
                    node.cp1 = mirrorPos;
                }
            }
        }

        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes);
    }

    private toggleNodeSmooth(index: number) {
        if (!this.session) return;
        const nodes = cloneNodes(this.session.nodes);
        const node = nodes[index];
        if (!node) return;
        if (node.cp1 || node.cp2) {
            delete node.cp1;
            delete node.cp2;
        } else {
            const handles = computeSmoothNodeHandles(nodes, index, this.session.closed);
            if (handles.cp1) node.cp1 = handles.cp1;
            if (handles.cp2) node.cp2 = handles.cp2;
        }
        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes);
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
            // Exact de Casteljau split at t = 0.5 so curve geometry stays identical!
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
            // Smooth midpoint by default when adding a vertex to bend a straight segment.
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
        this.selectedIndex = insertAt;
        this.session = { ...this.session, nodes };
        this.onNodesChange(nodes);
    }

    /**
     * Synchronize the SVG node/handle overlay for the current camera frame.
     *
     * @param session - Active draft or selected shape session, or `null` to hide overlay.
     */
    sync(session: BezierEditorSession | null) {
        if (!this.svg) return;
        if (!session || session.nodes.length === 0) {
            this.session = null;
            this.selectedIndex = null;
            this.dragTarget = null;
            this.svg.style.display = 'none';
            this.svg.textContent = '';
            return;
        }

        if (this.session?.key !== session.key) {
            this.selectedIndex = null;
            this.dragTarget = null;
        }
        this.session = session;
        if (this.selectedIndex !== null && this.selectedIndex >= session.nodes.length) {
            this.selectedIndex = session.nodes.length - 1;
        }

        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(1, Math.round(rect.width));
        const h = Math.max(1, Math.round(rect.height));
        this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        this.svg.style.display = 'block';
        this.svg.textContent = '';

        const frag = document.createDocumentFragment();
        const nodes = session.nodes;
        const n = nodes.length;
        const proj = nodes.map(node => this.worldToScreen(new Vec3(node.pos)));

        // 1. Midpoint insert handles (for saved shapes; skipped while actively sketching open drafts).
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
            const node = nodes[i];

            (['cp1', 'cp2'] as const).forEach((handleKey) => {
                const tuple = node[handleKey];
                if (!tuple) return;
                const hScreen = this.worldToScreen(new Vec3(tuple));
                if (hScreen.z <= 0) return;

                const line = document.createElementNS(SVG_NS, 'line');
                line.setAttribute('class', 'poi-bezier-guide');
                line.setAttribute('x1', anchorScreen.x.toFixed(1));
                line.setAttribute('y1', anchorScreen.y.toFixed(1));
                line.setAttribute('x2', hScreen.x.toFixed(1));
                line.setAttribute('y2', hScreen.y.toFixed(1));
                frag.appendChild(line);

                const knob = document.createElementNS(SVG_NS, 'circle');
                knob.setAttribute('class', 'poi-bezier-handle');
                knob.setAttribute('cx', hScreen.x.toFixed(1));
                knob.setAttribute('cy', hScreen.y.toFixed(1));
                knob.setAttribute('r', '4.5');
                knob.addEventListener('pointerdown', (event) => {
                    if (event.button !== 0) return;
                    event.stopPropagation();
                    event.preventDefault();
                    this.selectedIndex = i;
                    this.dragTarget = { kind: handleKey, index: i };
                    this.dragMoved = false;
                });
                frag.appendChild(knob);
            });
        }

        // 3. Anchor nodes on top.
        for (let i = 0; i < n; i++) {
            const s = proj[i];
            if (s.z <= 0) continue;
            const isSelected = this.selectedIndex === i;
            const isFirstCloseTarget = session.isDraft && session.closed && i === 0 && n >= 3;
            const isSmooth = !!(nodes[i].cp1 || nodes[i].cp2);

            const circle = document.createElementNS(SVG_NS, 'circle');
            const cls = [
                'poi-bezier-anchor',
                isSelected ? 'selected' : '',
                isSmooth ? 'smooth' : 'corner',
                isFirstCloseTarget ? 'close-target' : ''
            ].filter(Boolean).join(' ');
            circle.setAttribute('class', cls);
            circle.setAttribute('cx', s.x.toFixed(1));
            circle.setAttribute('cy', s.y.toFixed(1));
            circle.setAttribute('r', isSelected || isFirstCloseTarget ? '6.5' : '5.5');
            circle.style.stroke = session.color;
            circle.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                event.stopPropagation();
                event.preventDefault();

                if (isFirstCloseTarget) {
                    this.onClosePolygonDraft?.();
                    return;
                }

                const now = Date.now();
                const isDouble = this.lastClickInfo &&
                    this.lastClickInfo.index === i &&
                    (now - this.lastClickInfo.time) < 340;
                this.lastClickInfo = { index: i, time: now };

                this.selectedIndex = i;
                if (isDouble) {
                    this.lastClickInfo = null;
                    this.toggleNodeSmooth(i);
                    return;
                }

                this.dragTarget = { kind: 'anchor', index: i };
                this.dragMoved = false;
            });
            frag.appendChild(circle);
        }

        this.svg.appendChild(frag);
    }
}
