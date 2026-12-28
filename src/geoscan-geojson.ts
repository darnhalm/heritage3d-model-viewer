import { Quat, Vec3, math } from 'playcanvas';

import type { GeoscanVectorLayer } from './geoscan';
import {
    convertGeoscanCamera,
    geodeticToEcef,
    invertMat4x4Float64,
    transformPoint64,
    transformVector64,
    type GeoscanOrthoTourTarget,
    type SourceTransform
} from './geoscan-tour';
import { DEFAULT_POI_DURATION_SECONDS, DEFAULT_POI_HOLD_TIME_SECONDS } from './poi-defaults';
import { computeShapeAnchor, computeShapeMetrics, type PoiBezierNode, type PoiShape } from './poi-shape';

const WGS84_A = 6378137;
const WGS84_E2 = 6.6943799901413165e-3;

type Triple = [number, number, number];

export type ExportablePoiEntry = {
    id: string;
    number: number;
    title?: string;
    description?: string;
    color?: string;
    visible?: boolean;
    duration?: number;
    holdTime?: number;
    trigger?: boolean;
    layer?: string;
    layerType?: 'tour' | 'vector';
    camera?: {
        position: Triple;
        focus: Triple;
        fov?: number;
        roll?: number;
    };
    position: Triple;
    normal: Triple;
    shape?: PoiShape;
};

const isTriple = (v: unknown): v is Triple => Array.isArray(v) && v.length >= 3 &&
    typeof v[0] === 'number' && typeof v[1] === 'number' && typeof v[2] === 'number' &&
    Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

const normalizeHex6 = (raw: unknown, fallback = '#22c55e'): string => {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
    if (/^#[0-9a-f]{8}$/i.test(trimmed)) return trimmed.slice(0, 7).toLowerCase();
    return fallback;
};

/**
 * Convert Earth-Centered Earth-Fixed (ECEF) meters to WGS 84 `[lonDeg, latDeg, heightM]`.
 *
 * @param ecef - ECEF coordinates in meters.
 * @returns Geodetic `[longitudeDeg, latitudeDeg, ellipsoidalHeightM]`.
 */
export function ecefToGeodetic(ecef: Vec3): Triple {
    const x = ecef.x;
    const y = ecef.y;
    const z = ecef.z;
    const lon = Math.atan2(y, x);
    const p = Math.hypot(x, y);
    if (p < 1e-9) {
        const lat = z >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
        const b = WGS84_A * Math.sqrt(1 - WGS84_E2);
        return [0, lat * math.RAD_TO_DEG, Math.abs(z) - b];
    }
    let lat = Math.atan2(z, p * (1 - WGS84_E2));
    let n = WGS84_A;
    for (let i = 0; i < 6; i++) {
        const sinLat = Math.sin(lat);
        n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
        lat = Math.atan2(z + WGS84_E2 * n * sinLat, p);
    }
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const height = Math.abs(cosLat) > 1e-6 ?
        (p / cosLat - n) :
        (z / sinLat - n * (1 - WGS84_E2));
    return [lon * math.RAD_TO_DEG, lat * math.RAD_TO_DEG, height];
}

const wgs84ToWorld = (
    coord: Triple,
    sourceToWorld: SourceTransform,
    localCoordinates: boolean,
    ortho?: GeoscanOrthoTourTarget
): { point: Vec3; normal: Vec3 } => {
    if (ortho) {
        const { profile, center } = ortho;
        const canvasUp = transformVector64(sourceToWorld, profile.up).normalize();
        const canvasNormal = transformVector64(sourceToWorld, profile.normal).normalize();
        const canvasRight = new Vec3().cross(canvasUp, canvasNormal).normalize();
        const widthMeters = profile.widthPx * profile.gsdMeters;
        const heightMeters = profile.heightPx * profile.gsdMeters;
        const ecef = geodeticToEcef([coord[0], coord[1], 0]);
        const u = 0.5 + ecef.y / Math.max(1e-9, widthMeters);
        const v = 0.5 - ecef.z / Math.max(1e-9, heightMeters);
        const point = center.clone()
        .addScaled(canvasRight, (u - 0.5) * widthMeters)
        .addScaled(canvasUp, (0.5 - v) * heightMeters);
        return { point, normal: canvasNormal };
    }
    const ecef = geodeticToEcef(coord);
    const sourcePt = localCoordinates ? new Vec3(ecef.y, ecef.z, ecef.x - WGS84_A) : ecef;
    const point = transformPoint64(sourceToWorld, sourcePt);
    const lon = coord[0] * math.DEG_TO_RAD;
    const lat = coord[1] * math.DEG_TO_RAD;
    const upEcef = new Vec3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
    const upSource = localCoordinates ? new Vec3(upEcef.y, upEcef.z, upEcef.x) : upEcef;
    const normal = transformVector64(sourceToWorld, upSource).normalize();
    return { point, normal: normal.lengthSq() > 1e-6 ? normal : Vec3.UP.clone() };
};

const worldToEcefPoint = (
    worldPoint: Vec3,
    worldToSource: Float64Array | null,
    localCoordinates: boolean
): Vec3 => {
    const src = worldToSource ? transformPoint64(worldToSource, worldPoint) : worldPoint.clone();
    if (localCoordinates || src.length() < 1e5) {
        // Local coordinates / non-georeferenced models map into Geoscan's LOCALCS ENU frame at (0, 0, 0).
        return new Vec3(WGS84_A + src.z, src.x, src.y);
    }
    return src;
};

const worldToEcefVector = (
    worldDir: Vec3,
    worldToSource: Float64Array | null,
    localCoordinates: boolean,
    isGeoOrigin: boolean
): Vec3 => {
    const src = worldToSource ? transformVector64(worldToSource, worldDir) : worldDir.clone();
    src.normalize();
    if (localCoordinates || !isGeoOrigin) {
        return new Vec3(src.z, src.x, src.y).normalize();
    }
    return src;
};

const stripClosingVertex = (pts: Vec3[]): Vec3[] => {
    if (pts.length >= 4 && pts[0].distance(pts[pts.length - 1]) < 1e-4) {
        return pts.slice(0, -1);
    }
    return pts;
};

/**
 * Convert sanitized Geoscan Cloud vector layers (`Point`, `LineString`, `Polygon`)
 * into viewer `PoiEntry` objects (`layerType: 'vector'`).
 *
 * @param layers - Vector layers returned by the Geoscan adapter.
 * @param sourceToWorld - Tileset global-source to world transform.
 * @param localCoordinates - True when the active Geoscan dataset declares `LOCALCS`.
 * @param metersPerUnit - Calibrated scene meters per world unit.
 * @param ortho - Optional 2D ortho target.
 * @returns Ready-to-render vector layer entries for `poi.list`.
 */
export function convertGeoscanVectorLayers(
    layers: GeoscanVectorLayer[],
    sourceToWorld: SourceTransform,
    localCoordinates = false,
    metersPerUnit = 1,
    ortho?: GeoscanOrthoTourTarget
): ExportablePoiEntry[] {
    const out: ExportablePoiEntry[] = [];
    for (const layer of layers) {
        if (!layer || !Array.isArray(layer.features)) continue;
        const layerName = (layer.name || 'Layer').trim() || 'Layer';
        for (const f of layer.features) {
            if (!f || typeof f.id !== 'string') continue;
            const color = normalizeHex6(f.color, normalizeHex6(layer.color, '#22c55e'));
            const title = (f.title || '').trim() || (
                f.geometryType === 'Polygon' ? 'Polygon' :
                    (f.geometryType === 'LineString' ? 'Polyline' : 'Point')
            );
            const description = typeof f.description === 'string' ? f.description.slice(0, 16384) : '';
            const visible = f.visible !== false;

            if (f.geometryType === 'Point' && isTriple(f.coordinates)) {
                const { point, normal } = wgs84ToWorld(f.coordinates, sourceToWorld, localCoordinates, ortho);
                out.push({
                    id: `geoscan-vec:${f.id}`,
                    number: out.length + 1,
                    title,
                    description,
                    color,
                    visible,
                    duration: DEFAULT_POI_DURATION_SECONDS,
                    holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
                    layer: layerName,
                    layerType: 'vector',
                    position: point.toArray() as Triple,
                    normal: normal.toArray() as Triple
                });
            } else if ((f.geometryType === 'LineString' || f.geometryType === 'Polygon') && Array.isArray(f.coordinates)) {
                const rawCoords = (f.coordinates as unknown[]).filter(isTriple);
                const converted = rawCoords.map(c => wgs84ToWorld(c, sourceToWorld, localCoordinates, ortho));
                const rawPts = converted.map(c => c.point);
                const rawNorms = converted.map(c => c.normal);
                const pts = f.geometryType === 'Polygon' ? stripClosingVertex(rawPts) : rawPts;
                const norms = rawNorms.slice(0, pts.length);
                const minPts = f.geometryType === 'Polygon' ? 3 : 2;
                if (pts.length < minPts) continue;
                const kind: 'stroke' | 'polygon' = f.geometryType === 'Polygon' ? 'polygon' : 'stroke';
                const pointTuples = pts.map(p => p.toArray() as Triple);
                const normalTuples = norms.map(n => n.toArray() as Triple);
                const computed = computeShapeMetrics(kind, pointTuples, metersPerUnit);
                const anchor = computeShapeAnchor(pointTuples, normalTuples);
                const shape: PoiShape = {
                    kind,
                    points: pointTuples,
                    normals: normalTuples,
                    lengthM: f.lengthM ?? computed.lengthM,
                    ...(kind === 'polygon' ? { areaM2: f.areaM2 ?? computed.areaM2 } : {})
                };
                out.push({
                    id: `geoscan-vec:${f.id}`,
                    number: out.length + 1,
                    title,
                    description,
                    color,
                    visible,
                    duration: DEFAULT_POI_DURATION_SECONDS,
                    holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
                    layer: layerName,
                    layerType: 'vector',
                    position: anchor.position,
                    normal: anchor.normal,
                    shape
                });
            }
        }
    }
    return out;
}

/**
 * Export viewer POI tour points (`'tour'`), vector markup layers (`'vector'`), or both (`'all'`)
 * to a Geoscan Cloud / QGIS compatible GeoJSON FeatureCollection (`EPSG:4326`, `[lon, lat, alt]` + `ac_*`).
 *
 * @param pois - Current viewer `poi.list` entries.
 * @param kind - `'tour'` exports camera viewpoints; `'vector'` exports points/lines/polygons; `'all'` exports both.
 * @param sourceToWorld - Optional tileset global-source to world transform (Float64Array preferred).
 * @param localCoordinates - True when the active dataset uses Geoscan `LOCALCS`.
 * @param metersPerUnit - Calibrated scene meters per world unit.
 * @returns GeoJSON string ready to save as `.geojson`.
 */
export function exportPoisToGeoscanGeoJson(
    pois: ExportablePoiEntry[],
    kind: 'tour' | 'vector' | 'all',
    sourceToWorld: SourceTransform | null,
    localCoordinates = false,
    metersPerUnit = 1
): string {
    const worldToSource = sourceToWorld ? invertMat4x4Float64(sourceToWorld) : null;
    const isGeoOrigin = !!worldToSource && !localCoordinates &&
        transformPoint64(worldToSource, Vec3.ZERO).length() > 1e5;

    const filtered = pois.filter((poi) => {
        if (!poi || poi.trigger) return false;
        if (kind === 'all') return true;
        if (kind === 'tour') {
            return poi.layerType !== 'vector' && !poi.shape;
        }
        return poi.layerType === 'vector' || !!poi.shape;
    });

    const features: Array<Record<string, unknown>> = [];

    for (const poi of filtered) {
        const isVectorItem = poi.layerType === 'vector' || !!poi.shape;
        const color = normalizeHex6(poi.color, isVectorItem ? '#57e042' : '#e0b642');
        const name = (poi.title || `POI ${poi.number}`).trim();
        const desc = (poi.description || '').trim();
        const visible = poi.visible !== false;

        if (isVectorItem && poi.shape && poi.shape.points.length >= 2) {
            const worldPts = poi.shape.points.map(p => new Vec3(p[0], p[1], p[2]));
            const geoPts = worldPts.map(p => ecefToGeodetic(worldToEcefPoint(p, worldToSource, localCoordinates)));
            const metrics = computeShapeMetrics(poi.shape.kind, poi.shape.points, metersPerUnit);
            const h3dBezier = poi.shape.bezier && poi.shape.bezier.length >= (poi.shape.kind === 'polygon' ? 3 : 2) ? {
                nodes: poi.shape.bezier.map((node) => {
                    const posGeo = ecefToGeodetic(worldToEcefPoint(new Vec3(node.pos[0], node.pos[1], node.pos[2]), worldToSource, localCoordinates));
                    const cp1Geo = node.cp1 ? ecefToGeodetic(worldToEcefPoint(new Vec3(node.cp1[0], node.cp1[1], node.cp1[2]), worldToSource, localCoordinates)) : undefined;
                    const cp2Geo = node.cp2 ? ecefToGeodetic(worldToEcefPoint(new Vec3(node.cp2[0], node.cp2[1], node.cp2[2]), worldToSource, localCoordinates)) : undefined;
                    return {
                        pos: posGeo,
                        ...(cp1Geo ? { cp1: cp1Geo } : {}),
                        ...(cp2Geo ? { cp2: cp2Geo } : {})
                    };
                })
            } : undefined;

            if (poi.shape.kind === 'polygon' && geoPts.length >= 3) {
                const ring = [...geoPts, geoPts[0]];
                const area = Number((poi.shape.areaM2 ?? metrics.areaM2 ?? 0).toFixed(3));
                const perim = Number((poi.shape.lengthM ?? metrics.lengthM).toFixed(3));
                features.push({
                    type: 'Feature',
                    geometry: { type: 'Polygon', coordinates: [ring] },
                    properties: {
                        ac_name: name,
                        ...(desc ? { ac_description: desc } : {}),
                        ac_visibility: visible,
                        ac_color: `${color}66`,
                        ac_stroke_color: color,
                        ac_area2d_square_meters: area,
                        ac_area_square_meters: area,
                        ac_perimeter2d_meters: perim,
                        ac_perimeter3d_meters: perim,
                        ...(h3dBezier ? { h3d_bezier: h3dBezier } : {})
                    }
                });
                continue;
            }

            // Polyline / stroke -> GeoJSON LineString.
            let horizLen = 0;
            for (let i = 1; i < worldPts.length; i++) {
                horizLen += Math.hypot(worldPts[i].x - worldPts[i - 1].x, worldPts[i].z - worldPts[i - 1].z) * metersPerUnit;
            }
            const len3d = Number((poi.shape.lengthM ?? metrics.lengthM).toFixed(3));
            const elevDiff = Number((Math.abs(worldPts[worldPts.length - 1].y - worldPts[0].y) * metersPerUnit).toFixed(3));
            const slope = horizLen > 1e-4 ? Number(((elevDiff / horizLen) * 100).toFixed(3)) : 0;
            features.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: geoPts },
                properties: {
                    ac_name: name,
                    ...(desc ? { ac_description: desc } : {}),
                    ac_visibility: visible,
                    ac_color: color,
                    ac_length_meters: len3d,
                    ac_horizontal_length_meters: Number(horizLen.toFixed(3)),
                    ac_elevation_difference_meters: elevDiff,
                    ac_slope_percents: slope,
                    ...(h3dBezier ? { h3d_bezier: h3dBezier } : {})
                }
            });
            continue;
        }

        // Point (either a Tour viewpoint or a Vector pin).
        const worldPos = new Vec3(poi.position[0], poi.position[1], poi.position[2]);
        const geoCoord = ecefToGeodetic(worldToEcefPoint(worldPos, worldToSource, localCoordinates));
        const props: Record<string, unknown> = {
            ac_name: name,
            ...(desc ? { ac_description: desc } : {}),
            ac_color: color,
            ac_visibility: visible
        };

        if (!isVectorItem) {
            if (typeof poi.holdTime === 'number' && Number.isFinite(poi.holdTime)) {
                props.ac_duration = poi.holdTime;
            }
            if (poi.camera && isTriple(poi.camera.position) && isTriple(poi.camera.focus)) {
                const camPosW = new Vec3(poi.camera.position);
                const camFocusW = new Vec3(poi.camera.focus);
                const dirW = camFocusW.clone().sub(camPosW);
                if (dirW.lengthSq() > 1e-6) {
                    dirW.normalize();
                    const yaw = Math.atan2(-dirW.x, -dirW.z) * math.RAD_TO_DEG;
                    const pitch = Math.atan2(dirW.y, Math.hypot(dirW.x, dirW.z)) * math.RAD_TO_DEG;
                    const roll = typeof poi.camera.roll === 'number' && Number.isFinite(poi.camera.roll) ? poi.camera.roll : 0;
                    const upW = new Quat().setFromEulerAngles(pitch, yaw, roll).transformVector(Vec3.UP, new Vec3()).normalize();

                    const destEcef = worldToEcefPoint(camPosW, worldToSource, localCoordinates);
                    const dirEcef = worldToEcefVector(dirW, worldToSource, localCoordinates, isGeoOrigin);
                    const upEcef = worldToEcefVector(upW, worldToSource, localCoordinates, isGeoOrigin);
                    props.ac_point_of_view = {
                        destination: destEcef.toArray(),
                        orientation: {
                            direction: dirEcef.toArray(),
                            up: upEcef.toArray()
                        }
                    };
                }
            }
        }

        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: geoCoord },
            properties: props
        });
    }

    return JSON.stringify({ type: 'FeatureCollection', features });
}

/**
 * Parse a local `.geojson` file (Geoscan Cloud `Тур.geojson` / `Слой.geojson` or standard GIS GeoJSON)
 * into viewer `PoiEntry[]`, automatically separating tour viewpoints from vector markup layers.
 *
 * @param text - Raw `.geojson` file content.
 * @param defaultLayerName - Fallback layer name (typically file basename).
 * @param sourceToWorld - Tileset global-source to world transform (or identity for local models).
 * @param localCoordinates - True when active dataset declares `LOCALCS`.
 * @param metersPerUnit - Calibrated scene meters per world unit.
 * @param ortho - Optional 2D ortho target.
 * @returns Imported entries and detected primary mode (`'tour' | 'vector'`).
 */
export function importGeoscanGeoJsonText(
    text: string,
    defaultLayerName: string,
    sourceToWorld: SourceTransform,
    localCoordinates = false,
    metersPerUnit = 1,
    ortho?: GeoscanOrthoTourTarget
): { entries: ExportablePoiEntry[]; detectedType: 'tour' | 'vector' } {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const rawFeatures: Array<Record<string, unknown>> =
        parsed?.type === 'FeatureCollection' && Array.isArray(parsed.features) ?
            (parsed.features as Array<Record<string, unknown>>) :
            (parsed?.type === 'Feature' ? [parsed] : []);

    const layerName = (defaultLayerName || 'GeoJSON').replace(/\.geo?json$/i, '').trim() || 'GeoJSON';
    const stamp = Date.now();
    const entries: ExportablePoiEntry[] = [];
    let tourCount = 0;
    let vectorCount = 0;

    const parseImportedBezier = (props: Record<string, unknown>, minNodes: number): PoiBezierNode[] | undefined => {
        const raw = (props.h3d_bezier as { nodes?: unknown } | undefined)?.nodes;
        if (!Array.isArray(raw) || raw.length < minNodes) return undefined;
        const nodes: PoiBezierNode[] = [];
        for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            if (!isTriple(rec.pos)) continue;
            const anchor = wgs84ToWorld(rec.pos, sourceToWorld, localCoordinates, ortho);
            const cp1 = isTriple(rec.cp1) ? wgs84ToWorld(rec.cp1, sourceToWorld, localCoordinates, ortho).point.toArray() as Triple : undefined;
            const cp2 = isTriple(rec.cp2) ? wgs84ToWorld(rec.cp2, sourceToWorld, localCoordinates, ortho).point.toArray() as Triple : undefined;
            nodes.push({
                pos: anchor.point.toArray() as Triple,
                normal: anchor.normal.toArray() as Triple,
                ...(cp1 ? { cp1 } : {}),
                ...(cp2 ? { cp2 } : {})
            });
        }
        return nodes.length >= minNodes ? nodes : undefined;
    };

    const pushPolygon = (ringCoords: unknown[], idx: number, props: Record<string, unknown>) => {
        const valid = ringCoords.filter(isTriple);
        const converted = valid.map(c => wgs84ToWorld(c, sourceToWorld, localCoordinates, ortho));
        const pts = stripClosingVertex(converted.map(c => c.point));
        const norms = converted.slice(0, pts.length).map(c => c.normal);
        if (pts.length < 3) return;
        const color = normalizeHex6(props.ac_stroke_color ?? props.stroke ?? props.ac_color ?? props.color, '#57e042');
        const title = String(props.ac_name ?? props.name ?? props.title ?? `Polygon ${idx + 1}`).trim();
        const description = String(props.ac_description ?? props.description ?? '').replace(/\\n/g, '\n').trim();
        const pointTuples = pts.map(p => p.toArray() as Triple);
        const normalTuples = norms.map(n => n.toArray() as Triple);
        const computed = computeShapeMetrics('polygon', pointTuples, metersPerUnit);
        const anchor = computeShapeAnchor(pointTuples, normalTuples);
        const areaM2 = typeof props.ac_area_square_meters === 'number' && Number.isFinite(props.ac_area_square_meters) ?
            props.ac_area_square_meters : computed.areaM2;
        const lengthM = typeof props.ac_perimeter3d_meters === 'number' && Number.isFinite(props.ac_perimeter3d_meters) ?
            props.ac_perimeter3d_meters : computed.lengthM;
        const bezier = parseImportedBezier(props, 3);
        entries.push({
            id: `geojson-${stamp}-${entries.length + 1}`,
            number: entries.length + 1,
            title,
            description,
            color,
            visible: props.ac_visibility !== false,
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            layer: layerName,
            layerType: 'vector',
            position: anchor.position,
            normal: anchor.normal,
            shape: {
                kind: 'polygon',
                points: pointTuples,
                normals: normalTuples,
                ...(bezier ? { bezier } : {}),
                lengthM,
                areaM2
            }
        });
        vectorCount++;
    };

    const pushLine = (lineCoords: unknown[], idx: number, props: Record<string, unknown>) => {
        const valid = lineCoords.filter(isTriple);
        const converted = valid.map(c => wgs84ToWorld(c, sourceToWorld, localCoordinates, ortho));
        const pts = converted.map(c => c.point);
        const norms = converted.map(c => c.normal);
        if (pts.length < 2) return;
        const color = normalizeHex6(props.ac_color ?? props.stroke ?? props.color, '#57e042');
        const title = String(props.ac_name ?? props.name ?? props.title ?? `Line ${idx + 1}`).trim();
        const description = String(props.ac_description ?? props.description ?? '').replace(/\\n/g, '\n').trim();
        const pointTuples = pts.map(p => p.toArray() as Triple);
        const normalTuples = norms.map(n => n.toArray() as Triple);
        const computed = computeShapeMetrics('stroke', pointTuples, metersPerUnit);
        const anchor = computeShapeAnchor(pointTuples, normalTuples);
        const lengthM = typeof props.ac_length_meters === 'number' && Number.isFinite(props.ac_length_meters) ?
            props.ac_length_meters : computed.lengthM;
        const bezier = parseImportedBezier(props, 2);
        entries.push({
            id: `geojson-${stamp}-${entries.length + 1}`,
            number: entries.length + 1,
            title,
            description,
            color,
            visible: props.ac_visibility !== false,
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            layer: layerName,
            layerType: 'vector',
            position: anchor.position,
            normal: anchor.normal,
            shape: {
                kind: 'stroke',
                points: pointTuples,
                normals: normalTuples,
                ...(bezier ? { bezier } : {}),
                lengthM
            }
        });
        vectorCount++;
    };

    rawFeatures.slice(0, 1000).forEach((feature, idx) => {
        const geom = feature?.geometry as { type?: string; coordinates?: unknown } | undefined;
        const props = (feature?.properties && typeof feature.properties === 'object' ? feature.properties : {}) as Record<string, unknown>;
        if (!geom || typeof geom.type !== 'string') return;

        if (geom.type === 'Point' && isTriple(geom.coordinates)) {
            const { point, normal } = wgs84ToWorld(geom.coordinates, sourceToWorld, localCoordinates, ortho);
            const pov = props.ac_point_of_view as { destination?: unknown; orientation?: { direction?: unknown; up?: unknown } } | undefined;
            const hasPov = isTriple(pov?.destination) && isTriple(pov?.orientation?.direction) && isTriple(pov?.orientation?.up);
            let camera: ExportablePoiEntry['camera'];
            if (hasPov) {
                const converted = convertGeoscanCamera({
                    position: pov!.destination as Triple,
                    direction: pov!.orientation!.direction as Triple,
                    up: pov!.orientation!.up as Triple
                }, sourceToWorld, point, localCoordinates);
                if (converted) {
                    camera = {
                        position: converted.position.toArray() as Triple,
                        focus: converted.focus.toArray() as Triple,
                        roll: converted.roll
                    };
                }
            }
            const isTourPoint = hasPov || typeof props.ac_duration === 'number';
            const color = normalizeHex6(props.ac_color ?? props.color, isTourPoint ? '#e0b642' : '#57e042');
            const title = String(props.ac_name ?? props.name ?? props.title ?? `POI ${idx + 1}`).trim();
            const description = String(props.ac_description ?? props.description ?? '').replace(/\\n/g, '\n').trim();
            const holdTime = typeof props.ac_duration === 'number' && Number.isFinite(props.ac_duration) ?
                Math.max(0, Math.min(60, props.ac_duration)) :
                DEFAULT_POI_HOLD_TIME_SECONDS;

            entries.push({
                id: `geojson-${stamp}-${entries.length + 1}`,
                number: entries.length + 1,
                title,
                description,
                color,
                visible: props.ac_visibility !== false,
                duration: DEFAULT_POI_DURATION_SECONDS,
                holdTime,
                ...(isTourPoint ? { layer: layerName, layerType: 'tour' as const } : { layer: layerName, layerType: 'vector' as const }),
                ...(camera ? { camera } : {}),
                position: point.toArray() as Triple,
                normal: normal.toArray() as Triple
            });
            if (isTourPoint) tourCount++;
            else vectorCount++;
        } else if (geom.type === 'LineString' && Array.isArray(geom.coordinates)) {
            pushLine(geom.coordinates, idx, props);
        } else if (geom.type === 'MultiLineString' && Array.isArray(geom.coordinates)) {
            for (const part of geom.coordinates) {
                if (Array.isArray(part)) pushLine(part, idx, props);
            }
        } else if (geom.type === 'Polygon' && Array.isArray(geom.coordinates) && Array.isArray(geom.coordinates[0])) {
            pushPolygon(geom.coordinates[0] as unknown[], idx, props);
        } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
            for (const poly of geom.coordinates) {
                if (Array.isArray(poly) && Array.isArray(poly[0])) {
                    pushPolygon(poly[0] as unknown[], idx, props);
                }
            }
        }
    });

    return {
        entries,
        detectedType: tourCount > 0 && vectorCount === 0 ? 'tour' : 'vector'
    };
}
