/** Reduce public GeoJSON presentation layers to bounded, inert point data. */
const triple = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const validCoord = c => triple(c) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90 && Math.abs(c[2]) <= 100000;
const hexColor6 = (value) => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
    // Geoscan Polygon fills use #rrggbbaa (e.g. "#57e04266"); strip alpha to #rrggbb.
    if (/^#[0-9a-f]{8}$/i.test(trimmed)) return trimmed.slice(0, 7).toLowerCase();
    return undefined;
};

export function parseTourLayer(text, layer) {
    const points = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        let feature;
        try {
            row = JSON.parse(line);
            feature = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
        } catch { continue; }
        const coordinates = feature?.geometry?.coordinates;
        if (feature?.type !== 'Feature' || feature.geometry?.type !== 'Point' || !validCoord(coordinates) ||
            typeof row.uid !== 'string' || row.uid.length > 128) continue;
        const p = feature.properties ?? {};
        const view = p.ac_point_of_view;
        const camera = triple(view?.destination) && triple(view.orientation?.direction) && triple(view.orientation?.up) &&
            Math.hypot(...view.destination) < 1e8 && Math.hypot(...view.orientation.direction) > 1e-8 &&
            Math.hypot(...view.orientation.up) > 1e-8 ? {
                position: view.destination, direction: view.orientation.direction, up: view.orientation.up
            } : undefined;
        points.push({
            id: `${layer.id}:${row.uid}`,
            layerName: layer.name || '',
            title: typeof p.ac_name === 'string' ? p.ac_name.slice(0, 1024) : '',
            description: typeof p.ac_description === 'string' ? p.ac_description.replace(/\\n/g, '\n').slice(0, 16384) : '',
            color: hexColor6(p.ac_color) ?? hexColor6(layer.color) ?? '#ff0101',
            visible: ![false, 'false', 0, '0'].includes(p.ac_visibility),
            holdTime: typeof p.ac_duration === 'number' && Number.isFinite(p.ac_duration) ? Math.max(0, Math.min(60, p.ac_duration)) : 5,
            coordinates, camera
        });
        if (points.length >= 1000) break;
    }
    return points;
}

/** Reduce public GeoJSON vector layers (Point / LineString / Polygon) to bounded, inert features. */
export function parseVectorLayer(text, layer) {
    const features = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        let feature;
        try {
            row = JSON.parse(line);
            feature = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
        } catch { continue; }
        if (feature?.type !== 'Feature' || typeof row.uid !== 'string' || row.uid.length > 128) continue;
        const geomType = feature.geometry?.type;
        const rawCoords = feature.geometry?.coordinates;
        let coordinates = null;
        if (geomType === 'Point') {
            if (!validCoord(rawCoords)) continue;
            coordinates = rawCoords;
        } else if (geomType === 'LineString') {
            if (!Array.isArray(rawCoords)) continue;
            const pts = rawCoords.filter(validCoord).slice(0, 2000);
            if (pts.length < 2) continue;
            coordinates = pts;
        } else if (geomType === 'Polygon') {
            const ring = Array.isArray(rawCoords) && Array.isArray(rawCoords[0]) ? rawCoords[0] : null;
            if (!ring) continue;
            const pts = ring.filter(validCoord).slice(0, 2000);
            if (pts.length < 3) continue;
            coordinates = pts;
        } else {
            continue;
        }

        const p = feature.properties ?? {};
        const lengthM = typeof p.ac_length_meters === 'number' && Number.isFinite(p.ac_length_meters) && p.ac_length_meters >= 0 ?
            p.ac_length_meters :
            (typeof p.ac_perimeter3d_meters === 'number' && Number.isFinite(p.ac_perimeter3d_meters) && p.ac_perimeter3d_meters >= 0 ? p.ac_perimeter3d_meters : undefined);
        const areaM2 = typeof p.ac_area_square_meters === 'number' && Number.isFinite(p.ac_area_square_meters) && p.ac_area_square_meters >= 0 ?
            p.ac_area_square_meters : undefined;

        features.push({
            id: `${layer.id}:${row.uid}`,
            geometryType: geomType,
            title: typeof p.ac_name === 'string' ? p.ac_name.slice(0, 1024) : '',
            description: typeof p.ac_description === 'string' ? p.ac_description.replace(/\\n/g, '\n').slice(0, 16384) : '',
            color: hexColor6(p.ac_stroke_color) ?? hexColor6(p.ac_color) ?? hexColor6(layer.color) ?? '#22c55e',
            visible: ![false, 'false', 0, '0'].includes(p.ac_visibility),
            coordinates,
            ...(lengthM !== undefined ? { lengthM } : {}),
            ...(areaM2 !== undefined ? { areaM2 } : {})
        });
        if (features.length >= 500) break;
    }
    return features;
}
