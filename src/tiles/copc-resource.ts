import { Copc, type Getter, type Hierarchy, Key } from 'copc';

import { fetchRangeBytes } from './range-reader';
import type { File as ViewerFile } from '../types';
import { levelOffset, mortonIndex } from './subtree';
import type { TileResourceProvider } from './tile-resource';
import type { TilesetJson } from './tile-types';

type CopcData = Awaited<ReturnType<typeof Copc.create>>;
type CopcNode = Hierarchy.Node;

type DecodeResult = {
    positions: ArrayBuffer;
    colors: ArrayBuffer;
    pointCount: number;
    min: [number, number, number];
    max: [number, number, number];
};

type WorkerReply = DecodeResult & { id: number; error?: string };

type DecodeTask = {
    id: number;
    url: string;
    copc: CopcData;
    node: CopcNode;
    maxPoints: number;
    signal?: AbortSignal;
    resolve: (value: DecodeResult) => void;
    reject: (reason: unknown) => void;
    worker?: Worker;
    cancelled: boolean;
};

const abortError = () => new DOMException('COPC tile request aborted', 'AbortError');

class CopcWorkerPool {
    private readonly workers: Worker[] = [];

    private readonly idle: Worker[] = [];

    private readonly tasks = new Map<number, DecodeTask>();

    private readonly queue: DecodeTask[] = [];

    private nextId = 1;

    constructor(size = 2) {
        for (let i = 0; i < size; i++) {
            const worker = new Worker(new URL('copc-worker.js', document.baseURI), { type: 'module' });
            worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => this.finish(worker, data);
            worker.onerror = event => this.failWorker(worker, new Error(event.message || 'COPC worker failed'));
            this.workers.push(worker);
            this.idle.push(worker);
        }
    }

    decode(url: string, copc: CopcData, node: CopcNode, maxPoints: number, signal?: AbortSignal): Promise<DecodeResult> {
        if (signal?.aborted) return Promise.reject(abortError());
        return new Promise((resolve, reject) => {
            const task: DecodeTask = {
                id: this.nextId++,
                url,
                copc,
                node,
                maxPoints,
                signal,
                resolve,
                reject,
                cancelled: false
            };
            signal?.addEventListener('abort', () => {
                task.cancelled = true;
                const index = this.queue.indexOf(task);
                if (index !== -1) {
                    this.queue.splice(index, 1);
                    reject(abortError());
                }
            }, { once: true });
            this.queue.push(task);
            this.pump();
        });
    }

    private pump() {
        while (this.idle.length && this.queue.length) {
            const worker = this.idle.pop()!;
            const task = this.queue.shift()!;
            if (task.cancelled) continue;
            task.worker = worker;
            this.tasks.set(task.id, task);
            worker.postMessage({
                id: task.id,
                url: task.url,
                copc: task.copc,
                node: task.node,
                maxPoints: task.maxPoints
            });
        }
    }

    private finish(worker: Worker, reply: WorkerReply) {
        const task = this.tasks.get(reply.id);
        if (!task) return;
        this.tasks.delete(reply.id);
        this.idle.push(worker);
        if (task.cancelled) task.reject(abortError());
        else if (reply.error) task.reject(new Error(reply.error));
        else task.resolve(reply);
        this.pump();
    }

    private failWorker(worker: Worker, error: Error) {
        const task = [...this.tasks.values()].find(candidate => candidate.worker === worker);
        if (task) {
            this.tasks.delete(task.id);
            task.reject(error);
        }
        worker.terminate();
        const replacement = new Worker(new URL('copc-worker.js', document.baseURI), { type: 'module' });
        replacement.onmessage = ({ data }: MessageEvent<WorkerReply>) => this.finish(replacement, data);
        replacement.onerror = event => this.failWorker(replacement, new Error(event.message || 'COPC worker failed'));
        const index = this.workers.indexOf(worker);
        if (index !== -1) this.workers[index] = replacement;
        this.idle.push(replacement);
        this.pump();
    }
}

/**
 * Сколько узлов COPC декодируется одновременно.
 *
 * Скорость набора детализации облака упирается в LAZ-декодирование, а оно целиком в
 * worker'ах. Берём половину ядер, но не больше четырёх: главному потоку нужно ядро на разбор
 * готовых тайлов и кадр, а на машинах с 4 ядрами и меньше остаётся прежнее поведение.
 *
 * @returns Размер пула worker'ов и число одновременных загрузок узлов.
 */
export const copcDecodeConcurrency = (): number => {
    const cores = navigator.hardwareConcurrency || 4;
    return Math.max(1, Math.min(4, Math.floor(cores / 2), cores - 1));
};

let sharedWorkers: CopcWorkerPool | undefined;
const getWorkers = () => {
    sharedWorkers ??= new CopcWorkerPool(copcDecodeConcurrency());
    return sharedWorkers;
};

const CACHE_LIMIT = 96 * 1024 * 1024;
const glbCache = new Map<string, ArrayBuffer>();
let glbCacheBytes = 0;

function readCached(key: string): ArrayBuffer | undefined {
    const value = glbCache.get(key);
    if (!value) return undefined;
    glbCache.delete(key);
    glbCache.set(key, value);
    return value;
}

function writeCached(key: string, value: ArrayBuffer) {
    if (value.byteLength > CACHE_LIMIT) return;
    const previous = glbCache.get(key);
    if (previous) glbCacheBytes -= previous.byteLength;
    glbCache.delete(key);
    glbCache.set(key, value);
    glbCacheBytes += value.byteLength;
    while (glbCacheBytes > CACHE_LIMIT) {
        const oldest = glbCache.keys().next().value as string | undefined;
        if (!oldest) break;
        const removed = glbCache.get(oldest)!;
        glbCache.delete(oldest);
        glbCacheBytes -= removed.byteLength;
    }
}

const align4 = (value: number) => (value + 3) & ~3;

function createPointGlb(decoded: DecodeResult): ArrayBuffer {
    const positionBytes = decoded.positions.byteLength;
    const colorOffset = align4(positionBytes);
    const binLength = align4(colorOffset + decoded.colors.byteLength);
    const gltf = {
        asset: { version: '2.0', generator: 'HERITAGE3D COPC streaming provider' },
        extensionsUsed: ['KHR_materials_unlit'],
        buffers: [{ byteLength: binLength }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: positionBytes, target: 34962 },
            { buffer: 0, byteOffset: colorOffset, byteLength: decoded.colors.byteLength, target: 34962 }
        ],
        accessors: [
            {
                bufferView: 0,
                componentType: 5126,
                count: decoded.pointCount,
                type: 'VEC3',
                min: decoded.min,
                max: decoded.max
            },
            { bufferView: 1, componentType: 5121, normalized: true, count: decoded.pointCount, type: 'VEC4' }
        ],
        materials: [{
            name: 'COPC vertex color',
            extensions: { KHR_materials_unlit: {} },
            pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }
        }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, material: 0, mode: 0 }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
        scene: 0
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonLength = align4(jsonBytes.byteLength);
    const totalLength = 12 + 8 + jsonLength + 8 + binLength;
    const output = new ArrayBuffer(totalLength);
    const view = new DataView(output);
    const bytes = new Uint8Array(output);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, totalLength, true);
    view.setUint32(12, jsonLength, true);
    view.setUint32(16, 0x4e4f534a, true);
    bytes.fill(0x20, 20, 20 + jsonLength);
    bytes.set(jsonBytes, 20);
    const binHeader = 20 + jsonLength;
    view.setUint32(binHeader, binLength, true);
    view.setUint32(binHeader + 4, 0x004e4942, true);
    const binOffset = binHeader + 8;
    bytes.set(new Uint8Array(decoded.positions), binOffset);
    bytes.set(new Uint8Array(decoded.colors), binOffset + colorOffset);
    return output;
}

function keyBounds(cube: number[], key: string): [number, number, number, number, number, number] {
    const [depth, x, y, z] = Key.parse(key);
    const divisions = 2 ** depth;
    const sx = (cube[3] - cube[0]) / divisions;
    const sy = (cube[4] - cube[1]) / divisions;
    const sz = (cube[5] - cube[2]) / divisions;
    const minX = cube[0] + x * sx;
    const minY = cube[1] + y * sy;
    const minZ = cube[2] + z * sz;
    return [minX, minY, minZ, minX + sx, minY + sy, minZ + sz];
}

function boxFromBounds(bounds: number[]): number[] {
    const [minX, minY, minZ, maxX, maxY, maxZ] = bounds;
    const hx = (maxX - minX) * 0.5;
    const hy = (maxY - minY) * 0.5;
    const hz = (maxZ - minZ) * 0.5;
    return [minX + hx, minY + hy, minZ + hz, hx, 0, 0, 0, hy, 0, 0, 0, hz];
}

// One hierarchy level per synthetic subtree is intentional. COPC keeps all 45k hierarchy
// records in one page, but the viewer must not turn them into 45k Tile objects at startup.
// With a deeper subtree, the first full-scene view reaches every level-4 placeholder and each
// expansion materializes four more levels at once. A one-level subtree makes traversal create
// only the next eight possible children after the parent has passed its SSE refinement test.
const COPC_SUBTREE_LEVELS = 1;
const MAX_TILE_POINTS = 200000;

const setBit = (bytes: Uint8Array, index: number) => {
    bytes[index >> 3] |= 1 << (index & 7);
};

function createSubtree(nodes: Map<string, CopcNode>, rootKey: string, availableLevels: number): ArrayBuffer {
    const [rootDepth, rootX, rootY, rootZ] = Key.parse(rootKey);
    const tileBitCount = levelOffset('OCTREE', COPC_SUBTREE_LEVELS);
    const childBitCount = 8 ** COPC_SUBTREE_LEVELS;
    const tileBits = new Uint8Array(Math.ceil(tileBitCount / 8));
    const childBits = new Uint8Array(Math.ceil(childBitCount / 8));
    let tileCount = 0;
    let childCount = 0;

    for (let localDepth = 0; localDepth < COPC_SUBTREE_LEVELS; localDepth++) {
        const globalDepth = rootDepth + localDepth;
        if (globalDepth >= availableLevels) break;
        const divisions = 2 ** localDepth;
        for (let z = 0; z < divisions; z++) {
            for (let y = 0; y < divisions; y++) {
                for (let x = 0; x < divisions; x++) {
                    const key = Key.toString([
                        globalDepth,
                        rootX * divisions + x,
                        rootY * divisions + y,
                        rootZ * divisions + z
                    ]);
                    if (!nodes.has(key)) continue;
                    setBit(tileBits, levelOffset('OCTREE', localDepth) + mortonIndex('OCTREE', x, y, z, localDepth));
                    tileCount++;
                }
            }
        }
    }

    const childDepth = rootDepth + COPC_SUBTREE_LEVELS;
    if (childDepth < availableLevels) {
        const divisions = 2 ** COPC_SUBTREE_LEVELS;
        for (let z = 0; z < divisions; z++) {
            for (let y = 0; y < divisions; y++) {
                for (let x = 0; x < divisions; x++) {
                    const key = Key.toString([
                        childDepth,
                        rootX * divisions + x,
                        rootY * divisions + y,
                        rootZ * divisions + z
                    ]);
                    if (!nodes.has(key)) continue;
                    setBit(childBits, mortonIndex('OCTREE', x, y, z, COPC_SUBTREE_LEVELS));
                    childCount++;
                }
            }
        }
    }

    const binary = new Uint8Array(tileBits.byteLength + childBits.byteLength);
    binary.set(tileBits, 0);
    binary.set(childBits, tileBits.byteLength);
    const subtreeJson = {
        buffers: [{ byteLength: binary.byteLength }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: tileBits.byteLength },
            { buffer: 0, byteOffset: tileBits.byteLength, byteLength: childBits.byteLength }
        ],
        tileAvailability: { bitstream: 0, availableCount: tileCount },
        contentAvailability: { bitstream: 0, availableCount: tileCount },
        childSubtreeAvailability: { bitstream: 1, availableCount: childCount }
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(subtreeJson));
    const jsonLength = (jsonBytes.byteLength + 7) & ~7;
    const output = new ArrayBuffer(24 + jsonLength + binary.byteLength);
    const view = new DataView(output);
    const bytes = new Uint8Array(output);
    bytes.set([0x73, 0x75, 0x62, 0x74], 0);
    view.setUint32(4, 1, true);
    view.setUint32(8, jsonLength, true);
    view.setUint32(12, 0, true);
    view.setUint32(16, binary.byteLength, true);
    view.setUint32(20, 0, true);
    bytes.fill(0x20, 24, 24 + jsonLength);
    bytes.set(jsonBytes, 24);
    bytes.set(binary, 24 + jsonLength);
    return output;
}

function buildTileset(copc: CopcData, nodes: Map<string, CopcNode>): TilesetJson {
    const cubeWidth = Math.max(
        copc.info.cube[3] - copc.info.cube[0],
        copc.info.cube[4] - copc.info.cube[1],
        copc.info.cube[5] - copc.info.cube[2]
    );
    let maxDepth = 0;
    nodes.forEach((_node, key) => {
        maxDepth = Math.max(maxDepth, Key.parse(key)[0]);
    });
    const rootJson = {
        boundingVolume: { box: boxFromBounds(copc.info.cube) },
        geometricError: cubeWidth * 0.5,
        refine: 'ADD' as const,
        content: { uri: 'nodes/{level}-{x}-{y}-{z}.glb' },
        implicitTiling: {
            subdivisionScheme: 'OCTREE',
            subtreeLevels: COPC_SUBTREE_LEVELS,
            availableLevels: maxDepth + 1,
            subtrees: { uri: 'subtrees/{level}-{x}-{y}-{z}.subtree' }
        },
        metadata: {
            class: 'copcRoot',
            properties: {
                tightBounds: boxFromBounds([
                    ...copc.header.min,
                    ...copc.header.max
                ])
            }
        }
    };
    // COPC's hierarchy cube is intentionally cubic and can contain a large empty margin.
    // Keep it for traversal/culling, but expose the actual LAS bounds separately so scene
    // framing and representation switches use the occupied point-cloud extent.
    return {
        asset: { version: '1.1' },
        geometricError: cubeWidth,
        schema: {
            classes: {
                copcRoot: {
                    properties: {
                        tightBounds: { semantic: 'TILE_BOUNDING_BOX' }
                    }
                }
            }
        },
        root: rootJson
    };
}

async function loadAllNodes(getter: Getter, copc: CopcData): Promise<Map<string, CopcNode>> {
    const nodes = new Map<string, CopcNode>();
    const queued = [copc.info.rootHierarchyPage];
    const visited = new Set<string>();
    while (queued.length) {
        const batch = queued.splice(0, 4).filter((page) => {
            const id = `${page.pageOffset}:${page.pageLength}`;
            if (visited.has(id)) return false;
            visited.add(id);
            return true;
        });
        // Hierarchy pages form a queue; each batch must arrive before its child pages are known.
        // eslint-disable-next-line no-await-in-loop
        const subtrees = await Promise.all(batch.map(page => Copc.loadHierarchyPage(getter, page)));
        subtrees.forEach((subtree) => {
            Object.entries(subtree.nodes).forEach(([key, node]) => {
                if (node) nodes.set(key, node);
            });
            Object.values(subtree.pages).forEach((page) => {
                if (page) queued.push(page);
            });
        });
    }
    return nodes;
}

let providerCounter = 0;
type CopcCatalog = { copc: CopcData; nodes: Map<string, CopcNode>; tileset: TilesetJson };
const catalogCache = new Map<string, CopcCatalog>();

export class CopcResourceProvider implements TileResourceProvider {
    readonly tilesetUrl: string;

    private readonly id = ++providerCounter;

    private constructor(
        private readonly sourceUrl: string,
        private readonly cacheIdentity: string,
        private readonly copc: CopcData,
        private readonly nodes: Map<string, CopcNode>,
        private readonly tileset: TilesetJson,
        private readonly revokeSourceUrl: boolean
    ) {
        this.tilesetUrl = `copc://${this.id}/tileset.json`;
    }

    static async open(file: ViewerFile): Promise<CopcResourceProvider> {
        const revokeSourceUrl = !!file.blob;
        const sourceUrl = file.blob ? URL.createObjectURL(file.blob) : file.resourceUrl ?? file.url;
        const getter: Getter = async (begin, end) => {
            if (file.blob) return new Uint8Array(await file.blob.slice(begin, end).arrayBuffer());
            return fetchRangeBytes(sourceUrl, begin, end, file.loadSignal);

        };
        try {
            file.loadSignal?.throwIfAborted();
            const cacheIdentity = `${sourceUrl}\n${file.resourceVersion ?? ''}`;
            let catalog = !file.blob ? catalogCache.get(cacheIdentity) : undefined;
            if (!catalog) {
                const copc = await Copc.create(getter);
                const nodes = await loadAllNodes(getter, copc);
                file.loadSignal?.throwIfAborted();
                catalog = { copc, nodes, tileset: buildTileset(copc, nodes) };
                if (!file.blob) {
                    if (catalogCache.size >= 8) catalogCache.delete(catalogCache.keys().next().value);
                    catalogCache.set(cacheIdentity, catalog);
                }
            }
            return new CopcResourceProvider(
                sourceUrl, cacheIdentity, catalog.copc, catalog.nodes, catalog.tileset, revokeSourceUrl
            );
        } catch (error) {
            if (revokeSourceUrl) URL.revokeObjectURL(sourceUrl);
            throw error;
        }
    }

    /**
     * Decode and retain the coarse root node so the first COPC switch has visible content immediately.
     * @param file - COPC source URL or local blob.
     * @param maxBytes - Remaining shared budget for alternative root geometry.
     * @returns Number of generated GLB bytes retained in the cache.
     */
    static async prefetchRootContent(file: ViewerFile, maxBytes = Infinity): Promise<number> {
        // Each decoded point uses 12 position and 4 color bytes, plus a small GLB header.
        if (maxBytes < MAX_TILE_POINTS * 16 + 4096) return 0;
        const provider = await CopcResourceProvider.open(file);
        try {
            const root = provider.tileset.root.content;
            const uri = root?.uri ?? root?.url;
            if (!uri) return 0;
            const rootUri = uri.replace('{level}', '0').replace('{x}', '0').replace('{y}', '0').replace('{z}', '0');
            const response = await provider.fetch(provider.resolve(rootUri, provider.tilesetUrl), { signal: file.loadSignal });
            if (!response.ok) return 0;
            return Number(response.headers.get('Content-Length') ?? 0) || (await response.arrayBuffer()).byteLength;
        } finally {
            provider.close();
        }
    }

    resolve(uri: string, baseUrl: string): string {
        return new URL(uri, baseUrl).href;
    }

    async fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response> {
        if (url === this.tilesetUrl) {
            return new Response(JSON.stringify(this.tileset), { headers: { 'Content-Type': 'application/json' } });
        }
        const parsed = new URL(url);
        const subtreeMatch = parsed.pathname.match(/^\/subtrees\/(\d+-\d+-\d+-\d+)\.subtree$/);
        if (parsed.protocol === 'copc:' && parsed.hostname === String(this.id) && subtreeMatch) {
            const rootKey = subtreeMatch[1];
            const availableLevels = (this.tileset.root.implicitTiling as { availableLevels?: number } | undefined)?.availableLevels ?? 1;
            return new Response(createSubtree(this.nodes, rootKey, availableLevels), {
                headers: { 'Content-Type': 'application/octet-stream' }
            });
        }
        const match = parsed.pathname.match(/^\/nodes\/(\d+-\d+-\d+-\d+)\.glb$/);
        if (parsed.protocol !== 'copc:' || parsed.hostname !== String(this.id) || !match) {
            return new Response('Not found', { status: 404 });
        }
        const key = match[1];
        const node = this.nodes.get(key);
        if (!node) return new Response('COPC node not found', { status: 404 });
        const cacheKey = `${this.cacheIdentity}\n${key}`;
        const cached = readCached(cacheKey);
        // `Response` сам копирует байты переданного буфера, кэш при этом остаётся цел —
        // отдельный `slice(0)` был второй копией каждого тайла на главном потоке.
        if (cached) return new Response(cached, { headers: { 'Content-Type': 'model/gltf-binary' } });
        const decoded = await getWorkers().decode(this.sourceUrl, this.copc, node, MAX_TILE_POINTS, init?.signal);
        const glb = createPointGlb(decoded);
        writeCached(cacheKey, glb);
        return new Response(glb, { headers: { 'Content-Type': 'model/gltf-binary' } });
    }

    close() {
        if (this.revokeSourceUrl) URL.revokeObjectURL(this.sourceUrl);
    }
}
