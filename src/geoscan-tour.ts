import { Mat4, Quat, Vec3, math } from 'playcanvas';


type Triple = [number, number, number];
export type GeoscanTourPoint = {
    id: string;
    title: string;
    description: string;
    color: string;
    visible: boolean;
    holdTime: number;
    coordinates: Triple;
    camera?: { position: Triple; direction: Triple; up: Triple };
};

/**
 * WGS 84 geodetic longitude/latitude in degrees, ellipsoidal height in metres.
 * @param coordinates - Longitude, latitude, height.
 * @returns Position in Earth-centred Earth-fixed metres.
 */
export function geodeticToEcef(coordinates: Triple): Vec3 {
    const [longitude, latitude, height] = coordinates;
    const lon = longitude * math.DEG_TO_RAD;
    const lat = latitude * math.DEG_TO_RAD;
    const eccentricitySquared = 6.6943799901413165e-3;
    const n = 6378137 / Math.sqrt(1 - eccentricitySquared * Math.sin(lat) ** 2);
    return new Vec3((n + height) * Math.cos(lat) * Math.cos(lon),
        (n + height) * Math.cos(lat) * Math.sin(lon), (n * (1 - eccentricitySquared) + height) * Math.sin(lat));
}

/**
 * Convert markers and cameras with the tileset's global-source transform, exactly once.
 * @param input - Sanitized public tour points from the adapter.
 * @param sourceToWorld - Global-source to viewer transform used by this tileset.
 * @returns POI entries ready for the existing marker and tour controls.
 */
export function convertGeoscanTour(input: unknown, sourceToWorld: Mat4) {
    const triple = (v: unknown): v is Triple => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
    const points = Array.isArray(input) ? input.slice(0, 1000) as GeoscanTourPoint[] : [];
    const seen = new Set<string>();
    return points.filter(p => p && typeof p.id === 'string' && triple(p.coordinates) &&
        Math.abs(p.coordinates[0]) <= 180 && Math.abs(p.coordinates[1]) <= 90 && Math.abs(p.coordinates[2]) <= 100000)
    .flatMap((p) => {
        if (seen.has(p.id)) return [];
        seen.add(p.id);
        const ecef = geodeticToEcef(p.coordinates);
        const position = sourceToWorld.transformPoint(ecef);
        const lon = p.coordinates[0] * math.DEG_TO_RAD;
        const lat = p.coordinates[1] * math.DEG_TO_RAD;
        const normal = sourceToWorld.transformVector(new Vec3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat))).normalize();
        let camera: { position: Triple; focus: Triple; roll: number } | undefined;
        if (triple(p.camera?.position) && triple(p.camera?.direction) && triple(p.camera?.up)) {
            const cameraPosition = sourceToWorld.transformPoint(new Vec3(p.camera.position));
            const direction = sourceToWorld.transformVector(new Vec3(p.camera.direction)).normalize();
            const up = sourceToWorld.transformVector(new Vec3(p.camera.up)).normalize();
            if (direction.length() > 0.9 && new Vec3().cross(direction, up).length() > 1e-6) {
                // Preserve roll as well as heading/pitch; Pose.look otherwise assumes world-up.
                const yaw = Math.atan2(-direction.x, -direction.z) * math.RAD_TO_DEG;
                const pitch = Math.atan2(direction.y, Math.hypot(direction.x, direction.z)) * math.RAD_TO_DEG;
                const localUp = new Quat().setFromEulerAngles(pitch, yaw, 0).invert().transformVector(up);
                const roll = Math.atan2(-localUp.x, localUp.y) * math.RAD_TO_DEG;
                const focusDistance = Math.max(1, cameraPosition.distance(position));
                camera = { position: cameraPosition.toArray() as Triple,
                    focus: cameraPosition.clone().add(direction.mulScalar(focusDistance)).toArray() as Triple,
                    roll };
            }
        }
        return [{
            id: `geoscan:${p.id}`,
            number: seen.size,
            title: typeof p.title === 'string' ? p.title.slice(0, 1024) : '',
            description: typeof p.description === 'string' ? p.description.slice(0, 16384) : '',
            color: typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#ff0101',
            visible: p.visible !== false,
            duration: 5,
            holdTime: Number.isFinite(p.holdTime) ? Math.max(0, Math.min(60, p.holdTime)) : 5,
            position: position.toArray() as Triple,
            normal: normal.toArray() as Triple,
            camera
        }];
    });
}
