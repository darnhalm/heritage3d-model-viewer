import type { Observer } from '@playcanvas/observer';
import {
    BLEND_NORMAL,
    CULLFACE_NONE,
    LAYERID_WORLD,
    PRIMITIVE_TRIANGLES,
    SEMANTIC_COLOR,
    SEMANTIC_POSITION,
    Color,
    Entity,
    Mesh,
    MeshInstance,
    ShaderMaterial,
    Vec3,
    createMesh,
    type AppBase
} from 'playcanvas';

import { hexToColor, parsePoiShape, type PoiShape } from '../poi-shape';

export type LiveShapeDraft = {
    kind: 'stroke' | 'polygon';
    color: string;
    points: Vec3[];
    normals: Vec3[];
    previewPoint?: Vec3 | null;
    previewNormal?: Vec3 | null;
};

type ParsedPoiWithShape = {
    id: string;
    color: string;
    visible: boolean;
    shape: PoiShape;
};

const vertexGLSL = /* glsl */`
attribute vec3 vertex_position;
attribute vec4 vertex_color;

varying vec4 vColor;

uniform mat4 matrix_model;
uniform mat4 matrix_viewProjection;

void main(void) {
    vColor = vertex_color;
    gl_Position = matrix_viewProjection * matrix_model * vec4(vertex_position, 1.0);
}
`;

const fragmentGLSL = /* glsl */`
precision highp float;

varying vec4 vColor;

void main(void) {
    gl_FragColor = vColor;
}
`;

const vertexWGSL = /* wgsl */`
attribute vertex_position: vec3f;
attribute vertex_color: vec4f;

varying vColor: vec4f;

uniform matrix_model: mat4x4f;
uniform matrix_viewProjection: mat4x4f;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    output.vColor = vertex_color;
    output.position = uniform.matrix_viewProjection * uniform.matrix_model * vec4f(vertex_position, 1.0);
    return output;
}
`;

const fragmentWGSL = /* wgsl */`
varying vColor: vec4f;

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    output.color = input.vColor;
    return output;
}
`;

const tmpP0 = new Vec3();
const tmpP1 = new Vec3();
const tmpN = new Vec3();
const tmpT = new Vec3();
const tmpSide = new Vec3();
const tmpCol = new Color();

/**
 * Triangulate a simple 2D polygon via ear-clipping (handles both convex and concave polygons).
 *
 * @param pts2d - 2D projected vertices `[x, y][]`.
 * @returns Triangle vertex index triples referencing `pts2d`.
 */
const triangulate2d = (pts2d: [number, number][]): number[] => {
    const n = pts2d.length;
    if (n < 3) return [];
    if (n === 3) return [0, 1, 2];

    // Ensure counter-clockwise winding for ear tests.
    let signedArea = 0;
    for (let i = 0; i < n; i++) {
        const [x0, y0] = pts2d[i];
        const [x1, y1] = pts2d[(i + 1) % n];
        signedArea += x0 * y1 - x1 * y0;
    }
    const indices = Array.from({ length: n }, (_, i) => i);
    if (signedArea < 0) indices.reverse();

    const cross2 = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (
        (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    );

    const pointInTri = (px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (
        cross2(ax, ay, bx, by, px, py) >= -1e-9 &&
        cross2(bx, by, cx, cy, px, py) >= -1e-9 &&
        cross2(cx, cy, ax, ay, px, py) >= -1e-9
    );

    const result: number[] = [];
    let guard = n * n;
    while (indices.length > 3 && guard-- > 0) {
        let earFound = false;
        const len = indices.length;
        for (let i = 0; i < len; i++) {
            const iPrev = indices[(i - 1 + len) % len];
            const iCurr = indices[i];
            const iNext = indices[(i + 1) % len];
            const [ax, ay] = pts2d[iPrev];
            const [bx, by] = pts2d[iCurr];
            const [cx, cy] = pts2d[iNext];
            if (cross2(ax, ay, bx, by, cx, cy) <= 1e-9) continue;

            let containsOther = false;
            for (let j = 0; j < len; j++) {
                const idx = indices[j];
                if (idx === iPrev || idx === iCurr || idx === iNext) continue;
                const [px, py] = pts2d[idx];
                if (pointInTri(px, py, ax, ay, bx, by, cx, cy)) {
                    containsOther = true;
                    break;
                }
            }
            if (containsOther) continue;

            result.push(iPrev, iCurr, iNext);
            indices.splice(i, 1);
            earFound = true;
            break;
        }
        if (!earFound) break;
    }
    if (indices.length === 3) {
        result.push(indices[0], indices[1], indices[2]);
    }
    // Fallback fan if polygon was self-intersecting.
    if (result.length === 0) {
        for (let i = 1; i < n - 1; i++) {
            result.push(0, i, i + 1);
        }
    }
    return result;
};

/**
 * Shared 3D/2D surface renderer for POI contours (`stroke`) and filled areas (`polygon`).
 *
 * Draws all saved shapes from `observer.get('poi.list')` plus any live in-progress drawing
 * preview (from Desktop mouse or VR controller) in `LAYERID_WORLD`, so markup renders
 * identically across Desktop 3D, Desktop 2D GeoTIFFs, VR 3D, VR 2D Studio/Museum, and PNG exports.
 */
export class PoiShapeRenderer {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly getReferenceScale: () => number;

    private readonly root: Entity;

    private readonly ribbonMaterial: ShaderMaterial;

    private readonly fillMaterial: ShaderMaterial;

    private ribbonMesh: Mesh | null = null;

    private fillMesh: Mesh | null = null;

    private ribbonEntity: Entity | null = null;

    private fillEntity: Entity | null = null;

    private lastListRaw = '';

    private lastActiveId = '';

    private lastVisibilityKey = '';

    private lastScaleKey = '';

    private draft: LiveShapeDraft | null = null;

    private draftVersion = 0;

    private lastDraftVersion = -1;

    private parsedShapes: ParsedPoiWithShape[] = [];

    private disposed = false;

    constructor(app: AppBase, observer: Observer, getReferenceScale: () => number) {
        this.app = app;
        this.observer = observer;
        this.getReferenceScale = getReferenceScale;

        this.root = new Entity('PoiShapeMarkupRoot');
        this.app.root.addChild(this.root);

        this.ribbonMaterial = new ShaderMaterial({
            uniqueName: 'PoiShapeRibbonMat',
            attributes: {
                vertex_position: SEMANTIC_POSITION,
                vertex_color: SEMANTIC_COLOR
            },
            vertexGLSL,
            fragmentGLSL,
            vertexWGSL,
            fragmentWGSL
        });
        this.ribbonMaterial.blendType = BLEND_NORMAL;
        this.ribbonMaterial.depthTest = true;
        this.ribbonMaterial.depthWrite = false;
        this.ribbonMaterial.cull = CULLFACE_NONE;
        this.ribbonMaterial.update();

        this.fillMaterial = new ShaderMaterial({
            uniqueName: 'PoiShapeFillMat',
            attributes: {
                vertex_position: SEMANTIC_POSITION,
                vertex_color: SEMANTIC_COLOR
            },
            vertexGLSL,
            fragmentGLSL,
            vertexWGSL,
            fragmentWGSL
        });
        this.fillMaterial.blendType = BLEND_NORMAL;
        this.fillMaterial.depthTest = true;
        this.fillMaterial.depthWrite = false;
        this.fillMaterial.cull = CULLFACE_NONE;
        this.fillMaterial.update();
    }

    /**
     * Update the live in-progress drawing draft (from Desktop mouse or VR laser).
     *
     * @param draft - Active draft stroke/polygon, or `null` when idle.
     */
    setDraft(draft: LiveShapeDraft | null) {
        this.draft = draft;
        this.draftVersion++;
    }

    /** Rebuilds the batched ribbon & fill meshes only when `poi.list`, selection, visibility, or draft changed. */
    update() {
        if (this.disposed) return;

        const raw = String(this.observer.get('poi.list') ?? '[]');
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const editEnabled = !!this.observer.get('poi.enabled');
        const xrActive = !!this.observer.get('runtime.xrActive');
        const xrShowPois = this.observer.get('xr.showPois') !== false;
        const markersVisible = this.observer.get('ui.poiMarkersVisible') !== false;
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        const embedHidden = !!(embed?.enabled && !embed.poi);
        const visibleGlobal = markersVisible && !embedHidden && (!xrActive || xrShowPois);

        const refScale = Math.max(1e-4, this.getReferenceScale());
        // Quantize scale to avoid rebuilding meshes every frame on tiny camera jitter.
        const scaleKey = refScale.toPrecision(2);
        const visKey = `${visibleGlobal ? 1 : 0}|${editEnabled ? 1 : 0}`;

        if (
            raw === this.lastListRaw &&
            activeId === this.lastActiveId &&
            visKey === this.lastVisibilityKey &&
            scaleKey === this.lastScaleKey &&
            this.draftVersion === this.lastDraftVersion
        ) {
            return;
        }

        if (raw !== this.lastListRaw) {
            this.lastListRaw = raw;
            this.parsedShapes = this.parsePoiShapes(raw);
        }
        this.lastActiveId = activeId;
        this.lastVisibilityKey = visKey;
        this.lastScaleKey = scaleKey;
        this.lastDraftVersion = this.draftVersion;

        this.rebuildMeshes(visibleGlobal, editEnabled, activeId, refScale);
    }

    private parsePoiShapes(raw: string): ParsedPoiWithShape[] {
        const result: ParsedPoiWithShape[] = [];
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return result;
            for (const entry of parsed) {
                if (!entry || typeof entry !== 'object') continue;
                const obj = entry as Record<string, unknown>;
                const shape = parsePoiShape(obj.shape);
                if (!shape) continue;
                result.push({
                    id: String(obj.id ?? ''),
                    color: typeof obj.color === 'string' && obj.color.trim() ? obj.color.trim() : '#ef4444',
                    visible: obj.visible !== false,
                    shape
                });
            }
        } catch {
            // Ignore malformed JSON.
        }
        return result;
    }

    private rebuildMeshes(visibleGlobal: boolean, editEnabled: boolean, activeId: string, refScale: number) {
        const ribbonPos: number[] = [];
        const ribbonCol: number[] = [];
        const ribbonIdx: number[] = [];

        const fillPos: number[] = [];
        const fillCol: number[] = [];
        const fillIdx: number[] = [];

        const baseWidth = Math.max(0.002, refScale * 0.0085);
        const baseLift = Math.max(0.001, refScale * 0.003);

        const pushRibbon = (
            pts: Vec3[],
            norms: Vec3[],
            closed: boolean,
            color: Color,
            alpha: number,
            halfW: number,
            lift: number
        ) => {
            if (pts.length < 2) return;
            const segCount = closed ? pts.length : pts.length - 1;
            for (let i = 0; i < segCount; i++) {
                const p0 = pts[i];
                const p1 = pts[(i + 1) % pts.length];
                const n0 = norms[i] ?? Vec3.UP;
                const n1 = norms[(i + 1) % norms.length] ?? n0;

                tmpT.sub2(p1, p0);
                if (tmpT.lengthSq() < 1e-10) continue;
                tmpT.normalize();

                tmpN.add2(n0, n1);
                if (tmpN.lengthSq() < 1e-8) tmpN.copy(Vec3.UP);
                else tmpN.normalize();

                tmpSide.cross(tmpT, tmpN);
                if (tmpSide.lengthSq() < 1e-8) {
                    tmpSide.cross(tmpT, Math.abs(tmpT.y) < 0.9 ? Vec3.UP : Vec3.RIGHT);
                }
                tmpSide.normalize().mulScalar(halfW);

                tmpP0.copy(p0).addScaled(n0, lift);
                tmpP1.copy(p1).addScaled(n1, lift);

                const base = ribbonPos.length / 3;
                // 4 corners of segment quad + tiny round-cap extension along tangent so corners seal cleanly.
                const capX = tmpT.x * halfW * 0.45;
                const capY = tmpT.y * halfW * 0.45;
                const capZ = tmpT.z * halfW * 0.45;

                ribbonPos.push(
                    tmpP0.x - tmpSide.x - capX, tmpP0.y - tmpSide.y - capY, tmpP0.z - tmpSide.z - capZ,
                    tmpP0.x + tmpSide.x - capX, tmpP0.y + tmpSide.y - capY, tmpP0.z + tmpSide.z - capZ,
                    tmpP1.x + tmpSide.x + capX, tmpP1.y + tmpSide.y + capY, tmpP1.z + tmpSide.z + capZ,
                    tmpP1.x - tmpSide.x + capX, tmpP1.y - tmpSide.y + capY, tmpP1.z - tmpSide.z + capZ
                );
                for (let k = 0; k < 4; k++) {
                    ribbonCol.push(color.r, color.g, color.b, alpha);
                }
                ribbonIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
            }
        };

        const pushPolygonFill = (pts: Vec3[], norms: Vec3[], color: Color, alpha: number, lift: number) => {
            if (pts.length < 3) return;
            // Best-fit plane normal via Newell's method.
            const avgN = new Vec3();
            for (let i = 0; i < pts.length; i++) {
                const a = pts[i];
                const b = pts[(i + 1) % pts.length];
                avgN.x += (a.y - b.y) * (a.z + b.z);
                avgN.y += (a.z - b.z) * (a.x + b.x);
                avgN.z += (a.x - b.x) * (a.y + b.y);
            }
            if (avgN.lengthSq() < 1e-10) {
                avgN.copy(norms[0] ?? Vec3.UP);
            }
            avgN.normalize();

            const uAxis = new Vec3().cross(Math.abs(avgN.y) < 0.9 ? Vec3.UP : Vec3.RIGHT, avgN).normalize();
            const vAxis = new Vec3().cross(avgN, uAxis).normalize();
            const origin = pts[0];

            const pts2d: [number, number][] = pts.map((p) => {
                const dx = p.x - origin.x;
                const dy = p.y - origin.y;
                const dz = p.z - origin.z;
                return [
                    dx * uAxis.x + dy * uAxis.y + dz * uAxis.z,
                    dx * vAxis.x + dy * vAxis.y + dz * vAxis.z
                ];
            });

            const tris = triangulate2d(pts2d);
            if (tris.length < 3) return;

            const base = fillPos.length / 3;
            for (let i = 0; i < pts.length; i++) {
                const p = pts[i];
                const n = norms[i] ?? avgN;
                fillPos.push(p.x + n.x * lift, p.y + n.y * lift, p.z + n.z * lift);
                fillCol.push(color.r, color.g, color.b, alpha);
            }
            for (const idx of tris) {
                fillIdx.push(base + idx);
            }
        };

        if (visibleGlobal) {
            for (const item of this.parsedShapes) {
                if (!editEnabled && !item.visible) continue;
                const pts = item.shape.points.map(p => new Vec3(p[0], p[1], p[2]));
                const norms = item.shape.normals ?
                    item.shape.normals.map(n => new Vec3(n[0], n[1], n[2]).normalize()) :
                    pts.map(() => Vec3.UP.clone());
                const isActive = item.id === activeId;
                hexToColor(item.color, tmpCol);

                // Adapt ribbon thickness gently to the shape's own span so both tiny 5 cm cracks
                // and 40 m architectural outlines stay crisp and readable.
                let minX = Infinity, minY = Infinity, minZ = Infinity;
                let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
                for (const p of pts) {
                    if (p.x < minX) minX = p.x;
                    if (p.y < minY) minY = p.y;
                    if (p.z < minZ) minZ = p.z;
                    if (p.x > maxX) maxX = p.x;
                    if (p.y > maxY) maxY = p.y;
                    if (p.z > maxZ) maxZ = p.z;
                }
                const span = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
                const localW = Math.max(baseWidth * 0.45, Math.min(baseWidth * 2.2, span * 0.014));
                const halfW = localW * (isActive ? 1.35 : 1.0);
                const lift = Math.max(baseLift * 0.5, localW * 0.45);

                pushRibbon(pts, norms, item.shape.kind === 'polygon', tmpCol, isActive ? 0.98 : 0.88, halfW, lift);
                if (item.shape.kind === 'polygon') {
                    pushPolygonFill(pts, norms, tmpCol, isActive ? 0.34 : 0.22, lift * 0.7);
                }
            }
        }

        // Always render live in-progress drawing draft on top.
        if (this.draft && this.draft.points.length > 0) {
            hexToColor(this.draft.color, tmpCol);
            const pts = [...this.draft.points];
            const norms = [...this.draft.normals];
            if (this.draft.previewPoint) {
                pts.push(this.draft.previewPoint);
                norms.push(this.draft.previewNormal ?? norms[norms.length - 1] ?? Vec3.UP);
            }
            const halfW = baseWidth * 1.15;
            const lift = Math.max(baseLift, halfW * 0.55);
            if (pts.length >= 2) {
                pushRibbon(pts, norms, false, tmpCol, 0.96, halfW, lift);
            }
            if (this.draft.kind === 'polygon' && pts.length >= 3) {
                pushPolygonFill(pts, norms, tmpCol, 0.24, lift * 0.7);
            }
        }

        this.replaceMesh('ribbon', ribbonPos, ribbonCol, ribbonIdx);
        this.replaceMesh('fill', fillPos, fillCol, fillIdx);
    }

    private replaceMesh(
        kind: 'ribbon' | 'fill',
        positions: number[],
        colors: number[],
        indices: number[]
    ) {
        const prevEntity = kind === 'ribbon' ? this.ribbonEntity : this.fillEntity;
        const prevMesh = kind === 'ribbon' ? this.ribbonMesh : this.fillMesh;
        if (prevEntity) {
            prevEntity.destroy();
        }
        if (prevMesh) {
            prevMesh.destroy();
        }
        if (kind === 'ribbon') {
            this.ribbonEntity = null;
            this.ribbonMesh = null;
        } else {
            this.fillEntity = null;
            this.fillMesh = null;
        }

        if (positions.length === 0 || indices.length === 0) return;

        const mesh = createMesh(this.app.graphicsDevice, positions, {
            colors,
            indices
        });
        mesh.primitive[0].type = PRIMITIVE_TRIANGLES;

        const mat = kind === 'ribbon' ? this.ribbonMaterial : this.fillMaterial;
        const entity = new Entity(kind === 'ribbon' ? 'PoiShapeRibbons' : 'PoiShapeFills');
        const mi = new MeshInstance(mesh, mat);
        mi.cull = false;
        entity.addComponent('render', {
            meshInstances: [mi],
            layers: [LAYERID_WORLD],
            castShadows: false,
            receiveShadows: false
        });
        this.root.addChild(entity);

        if (kind === 'ribbon') {
            this.ribbonMesh = mesh;
            this.ribbonEntity = entity;
        } else {
            this.fillMesh = mesh;
            this.fillEntity = entity;
        }
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.replaceMesh('ribbon', [], [], []);
        this.replaceMesh('fill', [], [], []);
        this.ribbonMaterial.destroy();
        this.fillMaterial.destroy();
        this.root.destroy();
    }
}
