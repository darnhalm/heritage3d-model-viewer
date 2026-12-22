import { Color, Vec3 } from 'playcanvas';

export type PoiDrawTool = 'pin' | 'point' | 'stroke' | 'polygon';

export type PoiShape = {
    kind: 'stroke' | 'polygon';
    /** Ordered 3D surface vertices in world coordinates. */
    points: [number, number, number][];
    /** Optional per-point outward surface normals for clean ribbon lifting. */
    normals?: [number, number, number][];
    /** Computed polyline length or polygon perimeter in calibrated scene meters. */
    lengthM?: number;
    /** Computed closed polygon area in calibrated m². */
    areaM2?: number;
};

export type PoiColorPreset = {
    hex: string;
    ru: string;
    en: string;
    zh: string;
};

export const POI_MARKUP_COLORS: readonly PoiColorPreset[] = [
    { hex: '#ef4444', ru: 'Трещина / дефект', en: 'Crack / Defect', zh: '裂缝 / 缺陷' },
    { hex: '#f97316', ru: 'Утрата / скол', en: 'Loss / Chip', zh: '缺损 / 剥落' },
    { hex: '#eab308', ru: 'Загрязнение / заметка', en: 'Soiling / Note', zh: '污渍 / 备注' },
    { hex: '#3b82f6', ru: 'Реставрация', en: 'Restoration', zh: '修复区域' },
    { hex: '#22c55e', ru: 'Проверено', en: 'Verified', zh: '已核验' },
    { hex: '#a855f7', ru: 'Телепорт / маршрут', en: 'Teleport / Route', zh: '传送 / 路线' }
];

export const DEFAULT_MARKUP_COLOR = '#ef4444';

/**
 * Validate and normalize a raw `shape` object parsed from `poi.list` JSON.
 *
 * @param raw - Untrusted parsed shape field.
 * @returns Normalized `PoiShape`, or `null` if missing or malformed.
 */
export const parsePoiShape = (raw: unknown): PoiShape | null => {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const kind = obj.kind === 'polygon' ? 'polygon' : (obj.kind === 'stroke' ? 'stroke' : null);
    if (!kind || !Array.isArray(obj.points) || obj.points.length < 2) return null;

    const points: [number, number, number][] = [];
    for (const item of obj.points) {
        if (!Array.isArray(item) || item.length < 3) continue;
        const x = Number(item[0]);
        const y = Number(item[1]);
        const z = Number(item[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            points.push([x, y, z]);
        }
    }
    if (points.length < (kind === 'polygon' ? 3 : 2)) return null;

    let normals: [number, number, number][] | undefined;
    if (Array.isArray(obj.normals) && obj.normals.length === obj.points.length) {
        const parsedNormals: [number, number, number][] = [];
        for (const n of obj.normals) {
            if (!Array.isArray(n) || n.length < 3) continue;
            const nx = Number(n[0]);
            const ny = Number(n[1]);
            const nz = Number(n[2]);
            if (Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)) {
                parsedNormals.push([nx, ny, nz]);
            }
        }
        if (parsedNormals.length === points.length) {
            normals = parsedNormals;
        }
    }

    const lengthM = typeof obj.lengthM === 'number' && Number.isFinite(obj.lengthM) && obj.lengthM >= 0 ? obj.lengthM : undefined;
    const areaM2 = typeof obj.areaM2 === 'number' && Number.isFinite(obj.areaM2) && obj.areaM2 >= 0 ? obj.areaM2 : undefined;

    return {
        kind,
        points,
        ...(normals ? { normals } : {}),
        ...(lengthM !== undefined ? { lengthM } : {}),
        ...(areaM2 !== undefined ? { areaM2 } : {})
    };
};

/**
 * Parse a CSS hex color (`#rrggbb` or `#rgb`) into a PlayCanvas `Color`.
 *
 * @param hex - Input hex color string.
 * @param out - Optional target `Color`.
 * @returns Parsed `Color` (defaults to `#ef4444` if invalid).
 */
export const hexToColor = (hex: string | undefined, out = new Color()): Color => {
    const clean = (hex || '').trim().replace('#', '');
    if (clean.length === 6) {
        const n = parseInt(clean, 16);
        if (Number.isFinite(n)) {
            return out.set(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1);
        }
    } else if (clean.length === 3) {
        const r = parseInt(clean[0] + clean[0], 16);
        const g = parseInt(clean[1] + clean[1], 16);
        const b = parseInt(clean[2] + clean[2], 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return out.set(r / 255, g / 255, b / 255, 1);
        }
    }
    return out.set(0.937, 0.267, 0.267, 1);
};

const pointSegmentDistSq = (p: Vec3, a: Vec3, b: Vec3): number => {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abz = b.z - a.z;
    const apx = p.x - a.x;
    const apy = p.y - a.y;
    const apz = p.z - a.z;
    const lenSq = abx * abx + aby * aby + abz * abz;
    if (lenSq < 1e-12) return apx * apx + apy * apy + apz * apz;
    const t = Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / lenSq));
    const dx = apx - abx * t;
    const dy = apy - aby * t;
    const dz = apz - abz * t;
    return dx * dx + dy * dy + dz * dz;
};

/**
 * Ramer-Douglas-Peucker simplification for 3D surface strokes so exported JSON
 * stays compact while preserving curve fidelity.
 *
 * @param points - Raw 3D points along the surface.
 * @param normals - Corresponding surface normals.
 * @param epsilon - Max allowed perpendicular deviation in world units.
 * @param maxPoints - Hard safety cap on saved vertices.
 * @returns Simplified `{ points, normals }` tuples.
 */
export const simplifySurfaceStroke = (
    points: Vec3[],
    normals: Vec3[],
    epsilon: number,
    maxPoints = 96
): { points: [number, number, number][]; normals: [number, number, number][] } => {
    if (points.length <= 2) {
        return {
            points: points.map(p => [Number(p.x.toFixed(5)), Number(p.y.toFixed(5)), Number(p.z.toFixed(5))]),
            normals: normals.map(n => [Number(n.x.toFixed(4)), Number(n.y.toFixed(4)), Number(n.z.toFixed(4))])
        };
    }

    const epsSq = Math.max(1e-10, epsilon * epsilon);
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;

    const stack: [number, number][] = [[0, points.length - 1]];
    while (stack.length > 0) {
        const [start, end] = stack.pop()!;
        if (end - start <= 1) continue;
        let maxDistSq = -1;
        let maxIdx = -1;
        const a = points[start];
        const b = points[end];
        for (let i = start + 1; i < end; i++) {
            const dSq = pointSegmentDistSq(points[i], a, b);
            if (dSq > maxDistSq) {
                maxDistSq = dSq;
                maxIdx = i;
            }
        }
        if (maxDistSq > epsSq && maxIdx > start) {
            keep[maxIdx] = 1;
            stack.push([start, maxIdx], [maxIdx, end]);
        }
    }

    const keptIndices: number[] = [];
    for (let i = 0; i < points.length; i++) {
        if (keep[i]) keptIndices.push(i);
    }

    // Uniformly downsample only if stroke still exceeds maxPoints.
    const finalIndices: number[] = [];
    if (keptIndices.length > maxPoints) {
        const step = (keptIndices.length - 1) / (maxPoints - 1);
        for (let i = 0; i < maxPoints; i++) {
            finalIndices.push(keptIndices[Math.round(i * step)]);
        }
    } else {
        finalIndices.push(...keptIndices);
    }

    return {
        points: finalIndices.map((idx) => {
            const p = points[idx];
            return [Number(p.x.toFixed(5)), Number(p.y.toFixed(5)), Number(p.z.toFixed(5))];
        }),
        normals: finalIndices.map((idx) => {
            const n = normals[idx] ?? Vec3.UP;
            return [Number(n.x.toFixed(4)), Number(n.y.toFixed(4)), Number(n.z.toFixed(4))];
        })
    };
};

/**
 * Compute Newell's best-fit plane normal and exact 3D polygon surface area + perimeter/length.
 *
 * @param kind - `'stroke'` (open polyline) or `'polygon'` (closed area).
 * @param points - World-space vertices.
 * @param metersPerSceneUnit - Calibration factor (`measure.unitScale`).
 * @returns `{ lengthM, areaM2 }` in real-world meters / m².
 */
export const computeShapeMetrics = (
    kind: 'stroke' | 'polygon',
    points: [number, number, number][],
    metersPerSceneUnit: number
): { lengthM: number; areaM2?: number } => {
    const scale = Number.isFinite(metersPerSceneUnit) && metersPerSceneUnit > 0 ? metersPerSceneUnit : 1;
    let lengthWorld = 0;
    const n = points.length;
    for (let i = 0; i < n - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        lengthWorld += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    if (kind === 'polygon' && n >= 3) {
        const a = points[n - 1];
        const b = points[0];
        lengthWorld += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const lengthM = Number((lengthWorld * scale).toFixed(4));

    if (kind !== 'polygon' || n < 3) {
        return { lengthM };
    }

    // Newell's method: 0.5 * |sum((p_i - p_0) x (p_{i+1} - p_0))| works cleanly in any 3D plane.
    const o = points[0];
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 1; i < n - 1; i++) {
        const ax = points[i][0] - o[0];
        const ay = points[i][1] - o[1];
        const az = points[i][2] - o[2];
        const bx = points[i + 1][0] - o[0];
        const by = points[i + 1][1] - o[1];
        const bz = points[i + 1][2] - o[2];
        cx += ay * bz - az * by;
        cy += az * bx - ax * bz;
        cz += ax * by - ay * bx;
    }
    const areaWorld = 0.5 * Math.hypot(cx, cy, cz);
    const areaM2 = Number((areaWorld * scale * scale).toFixed(5));
    return { lengthM, areaM2 };
};

/**
 * Compute a stable anchor position and average surface normal for placing the POI badge
 * on a drawn contour or polygon.
 *
 * @param points - Vertices of the shape.
 * @param normals - Optional vertex normals.
 * @returns `{ position, normal }` tuples.
 */
export const computeShapeAnchor = (
    points: [number, number, number][],
    normals?: [number, number, number][]
): { position: [number, number, number]; normal: [number, number, number] } => {
    const n = points.length;
    if (n === 0) {
        return { position: [0, 0, 0], normal: [0, 1, 0] };
    }
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const p of points) {
        sx += p[0];
        sy += p[1];
        sz += p[2];
    }
    const cx = sx / n;
    const cy = sy / n;
    const cz = sz / n;

    let nx = 0;
    let ny = 0;
    let nz = 0;
    if (normals && normals.length > 0) {
        for (const v of normals) {
            nx += v[0];
            ny += v[1];
            nz += v[2];
        }
    }
    const nLen = Math.hypot(nx, ny, nz);
    const normal: [number, number, number] = nLen > 1e-5 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 1, 0];
    return {
        position: [Number(cx.toFixed(5)), Number(cy.toFixed(5)), Number(cz.toFixed(5))],
        normal
    };
};

/**
 * Format a calibrated length in meters with readable cm/m units.
 *
 * @param meters - Length in meters.
 * @param lang - UI language (`'ru' | 'en' | 'zh'`).
 * @returns Formatted length string.
 */
export const formatShapeLength = (meters: number, lang: string): string => {
    const isRu = lang === 'ru';
    const isZh = lang === 'zh';
    if (meters < 0.01) {
        const mm = meters * 1000;
        return `${mm.toFixed(1)} ${isRu ? 'мм' : (isZh ? '毫米' : 'mm')}`;
    }
    if (meters < 1) {
        const cm = meters * 100;
        return `${cm.toFixed(1)} ${isRu ? 'см' : (isZh ? '厘米' : 'cm')}`;
    }
    return `${meters.toFixed(2)} ${isRu ? 'м' : (isZh ? '米' : 'm')}`;
};

/**
 * Format a calibrated area in m² with readable cm²/m² units.
 *
 * @param areaM2 - Area in square meters.
 * @param lang - UI language (`'ru' | 'en' | 'zh'`).
 * @returns Formatted area string.
 */
export const formatShapeArea = (areaM2: number, lang: string): string => {
    const isRu = lang === 'ru';
    const isZh = lang === 'zh';
    if (areaM2 < 0.01) {
        const cm2 = areaM2 * 10000;
        return `${cm2.toFixed(1)} ${isRu ? 'см²' : (isZh ? '平方厘米' : 'cm²')}`;
    }
    if (areaM2 < 1) {
        const dm2OrCm2 = areaM2 * 10000;
        return dm2OrCm2 < 1000 ?
            `${dm2OrCm2.toFixed(0)} ${isRu ? 'см²' : (isZh ? '平方厘米' : 'cm²')}` :
            `${areaM2.toFixed(3)} ${isRu ? 'м²' : (isZh ? '平方米' : 'm²')}`;
    }
    return `${areaM2.toFixed(2)} ${isRu ? 'м²' : (isZh ? '平方米' : 'm²')}`;
};

/**
 * Compact 1-line summary of a shape's metrics for POI cards and VR tooltips.
 *
 * @param shape - POI surface shape.
 * @param lang - UI language.
 * @returns Summary text (e.g. `0.38 м² · 2.45 м` or `1.42 м`).
 */
export const formatShapeSummary = (shape: PoiShape, lang: string): string => {
    const parts: string[] = [];
    if (shape.kind === 'polygon' && typeof shape.areaM2 === 'number' && shape.areaM2 > 0) {
        parts.push(formatShapeArea(shape.areaM2, lang));
    }
    if (typeof shape.lengthM === 'number' && shape.lengthM > 0) {
        parts.push(formatShapeLength(shape.lengthM, lang));
    }
    return parts.join(' · ');
};
