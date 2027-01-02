/**
 * Загрузка контента одного тайла и превращение его в entity PlayCanvas.
 *
 * Контент 3D Tiles 1.1 — обычный GLB, его читает штатный container-ассет движка. Формат
 * 1.0 заворачивает тот же GLB в `.b3dm`; разворачиваем его здесь, потому что своего парсера
 * у движка нет, а без этого недоступен единственный публичный сэмпл с настоящим
 * переключением уровней детализации (`TilesetWithDiscreteLOD`).
 */

import {
    ADDRESS_CLAMP_TO_EDGE, Asset, BUFFER_STATIC, CULLFACE_NONE, Color, Entity, FILTER_LINEAR, Mat4, Mesh, MeshInstance,
    PIXELFORMAT_RGBA16F, PRIMITIVE_TRIANGLES, Quat, RenderComponent, SEMANTIC_COLOR, SEMANTIC_NORMAL, SEMANTIC_POSITION,
    SEMANTIC_TANGENT, SEMANTIC_TEXCOORD0, SEMANTIC_TEXCOORD1, StandardMaterial, TYPE_FLOAT32, TYPE_INT8, TYPE_UINT16,
    TYPE_UINT8, Texture, Vec3, VertexBuffer, VertexFormat, type AppBase, type ContainerResource
} from 'playcanvas';

import { DISK_CACHE_HEADER } from './tile-disk-cache';
import { networkTileResourceProvider, type TileResourceProvider } from './tile-resource';
import { readEmbeddedHdr, type EmbeddedHdrDocument, type EmbeddedHdrSurface } from '../hdr/embedded';
import { HdrSurface } from '../hdr/surface';
import { readBounded } from '../loaders/bounded-response';

const H3DR_MAGIC = 0x48443348; // 'H3DH'
const H3DR_HEADER_BYTES = 48;
export const TILE_FETCH_TIMEOUT_MS = 15000;

/**
 * Create an AbortSignal that aborts either when the parent signal fires or when `timeoutMs`
 * elapses, preventing silent TCP/HTTP2 stalls from holding tile queue slots indefinitely.
 *
 * @param parent - Optional upstream cancellation signal.
 * @param timeoutMs - Maximum wait duration in milliseconds.
 * @returns Combined signal and a cleanup callback that clears the timer and listener.
 */
export function createTimeoutSignal(
    parent: AbortSignal | undefined,
    timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onParentAbort = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        controller.abort(parent?.reason);
    };
    if (parent) {
        if (parent.aborted) {
            controller.abort(parent.reason);
            return { signal: controller.signal, cleanup: () => {} };
        }
        parent.addEventListener('abort', onParentAbort, { once: true });
    }
    timer = setTimeout(() => {
        timer = null;
        controller.abort(new Error(`Tile fetch timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    return {
        signal: controller.signal,
        cleanup: () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            parent?.removeEventListener('abort', onParentAbort);
        }
    };
}

/** Результат загрузки контента тайла. */
export type TileContentResult = {
    /** Корневая entity контента (ещё не привязана к сцене). */
    entity: Entity;
    /** Ассеты, которые нужно уничтожить при выгрузке тайла. */
    assets: Asset[];
    /** Приблизительный объём скачанного, байты. */
    bytes: number;
    /** True when tile imagery uses linear HDR pixels (RGBA16F / BC6H). */
    isHdr?: boolean;
    /** True when all tile parts were served from local flash disk cache instead of network. */
    fromDisk?: boolean;
    /** Optional disposer for procedural meshes/materials/textures outside AssetRegistry. */
    cleanup?: () => void;
};

/**
 * Токен отмены: тайл может стать ненужным, пока его контент качается.
 *
 * `controller` прерывает сам HTTP-запрос. Ради этого файлы скачиваются здесь через `fetch`,
 * а движку отдаётся уже готовый буфер: у PlayCanvas Asset API отмены нет, и без своего
 * `fetch` уехавшая камера оставляла бы за собой хвост из уже ненужных загрузок, занимающих
 * слоты параллелизма.
 */
export type LoadToken = { cancelled: boolean; controller?: AbortController };

type ContainerResourceLike = {
    instantiateRenderEntity?: () => Entity;
    materials?: Asset[];
};

/**
 * Развернуть `.b3dm` в GLB.
 *
 * Заголовок: magic(4) version(4) byteLength(4) featureTableJSONByteLength(4)
 * featureTableBinaryByteLength(4) batchTableJSONByteLength(4) batchTableBinaryByteLength(4),
 * дальше таблицы и GLB до конца файла.
 *
 * Из feature table берётся только `RTC_CENTER` — смещение «relative to center», которым
 * тайлы с большими координатами борются с потерей точности. Если его проигнорировать,
 * контент уедет в другую точку планеты.
 *
 * @param buffer - Содержимое `.b3dm`.
 * @returns GLB и, если он был, RTC-сдвиг.
 */
export function unwrapB3dm(buffer: ArrayBuffer): { glb: ArrayBuffer; rtcCenter: Vec3 | null } {
    if (buffer.byteLength < 28) {
        throw new Error(`Слишком короткий заголовок b3dm: ${buffer.byteLength} байт.`);
    }
    const view = new DataView(buffer);
    const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    if (magic !== 'b3dm') {
        throw new Error(`Ожидался b3dm, в файле magic "${magic}"`);
    }

    const declaredByteLength = view.getUint32(8, true);
    if (declaredByteLength > 0 && (declaredByteLength < 28 || declaredByteLength > buffer.byteLength)) {
        throw new Error(`Недопустимая длина b3dm (${declaredByteLength} при буфере ${buffer.byteLength}).`);
    }
    const endOffset = declaredByteLength > 0 ? declaredByteLength : buffer.byteLength;

    const featureTableJsonLength = view.getUint32(12, true);
    const featureTableBinLength = view.getUint32(16, true);
    const batchTableJsonLength = view.getUint32(20, true);
    const batchTableBinLength = view.getUint32(24, true);

    const featureTableStart = 28;
    const glbOffset = featureTableStart + featureTableJsonLength + featureTableBinLength +
        batchTableJsonLength + batchTableBinLength;
    if (!Number.isSafeInteger(glbOffset) || glbOffset >= endOffset || featureTableStart + featureTableJsonLength > endOffset) {
        throw new Error(`Секции b3dm выходят за пределы буфера (offset=${glbOffset}, size=${endOffset}).`);
    }

    let rtcCenter: Vec3 | null = null;
    if (featureTableJsonLength > 0) {
        const text = new TextDecoder().decode(new Uint8Array(buffer, featureTableStart, featureTableJsonLength));
        try {
            const featureTable = JSON.parse(text);
            if (Array.isArray(featureTable.RTC_CENTER) && featureTable.RTC_CENTER.length === 3 &&
                featureTable.RTC_CENTER.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) {
                rtcCenter = new Vec3(featureTable.RTC_CENTER[0], featureTable.RTC_CENTER[1], featureTable.RTC_CENTER[2]);
            }
        } catch {
            // Битая feature table не повод не показывать геометрию.
        }
    }

    return { glb: buffer.slice(glbOffset, endOffset), rtcCenter };
}

function extractGlbEmbeddedHdr(buffer: ArrayBuffer): EmbeddedHdrSurface | undefined {
    if (buffer.byteLength < 20) return undefined;
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) return undefined;
    const jsonLen = view.getUint32(12, true);
    if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > buffer.byteLength) return undefined;
    const jsonBytes = new Uint8Array(buffer, 20, jsonLen);
    const jsonText = new TextDecoder().decode(jsonBytes);
    if (!jsonText.includes('HERITAGE3D_hdr_surface')) return undefined;
    const gltf = JSON.parse(jsonText) as EmbeddedHdrDocument & {
        bufferViews?: Array<{ byteOffset?: number; byteLength?: number }>;
    };
    const binHeaderOff = 20 + jsonLen;
    if (binHeaderOff + 8 > buffer.byteLength || view.getUint32(binHeaderOff + 4, true) !== 0x004e4942) {
        return undefined;
    }
    const binLen = view.getUint32(binHeaderOff, true);
    const binStart = binHeaderOff + 8;
    const binEnd = Math.min(buffer.byteLength, binStart + binLen);
    const views = new Map<object, Uint8Array>();
    for (const bv of gltf.bufferViews ?? []) {
        const off = binStart + (bv.byteOffset ?? 0);
        const len = bv.byteLength ?? 0;
        if (off >= binStart && off + len <= binEnd) {
            views.set(bv, new Uint8Array(buffer, off, len));
        }
    }
    return readEmbeddedHdr(gltf, views);
}

function buildH3drTileEntity(app: AppBase, buffer: ArrayBuffer): { entity: Entity; cleanup: () => void } {
    if (buffer.byteLength < H3DR_HEADER_BYTES) {
        throw new Error(`Truncated HDR tile header: ${buffer.byteLength} bytes.`);
    }
    const view = new DataView(buffer);
    const magic = view.getUint32(0, true);
    if (magic !== H3DR_MAGIC) {
        throw new Error(`Invalid HDR tile magic: 0x${magic.toString(16)}`);
    }
    const hasAlpha = (view.getUint32(4, true) & 1) !== 0;
    const texW = view.getUint32(8, true);
    const texH = view.getUint32(12, true);
    const expectedBytes = H3DR_HEADER_BYTES + texW * texH * 8;
    if (!texW || !texH || buffer.byteLength !== expectedBytes) {
        throw new Error(`HDR tile payload size mismatch (${buffer.byteLength} vs ${expectedBytes}).`);
    }

    const left = view.getFloat32(16, true);
    const right = view.getFloat32(20, true);
    const top = view.getFloat32(24, true);
    const bottom = view.getFloat32(28, true);
    const u0 = view.getFloat32(32, true);
    const u1 = view.getFloat32(36, true);
    const v0 = view.getFloat32(40, true);
    const v1 = view.getFloat32(44, true);

    const pixels = new Uint16Array(buffer.slice(H3DR_HEADER_BYTES));
    const device = app.graphicsDevice;
    const texture = new Texture(device, {
        name: 'cog-hdr-tile',
        width: texW,
        height: texH,
        format: PIXELFORMAT_RGBA16F,
        levels: [pixels],
        mipmaps: false,
        flipY: false,
        minFilter: FILTER_LINEAR,
        magFilter: FILTER_LINEAR,
        addressU: ADDRESS_CLAMP_TO_EDGE,
        addressV: ADDRESS_CLAMP_TO_EDGE
    });

    const material = new StandardMaterial();
    material.useLighting = false;
    material.useSkybox = false;
    material.cull = CULLFACE_NONE;
    material.emissive = new Color(1, 1, 1);
    material.emissiveMap = texture;
    if (hasAlpha) {
        material.opacityMap = texture;
        material.alphaTest = 0.5;
    }
    material.update();

    const mesh = new Mesh(device);
    mesh.setPositions([
        left, top, 0,
        left, bottom, 0,
        right, bottom, 0,
        right, top, 0
    ]);
    mesh.setNormals([
        0, 0, 1,
        0, 0, 1,
        0, 0, 1,
        0, 0, 1
    ]);
    mesh.setUvs(0, [
        u0, v0,
        u0, v1,
        u1, v1,
        u1, v0
    ]);
    mesh.setIndices([0, 1, 2, 0, 2, 3]);
    mesh.update(PRIMITIVE_TRIANGLES);

    const entity = new Entity('hdrTile');
    entity.addComponent('render', {
        type: 'asset',
        meshInstances: [new MeshInstance(mesh, material)],
        castShadows: false,
        receiveShadows: false
    });

    return {
        entity,
        cleanup: () => {
            material.destroy();
            texture.destroy();
            mesh.destroy();
        }
    };
}

const glbJsonDecoder = new TextDecoder();

// Serialize main-thread GLB parse + GPU upload 1-at-a-time in WebXR so 4 concurrent HTTP
// downloads never double-hitch a single Quest 3 stereo frame.
let vrDecodeChain: Promise<void> = Promise.resolve();

const runInVrDecodeSlot = async <T>(app: AppBase, token: LoadToken, task: () => Promise<T>): Promise<T> => {
    if (!app.xr?.active) return task();
    const prev = vrDecodeChain;
    let release!: () => void;
    vrDecodeChain = new Promise<void>((resolve) => {
        release = resolve;
    });
    await prev;
    if (token.cancelled) {
        release();
        throw new DOMException('The operation was aborted.', 'AbortError');
    }
    try {
        return await task();
    } finally {
        setTimeout(release, 4);
    }
};

/**
 * Detect valid but empty glTF/GLB tiles (e.g. Geoscan/Metashape archive leaves without a `scenes`
 * array) before handing them to PlayCanvas's GLB parser, which throws `Cannot read properties of
 * undefined (reading 'length')` when `gltf.scenes` is absent.
 *
 * @param buffer - Raw GLB bytes.
 * @returns `true` if the GLB JSON chunk explicitly has no scenes to instantiate.
 */
const isEmptySceneGlb = (buffer: ArrayBuffer): boolean => {
    if (buffer.byteLength < 20) return false;
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== 0x46546C67) return false; // 'glTF'
    const chunkLen = view.getUint32(12, true);
    const chunkType = view.getUint32(16, true);
    if (chunkType !== 0x4E4F534A || chunkLen === 0 || 20 + chunkLen > buffer.byteLength) return false; // 'JSON'
    const jsonText = glbJsonDecoder.decode(new Uint8Array(buffer, 20, chunkLen));
    // Fast path: 99.9% of tiles contain `"scenes"` with at least one scene.
    if (jsonText.includes('"scenes"') && !/"scenes"\s*:\s*\[\s*\]/.test(jsonText)) return false;
    try {
        const parsed = JSON.parse(jsonText) as { scenes?: unknown[] };
        return !Array.isArray(parsed.scenes) || parsed.scenes.length === 0;
    } catch {
        return false;
    }
};

// A unique logical URL keeps PlayCanvas from sharing resources across managers.
// The container parser consumes contents directly and may release the bytes after parsing.
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : (v > hi ? hi : v));

/**
 * NASA TileCompressionPlugin-inspired vertex attribute compaction (preserving Float32 positions
 * for exact raycasting/precision and keeping full texture mipmaps for crisp VR rendering).
 * Packs Float32 normals/tangents into normalized Int8×4, [0..1] UVs into normalized Uint16×2,
 * and Float32 vertex colors into normalized Uint8×4 — cutting tile vertex VRAM by ~35–50%.
 *
 * @param app - PlayCanvas application.
 * @param entity - Instantiated tile render entity.
 * @returns Total vertex buffer bytes saved across unique meshes.
 */
function compactTileGeometry(app: AppBase, entity: Entity): number {
    const device = app.graphicsDevice;
    const renders = entity.findComponents('render') as RenderComponent[];
    const visited = new Set<Mesh>();
    let totalSaved = 0;

    for (const render of renders) {
        for (const mi of render.meshInstances) {
            const mesh = mi.mesh;
            if (!mesh || visited.has(mesh)) continue;
            visited.add(mesh);
            if (mesh.morph || mesh.skin) continue;
            const vb = mesh.vertexBuffer;
            if (!vb || vb.usage !== BUFFER_STATIC || vb.numVertices <= 0 || !vb.storage) continue;

            const srcFormat = vb.format;
            const srcElements = srcFormat.elements;
            if (!srcElements.length) continue;

            const numVerts = vb.numVertices;
            const srcView = new DataView(vb.storage);
            const srcBytes = new Uint8Array(vb.storage);

            type PlanEntry = {
                src: (typeof srcElements)[number];
                semantic: string;
                components: number;
                type: number;
                normalize: boolean;
                asInt: boolean;
                mode: 'copy' | 'normal-i8' | 'tangent-i8' | 'uv-u16' | 'color-u8';
            };

            const plan: PlanEntry[] = [];
            let willCompact = false;

            for (const el of srcElements) {
                if (el.name === SEMANTIC_NORMAL && el.dataType === TYPE_FLOAT32 && el.numComponents === 3) {
                    plan.push({
                        src: el,
                        semantic: el.name,
                        components: 4,
                        type: TYPE_INT8,
                        normalize: true,
                        asInt: false,
                        mode: 'normal-i8'
                    });
                    willCompact = true;
                } else if (el.name === SEMANTIC_TANGENT && el.dataType === TYPE_FLOAT32 && el.numComponents === 4) {
                    plan.push({
                        src: el,
                        semantic: el.name,
                        components: 4,
                        type: TYPE_INT8,
                        normalize: true,
                        asInt: false,
                        mode: 'tangent-i8'
                    });
                    willCompact = true;
                } else if (el.name === SEMANTIC_COLOR && el.dataType === TYPE_FLOAT32 && el.numComponents === 4) {
                    plan.push({
                        src: el,
                        semantic: el.name,
                        components: 4,
                        type: TYPE_UINT8,
                        normalize: true,
                        asInt: false,
                        mode: 'color-u8'
                    });
                    willCompact = true;
                } else if (
                    (el.name === SEMANTIC_TEXCOORD0 || el.name === SEMANTIC_TEXCOORD1) &&
                    el.dataType === TYPE_FLOAT32 &&
                    el.numComponents === 2
                ) {
                    // Only pack UVs into normalized Uint16 when every coordinate sits in [0, 1]
                    // so tiled/wrapped UVs stay exact Float32.
                    let inUnitRange = true;
                    const off = Number(el.offset);
                    const stride = Number(el.stride);
                    for (let i = 0; i < numVerts; i++) {
                        const base = off + i * stride;
                        const u = srcView.getFloat32(base, true);
                        const v = srcView.getFloat32(base + 4, true);
                        if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) {
                            inUnitRange = false;
                            break;
                        }
                    }
                    if (inUnitRange) {
                        plan.push({
                            src: el,
                            semantic: el.name,
                            components: 2,
                            type: TYPE_UINT16,
                            normalize: true,
                            asInt: false,
                            mode: 'uv-u16'
                        });
                        willCompact = true;
                    } else {
                        plan.push({
                            src: el,
                            semantic: el.name,
                            components: el.numComponents,
                            type: el.dataType,
                            normalize: el.normalize,
                            asInt: el.asInt,
                            mode: 'copy'
                        });
                    }
                } else {
                    plan.push({
                        src: el,
                        semantic: el.name,
                        components: el.numComponents,
                        type: el.dataType,
                        normalize: el.normalize,
                        asInt: el.asInt,
                        mode: 'copy'
                    });
                }
            }

            if (!willCompact) continue;

            const dstFormat = new VertexFormat(device, plan.map(p => ({
                semantic: p.semantic,
                components: p.components,
                type: p.type,
                normalize: p.normalize,
                asInt: p.asInt
            })));
            const oldBytes = vb.numBytes;
            const newBytes = dstFormat.size * numVerts;
            if (newBytes >= oldBytes) continue;

            const dstBuffer = new ArrayBuffer(newBytes);
            const dstView = new DataView(dstBuffer);
            const dstBytes = new Uint8Array(dstBuffer);
            const dstElements = dstFormat.elements;

            for (let e = 0; e < plan.length; e++) {
                const p = plan[e];
                const dstEl = dstElements[e];
                const srcOff = Number(p.src.offset);
                const srcStride = Number(p.src.stride);
                const dstOff = Number(dstEl.offset);
                const dstStride = Number(dstEl.stride);

                if (p.mode === 'normal-i8') {
                    for (let i = 0; i < numVerts; i++) {
                        const s = srcOff + i * srcStride;
                        const d = dstOff + i * dstStride;
                        const nx = srcView.getFloat32(s, true);
                        const ny = srcView.getFloat32(s + 4, true);
                        const nz = srcView.getFloat32(s + 8, true);
                        dstView.setInt8(d, Math.round(clamp(nx, -1, 1) * 127));
                        dstView.setInt8(d + 1, Math.round(clamp(ny, -1, 1) * 127));
                        dstView.setInt8(d + 2, Math.round(clamp(nz, -1, 1) * 127));
                        dstView.setInt8(d + 3, 0);
                    }
                } else if (p.mode === 'tangent-i8') {
                    for (let i = 0; i < numVerts; i++) {
                        const s = srcOff + i * srcStride;
                        const d = dstOff + i * dstStride;
                        dstView.setInt8(d, Math.round(clamp(srcView.getFloat32(s, true), -1, 1) * 127));
                        dstView.setInt8(d + 1, Math.round(clamp(srcView.getFloat32(s + 4, true), -1, 1) * 127));
                        dstView.setInt8(d + 2, Math.round(clamp(srcView.getFloat32(s + 8, true), -1, 1) * 127));
                        dstView.setInt8(d + 3, Math.round(clamp(srcView.getFloat32(s + 12, true), -1, 1) * 127));
                    }
                } else if (p.mode === 'uv-u16') {
                    for (let i = 0; i < numVerts; i++) {
                        const s = srcOff + i * srcStride;
                        const d = dstOff + i * dstStride;
                        dstView.setUint16(d, Math.round(clamp(srcView.getFloat32(s, true), 0, 1) * 65535), true);
                        dstView.setUint16(d + 2, Math.round(clamp(srcView.getFloat32(s + 4, true), 0, 1) * 65535), true);
                    }
                } else if (p.mode === 'color-u8') {
                    for (let i = 0; i < numVerts; i++) {
                        const s = srcOff + i * srcStride;
                        const d = dstOff + i * dstStride;
                        dstView.setUint8(d, Math.round(clamp(srcView.getFloat32(s, true), 0, 1) * 255));
                        dstView.setUint8(d + 1, Math.round(clamp(srcView.getFloat32(s + 4, true), 0, 1) * 255));
                        dstView.setUint8(d + 2, Math.round(clamp(srcView.getFloat32(s + 8, true), 0, 1) * 255));
                        dstView.setUint8(d + 3, Math.round(clamp(srcView.getFloat32(s + 12, true), 0, 1) * 255));
                    }
                } else {
                    const elSize = p.src.size;
                    for (let i = 0; i < numVerts; i++) {
                        const s = srcOff + i * srcStride;
                        const d = dstOff + i * dstStride;
                        dstBytes.set(srcBytes.subarray(s, s + elSize), d);
                    }
                }
            }

            const newVb = new VertexBuffer(device, dstFormat, numVerts, {
                usage: BUFFER_STATIC,
                data: dstBuffer
            });
            mesh.vertexBuffer = newVb;
            vb.destroy();
            totalSaved += oldBytes - newBytes;
        }
    }

    return totalSaved;
}

let tileAssetId = 0;
const loadContainerAsset = (app: AppBase, contents: ArrayBuffer, filename: string): Promise<Asset> => {
    return new Promise((resolve, reject) => {
        const url = `h3d-tile-${++tileAssetId}.glb`;
        const asset = new Asset(filename, 'container', { url, filename, contents });
        const release = () => {
            (asset.file as { contents?: ArrayBuffer }).contents = null;
        };
        asset.once('load', () => {
            release();
            resolve(asset);
        });
        asset.once('error', (err: string) => {
            release();
            app.assets.remove(asset);
            reject(new Error(String(err)));
        });
        app.assets.add(asset);
        app.assets.load(asset);
    });
};

/**
 * Загрузить контент тайла (один или несколько файлов) и собрать из него entity.
 *
 * Возвращаемая entity ещё не в сцене: привязывает её `TileManager`, он же ставит
 * трансформацию. Если во время загрузки тайл стал не нужен (`token.cancelled`), результат
 * уничтожается и наружу уходит `null`.
 *
 * Файлы одного тайла качаются параллельно: в 1.1 у тайла может быть несколько контентов,
 * и показать его можно только когда готовы все — последовательная загрузка просто
 * растянула бы ожидание.
 *
 * @param app - Приложение.
 * @param uris - Абсолютные URL контента.
 * @param token - Токен отмены.
 * @param provider - Источник ресурсов тайлсета.
 * @returns Контент или `null`, если загрузку отменили.
 */
export async function loadTileContent(
    app: AppBase,
    uris: string[],
    token: LoadToken,
    provider: TileResourceProvider = networkTileResourceProvider
): Promise<TileContentResult | null> {
    const assets: Asset[] = [];
    const created: Entity[] = [];
    const extraCleanups: Array<() => void> = [];

    const cleanup = () => {
        extraCleanups.forEach(fn => fn());
        extraCleanups.length = 0;
        assets.forEach((asset) => {
            app.assets.remove(asset);
            asset.unload();
        });
        created.forEach(entity => entity.destroy());
    };

    try {
        const completed = await Promise.allSettled(uris.map(async (uri) => {
            const timeout = createTimeoutSignal(token.controller?.signal, TILE_FETCH_TIMEOUT_MS);
            let response: Response;
            let buffer: ArrayBuffer;
            try {
                response = await provider.fetch(uri, { signal: timeout.signal });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status} на ${uri}`);
                }
                buffer = await readBounded(response, 1024 * 1024 * 1024);
                timeout.signal.throwIfAborted();
            } finally {
                timeout.cleanup();
            }
            const cacheState = response.headers.get(DISK_CACHE_HEADER);
            const fromDisk = cacheState === 'disk' || cacheState === 'coalesced';
            token.controller?.signal.throwIfAborted();
            const bytes = buffer.byteLength;

            if (/\.h3hdr(?:\?|$)/i.test(uri)) {
                const { entity, cleanup: releaseTile } = buildH3drTileEntity(app, buffer);
                extraCleanups.push(releaseTile);
                created.push(entity);
                return { entity, rtcCenter: null as Vec3 | null, bytes, isHdr: true, fromDisk };
            }

            let rtcCenter: Vec3 | null = null;
            if (/\.b3dm(?:\?|$)/i.test(uri)) {
                const unwrapped = unwrapB3dm(buffer);
                buffer = unwrapped.glb;
                rtcCenter = unwrapped.rtcCenter;
            }

            if (isEmptySceneGlb(buffer)) {
                const entity = new Entity('emptyGlbTile');
                created.push(entity);
                return { entity, rtcCenter, bytes, isHdr: false, fromDisk };
            }

            const embeddedHdr = extractGlbEmbeddedHdr(buffer);
            const { asset, entity, savedBytes } = await runInVrDecodeSlot(app, token, async () => {
                const loadedAsset = await loadContainerAsset(app, buffer, `${uri.split('/').pop() ?? 'tile'}.glb`);
                assets.push(loadedAsset);
                const loadedResource = loadedAsset.resource as (ContainerResource & ContainerResourceLike) | null;
                const loadedEntity = loadedResource?.instantiateRenderEntity?.() ?? new Entity();
                created.push(loadedEntity);
                const saved = compactTileGeometry(app, loadedEntity);
                return { asset: loadedAsset, entity: loadedEntity, savedBytes: saved };
            });
            const resource = asset.resource as (ContainerResource & ContainerResourceLike) | null;
            const effectiveBytes = Math.max(1024, bytes - savedBytes);
            let isHdr = false;
            if (embeddedHdr && resource) {
                const materials = (resource.materials ?? []).map(matAsset => matAsset.resource as StandardMaterial);
                const meshInstances = (entity.findComponents('render') as RenderComponent[]).flatMap(rc => rc.meshInstances);
                const signal = token.controller?.signal ?? new AbortController().signal;
                const surface = await HdrSurface.loadData(app.graphicsDevice, embeddedHdr.manifest, materials, meshInstances, signal, embeddedHdr.read);
                extraCleanups.push(() => surface.destroy());
                isHdr = true;
            }
            return { entity, rtcCenter, bytes: effectiveBytes, isHdr, fromDisk };
        }));

        const parts = completed.map((part) => {
            if (part.status === 'rejected') throw part.reason;
            return part.value;
        });
        if (token.cancelled) {
            cleanup();
            return null;
        }

        const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
        const isHdr = parts.some(part => part.isHdr);
        const fromDisk = parts.length > 0 && parts.every(part => part.fromDisk);
        const root = new Entity('tileContent');
        const zUpToYUp = gltfUpAxisTransform().invert();
        parts.forEach(({ entity, rtcCenter }) => {
            if (rtcCenter) {
                // `tile.entity` (`root`) receives `tile.transform * gltfUpAxisTransform()`
                // (`Rx(+90°)`), so its local frame is glTF Y-up. Convert `RTC_CENTER` from tile
                // Z-up into `root`'s Y-up frame so the parent rotation restores the exact Z-up
                // tile offset.
                const holder = new Entity('rtc');
                holder.setLocalPosition(zUpToYUp.transformVector(rtcCenter, new Vec3()));
                holder.addChild(entity);
                root.addChild(holder);
            } else {
                root.addChild(entity);
            }
        });

        return {
            entity: root,
            assets,
            bytes,
            isHdr,
            fromDisk,
            cleanup: extraCleanups.length ? () => extraCleanups.forEach(fn => fn()) : undefined
        };
    } catch (err) {
        cleanup();
        throw err;
    }
}

/**
 * Уничтожить контент тайла: снять со сцены entity и выгрузить ассеты.
 *
 * Общие текстуры здесь не разделяются между тайлами — каждый тайл владеет своим
 * container-ассетом, поэтому выгрузка одного не может утащить ресурсы соседнего. Ценой
 * этого идёт дублирование данных, если два тайла ссылаются на один файл; для тайлсетов,
 * где каждый тайл — свой GLB, такого не бывает.
 *
 * @param app - Приложение.
 * @param entity - Entity контента.
 * @param assets - Ассеты контента.
 * @param cleanup - Дополнительный освобождатель процедурных GPU-ресурсов.
 */
export function destroyTileContent(app: AppBase, entity: Entity | null, assets: Asset[], cleanup?: (() => void) | null) {
    entity?.destroy();
    cleanup?.();
    assets.forEach((asset) => {
        app.assets.remove(asset);
        asset.unload();
    });
}

/**
 * Поворот содержимого glTF (Y-вверх) в систему тайла (Z-вверх).
 *
 * Спецификация 3D Tiles требует этого явно: трансформации тайлов заданы в Z-вверх, а любой
 * glTF по определению Y-вверх.
 *
 * @returns Матрица поворота на +90° вокруг X.
 */
export function gltfUpAxisTransform(): Mat4 {
    return new Mat4().setTRS(Vec3.ZERO, new Quat().setFromEulerAngles(90, 0, 0), Vec3.ONE);
}
