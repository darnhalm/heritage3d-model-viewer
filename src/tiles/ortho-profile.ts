import { Vec3 } from 'playcanvas';

export type OrthoGeoReference = {
    crs?: string;
    originX: number;
    originY: number;
    scaleX: number;
    scaleY: number;
};

export type OrthoProfile = {
    widthPx: number;
    heightPx: number;
    gsdMeters: number;
    normal: Vec3;
    up: Vec3;
    geo?: OrthoGeoReference;
};

export type OrthoRasterDetails = {
    widthPx: number;
    heightPx: number;
    gsdMeters: number;
    levels?: number;
    tileSize?: [number, number];
    fileBytes?: number;
    bitsPerSample?: number;
    sampleFormat?: 'uint' | 'int' | 'float';
    samplesPerPixel?: number;
    compression?: string;
    colorRange?: 'hdr' | 'sdr';
    colorSpace?: string;
    crs?: string;
    sourceFormat?: string;
};

const normalizeAxis = (a: unknown): [number, number, number] | null => {
    if (!Array.isArray(a) || a.length !== 3 || !a.every(Number.isFinite)) return null;
    const len = Math.hypot(a[0], a[1], a[2]);
    if (!(len >= 0.99)) return null;
    return [a[0] / len, a[1] / len, a[2] / len];
};

const readBaseOrthoFields = (extras: unknown) => {
    const data = extras as Record<string, unknown>;
    if (data?.profile !== 'heritage-2d') return null;
    const { widthPx, heightPx, gsdMeters } = data;
    const normal = normalizeAxis(data.normal);
    const up = normalizeAxis(data.up);
    const dot = normal && up ? normal[0] * up[0] + normal[1] * up[1] + normal[2] * up[2] : 1;
    if (!normal || !up || Math.abs(dot) > 1e-5 ||
        typeof widthPx !== 'number' || typeof heightPx !== 'number' || typeof gsdMeters !== 'number' ||
        !Number.isSafeInteger(widthPx) || !Number.isSafeInteger(heightPx) || widthPx < 1 || heightPx < 1 ||
        !(gsdMeters > 0) || !Number.isFinite(gsdMeters * Math.max(widthPx, heightPx))) {
        throw new Error('Invalid heritage-2d canvas metadata');
    }
    return { widthPx, heightPx, gsdMeters, normal, up };
};

// Only explicitly tagged datasets opt in. Vectors are in the Z-up tileset frame.
export const readOrthoProfile = (extras: unknown): OrthoProfile | null => {
    const base = readBaseOrthoFields(extras);
    if (!base) return null;
    const rawGeo = (extras as Record<string, unknown>)?.geo as Record<string, unknown> | undefined;
    const geo = rawGeo &&
        typeof rawGeo.originX === 'number' && Number.isFinite(rawGeo.originX) &&
        typeof rawGeo.originY === 'number' && Number.isFinite(rawGeo.originY) &&
        typeof rawGeo.scaleX === 'number' && Number.isFinite(rawGeo.scaleX) && rawGeo.scaleX > 0 &&
        typeof rawGeo.scaleY === 'number' && Number.isFinite(rawGeo.scaleY) && rawGeo.scaleY > 0 ? {
            ...(typeof rawGeo.crs === 'string' && rawGeo.crs.trim() ? { crs: rawGeo.crs.trim() } : {}),
            originX: rawGeo.originX,
            originY: rawGeo.originY,
            scaleX: rawGeo.scaleX,
            scaleY: rawGeo.scaleY
        } : undefined;
    return {
        widthPx: base.widthPx,
        heightPx: base.heightPx,
        gsdMeters: base.gsdMeters,
        normal: new Vec3(base.normal[0], base.normal[1], base.normal[2]),
        up: new Vec3(base.up[0], base.up[1], base.up[2]),
        ...(geo ? { geo } : {})
    };
};

export const readOrthoRasterDetails = (extras: unknown, fallbackLevels?: number): OrthoRasterDetails | null => {
    const base = readBaseOrthoFields(extras);
    if (!base) return null;
    const data = (extras ?? {}) as Record<string, unknown>;
    const raster = (data.raster && typeof data.raster === 'object' ? data.raster : {}) as Record<string, unknown>;
    const color = (data.color && typeof data.color === 'object' ? data.color : {}) as Record<string, unknown>;

    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const rawTileSize = raster.tileSize;
    const tileSize = Array.isArray(rawTileSize) && rawTileSize.length === 2 &&
        rawTileSize.every(v => typeof v === 'number' && Number.isFinite(v) && v > 0) ?
        [rawTileSize[0] as number, rawTileSize[1] as number] as [number, number] :
        undefined;
    const sf = raster.sampleFormat;
    const sampleFormat = sf === 'uint' || sf === 'int' || sf === 'float' ? sf : undefined;
    const range = raster.colorRange === 'hdr' || color.range === 'hdr' ?
        'hdr' :
        (raster.colorRange === 'sdr' || color.range === 'sdr' ? 'sdr' : undefined);

    return {
        widthPx: base.widthPx,
        heightPx: base.heightPx,
        gsdMeters: base.gsdMeters,
        levels: num(raster.levels) ?? fallbackLevels,
        tileSize,
        fileBytes: num(raster.fileBytes),
        bitsPerSample: num(raster.bitsPerSample),
        sampleFormat,
        samplesPerPixel: num(raster.samplesPerPixel),
        compression: str(raster.compression),
        colorRange: range,
        colorSpace: str(raster.colorSpace) ?? str(color.space) ?? str(color.icc),
        crs: str(raster.crs),
        sourceFormat: str(raster.sourceFormat) ?? '3D Tiles / 3TZ (2D)'
    };
};
