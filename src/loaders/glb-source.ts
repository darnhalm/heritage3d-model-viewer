import { readBounded } from './bounded-response';
import { createLazyMaterialVariantPlan, type LazyVariantGltfDocument } from '../lazy-material-variants';

type View = { buffer: number; byteOffset?: number; byteLength: number; extensions?: unknown; target?: number };
type Document = LazyVariantGltfDocument & {
    buffers?: Array<{ byteLength: number; uri?: string }>;
    bufferViews?: View[];
    accessors?: Array<{ bufferView?: number; sparse?: unknown }>;
    extensionsUsed?: string[];
};

type Layout = {
    bin: number;
    end: number;
    images: Map<number, { offset: number; length: number }>;
};

export type DeferredImages = {
    hasView: (view: Pick<View, 'byteOffset'>) => boolean;
    hasImage: (index: number) => boolean;
    read: (index: number) => Promise<Uint8Array>;
};

// Only cut a contiguous suffix of independent, embedded variant images. In particular,
// sparse accessors, custom buffer references and compressed geometry must stay intact.
const layoutOf = (prefix: Uint8Array, total: number): Layout | undefined => {
    const header = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
    if (prefix.length < 28 || header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
        header.getUint32(8, true) !== total || header.getUint32(16, true) !== 0x4e4f534a) return;
    const bin = 28 + header.getUint32(12, true);
    if (bin > prefix.length || bin % 4 || header.getUint32(bin - 4, true) !== 0x004e4942 ||
        header.getUint32(bin - 8, true) !== total - bin) return;
    const doc: Document = JSON.parse(new TextDecoder().decode(prefix.subarray(20, bin - 8)));
    const views = doc.bufferViews;
    if (!views?.length || doc.buffers?.length !== 1 || doc.buffers[0].uri || doc.buffers[0].byteLength !== total - bin ||
        doc.accessors?.some(a => a.sparse) || views.some(v => v.buffer !== 0 || v.extensions) ||
        doc.extensionsUsed?.some(name => !['KHR_materials_variants', 'KHR_materials_unlit', 'KHR_texture_basisu',
            'KHR_texture_transform', 'KHR_mesh_quantization'].includes(name))) return;
    const plan = createLazyMaterialVariantPlan(doc);
    if (!plan) return;
    const protectedViews = new Set(doc.accessors?.map(a => a.bufferView));
    const candidates = new Map<number, number>();
    doc.images?.forEach((image, index) => {
        const v = image.bufferView;
        if (v === undefined) return;
        if (image.uri || !plan.lazyImages.has(index) || image.mimeType !== 'image/ktx2' || candidates.has(v)) {
            protectedViews.add(v);
        } else {
            candidates.set(v, index);
        }
    });
    const images: Layout['images'] = new Map();
    let end = bin;
    for (let i = 0; i < views.length; i++) {
        const view = views[i];
        const offset = bin + (view.byteOffset ?? 0);
        const length = view.byteLength;
        if (!Number.isSafeInteger(offset) || offset < bin || !Number.isSafeInteger(length) || length <= 0 || offset + length > total) return;
        const image = candidates.get(i);
        if (image === undefined || protectedViews.has(i) || view.target) {
            end = Math.max(end, offset + length);
        } else {
            images.set(image, { offset, length });
        }
    }
    end = Math.ceil(end / 4) * 4;
    if (!images.size || end < prefix.length || end >= total || [...images.values()].some(r => r.offset < end)) return;
    return { bin, end, images };
};

const rangeSource = (url: string, layout: Layout, total: number, etag: string, signal: AbortSignal): DeferredImages => ({
    hasImage: index => layout.images.has(index),
    hasView: view => layout.bin + (view.byteOffset ?? 0) >= layout.end,
    read: async (index) => {
        const range = layout.images.get(index);
        if (!range) throw new Error('Unknown GLB image.');
        const { offset, length } = range;
        const last = offset + length - 1;
        const response = await fetch(url, { headers: { Range: `bytes=${offset}-${last}` }, signal, redirect: 'error' });
        // A proxy can ignore Range. Never accept bytes from a newer revision of the file.
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}`);
        }
        const partial = response.status === 206;
        if (response.headers.get('etag') !== etag || response.headers.has('content-encoding') ||
            (partial ? response.headers.get('content-range') !== `bytes ${offset}-${last}/${total}` : response.status !== 200)) {
            await response.body?.cancel().catch(() => {});
            throw new Error('GLB changed or range unavailable. Reload the model.');
        }
        const expected = partial ? length : total;
        const bytes = await readBounded(response, expected);
        if (bytes.byteLength !== expected) throw new Error('Incomplete GLB image.');
        return new Uint8Array(partial ? bytes : bytes.slice(offset, last + 1));
    }
});

// End the stream early only when the original can be reopened by byte range.
export const readModel = async (response: Response, signal: AbortSignal, limit: number,
    progress?: (received: number, total: number) => void): Promise<{ contents: ArrayBuffer; deferred?: DeferredImages }> => {
    const total = Number(response.headers.get('content-length'));
    const etag = response.headers.get('etag');
    const seekable = response.status === 200 && total > 1024 * 1024 && !response.headers.has('content-encoding') &&
        response.headers.get('accept-ranges') === 'bytes' && etag?.startsWith('"') && etag.endsWith('"') &&
        /^https?:/.test(response.url);
    let layout: Layout | undefined;
    const contents = await readBounded(response, limit, {
        progress,
        prefixBytes: seekable ? 64 * 1024 : 0,
        prefixEnd: (prefix) => {
            try {
                layout = layoutOf(prefix, total);
                return layout?.end;
            } catch {
                // Leave unfamiliar files to the standard parser.
                return undefined;
            }
        }
    });
    signal.throwIfAborted();
    if (!layout) return { contents };
    // Only the private parser copy is shortened. processBufferView supplies empty
    // views for deferred images. Downloads and project export still use the full URL.
    const header = new DataView(contents);
    header.setUint32(8, layout.end, true);
    header.setUint32(layout.bin - 8, layout.end - layout.bin, true);
    return { contents, deferred: rangeSource(response.url, layout, total, etag, signal) };
};
