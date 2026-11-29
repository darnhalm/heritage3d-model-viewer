/** Reduce public GeoJSON presentation layers to bounded, inert point data. */
export function parseTourLayer(text, layer) {
    const points = [];
    const triple = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
    const color = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        let feature;
        try {
            row = JSON.parse(line);
            feature = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
        } catch { continue; }
        const coordinates = feature?.geometry?.coordinates;
        if (feature?.type !== 'Feature' || feature.geometry?.type !== 'Point' || !triple(coordinates) ||
            Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90 || Math.abs(coordinates[2]) > 100000 ||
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
            title: typeof p.ac_name === 'string' ? p.ac_name.slice(0, 1024) : '',
            description: typeof p.ac_description === 'string' ? p.ac_description.replace(/\\n/g, '\n').slice(0, 16384) : '',
            color: color(p.ac_color) ?? color(layer.color) ?? '#ff0101',
            visible: ![false, 'false', 0, '0'].includes(p.ac_visibility),
            holdTime: typeof p.ac_duration === 'number' && Number.isFinite(p.ac_duration) ? Math.max(0, Math.min(60, p.ac_duration)) : 5,
            coordinates, camera
        });
        if (points.length >= 1000) break;
    }
    return points;
}
