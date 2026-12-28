import type { Observer } from '@playcanvas/observer';
import {
    BLEND_NORMAL,
    CULLFACE_NONE,
    INDEXFORMAT_UINT32,
    LAYERID_WORLD,
    PRIMITIVE_TRIANGLES,
    SEMANTIC_COLOR,
    SEMANTIC_NORMAL,
    SEMANTIC_POSITION,
    SEMANTIC_TEXCOORD0,
    TYPE_FLOAT32,
    TYPE_UINT8,
    Color,
    Entity,
    IndexBuffer,
    Mesh,
    MeshInstance,
    ShaderMaterial,
    StandardMaterial,
    Vec3,
    VertexBuffer,
    VertexFormat,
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

const LINE_VERTEX_GLSL = /* glsl */`
attribute vec3 vertex_position;
attribute vec3 vertex_normal;
attribute vec4 vertex_texCoord0;
attribute vec4 vertex_color;

varying vec4 vColor;
varying vec2 vLocal;
varying vec2 vParams;

uniform mat4 matrix_viewProjection;
uniform vec2 uViewport;

void main(void) {
    vColor = vertex_color;
    vec4 clipCurr = matrix_viewProjection * vec4(vertex_position, 1.0);
    vec4 clipOther = matrix_viewProjection * vec4(vertex_normal, 1.0);

    float nearW = 0.01;
    if (clipCurr.w < nearW && clipOther.w < nearW) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        vLocal = vec2(0.0);
        vParams = vec2(0.0, 1.0);
        return;
    }
    if (clipCurr.w < nearW) {
        float t = (nearW - clipCurr.w) / max(1e-5, clipOther.w - clipCurr.w);
        clipCurr = mix(clipCurr, clipOther, t);
    } else if (clipOther.w < nearW) {
        float t = (nearW - clipOther.w) / max(1e-5, clipCurr.w - clipOther.w);
        clipOther = mix(clipOther, clipCurr, t);
    }

    vec2 vp = max(uViewport, vec2(1.0));
    vec2 screenCurr = (clipCurr.xy / clipCurr.w) * 0.5 * vp;
    vec2 screenOther = (clipOther.xy / clipOther.w) * 0.5 * vp;

    float side = vertex_texCoord0.x;
    float endSign = vertex_texCoord0.y;
    float halfW = vertex_texCoord0.z;
    float padW = halfW + 1.5;

    vec2 segVec = (endSign < 0.0) ? (screenOther - screenCurr) : (screenCurr - screenOther);
    float segLen = length(segVec);
    vec2 dir = (segLen > 1e-4) ? (segVec / segLen) : vec2(1.0, 0.0);
    vec2 perp = vec2(-dir.y, dir.x);

    vec2 offsetPx = perp * (side * padW) + dir * (endSign * padW);
    gl_Position = clipCurr;
    gl_Position.xy += (offsetPx * 2.0 / vp) * clipCurr.w;
    gl_Position.z = max(gl_Position.z - 0.00018 * clipCurr.w, -clipCurr.w * 0.999);

    float halfSeg = segLen * 0.5;
    vLocal = vec2(endSign * (halfSeg + padW), side * padW);
    vParams = vec2(halfSeg, halfW);
}
`;

const LINE_FRAGMENT_GLSL = /* glsl */`
precision highp float;

varying vec4 vColor;
varying vec2 vLocal;
varying vec2 vParams;

void main(void) {
    float dx = max(abs(vLocal.x) - vParams.x, 0.0);
    float dist = length(vec2(dx, vLocal.y));
    float halfW = vParams.y;
    float fillAlpha = 1.0 - smoothstep(halfW - 0.5, halfW + 0.45, dist);
    float haloAlpha = (1.0 - smoothstep(halfW + 0.25, halfW + 1.25, dist)) * 0.5;
    float outAlpha = max(fillAlpha, haloAlpha) * vColor.a;
    if (outAlpha <= 0.005) discard;
    vec3 rgb = mix(vec3(0.04, 0.04, 0.04), vColor.rgb, fillAlpha);
    gl_FragColor = vec4(rgb, outAlpha);
}
`;

const LINE_VERTEX_WGSL = /* wgsl */`
attribute vertex_position: vec3f;
attribute vertex_normal: vec3f;
attribute vertex_texCoord0: vec4f;
attribute vertex_color: vec4f;

varying vColor: vec4f;
varying vLocal: vec2f;
varying vParams: vec2f;

uniform matrix_viewProjection: mat4x4f;
uniform uViewport: vec2f;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    output.vColor = vertex_color;

    var clipCurr = uniform.matrix_viewProjection * vec4f(vertex_position, 1.0);
    var clipOther = uniform.matrix_viewProjection * vec4f(vertex_normal, 1.0);

    let nearW: f32 = 0.01;
    if (clipCurr.w < nearW && clipOther.w < nearW) {
        output.position = vec4f(2.0, 2.0, 2.0, 1.0);
        output.vLocal = vec2f(0.0, 0.0);
        output.vParams = vec2f(0.0, 1.0);
        return output;
    }
    if (clipCurr.w < nearW) {
        let t = (nearW - clipCurr.w) / max(1e-5, clipOther.w - clipCurr.w);
        clipCurr = mix(clipCurr, clipOther, t);
    } else if (clipOther.w < nearW) {
        let t = (nearW - clipOther.w) / max(1e-5, clipCurr.w - clipOther.w);
        clipOther = mix(clipOther, clipCurr, t);
    }

    let vp = max(uniform.uViewport, vec2f(1.0, 1.0));
    let screenCurr = (clipCurr.xy / clipCurr.w) * 0.5 * vp;
    let screenOther = (clipOther.xy / clipOther.w) * 0.5 * vp;

    let side = vertex_texCoord0.x;
    let endSign = vertex_texCoord0.y;
    let halfW = vertex_texCoord0.z;
    let padW = halfW + 1.5;

    let segVec = select(screenCurr - screenOther, screenOther - screenCurr, endSign < 0.0);
    let segLen = length(segVec);
    let dir = select(vec2f(1.0, 0.0), segVec / segLen, segLen > 1e-4);
    let perp = vec2f(-dir.y, dir.x);

    let offsetPx = perp * (side * padW) + dir * (endSign * padW);
    var pos = clipCurr;
    pos.x = pos.x + (offsetPx.x * 2.0 / vp.x) * clipCurr.w;
    pos.y = pos.y + (offsetPx.y * 2.0 / vp.y) * clipCurr.w;
    pos.z = max(pos.z - 0.00018 * clipCurr.w, 0.0);
    output.position = pos;

    let halfSeg = segLen * 0.5;
    output.vLocal = vec2f(endSign * (halfSeg + padW), side * padW);
    output.vParams = vec2f(halfSeg, halfW);
    return output;
}
`;

const LINE_FRAGMENT_WGSL = /* wgsl */`
varying vColor: vec4f;
varying vLocal: vec2f;
varying vParams: vec2f;

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    let dx = max(abs(input.vLocal.x) - input.vParams.x, 0.0);
    let dist = length(vec2f(dx, input.vLocal.y));
    let halfW = input.vParams.y;
    let fillAlpha = 1.0 - smoothstep(halfW - 0.5, halfW + 0.45, dist);
    let haloAlpha = (1.0 - smoothstep(halfW + 0.25, halfW + 1.25, dist)) * 0.5;
    let outAlpha = max(fillAlpha, haloAlpha) * input.vColor.a;
    if (outAlpha <= 0.005) {
        discard;
    }
    let rgb = mix(vec3f(0.04, 0.04, 0.04), input.vColor.rgb, fillAlpha);
    output.color = vec4f(rgb, outAlpha);
    return output;
}
`;

const createScreenLineMaterial = (): ShaderMaterial => {
    const mat = new ShaderMaterial({
        uniqueName: 'poi-screen-space-line-v1',
        attributes: {
            vertex_position: SEMANTIC_POSITION,
            vertex_normal: SEMANTIC_NORMAL,
            vertex_texCoord0: SEMANTIC_TEXCOORD0,
            vertex_color: SEMANTIC_COLOR
        },
        vertexGLSL: LINE_VERTEX_GLSL,
        fragmentGLSL: LINE_FRAGMENT_GLSL,
        vertexWGSL: LINE_VERTEX_WGSL,
        fragmentWGSL: LINE_FRAGMENT_WGSL
    });
    mat.blendType = BLEND_NORMAL;
    mat.depthTest = true;
    mat.depthWrite = false;
    mat.cull = CULLFACE_NONE;
    mat.setParameter('uViewport', [1280, 720]);
    mat.update();
    return mat;
};

const createVertexColorMaterial = (name: string, depthBias: number): StandardMaterial => {
    const mat = new StandardMaterial();
    mat.name = name;
    mat.useLighting = false;
    mat.useSkybox = false;
    mat.useFog = false;
    mat.useTonemap = false;
    mat.diffuse = new Color(0, 0, 0);
    mat.emissive = new Color(1, 1, 1);
    mat.emissiveVertexColor = true;
    mat.emissiveVertexColorChannel = 'rgb';
    mat.opacity = 1;
    mat.opacityVertexColor = true;
    mat.opacityVertexColorChannel = 'a';
    mat.blendType = BLEND_NORMAL;
    mat.depthTest = true;
    mat.depthWrite = false;
    mat.cull = CULLFACE_NONE;
    mat.depthBias = depthBias;
    mat.slopeDepthBias = -2;
    mat.update();
    return mat;
};

const tmpP0 = new Vec3();
const tmpP1 = new Vec3();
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
            const iNext = indices[i + 1 < len ? i + 1 : 0];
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
    if (result.length === 0) {
        for (let i = 1; i < n - 1; i++) {
            result.push(0, i, i + 1);
        }
    }
    return result;
};

type SegmentRecord = {
    p0x: number; p0y: number; p0z: number;
    p1x: number; p1y: number; p1z: number;
    r: number; g: number; b: number; a: number;
    halfWidthPx: number;
};

/**
 * Shared 3D/2D surface renderer for POI contours (`stroke`) and filled areas (`polygon`).
 *
 * Uses a GPU screen-space constant-pixel-width polyline shader with capsule round caps/joins
 * and a crisp contrast halo (matching 2Dviewer's `non-scaling-stroke`), so lines and polygon
 * outlines stay thin and razor-sharp at any zoom level with zero CPU mesh rebuilds on orbit/zoom.
 */
export class PoiShapeRenderer {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly getReferenceScale: () => number;

    private readonly root: Entity;

    private readonly lineMaterial: ShaderMaterial;

    private readonly fillMaterial: StandardMaterial;

    private readonly lineVertexFormat: VertexFormat;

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

        this.lineMaterial = createScreenLineMaterial();
        this.fillMaterial = createVertexColorMaterial('PoiShapeFillMat', -3);
        this.lineVertexFormat = new VertexFormat(this.app.graphicsDevice, [
            { semantic: SEMANTIC_POSITION, components: 3, type: TYPE_FLOAT32 },
            { semantic: SEMANTIC_NORMAL, components: 3, type: TYPE_FLOAT32 },
            { semantic: SEMANTIC_TEXCOORD0, components: 4, type: TYPE_FLOAT32 },
            { semantic: SEMANTIC_COLOR, components: 4, type: TYPE_UINT8, normalize: true }
        ]);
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

    /** Rebuilds the batched line & fill meshes only when `poi.list`, selection, visibility, or draft changed. */
    update() {
        if (this.disposed) return;

        const xrActive = !!this.observer.get('runtime.xrActive');
        const device = this.app.graphicsDevice;
        const canvas = device.canvas;
        const vpW = xrActive ? Math.max(1, device.width * 0.5) : Math.max(1, canvas?.clientWidth || device.width);
        const vpH = xrActive ? Math.max(1, device.height) : Math.max(1, canvas?.clientHeight || device.height);
        this.lineMaterial.setParameter('uViewport', [vpW, vpH]);

        const raw = String(this.observer.get('poi.list') ?? '[]');
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const xrShowPois = this.observer.get('xr.showPois') !== false;
        const markersVisible = this.observer.get('ui.poiMarkersVisible') !== false;
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        const embedHidden = !!(embed?.enabled && !embed.poi);
        const visibleGlobal = markersVisible && !embedHidden && (!xrActive || xrShowPois);

        const refScale = Math.max(1e-4, this.getReferenceScale());
        const scaleKey = `${xrActive ? 'xr' : 'd'}:${refScale.toPrecision(1)}`;
        const visKey = visibleGlobal ? '1' : '0';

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

        this.rebuildMeshes(visibleGlobal, activeId, refScale, xrActive);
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

    private rebuildMeshes(visibleGlobal: boolean, activeId: string, refScale: number, xrActive: boolean) {
        const segments: SegmentRecord[] = [];
        const fillPos: number[] = [];
        const fillCol: number[] = [];
        const fillIdx: number[] = [];

        const widthScale = xrActive ? 1.5 : 1.0;
        const baseLift = Math.max(0.0004, Math.min(0.008, refScale * 0.0008));

        const pushSegments = (
            pts: Vec3[],
            norms: Vec3[],
            closed: boolean,
            color: Color,
            alpha: number,
            halfWidthPx: number,
            lift: number
        ) => {
            if (pts.length < 2) return;
            const segCount = closed ? pts.length : pts.length - 1;
            const r = Math.max(0, Math.min(255, Math.round(color.r * 255)));
            const g = Math.max(0, Math.min(255, Math.round(color.g * 255)));
            const b = Math.max(0, Math.min(255, Math.round(color.b * 255)));
            const a = Math.max(0, Math.min(255, Math.round(alpha * 255)));

            for (let i = 0; i < segCount; i++) {
                const p0 = pts[i];
                const p1 = pts[(i + 1) % pts.length];
                const n0 = norms[i] ?? Vec3.UP;
                const n1 = norms[(i + 1) % norms.length] ?? n0;
                tmpP0.sub2(p1, p0);
                if (tmpP0.lengthSq() < 1e-10) continue;

                tmpP0.copy(p0).addScaled(n0, lift);
                tmpP1.copy(p1).addScaled(n1, lift);
                segments.push({
                    p0x: tmpP0.x,
                    p0y: tmpP0.y,
                    p0z: tmpP0.z,
                    p1x: tmpP1.x,
                    p1y: tmpP1.y,
                    p1z: tmpP1.z,
                    r,
                    g,
                    b,
                    a,
                    halfWidthPx
                });
            }
        };

        const pushPolygonFill = (pts: Vec3[], norms: Vec3[], color: Color, alpha: number, lift: number) => {
            if (pts.length < 3) return;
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
                if (!item.visible) continue;
                const pts = item.shape.points.map(p => new Vec3(p[0], p[1], p[2]));
                const norms = item.shape.normals ?
                    item.shape.normals.map(n => new Vec3(n[0], n[1], n[2]).normalize()) :
                    pts.map(() => Vec3.UP.clone());
                const isActive = item.id === activeId;
                hexToColor(item.color, tmpCol);

                const halfWidthPx = (isActive ? 1.45 : 1.15) * widthScale;
                pushSegments(pts, norms, item.shape.kind === 'polygon', tmpCol, isActive ? 1.0 : 0.92, halfWidthPx, baseLift);
                if (item.shape.kind === 'polygon') {
                    pushPolygonFill(pts, norms, tmpCol, isActive ? 0.24 : 0.14, baseLift * 0.65);
                }
            }
        }

        // Render live in-progress drawing draft on top (no per-mousemove previewPoint needed on desktop).
        if (this.draft && this.draft.points.length > 0) {
            hexToColor(this.draft.color, tmpCol);
            const pts = [...this.draft.points];
            const norms = [...this.draft.normals];
            if (this.draft.previewPoint) {
                pts.push(this.draft.previewPoint);
                norms.push(this.draft.previewNormal ?? norms[norms.length - 1] ?? Vec3.UP);
            }
            const halfWidthPx = 1.4 * widthScale;
            if (pts.length >= 2) {
                pushSegments(pts, norms, false, tmpCol, 0.98, halfWidthPx, baseLift * 1.1);
            }
            if (this.draft.kind === 'polygon' && pts.length >= 3) {
                pushPolygonFill(pts, norms, tmpCol, 0.18, baseLift * 0.65);
            }
        }

        this.replaceLineMesh(segments);
        this.replaceFillMesh(fillPos, fillCol, fillIdx);
    }

    private replaceLineMesh(segments: SegmentRecord[]) {
        if (this.ribbonEntity) {
            this.ribbonEntity.destroy();
            this.ribbonEntity = null;
        }
        if (this.ribbonMesh) {
            this.ribbonMesh.destroy();
            this.ribbonMesh = null;
        }
        if (segments.length === 0) return;

        const device = this.app.graphicsDevice;
        const vertCount = segments.length * 4;
        const idxCount = segments.length * 6;
        // Stride = 3*4 + 3*4 + 4*4 + 4*1 = 44 bytes = 11 x 32-bit words.
        const buffer = new ArrayBuffer(vertCount * 44);
        const f32 = new Float32Array(buffer);
        const u8 = new Uint8Array(buffer);
        const indices = new Uint32Array(idxCount);

        const corners: Array<[number, number]> = [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1]
        ];

        for (let s = 0; s < segments.length; s++) {
            const seg = segments[s];
            const baseVert = s * 4;
            for (let c = 0; c < 4; c++) {
                const [side, endSign] = corners[c];
                const vIdx = baseVert + c;
                const fOff = vIdx * 11;
                const isStart = endSign < 0;
                f32[fOff] = isStart ? seg.p0x : seg.p1x;
                f32[fOff + 1] = isStart ? seg.p0y : seg.p1y;
                f32[fOff + 2] = isStart ? seg.p0z : seg.p1z;
                f32[fOff + 3] = isStart ? seg.p1x : seg.p0x;
                f32[fOff + 4] = isStart ? seg.p1y : seg.p0y;
                f32[fOff + 5] = isStart ? seg.p1z : seg.p0z;
                f32[fOff + 6] = side;
                f32[fOff + 7] = endSign;
                f32[fOff + 8] = seg.halfWidthPx;
                f32[fOff + 9] = 0;
                const bOff = vIdx * 44 + 40;
                u8[bOff] = seg.r;
                u8[bOff + 1] = seg.g;
                u8[bOff + 2] = seg.b;
                u8[bOff + 3] = seg.a;
            }
            const iOff = s * 6;
            indices[iOff] = baseVert;
            indices[iOff + 1] = baseVert + 1;
            indices[iOff + 2] = baseVert + 2;
            indices[iOff + 3] = baseVert;
            indices[iOff + 4] = baseVert + 2;
            indices[iOff + 5] = baseVert + 3;
        }

        const vb = new VertexBuffer(device, this.lineVertexFormat, vertCount, { data: buffer });
        const ib = new IndexBuffer(device, INDEXFORMAT_UINT32, idxCount, undefined, indices);
        const mesh = new Mesh(device);
        mesh.vertexBuffer = vb;
        mesh.indexBuffer[0] = ib;
        mesh.primitive[0].type = PRIMITIVE_TRIANGLES;
        mesh.primitive[0].base = 0;
        mesh.primitive[0].count = idxCount;
        mesh.primitive[0].indexed = true;

        const entity = new Entity('PoiShapeLines');
        const mi = new MeshInstance(mesh, this.lineMaterial);
        mi.cull = false;
        entity.addComponent('render', {
            meshInstances: [mi],
            layers: [LAYERID_WORLD],
            castShadows: false,
            receiveShadows: false
        });
        this.root.addChild(entity);

        this.ribbonMesh = mesh;
        this.ribbonEntity = entity;
    }

    private replaceFillMesh(positions: number[], colors: number[], indices: number[]) {
        if (this.fillEntity) {
            this.fillEntity.destroy();
            this.fillEntity = null;
        }
        if (this.fillMesh) {
            this.fillMesh.destroy();
            this.fillMesh = null;
        }
        if (positions.length === 0 || indices.length === 0) return;

        const mesh = createMesh(this.app.graphicsDevice, positions, {
            colors: colors.map(c => Math.max(0, Math.min(255, Math.round(c * 255)))),
            indices
        });
        mesh.primitive[0].type = PRIMITIVE_TRIANGLES;

        const entity = new Entity('PoiShapeFills');
        const mi = new MeshInstance(mesh, this.fillMaterial);
        mi.cull = false;
        entity.addComponent('render', {
            meshInstances: [mi],
            layers: [LAYERID_WORLD],
            castShadows: false,
            receiveShadows: false
        });
        this.root.addChild(entity);

        this.fillMesh = mesh;
        this.fillEntity = entity;
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.replaceLineMesh([]);
        this.replaceFillMesh([], [], []);
        this.lineMaterial.destroy();
        this.fillMaterial.destroy();
        this.root.destroy();
    }
}
