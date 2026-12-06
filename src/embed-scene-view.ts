/** Stable local source frame shared by georeferenced project models. */
export type SourceFrame = {
    position: [number, number, number];
    rotation: [number, number, number, number];
    scale: [number, number, number];
};

/** Saved 2D canvas state carried by an embed URL. */
export type EmbedImage2dView = {
    center: [number, number];
    zoom: number;
    rotation?: number;
    fitted?: boolean;
};

/** Small, self-contained initial view carried by an embed URL. */
export type EmbedSceneView = {
    version: 1;
    camera?: { position: [number, number, number]; focus: [number, number, number] };
    image2d?: EmbedImage2dView;
    sourceFrame?: SourceFrame;
    fov?: number;
    background?: [number, number, number];
    ortho?: boolean;
    hdrExposure?: number;
    variant?: string;
    imageHd?: boolean;
};

export function parseEmbedSceneView(value: string | null): EmbedSceneView | null {
    if (!value || value.length > 2048) return null;
    try {
        const data = JSON.parse(value);
        if (data?.version !== 1) return null;
        const result: EmbedSceneView = { version: 1 };
        const triple = (v: unknown): v is [number, number, number] => {
            return Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
        };
        if (triple(data.camera?.position) && triple(data.camera?.focus) &&
            Math.hypot(...data.camera.position.map((n: number, i: number) => n - data.camera.focus[i])) > 1e-8) {
            result.camera = { position: data.camera.position, focus: data.camera.focus };
        }
        const img = data.image2d;
        if (img && Array.isArray(img.center) && img.center.length === 2 &&
            img.center.every((n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) &&
            typeof img.zoom === 'number' && Number.isFinite(img.zoom) && img.zoom > 0 && img.zoom <= 1000) {
            const parsed2d: EmbedImage2dView = {
                center: [img.center[0], img.center[1]],
                zoom: img.zoom
            };
            if (typeof img.rotation === 'number' && Number.isFinite(img.rotation) && img.rotation >= -180 && img.rotation <= 180) {
                parsed2d.rotation = img.rotation;
            }
            if (typeof img.fitted === 'boolean') parsed2d.fitted = img.fitted;
            result.image2d = parsed2d;
        }
        const frame = data.sourceFrame;
        if (result.camera && triple(frame?.position) && frame.position.every((n: number) => Math.abs(n) <= 1e8) &&
            triple(frame.scale) && frame.scale.every((n: number) => Math.abs(n - 1) < 0.001) &&
            Array.isArray(frame.rotation) && frame.rotation.length === 4 &&
            frame.rotation.every((n: unknown) => typeof n === 'number' && Number.isFinite(n)) &&
            Math.abs(Math.hypot(...frame.rotation) - 1) < 0.001) {
            result.sourceFrame = { position: frame.position, rotation: frame.rotation, scale: frame.scale };
        }
        if (typeof data.fov === 'number' && Number.isFinite(data.fov) && data.fov >= 1 && data.fov <= 179) result.fov = data.fov;
        if (triple(data.background) && data.background.every((n: number) => n >= 0 && n <= 1)) result.background = data.background;
        if (typeof data.ortho === 'boolean') result.ortho = data.ortho;
        if (typeof data.hdrExposure === 'number' && Number.isFinite(data.hdrExposure) && data.hdrExposure >= -16 && data.hdrExposure <= 16) {
            result.hdrExposure = data.hdrExposure;
        }
        if (typeof data.variant === 'string' && data.variant.length > 0 && data.variant.length <= 128) {
            result.variant = data.variant;
        }
        if (typeof data.imageHd === 'boolean') result.imageHd = data.imageHd;
        return result.camera || result.image2d || result.fov !== undefined || result.background ||
            result.ortho !== undefined || result.hdrExposure !== undefined ||
            result.variant !== undefined || result.imageHd !== undefined ? result : null;
    } catch {
        return null;
    }
}
