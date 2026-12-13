import { parseAllowedModelUrl } from './url-policy';

export type SceneTransform = {
    position: [number, number, number];
    rotation: [number, number, number];
    scale: [number, number, number];
    pivotOffset: [number, number, number];
};

export type SceneRepresentation = {
    id: string;
    label: string;
    url: string;
    unlit?: boolean;
    minimumRenderableDepth?: number;
    sceneTransform?: SceneTransform;
};

/**
 * Validate the small project catalog used by the standalone and Geoscan selectors.
 * @param data - Manifest document.
 * @param base - URL for resolving relative model links.
 * @returns Supported, unique model entries in authored order.
 */
export function parseRepresentations(data: unknown, base: string): SceneRepresentation[] {
    const manifest = data as { representations?: unknown; sceneTransform?: unknown };
    if (!manifest || !Array.isArray(manifest.representations)) return [];
    const seen = new Set<string>();
    const triple = (value: unknown, fallback: [number, number, number]): [number, number, number] => {
        return Array.isArray(value) && value.length === 3 && value.every(n => typeof n === 'number' && Number.isFinite(n)) ? value as [number, number, number] : fallback;
    };
    return manifest.representations.slice(0, 100).flatMap((raw) => {
        if (!raw || typeof raw !== 'object') return [];
        const p = raw as Record<string, unknown>;
        if (typeof p.id !== 'string' || !p.id || p.id.length > 128 || seen.has(p.id) ||
            typeof p.label !== 'string' || typeof p.url !== 'string') return [];
        try {
            const url = parseAllowedModelUrl(p.url, base);
            if (!url) return [];
            const transform = (p.sceneTransform ?? manifest.sceneTransform) as Record<string, unknown> | undefined;
            const scale = triple(transform?.scale, [1, 1, 1]);
            if (scale.some(n => Math.abs(n) < 1e-8)) return [];
            const sceneTransform = transform ? {
                position: triple(transform.position, [0, 0, 0]),
                rotation: triple(transform.rotation, [0, 0, 0]),
                scale,
                pivotOffset: triple(transform.pivotOffset, [0, 0, 0])
            } : undefined;
            const minimumRenderableDepth = p.minimumRenderableDepth;
            if (minimumRenderableDepth !== undefined && (typeof minimumRenderableDepth !== 'number' ||
                !Number.isInteger(minimumRenderableDepth) || minimumRenderableDepth < 0 || minimumRenderableDepth > 64)) return [];
            seen.add(p.id);
            return [{ id: p.id, label: p.label.slice(0, 256), url: url.href, unlit: p.unlit === true, ...(minimumRenderableDepth !== undefined ? { minimumRenderableDepth: minimumRenderableDepth as number } : {}), sceneTransform }];
        } catch {
            return [];
        }
    });
}
