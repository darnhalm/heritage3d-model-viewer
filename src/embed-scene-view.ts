/** Stable local source frame shared by georeferenced project models. */
export type SourceFrame = {
    position: [number, number, number];
    rotation: [number, number, number, number];
    scale: [number, number, number];
};

/** Small, self-contained initial view carried by an embed URL. */
export type EmbedSceneView = {
    version: 1;
    camera?: { position: [number, number, number]; focus: [number, number, number] };
    sourceFrame?: SourceFrame;
    fov?: number;
    background?: [number, number, number];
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
        return result.camera || result.fov !== undefined || result.background ? result : null;
    } catch {
        return null;
    }
}
