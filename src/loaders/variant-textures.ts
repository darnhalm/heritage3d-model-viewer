import { Asset, type AppBase, StandardMaterial, type Texture } from 'playcanvas';

import type { DeferredImages } from './glb-source';
import type { LazyMaterialVariantPlan, LazyVariantGltfDocument } from '../lazy-material-variants';

export type LazyMaterialVariantController = {
    loadVariant: (name: string) => Promise<void>;
};

export type LazyVariantParseResult = {
    materials: StandardMaterial[];
    textures: Asset[];
};

const extensions = new Map([
    ['image/ktx2', 'ktx2'], ['image/webp', 'webp'], ['image/jpeg', 'jpg'], ['image/avif', 'avif']
]);

const copyTextureSampling = (source: Texture, target: Texture) => {
    target.minFilter = source.minFilter;
    target.magFilter = source.magFilter;
    target.addressU = source.addressU;
    target.addressV = source.addressV;
    target.addressW = source.addressW;
    target.anisotropy = source.anisotropy;
    target.compareOnRead = source.compareOnRead;
    target.compareFunc = source.compareFunc;
};

export const createLazyVariantController = (
    app: AppBase,
    plan: LazyMaterialVariantPlan,
    gltf: LazyVariantGltfDocument,
    result: LazyVariantParseResult,
    imageBytes: Map<number, Uint8Array>,
    deferred: DeferredImages | undefined,
    signal: AbortSignal
): LazyMaterialVariantController => {
    const loaded = new Set<number>();
    const pending = new Map<number, Promise<void>>();
    const requests = new Map<number, Promise<Uint8Array>>();
    const consumers = new Map<number, Set<number>>();
    for (const textures of plan.variantTextures.values()) {
        for (const texture of textures) {
            const index = plan.textureImages[texture];
            const set = consumers.get(index) ?? new Set<number>();
            set.add(texture);
            consumers.set(index, set);
        }
    }

    const read = (index: number) => {
        const embedded = imageBytes.get(index);
        if (embedded) return Promise.resolve(embedded);
        if (!deferred?.hasImage(index)) throw new Error('Missing variant image.');
        let request = requests.get(index);
        if (!request) {
            request = deferred.read(index).finally(() => requests.delete(index));
            requests.set(index, request);
        }
        return request;
    };

    const decode = async (index: number) => {
        signal.throwIfAborted();
        const imageIndex = plan.textureImages[index];
        const image = gltf.images?.[imageIndex];
        const placeholderAsset = result.textures[index];
        const placeholder = placeholderAsset?.resource as Texture | undefined;
        if (!image || !placeholder) throw new Error('Missing variant texture.');
        const bytes = await read(imageIndex);
        signal.throwIfAborted();
        const name = image.name || `variant-texture-${index}`;
        const filename = `variant-${placeholderAsset.id}.${extensions.get(image.mimeType ?? '') ?? 'png'}`;
        // Basis workers can transfer (detach) the input. Share reads, never a transferable
        // buffer between two decoders. Retain local inputs for retries until success.
        const direct = deferred?.hasImage(imageIndex) && consumers.get(imageIndex)?.size === 1;
        const asset = new Asset(name, 'texture', {
            url: filename, filename, contents: direct && bytes.buffer instanceof ArrayBuffer ? bytes.buffer : bytes.slice().buffer
        }, { srgb: plan.srgbTextures.has(index) });
        try {
            await new Promise<void>((resolve, reject) => {
                asset.once('load', () => resolve());
                asset.once('error', reject);
                app.assets.add(asset);
                app.assets.load(asset);
            });
            signal.throwIfAborted();
            const texture = asset.resource as Texture;
            copyTextureSampling(placeholder, texture);
            for (const material of result.materials) {
                const properties = material as unknown as Record<string, unknown>;
                let changed = false;
                for (const key of StandardMaterial.TEXTURE_PARAMETERS) {
                    if (properties[key] === placeholder) {
                        properties[key] = texture;
                        changed = true;
                    }
                }
                if (changed) material.update();
            }
            placeholderAsset.resource = texture;
            asset.resource = null;
            placeholder.destroy();
            loaded.add(index);
            const remaining = consumers.get(imageIndex);
            remaining?.delete(index);
            if (!remaining?.size) imageBytes.delete(imageIndex);
        } finally {
            app.assets.remove(asset);
            asset.unload();
        }
    };

    const loadTexture = (index: number): Promise<void> => {
        if (loaded.has(index)) return Promise.resolve();
        let task = pending.get(index);
        if (!task) {
            task = decode(index).finally(() => pending.delete(index));
            pending.set(index, task);
        }
        return task;
    };
    return {
        loadVariant: async (name: string) => {
            await Promise.all([...plan.variantTextures.get(name) ?? []].map(loadTexture));
        }
    };
};
