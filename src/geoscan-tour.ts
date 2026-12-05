import { Mat4, Quat, Vec3, math } from 'playcanvas';

import type { OrthoGeoReference, OrthoProfile } from './tiles/ortho-profile';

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

export type GeoscanOrthoTourTarget = {
    profile: OrthoProfile;
    center: Vec3;
    localCoordinates?: boolean;
};

const WGS84_A = 6378137;
const WGS84_E2 = 6.6943799901413165e-3;

const projectWgs84ToUtm = (lonDeg: number, latDeg: number, zone: number, south: boolean): [number, number] => {
    const lon = lonDeg * math.DEG_TO_RAD;
    const lat = Math.max(-80, Math.min(84, latDeg)) * math.DEG_TO_RAD;
    const lon0 = ((zone - 1) * 6 - 180 + 3) * math.DEG_TO_RAD;
    const k0 = 0.9996;
    const ep2 = WGS84_E2 / (1 - WGS84_E2);
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    const tanLat = Math.tan(lat);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const t = tanLat * tanLat;
    const c = ep2 * cosLat * cosLat;
    const a = cosLat * (lon - lon0);
    const e4 = WGS84_E2 * WGS84_E2;
    const e6 = e4 * WGS84_E2;
    const m = WGS84_A * (
        (1 - WGS84_E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * lat -
        (3 * WGS84_E2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * lat) +
        (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * lat) -
        (35 * e6 / 3072) * Math.sin(6 * lat)
    );
    const easting = k0 * n * (
        a + (1 - t + c) * Math.pow(a, 3) / 6 +
        (5 - 18 * t + t * t + 72 * c - 58 * ep2) * Math.pow(a, 5) / 120
    ) + 500000;
    let northing = k0 * (m + n * tanLat * (
        a * a / 2 +
        (5 - t + 9 * c + 4 * c * c) * Math.pow(a, 4) / 24 +
        (61 - 58 * t + t * t + 600 * c - 330 * ep2) * Math.pow(a, 6) / 720
    ));
    if (south) northing += 10000000;
    return [easting, northing];
};

const projectWgs84ToCog = (
    lonDeg: number,
    latDeg: number,
    geo: OrthoGeoReference | undefined,
    localCoordinates: boolean
): [number, number] => {
    const crs = geo?.crs ?? '';
    const epsgMatch = /^EPSG:(\d+)$/i.exec(crs);
    const epsg = epsgMatch ? Number(epsgMatch[1]) : 0;

    const looksGeographic = epsg === 4326 || crs === 'Geographic' ||
        (!epsg && crs !== 'Projected' && !!geo && geo.scaleX < 0.05 && geo.scaleY < 0.05 &&
            Math.abs(geo.originX) <= 180 && Math.abs(geo.originY) <= 90 && !localCoordinates);
    if (looksGeographic) return [lonDeg, latDeg];

    if (epsg === 3857) {
        const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, latDeg)) * math.DEG_TO_RAD;
        return [
            lonDeg * math.DEG_TO_RAD * WGS84_A,
            WGS84_A * Math.log(Math.tan(Math.PI / 4 + clampedLat / 2))
        ];
    }

    if (epsg >= 32601 && epsg <= 32660) {
        return projectWgs84ToUtm(lonDeg, latDeg, epsg - 32600, false);
    }
    if (epsg >= 32701 && epsg <= 32760) {
        return projectWgs84ToUtm(lonDeg, latDeg, epsg - 32700, true);
    }

    // Geoscan LOCALCS encodes local meters in ENU centered at (lon=0, lat=0, h=0).
    const ecef = geodeticToEcef([lonDeg, latDeg, 0]);
    return [ecef.y, ecef.z];
};

/**
 * Convert an ECEF camera using the same source frame as the public model.
 * @param camera - Validated Geoscan position, direction and up vectors.
 * @param sourceToWorld - Global source to viewer transform.
 * @param reference - Model centre used only to choose a useful orbit focus distance.
 * @param localCoordinates - The selected dataset declares LOCALCS in the public project.
 * @returns Viewer camera pose, or null for a degenerate orientation.
 */
export function convertGeoscanCamera(camera: NonNullable<GeoscanTourPoint['camera']>, sourceToWorld: Mat4, reference: Vec3, localCoordinates = false) {
    // Geoscan displays LOCALCS datasets in ENU at lon=0, lat=0, height=0. Its saved
    // camera remains ECEF. Invert that exact frame before applying our model frame:
    // source ENU (x,y,z) -> ECEF (6378137+z,x,y). Direction/up omit the translation.
    const point = localCoordinates ? new Vec3(camera.position[1], camera.position[2], camera.position[0] - 6378137) : new Vec3(camera.position);
    const vector = (v: Triple) => (localCoordinates ? new Vec3(v[1], v[2], v[0]) : new Vec3(v));
    const position = sourceToWorld.transformPoint(point);
    const direction = sourceToWorld.transformVector(vector(camera.direction)).normalize();
    const up = sourceToWorld.transformVector(vector(camera.up)).normalize();
    if (direction.length() < 0.9 || up.length() < 0.9 || new Vec3().cross(direction, up).length() < 1e-6) return null;
    const yaw = Math.atan2(-direction.x, -direction.z) * math.RAD_TO_DEG;
    const pitch = Math.atan2(direction.y, Math.hypot(direction.x, direction.z)) * math.RAD_TO_DEG;
    const localUp = new Quat().setFromEulerAngles(pitch, yaw, 0).invert().transformVector(up);
    const roll = Math.atan2(-localUp.x, localUp.y) * math.RAD_TO_DEG;
    const distance = Math.max(1, position.distance(reference));
    return { position, focus: position.clone().add(direction.mulScalar(distance)), roll };
}

/**
 * WGS 84 geodetic longitude/latitude in degrees, ellipsoidal height in metres.
 * @param coordinates - Longitude, latitude, height.
 * @returns Position in Earth-centred Earth-fixed metres.
 */
export function geodeticToEcef(coordinates: Triple): Vec3 {
    const [longitude, latitude, height] = coordinates;
    const lon = longitude * math.DEG_TO_RAD;
    const lat = latitude * math.DEG_TO_RAD;
    const eccentricitySquared = WGS84_E2;
    const n = WGS84_A / Math.sqrt(1 - eccentricitySquared * Math.sin(lat) ** 2);
    return new Vec3((n + height) * Math.cos(lat) * Math.cos(lon),
        (n + height) * Math.cos(lat) * Math.sin(lon), (n * (1 - eccentricitySquared) + height) * Math.sin(lat));
}

const convertOrthoTourPoint = (
    p: GeoscanTourPoint,
    index: number,
    sourceToWorld: Mat4,
    ortho: GeoscanOrthoTourTarget
) => {
    const { profile, center } = ortho;
    const localCoordinates = !!ortho.localCoordinates;
    const geo = profile.geo;
    const canvasUp = sourceToWorld.transformVector(profile.up).normalize();
    const canvasNormal = sourceToWorld.transformVector(profile.normal).normalize();
    const canvasRight = new Vec3().cross(canvasUp, canvasNormal).normalize();
    const widthMeters = profile.widthPx * profile.gsdMeters;
    const heightMeters = profile.heightPx * profile.gsdMeters;

    const coordsToUv = (lonDeg: number, latDeg: number): [number, number] => {
        const [x, y] = projectWgs84ToCog(lonDeg, latDeg, geo, localCoordinates);
        if (geo) {
            return [
                (x - geo.originX) / Math.max(1e-12, profile.widthPx * geo.scaleX),
                (geo.originY - y) / Math.max(1e-12, profile.heightPx * geo.scaleY)
            ];
        }
        return [0.5 + x / Math.max(1e-9, widthMeters), 0.5 - y / Math.max(1e-9, heightMeters)];
    };

    const uvToWorld = (u: number, v: number) => center.clone()
    .addScaled(canvasRight, (u - 0.5) * widthMeters)
    .addScaled(canvasUp, (0.5 - v) * heightMeters);

    const [u, v] = coordsToUv(p.coordinates[0], p.coordinates[1]);
    const position = uvToWorld(u, v);

    const lon = p.coordinates[0] * math.DEG_TO_RAD;
    const lat = p.coordinates[1] * math.DEG_TO_RAD;
    const sinLon = Math.sin(lon), cosLon = Math.cos(lon);
    const sinLat = Math.sin(lat), cosLat = Math.cos(lat);
    const eastEcef = new Vec3(-sinLon, cosLon, 0);
    const northEcef = new Vec3(-sinLat * cosLon, -sinLat * sinLon, cosLat);
    const upEcef = new Vec3(cosLat * cosLon, cosLat * sinLon, sinLat);

    let focusWorld = position.clone();
    let distWorld = Math.max(0.05, heightMeters * 0.35);
    let roll = 0;

    if (p.camera) {
        const ecefPoint = geodeticToEcef(p.coordinates);
        const camPos = new Vec3(p.camera.position);
        const camDir = new Vec3(p.camera.direction).normalize();
        const camUp = new Vec3(p.camera.up).normalize();
        const hCam = Math.max(0.05, camPos.clone().sub(ecefPoint).dot(upEcef));
        const denom = camDir.dot(upEcef);
        if (denom < -0.05) {
            const t = ecefPoint.clone().sub(camPos).dot(upEcef) / denom;
            if (t > 0) {
                const hit = camPos.clone().addScaled(camDir, t);
                const hitLon = Math.atan2(hit.y, hit.x) * math.RAD_TO_DEG;
                const hitLat = Math.atan2(hit.z, Math.hypot(hit.x, hit.y)) * math.RAD_TO_DEG;
                const [hu, hv] = coordsToUv(hitLon, hitLat);
                if (Number.isFinite(hu) && Number.isFinite(hv) && Math.abs(hu - 0.5) <= 1.2 && Math.abs(hv - 0.5) <= 1.2) {
                    focusWorld = uvToWorld(hu, hv);
                }
            }
        }
        // Match ECEF meters cleanly to OrthoCanvas world scale (handles Web Mercator cos(lat) etc.).
        const epsDeg = 1e-4;
        const [u2, v2] = coordsToUv(p.coordinates[0] + epsDeg, p.coordinates[1]);
        const worldStep = uvToWorld(u2, v2).distance(position);
        const ecefStep = Math.max(1e-6, WGS84_A * Math.max(0.1, cosLat) * epsDeg * math.DEG_TO_RAD);
        const worldPerEcef = worldStep > 1e-9 ? worldStep / ecefStep : 1;
        distWorld = Math.max(heightMeters * 0.02, hCam * worldPerEcef);

        const eastComp = camUp.dot(eastEcef);
        const northComp = camUp.dot(northEcef);
        if (Math.hypot(eastComp, northComp) > 0.05) {
            roll = Math.atan2(-eastComp, northComp) * math.RAD_TO_DEG;
            if (Math.abs(roll) < 0.5) roll = 0;
        }
    }

    const fov = 45;
    const camera = {
        position: focusWorld.clone().addScaled(canvasNormal, distWorld).toArray() as Triple,
        focus: focusWorld.toArray() as Triple,
        fov,
        roll
    };

    return {
        id: `geoscan:${p.id}`,
        number: index,
        title: typeof p.title === 'string' ? p.title.slice(0, 1024) : '',
        description: typeof p.description === 'string' ? p.description.slice(0, 16384) : '',
        color: typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#ff0101',
        visible: p.visible !== false,
        duration: 5,
        holdTime: Number.isFinite(p.holdTime) ? Math.max(0, Math.min(60, p.holdTime)) : 5,
        position: position.toArray() as Triple,
        normal: canvasNormal.toArray() as Triple,
        camera
    };
};

/**
 * Convert markers and cameras with the tileset's global-source transform, or project onto a 2D ortho canvas.
 * @param input - Sanitized public tour points from the adapter.
 * @param sourceToWorld - Global-source to viewer transform used by this tileset.
 * @param ortho - Optional 2D ortho target so GeoJSON points map directly onto the raster plane.
 * @returns POI entries ready for the existing marker and tour controls.
 */
export function convertGeoscanTour(input: unknown, sourceToWorld: Mat4, ortho?: GeoscanOrthoTourTarget) {
    const triple = (v: unknown): v is Triple => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
    const points = Array.isArray(input) ? input.slice(0, 1000) as GeoscanTourPoint[] : [];
    const seen = new Set<string>();
    return points.filter(p => p && typeof p.id === 'string' && triple(p.coordinates) &&
        Math.abs(p.coordinates[0]) <= 180 && Math.abs(p.coordinates[1]) <= 90 && Math.abs(p.coordinates[2]) <= 100000)
    .flatMap((p) => {
        if (seen.has(p.id)) return [];
        seen.add(p.id);
        if (ortho) return [convertOrthoTourPoint(p, seen.size, sourceToWorld, ortho)];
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
