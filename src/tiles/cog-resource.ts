import { fetchRangeBytes } from './range-reader';
import type { TileResourceProvider } from './tile-resource';
import type { TileBoundingVolumeJson, TileJson, TilesetJson } from './tile-types';
import { floatsToHalf } from '../hdr/cube-lut';
import type { File as ViewerFile } from '../types';

const HEADER_PREFETCH_BYTES = 128 * 1024;
const MAX_IFD_COUNT = 32;
const STRIP_BAND_MAX_ROWS = 512;
const STRIP_CHUNK_MAX_WIDTH = 1024;
const CACHE_LIMIT = 64 * 1024 * 1024;
const H3DR_MAGIC = 0x48443348; // 'H3DH'
const H3DR_HEADER_BYTES = 48;

const TIFF_TYPE_SIZES: Record<number, number> = {
    1: 1, // BYTE
    2: 1, // ASCII
    3: 2, // SHORT
    4: 4, // LONG
    5: 8, // RATIONAL
    6: 1, // SBYTE
    7: 1, // UNDEFINED
    8: 2, // SSHORT
    9: 4, // SLONG
    10: 8, // SRATIONAL
    11: 4, // FLOAT
    12: 8, // DOUBLE
    16: 8, // LONG8
    17: 8, // SLONG8
    18: 8 // IFD8
};

type ByteRangeReader = {
    size: number;
    read: (begin: number, end: number, signal?: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;
};

export type TiffIfd = {
    littleEndian: boolean;
    width: number;
    height: number;
    newSubfileType: number;
    bitsPerSample: number[];
    sampleFormat: number;
    compression: number;
    photometric: number;
    samplesPerPixel: number;
    planarConfig: number;
    predictor: number;
    isTiled: boolean;
    tileWidth: number;
    tileHeight: number;
    rowsPerStrip: number;
    offsets: number[];
    byteCounts: number[];
    jpegTables?: Uint8Array<ArrayBuffer>;
    modelPixelScale?: number[];
    modelTiepoint?: number[];
    geoKeys?: number[];
};

export type ParsedTiff = {
    levels: TiffIfd[];
    gsdMeters: number;
    bigTiff: boolean;
};

type TileSlot = {
    ifd: TiffIfd;
    levelIndex: number;
    tx: number;
    ty: number;
    x0: number;
    y0: number;
    validW: number;
    validH: number;
    texW: number;
    texH: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
    u0: number;
    u1: number;
    v0: number;
    v1: number;
    geometricError: number;
};

const tileGlbCache = new Map<string, ArrayBuffer>();
let tileGlbCacheBytes = 0;

const readCachedTile = (key: string): ArrayBuffer | null => {
    const entry = tileGlbCache.get(key);
    if (!entry) return null;
    tileGlbCache.delete(key);
    tileGlbCache.set(key, entry);
    return entry;
};

const writeCachedTile = (key: string, glb: ArrayBuffer) => {
    if (glb.byteLength > CACHE_LIMIT) return;
    const prev = tileGlbCache.get(key);
    if (prev) {
        tileGlbCacheBytes -= prev.byteLength;
        tileGlbCache.delete(key);
    }
    while (tileGlbCacheBytes + glb.byteLength > CACHE_LIMIT && tileGlbCache.size) {
        const oldest = tileGlbCache.keys().next().value as string | undefined;
        if (!oldest) break;
        tileGlbCacheBytes -= tileGlbCache.get(oldest)?.byteLength ?? 0;
        tileGlbCache.delete(oldest);
    }
    tileGlbCache.set(key, glb);
    tileGlbCacheBytes += glb.byteLength;
};

const readU64 = (view: DataView, off: number, littleEndian: boolean): number => {
    const value = view.getBigUint64(off, littleEndian);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('TIFF offset exceeds safe integer range');
    return Number(value);
};

const openRangeReader = async (file: ViewerFile, sourceUrl: string, signal?: AbortSignal): Promise<ByteRangeReader> => {
    let fileSize: number;
    if (file.blob) {
        fileSize = file.blob.size;
    } else {
        const fetcher = file.archiveFetch ?? fetch;
        let resolvedSize = 0;
        try {
            const head = await fetcher(sourceUrl, { method: 'HEAD', signal, credentials: 'omit', cache: 'no-store' });
            const len = Number(head.headers.get('content-length') ?? 0);
            if (head.ok && Number.isSafeInteger(len) && len > 0) resolvedSize = len;
        } catch (error) {
            if (signal?.aborted) throw error;
        }
        if (!resolvedSize) {
            const probe = await fetcher(sourceUrl, {
                method: 'GET',
                headers: { Range: 'bytes=0-0' },
                signal,
                credentials: 'omit',
                cache: 'no-store'
            });
            const range = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') ?? '');
            await probe.body?.cancel();
            if (probe.status !== 206 || !range) {
                throw new Error(`COG source failed HTTP ${probe.status}`);
            }
            resolvedSize = Number(range[1]);
        }
        fileSize = resolvedSize;
    }

    if (fileSize < 8) throw new Error('Invalid TIFF/COG file size');

    const rawRead = async (begin: number, end: number, readSignal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> => {
        const clampedEnd = Math.min(fileSize, end);
        if (begin < 0 || clampedEnd <= begin) return new Uint8Array(0);
        if (file.blob) {
            return new Uint8Array(await file.blob.slice(begin, clampedEnd).arrayBuffer());
        }
        return fetchRangeBytes(sourceUrl, begin, clampedEnd, readSignal ?? signal, file.archiveFetch ?? fetch);
    };

    // Prefetch the file header so Classic/BigTIFF IFDs and tile tables resolve in one round-trip.
    const header = await rawRead(0, Math.min(HEADER_PREFETCH_BYTES, fileSize), signal);
    return {
        size: fileSize,
        read: (begin: number, end: number, readSignal?: AbortSignal) => {
            const clampedEnd = Math.min(fileSize, end);
            if (begin >= 0 && clampedEnd <= header.length) {
                return Promise.resolve(header.subarray(begin, clampedEnd));
            }
            return rawRead(begin, clampedEnd, readSignal);
        }
    };
};

const decodeNumericArray = (bytes: Uint8Array, type: number, count: number, littleEndian: boolean): number[] => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
        switch (type) {
            case 1: case 7: out[i] = view.getUint8(i); break;
            case 6: out[i] = view.getInt8(i); break;
            case 3: out[i] = view.getUint16(i * 2, littleEndian); break;
            case 8: out[i] = view.getInt16(i * 2, littleEndian); break;
            case 4: out[i] = view.getUint32(i * 4, littleEndian); break;
            case 9: out[i] = view.getInt32(i * 4, littleEndian); break;
            case 5: out[i] = view.getUint32(i * 8, littleEndian) / Math.max(1, view.getUint32(i * 8 + 4, littleEndian)); break;
            case 10: out[i] = view.getInt32(i * 8, littleEndian) / (view.getInt32(i * 8 + 4, littleEndian) || 1); break;
            case 11: out[i] = view.getFloat32(i * 4, littleEndian); break;
            case 12: out[i] = view.getFloat64(i * 8, littleEndian); break;
            case 16: case 18: out[i] = readU64(view, i * 8, littleEndian); break;
            case 17: {
                const v = view.getBigInt64(i * 8, littleEndian);
                out[i] = Number(v);
                break;
            }
            default: out[i] = 0;
        }
    }
    return out;
};

/**
 * Compute pixel size in meters from GeoTIFF PixelScale, Tiepoint, and GeoKeys.
 *
 * @param ifd - Primary full-resolution TIFF IFD.
 * @returns Ground sample distance in meters per pixel.
 */
export const computeGsdMeters = (ifd: TiffIfd): number => {
    const scale = ifd.modelPixelScale;
    if (!scale || scale.length < 2 || !(scale[0] > 0) || !(scale[1] > 0)) {
        return 0.001;
    }
    const sx = Math.abs(scale[0]);
    const sy = Math.abs(scale[1]);

    // Check GeoKeyDirectoryTag for GTModelTypeGeoKey (1024) and GeographicTypeGeoKey (2048).
    let modelType = 0;
    let geographicType = 0;
    const keys = ifd.geoKeys;
    if (keys && keys.length >= 4) {
        const keyCount = keys[3];
        for (let i = 0; i < keyCount && 4 + i * 4 + 3 < keys.length; i++) {
            const keyId = keys[4 + i * 4];
            const tiffTag = keys[4 + i * 4 + 1];
            const valOffset = keys[4 + i * 4 + 3];
            if (tiffTag === 0) {
                if (keyId === 1024) modelType = valOffset;
                if (keyId === 2048) geographicType = valOffset;
            }
        }
    }

    const tie = ifd.modelTiepoint;
    const lat = tie && tie.length >= 5 ? tie[4] : 0;
    const lon = tie && tie.length >= 4 ? tie[3] : 0;
    const looksGeographic = modelType === 2 || geographicType === 4326 ||
        (modelType !== 1 && sx < 0.05 && sy < 0.05 && Math.abs(lon) <= 180 && Math.abs(lat) <= 90);

    if (looksGeographic) {
        const latRad = Math.max(-85, Math.min(85, lat)) * Math.PI / 180;
        const mx = sx * 111319.49 * Math.cos(latRad);
        const my = sy * 111132.92;
        const gsd = (mx + my) / 2;
        return Number.isFinite(gsd) && gsd > 0 ? gsd : 0.001;
    }

    const gsd = (sx + sy) / 2;
    return Number.isFinite(gsd) && gsd > 0 ? gsd : 0.001;
};

/**
 * Parse Classic TIFF (42) or BigTIFF (43) IFDs and GeoTIFF metadata using bounded range reads.
 *
 * @param reader - Seekable byte range source.
 * @param signal - Optional cancellation signal.
 * @returns Sorted IFD pyramid (finest level first) and GSD in meters.
 */
export async function parseTiff(reader: ByteRangeReader, signal?: AbortSignal): Promise<ParsedTiff> {
    const headBytes = await reader.read(0, 16, signal);
    if (headBytes.length < 8) throw new Error('Invalid TIFF header');
    const headView = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
    const bom = headView.getUint16(0, false);
    if (bom !== 0x4949 && bom !== 0x4d4d) throw new Error('Not a valid TIFF/GeoTIFF file');
    const littleEndian = bom === 0x4949;
    const magic = headView.getUint16(2, littleEndian);
    if (magic !== 42 && magic !== 43) throw new Error(`Unsupported TIFF version: ${magic}`);
    const bigTiff = magic === 43;
    if (bigTiff) {
        if (headBytes.length < 16 || headView.getUint16(4, littleEndian) !== 8 || headView.getUint16(6, littleEndian) !== 0) {
            throw new Error('Unsupported BigTIFF header');
        }
    }

    const visited = new Set<number>();
    const parsedIfds: TiffIfd[] = [];
    const queue: number[] = [bigTiff ? readU64(headView, 8, littleEndian) : headView.getUint32(4, littleEndian)];
    const inlineLimit = bigTiff ? 8 : 4;
    const entrySize = bigTiff ? 20 : 12;

    const parseSingleIfd = async (ifdOff: number): Promise<{ ifd: TiffIfd | null; nextIfdOff: number; subIfds: number[] }> => {
        const countBytes = await reader.read(ifdOff, ifdOff + (bigTiff ? 8 : 2), signal);
        const countView = new DataView(countBytes.buffer, countBytes.byteOffset, countBytes.byteLength);
        const entryCount = bigTiff ? readU64(countView, 0, littleEndian) : countView.getUint16(0, littleEndian);
        if (entryCount > 4096) throw new Error('TIFF IFD entry count exceeds safety limit');

        const tableStart = ifdOff + (bigTiff ? 8 : 2);
        const nextOffBytesLen = bigTiff ? 8 : 4;
        const tableBytes = await reader.read(tableStart, tableStart + entryCount * entrySize + nextOffBytesLen, signal);
        const tableView = new DataView(tableBytes.buffer, tableBytes.byteOffset, tableBytes.byteLength);

        const rawTags = new Map<number, { type: number; count: number; inline: Uint8Array; extFieldOff: number }>();
        for (let i = 0; i < entryCount; i++) {
            const off = i * entrySize;
            const tag = tableView.getUint16(off, littleEndian);
            const type = tableView.getUint16(off + 2, littleEndian);
            const count = bigTiff ? readU64(tableView, off + 4, littleEndian) : tableView.getUint32(off + 4, littleEndian);
            const valFieldOff = off + (bigTiff ? 12 : 8);
            const inline = tableBytes.subarray(valFieldOff, valFieldOff + inlineLimit);
            rawTags.set(tag, { type, count, inline, extFieldOff: valFieldOff });
        }

        const nextIfdOff = bigTiff ?
            readU64(tableView, entryCount * entrySize, littleEndian) :
            tableView.getUint32(entryCount * entrySize, littleEndian);

        const readExtOffset = (extFieldOff: number) => (bigTiff ?
            readU64(tableView, extFieldOff, littleEndian) :
            tableView.getUint32(extFieldOff, littleEndian));

        const readTagNumbers = async (tagId: number): Promise<number[] | undefined> => {
            const entry = rawTags.get(tagId);
            if (!entry || entry.count === 0) return undefined;
            const elemSize = TIFF_TYPE_SIZES[entry.type] ?? 0;
            if (!elemSize) return undefined;
            const totalBytes = elemSize * entry.count;
            if (totalBytes > 16 * 1024 * 1024) throw new Error(`TIFF tag ${tagId} exceeds size limit`);
            let raw: Uint8Array;
            if (totalBytes <= inlineLimit) {
                raw = entry.inline.subarray(0, totalBytes);
            } else {
                const extOffset = readExtOffset(entry.extFieldOff);
                raw = await reader.read(extOffset, extOffset + totalBytes, signal);
            }
            return decodeNumericArray(raw, entry.type, entry.count, littleEndian);
        };

        const readTagBytes = async (tagId: number): Promise<Uint8Array<ArrayBuffer> | undefined> => {
            const entry = rawTags.get(tagId);
            if (!entry || entry.count === 0) return undefined;
            const elemSize = TIFF_TYPE_SIZES[entry.type] ?? 1;
            const totalBytes = elemSize * entry.count;
            if (totalBytes > 1024 * 1024) return undefined;
            let raw: Uint8Array;
            if (totalBytes <= inlineLimit) {
                raw = entry.inline.subarray(0, totalBytes);
            } else {
                const extOffset = readExtOffset(entry.extFieldOff);
                raw = await reader.read(extOffset, extOffset + totalBytes, signal);
            }
            return new Uint8Array(raw);
        };

        const [
            subIfds, widthArr, heightArr, newSubfileArr, photometricArr,
            sppArr, bpsArr, sampleFormatArr, compressionArr, planarArr, predictorArr,
            tileWArr, tileHArr, tileOffsets, tileByteCounts, stripOffsets, stripByteCounts, rowsPerStripArr,
            jpegTables, modelPixelScale, modelTiepoint, geoKeys
        ] = await Promise.all([
            readTagNumbers(330), readTagNumbers(256), readTagNumbers(257), readTagNumbers(254), readTagNumbers(262),
            readTagNumbers(277), readTagNumbers(258), readTagNumbers(339), readTagNumbers(259), readTagNumbers(284), readTagNumbers(317),
            readTagNumbers(322), readTagNumbers(323), readTagNumbers(324), readTagNumbers(325), readTagNumbers(273), readTagNumbers(279), readTagNumbers(278),
            readTagBytes(347), readTagNumbers(33550), readTagNumbers(33922), readTagNumbers(34735)
        ]);

        const width = widthArr?.[0] ?? 0;
        const height = heightArr?.[0] ?? 0;
        const newSubfileType = newSubfileArr?.[0] ?? 0;
        const photometric = photometricArr?.[0] ?? 2;
        if (width < 1 || height < 1 || (newSubfileType & 4) !== 0 || photometric === 4) {
            return { ifd: null, nextIfdOff, subIfds: subIfds ?? [] };
        }

        const samplesPerPixel = sppArr?.[0] ?? 1;
        const tileWidth = tileWArr?.[0] ?? 0;
        const tileHeight = tileHArr?.[0] ?? 0;
        const isTiled = tileWidth > 0 && tileHeight > 0 && !!tileOffsets?.length && !!tileByteCounts?.length;
        const offsets = isTiled ? tileOffsets : stripOffsets;
        const byteCounts = isTiled ? tileByteCounts : stripByteCounts;
        if (!offsets?.length || !byteCounts?.length || offsets.length !== byteCounts.length) {
            return { ifd: null, nextIfdOff, subIfds: subIfds ?? [] };
        }

        return {
            ifd: {
                littleEndian,
                width,
                height,
                newSubfileType,
                bitsPerSample: bpsArr ?? new Array(samplesPerPixel).fill(8),
                sampleFormat: sampleFormatArr?.[0] ?? 1,
                compression: compressionArr?.[0] ?? 1,
                photometric,
                samplesPerPixel,
                planarConfig: planarArr?.[0] ?? 1,
                predictor: predictorArr?.[0] ?? 1,
                isTiled,
                tileWidth,
                tileHeight,
                rowsPerStrip: Math.max(1, rowsPerStripArr?.[0] ?? height),
                offsets,
                byteCounts,
                jpegTables,
                modelPixelScale,
                modelTiepoint,
                geoKeys
            },
            nextIfdOff,
            subIfds: subIfds ?? []
        };
    };

    while (queue.length && parsedIfds.length < MAX_IFD_COUNT) {
        const ifdOff = queue.shift()!;
        if (!ifdOff || visited.has(ifdOff) || ifdOff >= reader.size) continue;
        visited.add(ifdOff);
        // Each IFD offset is discovered only after reading its predecessor's nextIfdOff pointer.
        // eslint-disable-next-line no-await-in-loop
        const { ifd, nextIfdOff, subIfds } = await parseSingleIfd(ifdOff);
        if (nextIfdOff) queue.push(nextIfdOff);
        for (const sub of subIfds) {
            if (sub) queue.push(sub);
        }
        if (ifd) parsedIfds.push(ifd);
    }

    if (!parsedIfds.length) throw new Error('No readable image IFDs found in GeoTIFF/COG');

    // Sort from finest (highest pixel area) to coarsest overview, keeping distinct resolutions.
    parsedIfds.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    const levels: TiffIfd[] = [];
    for (const ifd of parsedIfds) {
        if (!levels.some(prev => prev.width === ifd.width && prev.height === ifd.height)) {
            levels.push(ifd);
        }
    }

    const gsdMeters = computeGsdMeters(levels[0]);
    return { levels, gsdMeters, bigTiff };
}

const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
    }
    return table;
})();

const crc32 = (bytes: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
    const chunk = new Uint8Array(12 + data.length);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
    chunk.set(data, 8);
    view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
    return chunk;
};

const deflateBytes = async (raw: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
};

const encodePng = async (width: number, height: number, channels: 3 | 4, pixels: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => {
    const rowBytes = width * channels;
    const rawScanlines = new Uint8Array((rowBytes + 1) * height);
    for (let y = 0; y < height; y++) {
        const dst = y * (rowBytes + 1);
        rawScanlines[dst] = 0; // filter None
        rawScanlines.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
    }
    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, width, false);
    ihdrView.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
    const idat = await deflateBytes(rawScanlines);
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const c1 = pngChunk('IHDR', ihdr);
    const c2 = pngChunk('IDAT', idat);
    const c3 = pngChunk('IEND', new Uint8Array(0));
    const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
    let pos = 0;
    for (const part of [sig, c1, c2, c3]) {
        out.set(part, pos);
        pos += part.length;
    }
    return out;
};

const decompressWithFormat = async (bytes: Uint8Array<ArrayBuffer>, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array<ArrayBuffer>> => {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
};

const decompressDeflate = (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
    return decompressWithFormat(bytes, 'deflate').catch(() => decompressWithFormat(bytes, 'deflate-raw'));
};

const decompressPackBits = (src: Uint8Array, expectedSize: number): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(expectedSize);
    let si = 0;
    let di = 0;
    while (si < src.length && di < expectedSize) {
        const n = (src[si++] << 24) >> 24;
        if (n >= 0) {
            const len = Math.min(n + 1, src.length - si, expectedSize - di);
            out.set(src.subarray(si, si + len), di);
            si += len;
            di += len;
        } else if (n !== -128) {
            const count = Math.min(-n + 1, expectedSize - di);
            const val = src[si++] ?? 0;
            out.fill(val, di, di + count);
            di += count;
        }
    }
    return out;
};

const decompressLzw = (src: Uint8Array, expectedSize: number): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(expectedSize);
    let bitPos = 0;
    const totalBits = src.length * 8;
    const readCode = (bits: number): number => {
        if (bitPos + bits > totalBits) return 257;
        let code = 0;
        for (let i = 0; i < bits; i++) {
            const bp = bitPos + i;
            code = (code << 1) | ((src[bp >> 3] >> (7 - (bp & 7))) & 1);
        }
        bitPos += bits;
        return code;
    };

    const table: Uint8Array[] = new Array(4096);
    for (let i = 0; i < 256; i++) table[i] = new Uint8Array([i]);
    let nextCode = 258;
    let codeLen = 9;
    let di = 0;
    let prev: Uint8Array | null = null;

    while (di < expectedSize) {
        const code = readCode(codeLen);
        if (code === 257) break;
        if (code === 256) {
            nextCode = 258;
            codeLen = 9;
            prev = null;
            continue;
        }
        let entry: Uint8Array;
        if (code < nextCode && table[code]) {
            entry = table[code];
        } else if (code === nextCode && prev) {
            entry = new Uint8Array(prev.length + 1);
            entry.set(prev, 0);
            entry[prev.length] = prev[0];
        } else {
            break;
        }
        const copyLen = Math.min(entry.length, expectedSize - di);
        out.set(entry.subarray(0, copyLen), di);
        di += copyLen;
        if (prev && nextCode < 4096) {
            const combined = new Uint8Array(prev.length + 1);
            combined.set(prev, 0);
            combined[prev.length] = entry[0];
            table[nextCode++] = combined;
            if (nextCode === 511) codeLen = 10;
            else if (nextCode === 1023) codeLen = 11;
            else if (nextCode === 2047) codeLen = 12;
        }
        prev = entry;
    }
    return out;
};

const decompressTileBytes = (
    compression: number,
    bytes: Uint8Array<ArrayBuffer>,
    expectedSize: number
): Promise<Uint8Array<ArrayBuffer>> => {
    switch (compression) {
        case 1: return Promise.resolve(bytes);
        case 5: return Promise.resolve(decompressLzw(bytes, expectedSize));
        case 8:
        case 32946: return decompressDeflate(bytes);
        case 32773: return Promise.resolve(decompressPackBits(bytes, expectedSize));
        default: return Promise.reject(new Error(`Unsupported TIFF compression code: ${compression}`));
    }
};

const isHdrFloatIfd = (ifd: TiffIfd): boolean => {
    const bps = ifd.bitsPerSample[0] ?? 8;
    return ifd.sampleFormat === 3 && (bps === 16 || bps === 32);
};

const unapplyHorizontalPredictor = (raw: Uint8Array, width: number, height: number, spp: number, bps: number, littleEndian: boolean) => {
    if (bps === 8) {
        const stride = width * spp;
        for (let y = 0; y < height; y++) {
            const row = y * stride;
            for (let i = spp; i < stride; i++) {
                raw[row + i] = (raw[row + i] + raw[row + i - spp]) & 0xff;
            }
        }
    } else if (bps === 16) {
        const wordsPerRow = width * spp;
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        for (let y = 0; y < height; y++) {
            const row = y * wordsPerRow * 2;
            for (let i = spp; i < wordsPerRow; i++) {
                const a = view.getUint16(row + (i - spp) * 2, littleEndian);
                const b = view.getUint16(row + i * 2, littleEndian);
                view.setUint16(row + i * 2, (a + b) & 0xffff, littleEndian);
            }
        }
    }
};

const unapplyFloatingPointPredictor = (raw: Uint8Array, width: number, height: number, spp: number, bytesPerSample: number): Uint8Array => {
    const samplesPerRow = width * spp;
    const rowBytes = samplesPerRow * bytesPerSample;
    const out = new Uint8Array(Math.min(raw.byteLength, height * rowBytes));
    const work = new Uint8Array(rowBytes);
    for (let y = 0; y < height; y++) {
        const rowOff = y * rowBytes;
        if (rowOff + rowBytes > raw.byteLength) break;
        work.set(raw.subarray(rowOff, rowOff + rowBytes));
        for (let i = spp; i < rowBytes; i++) {
            work[i] = (work[i] + work[i - spp]) & 0xff;
        }
        // TIFF Technical Note 3 stores MSB-first byte planes across the scanline; re-interleave into little-endian floats.
        for (let s = 0; s < samplesPerRow; s++) {
            const dstBase = rowOff + s * bytesPerSample;
            for (let b = 0; b < bytesPerSample; b++) {
                out[dstBase + (bytesPerSample - 1 - b)] = work[b * samplesPerRow + s];
            }
        }
    }
    return out;
};

const sanitizeHdrChannel = (value: number): number => {
    if (!Number.isFinite(value)) return value > 0 ? 65504 : 0;
    return value > 0 ? Math.min(value, 65504) : 0;
};

const sanitizeHalfWord = (word: number): number => {
    // Drop NaN/negative values; clamp +Inf to finite half max 65504 (0x7bff).
    if ((word & 0x8000) !== 0) return 0;
    if ((word & 0x7c00) === 0x7c00) return (word & 0x03ff) === 0 ? 0x7bff : 0;
    return word;
};

const halfWordToFloat = (word: number): number => {
    const sign = (word & 0x8000) !== 0 ? -1 : 1;
    const exp = (word >>> 10) & 0x1f;
    const frac = word & 0x03ff;
    if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
    if (exp === 0x1f) return frac ? 0 : sign * 65504;
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
};

const samplesToHdrFloat16 = (
    raw: Uint8Array,
    width: number,
    height: number,
    spp: number,
    bps: number,
    littleEndian: boolean
): { hasAlpha: boolean; pixels: Uint16Array } => {
    const pixelCount = width * height;
    const hasAlpha = spp === 2 || spp >= 4;
    const oneHalf = 0x3c00;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

    if (bps === 16) {
        const out = new Uint16Array(pixelCount * 4);
        const readHalf = (idx: number): number => {
            const off = idx * 2;
            if (off + 2 > view.byteLength) return 0;
            return sanitizeHalfWord(view.getUint16(off, littleEndian));
        };
        const readAlphaHalf = (idx: number): number => {
            const off = idx * 2;
            if (off + 2 > view.byteLength) return oneHalf;
            const a = halfWordToFloat(view.getUint16(off, littleEndian));
            if (!Number.isFinite(a) || a <= 0) return 0;
            return a >= 1 ? oneHalf : floatsToHalf(new Float32Array([a]))[0];
        };
        for (let p = 0; p < pixelCount; p++) {
            const src = p * spp;
            const dst = p * 4;
            if (spp <= 2) {
                const v = readHalf(src);
                out[dst] = v;
                out[dst + 1] = v;
                out[dst + 2] = v;
                out[dst + 3] = spp === 2 ? readAlphaHalf(src + 1) : oneHalf;
            } else {
                out[dst] = readHalf(src);
                out[dst + 1] = readHalf(src + 1);
                out[dst + 2] = readHalf(src + 2);
                out[dst + 3] = spp >= 4 ? readAlphaHalf(src + 3) : oneHalf;
            }
        }
        return { hasAlpha, pixels: out };
    }

    const floats = new Float32Array(pixelCount * 4);
    const readFloat = (idx: number): number => {
        const off = idx * 4;
        return off + 4 <= view.byteLength ? view.getFloat32(off, littleEndian) : 0;
    };
    for (let p = 0; p < pixelCount; p++) {
        const src = p * spp;
        const dst = p * 4;
        if (spp <= 2) {
            const v = sanitizeHdrChannel(readFloat(src));
            floats[dst] = v;
            floats[dst + 1] = v;
            floats[dst + 2] = v;
            const a = spp === 2 ? readFloat(src + 1) : 1;
            floats[dst + 3] = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 0;
        } else {
            floats[dst] = sanitizeHdrChannel(readFloat(src));
            floats[dst + 1] = sanitizeHdrChannel(readFloat(src + 1));
            floats[dst + 2] = sanitizeHdrChannel(readFloat(src + 2));
            const a = spp >= 4 ? readFloat(src + 3) : 1;
            floats[dst + 3] = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 0;
        }
    }
    return { hasAlpha, pixels: floatsToHalf(floats) };
};

const createHdrTilePayload = (
    slot: Pick<TileSlot, 'texW' | 'texH' | 'left' | 'right' | 'top' | 'bottom' | 'u0' | 'u1' | 'v0' | 'v1'>,
    pixels: Uint16Array,
    hasAlpha: boolean
): ArrayBuffer => {
    const out = new ArrayBuffer(H3DR_HEADER_BYTES + pixels.byteLength);
    const view = new DataView(out);
    view.setUint32(0, H3DR_MAGIC, true);
    view.setUint32(4, hasAlpha ? 1 : 0, true);
    view.setUint32(8, slot.texW, true);
    view.setUint32(12, slot.texH, true);
    view.setFloat32(16, slot.left, true);
    view.setFloat32(20, slot.right, true);
    view.setFloat32(24, slot.top, true);
    view.setFloat32(28, slot.bottom, true);
    view.setFloat32(32, slot.u0, true);
    view.setFloat32(36, slot.u1, true);
    view.setFloat32(40, slot.v0, true);
    view.setFloat32(44, slot.v1, true);
    new Uint16Array(out, H3DR_HEADER_BYTES, pixels.length).set(pixels);
    return out;
};

const samplesToImageChannels = (
    raw: Uint8Array,
    width: number,
    height: number,
    spp: number,
    bps: number,
    photometric: number
): { channels: 3 | 4; pixels: Uint8Array } => {
    const channels: 3 | 4 = spp >= 4 ? 4 : 3;
    const out = new Uint8Array(width * height * channels);
    const bytesPerSample = bps === 16 ? 2 : 1;
    const pixelCount = width * height;
    const invertGray = spp === 1 && photometric === 0;
    const readSample = (idx: number) => {
        if (bytesPerSample === 2) {
            return raw[idx * 2 + 1]; // scale uint16 -> uint8 top byte
        }
        return raw[idx] ?? 0;
    };

    for (let p = 0; p < pixelCount; p++) {
        const src = p * spp;
        const dst = p * channels;
        if (spp === 1) {
            const v = invertGray ? 255 - readSample(src) : readSample(src);
            out[dst] = v;
            out[dst + 1] = v;
            out[dst + 2] = v;
        } else if (spp === 2) {
            const v = readSample(src);
            out[dst] = v;
            out[dst + 1] = v;
            out[dst + 2] = v;
        } else {
            out[dst] = readSample(src);
            out[dst + 1] = readSample(src + 1);
            out[dst + 2] = readSample(src + 2);
            if (channels === 4) out[dst + 3] = readSample(src + 3);
        }
    }
    return { channels, pixels: out };
};

const mergeJpegTables = (tile: Uint8Array<ArrayBuffer>, tables?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
    if (!tables || tables.length < 4 || tile.length < 4) return tile;
    // Skip splicing when tile already defines a Quantization Table (FF DB).
    for (let i = 0; i < tile.length - 1; i++) {
        if (tile[i] === 0xff && tile[i + 1] === 0xdb) return tile;
    }
    if (tables[0] === 0xff && tables[1] === 0xd8 && tables[tables.length - 2] === 0xff && tables[tables.length - 1] === 0xd9 &&
        tile[0] === 0xff && tile[1] === 0xd8) {
        const merged = new Uint8Array((tables.length - 2) + (tile.length - 2));
        merged.set(tables.subarray(0, -2), 0);
        merged.set(tile.subarray(2), tables.length - 2);
        return merged;
    }
    return tile;
};

/**
 * Package one textured planar tile into a binary glTF 2.0 quad with unlit double-sided material.
 *
 * @param slot - Tile physical bounds and sub-rectangle UVs.
 * @param imageBytes - Encoded WebP, JPEG, or PNG bytes.
 * @param mimeType - Embedded glTF image MIME type.
 * @param hasAlpha - Enable alpha mask cutout for nodata borders when alpha channel is present.
 * @returns Aligned binary GLB buffer.
 */
export const createQuadGlb = (
    slot: Pick<TileSlot, 'left' | 'right' | 'top' | 'bottom' | 'u0' | 'u1' | 'v0' | 'v1'>,
    imageBytes: Uint8Array,
    mimeType: 'image/webp' | 'image/jpeg' | 'image/png',
    hasAlpha: boolean
): ArrayBuffer => {
    const { left, right, top, bottom, u0, u1, v0, v1 } = slot;
    const binUnpaddedLen = 92 + imageBytes.length;
    const binLen = (binUnpaddedLen + 3) & ~3;
    const bin = new Uint8Array(binLen);
    const view = new DataView(bin.buffer);

    const floats = [
        left, top, 0,
        left, bottom, 0,
        right, bottom, 0,
        right, top, 0,
        u0, v0,
        u0, v1,
        u1, v1,
        u1, v0
    ];
    for (let i = 0; i < floats.length; i++) view.setFloat32(i * 4, floats[i], true);
    const indices = [0, 1, 2, 0, 2, 3];
    for (let i = 0; i < indices.length; i++) view.setUint16(80 + i * 2, indices[i], true);
    bin.set(imageBytes, 92);

    const isWebp = mimeType === 'image/webp';
    const extensionsUsed = isWebp ? ['KHR_materials_unlit', 'EXT_texture_webp'] : ['KHR_materials_unlit'];
    const gltf = {
        asset: { version: '2.0' },
        extensionsUsed,
        ...(isWebp ? { extensionsRequired: ['EXT_texture_webp'] } : {}),
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
        buffers: [{ byteLength: binLen }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 48 },
            { buffer: 0, byteOffset: 48, byteLength: 32 },
            { buffer: 0, byteOffset: 80, byteLength: 12 },
            { buffer: 0, byteOffset: 92, byteLength: imageBytes.length }
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [left, bottom, 0], max: [right, top, 0] },
            { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
            { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }
        ],
        images: [{ bufferView: 3, mimeType }],
        textures: [isWebp ? { sampler: 0, extensions: { EXT_texture_webp: { source: 0 } } } : { sampler: 0, source: 0 }],
        samplers: [{ wrapS: 33071, wrapT: 33071, magFilter: 9728, minFilter: 9987 }],
        materials: [{
            doubleSided: true,
            ...(hasAlpha ? { alphaMode: 'MASK', alphaCutoff: 0.5 } : {}),
            extensions: { KHR_materials_unlit: {} },
            pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 }
        }]
    };

    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonLen = (jsonBytes.length + 3) & ~3;
    const totalLen = 28 + jsonLen + binLen;
    const out = new Uint8Array(totalLen);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, 0x46546c67, true); // 'glTF'
    outView.setUint32(4, 2, true);
    outView.setUint32(8, totalLen, true);
    outView.setUint32(12, jsonLen, true);
    outView.setUint32(16, 0x4e4f534a, true); // 'JSON'
    out.set(jsonBytes, 20);
    for (let i = jsonBytes.length; i < jsonLen; i++) out[20 + i] = 0x20;
    const binHeaderOff = 20 + jsonLen;
    outView.setUint32(binHeaderOff, binLen, true);
    outView.setUint32(binHeaderOff + 4, 0x004e4942, true); // 'BIN\0'
    out.set(bin, binHeaderOff + 8);
    return out.buffer;
};

const boxForRect = (left: number, right: number, top: number, bottom: number, eps: number): TileBoundingVolumeJson => ({
    box: [
        (left + right) / 2, 0, (top + bottom) / 2,
        Math.max(1e-6, (right - left) / 2), 0, 0,
        0, eps, 0,
        0, 0, Math.max(1e-6, (top - bottom) / 2)
    ]
});

const readGeoKeyValue = (keys: number[] | undefined, targetKeyId: number): number | undefined => {
    if (!keys || keys.length < 4) return undefined;
    const keyCount = keys[3];
    for (let i = 0; i < keyCount && 4 + i * 4 + 3 < keys.length; i++) {
        const keyId = keys[4 + i * 4];
        const tiffTag = keys[4 + i * 4 + 1];
        const valOffset = keys[4 + i * 4 + 3];
        if (tiffTag === 0 && keyId === targetKeyId) return valOffset;
    }
    return undefined;
};

const describeGeoCrs = (ifd: TiffIfd): string | undefined => {
    const projected = readGeoKeyValue(ifd.geoKeys, 3072);
    if (projected && projected !== 32767) return `EPSG:${projected}`;
    const geographic = readGeoKeyValue(ifd.geoKeys, 2048);
    if (geographic && geographic !== 32767) return `EPSG:${geographic}`;
    const modelType = readGeoKeyValue(ifd.geoKeys, 1024);
    if (modelType === 1) return 'Projected';
    if (modelType === 2) return 'Geographic';
    if (modelType === 3) return 'Geocentric';
    return undefined;
};

const describeTiffCompression = (code: number): string => {
    switch (code) {
        case 1: return 'Uncompressed';
        case 5: return 'LZW';
        case 6:
        case 7: return 'JPEG';
        case 8:
        case 32946: return 'Deflate';
        case 32773: return 'PackBits';
        case 50001: return 'WebP';
        default: return `TIFF #${code}`;
    }
};

/**
 * Build virtual heritage-2d 3D Tiles tree from COG/GeoTIFF overview pyramid.
 *
 * @param levels - Parsed TIFF IFDs ordered finest-first.
 * @param gsdMeters - Ground sample distance in meters per pixel.
 * @param fileBytes - Total byte size of the source TIFF/COG file.
 * @param bigTiff - Whether the TIFF container uses 64-bit BigTIFF offsets.
 * @returns Tileset JSON and lookup map of tile slots.
 */
const buildTilesetFromLevels = (levels: TiffIfd[], gsdMeters: number, fileBytes: number, bigTiff: boolean) => {
    const fullW = levels[0].width;
    const fullH = levels[0].height;
    const eps = Math.max(0.001, 0.5 * gsdMeters);
    const slots = new Map<string, TileSlot>();

    const levelGrids: TileSlot[][][] = levels.map((ifd, levelIndex) => {
        const scale = fullW / ifd.width;
        const geometricError = levelIndex === 0 ? 0 : scale * gsdMeters;
        const tileW = ifd.isTiled ? ifd.tileWidth : Math.min(STRIP_CHUNK_MAX_WIDTH, ifd.width);
        const stripsPerBand = ifd.isTiled ? 1 : Math.max(1, Math.floor(STRIP_BAND_MAX_ROWS / ifd.rowsPerStrip));
        const tileH = ifd.isTiled ? ifd.tileHeight : Math.min(ifd.height, stripsPerBand * ifd.rowsPerStrip);
        const cols = Math.ceil(ifd.width / tileW);
        const rows = Math.ceil(ifd.height / tileH);
        const grid: TileSlot[][] = [];

        for (let ty = 0; ty < rows; ty++) {
            const rowSlots: TileSlot[] = [];
            const y0 = ty * tileH;
            const y1 = Math.min(ifd.height, y0 + tileH);
            const validH = y1 - y0;
            const texH = ifd.isTiled ? ifd.tileHeight : validH;
            const top = (0.5 - y0 / ifd.height) * fullH * gsdMeters;
            const bottom = (0.5 - y1 / ifd.height) * fullH * gsdMeters;

            for (let tx = 0; tx < cols; tx++) {
                const x0 = tx * tileW;
                const x1 = Math.min(ifd.width, x0 + tileW);
                const validW = x1 - x0;
                const texW = ifd.isTiled ? ifd.tileWidth : validW;
                const left = (x0 / ifd.width - 0.5) * fullW * gsdMeters;
                const right = (x1 / ifd.width - 0.5) * fullW * gsdMeters;
                const slot: TileSlot = {
                    ifd,
                    levelIndex,
                    tx,
                    ty,
                    x0,
                    y0,
                    validW,
                    validH,
                    texW,
                    texH,
                    left,
                    right,
                    top,
                    bottom,
                    u0: 0,
                    u1: validW / texW,
                    v0: 0,
                    v1: validH / texH,
                    geometricError
                };
                slots.set(`${levelIndex}_${tx}_${ty}`, slot);
                rowSlots.push(slot);
            }
            grid.push(rowSlots);
        }
        return grid;
    });

    const nodeFromSlot = (slot: TileSlot): TileJson => {
        const ext = isHdrFloatIfd(slot.ifd) ? 'h3hdr' : 'glb';
        const uri = `tiles/${slot.levelIndex}_${slot.tx}_${slot.ty}.${ext}`;
        const node: TileJson = {
            boundingVolume: boxForRect(slot.left, slot.right, slot.top, slot.bottom, eps),
            geometricError: slot.geometricError,
            refine: 'REPLACE',
            content: { uri }
        };
        if (slot.levelIndex > 0) {
            const parentIfd = slot.ifd;
            const uMin = slot.x0 / parentIfd.width;
            const uMax = (slot.x0 + slot.validW) / parentIfd.width;
            const vMin = slot.y0 / parentIfd.height;
            const vMax = (slot.y0 + slot.validH) / parentIfd.height;
            const childGrid = levelGrids[slot.levelIndex - 1];
            const childIfd = levels[slot.levelIndex - 1];
            const children: TileJson[] = [];
            for (const row of childGrid) {
                for (const child of row) {
                    const cx = (child.x0 + child.validW * 0.5) / childIfd.width;
                    const cy = (child.y0 + child.validH * 0.5) / childIfd.height;
                    const inX = cx >= uMin && (uMax >= 1 - 1e-9 ? cx <= uMax + 1e-9 : cx < uMax);
                    const inY = cy >= vMin && (vMax >= 1 - 1e-9 ? cy <= vMax + 1e-9 : cy < vMax);
                    if (inX && inY) children.push(nodeFromSlot(child));
                }
            }
            if (children.length) node.children = children;
        }
        return node;
    };

    const coarsestIndex = levels.length - 1;
    const coarsestNodes = levelGrids[coarsestIndex].flat().map(nodeFromSlot);
    const root: TileJson = coarsestNodes.length === 1 ? coarsestNodes[0] : {
        boundingVolume: boxForRect(-0.5 * fullW * gsdMeters, 0.5 * fullW * gsdMeters, 0.5 * fullH * gsdMeters, -0.5 * fullH * gsdMeters, eps),
        geometricError: Math.max(...coarsestNodes.map(c => c.geometricError)) * 2,
        refine: 'REPLACE',
        children: coarsestNodes
    };

    const primary = levels[0];
    const isHdr = levels.some(isHdrFloatIfd);
    const hasGeo = !!(primary.geoKeys?.length || primary.modelPixelScale?.length || primary.modelTiepoint?.length);
    const sourceFormat = hasGeo ?
        (bigTiff ? 'BigTIFF (GeoTIFF)' : 'GeoTIFF') :
        (bigTiff ? 'BigTIFF' : 'TIFF');
    const crs = describeGeoCrs(primary);
    const scale = primary.modelPixelScale;
    const tie = primary.modelTiepoint;
    const hasGeoTransform = !!(scale && scale.length >= 2 && scale[0] > 0 && scale[1] > 0 &&
        tie && tie.length >= 6 && tie.slice(0, 6).every(Number.isFinite));
    const sx = hasGeoTransform ? Math.abs(scale[0]) : 0;
    const sy = hasGeoTransform ? Math.abs(scale[1]) : 0;
    const geo = hasGeoTransform ? {
        ...(crs ? { crs } : {}),
        originX: tie[3] - tie[0] * sx,
        originY: tie[4] + tie[1] * sy,
        scaleX: sx,
        scaleY: sy
    } : undefined;
    const raster = {
        sourceFormat,
        levels: levels.length,
        ...(primary.isTiled ? { tileSize: [primary.tileWidth, primary.tileHeight] } : {}),
        fileBytes,
        bitsPerSample: primary.bitsPerSample[0] ?? 8,
        sampleFormat: primary.sampleFormat === 3 ? 'float' : (primary.sampleFormat === 2 ? 'int' : 'uint'),
        samplesPerPixel: primary.samplesPerPixel,
        compression: describeTiffCompression(primary.compression),
        colorRange: isHdr ? 'hdr' : 'sdr',
        ...(isHdr ? { colorSpace: 'linear-srgb' } : {}),
        ...(crs ? { crs } : {})
    };
    const tileset: TilesetJson = {
        asset: {
            version: '1.1',
            extras: {
                profile: 'heritage-2d',
                widthPx: fullW,
                heightPx: fullH,
                gsdMeters,
                normal: [0, -1, 0],
                up: [0, 0, 1],
                ...(geo ? { geo } : {}),
                raster,
                ...(isHdr ? { color: { range: 'hdr', space: 'linear-srgb', format: 'rgba16f' } } : {})
            }
        },
        geometricError: root.geometricError,
        root
    };
    return { tileset, slots };
};

let cogProviderCounter = 0;

/**
 * Seekable COG / GeoTIFF resource provider synthesizing a heritage-2d 3D Tiles tree from range reads.
 */
export class CogResourceProvider implements TileResourceProvider {
    readonly tilesetUrl: string;

    private readonly id = ++cogProviderCounter;

    private readonly bandCache = new Map<string, Promise<Uint8Array>>();

    private readonly hdrBandCache = new Map<string, Promise<Uint16Array>>();

    private constructor(
        private readonly sourceUrl: string,
        private readonly cacheIdentity: string,
        private readonly reader: ByteRangeReader,
        private readonly tileset: TilesetJson,
        private readonly slots: Map<string, TileSlot>,
        private readonly revokeSourceUrl: boolean
    ) {
        this.tilesetUrl = `cog://${this.id}/tileset.json`;
    }

    /**
     * Inspect TIFF/BigTIFF headers and prepare a hierarchical 2D tileset provider.
     *
     * @param file - Seekable local Blob or Range-capable HTTP/Geoscan resource.
     * @returns Ready COG resource provider.
     */
    static async open(file: ViewerFile): Promise<CogResourceProvider> {
        const revokeSourceUrl = !!file.blob;
        const sourceUrl = file.blob ? URL.createObjectURL(file.blob) : file.resourceUrl ?? file.url;
        try {
            file.loadSignal?.throwIfAborted();
            const reader = await openRangeReader(file, sourceUrl, file.loadSignal);
            const { levels, gsdMeters, bigTiff } = await parseTiff(reader, file.loadSignal);
            file.loadSignal?.throwIfAborted();
            const { tileset, slots } = buildTilesetFromLevels(levels, gsdMeters, reader.size, bigTiff);
            const cacheIdentity = `${sourceUrl}\n${file.resourceVersion ?? ''}`;
            return new CogResourceProvider(sourceUrl, cacheIdentity, reader, tileset, slots, revokeSourceUrl);
        } catch (error) {
            if (revokeSourceUrl) URL.revokeObjectURL(sourceUrl);
            throw error;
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
        const match = parsed.pathname.match(/^\/tiles\/(\d+_\d+_\d+)\.(glb|h3hdr)$/);
        if (parsed.protocol !== 'cog:' || parsed.hostname !== String(this.id) || !match) {
            return new Response('Not found', { status: 404 });
        }
        const slotKey = match[1];
        const ext = match[2];
        const slot = this.slots.get(slotKey);
        if (!slot) return new Response('COG tile not found', { status: 404 });

        const wantsHdr = ext === 'h3hdr';
        if (wantsHdr !== isHdrFloatIfd(slot.ifd)) {
            return new Response('COG tile format mismatch', { status: 404 });
        }

        const contentType = wantsHdr ? 'application/x-h3d-hdr-tile' : 'model/gltf-binary';
        const cacheKey = `${this.cacheIdentity}\n${slotKey}\n${ext}`;
        const cached = readCachedTile(cacheKey);
        if (cached) return new Response(cached, { headers: { 'Content-Type': contentType } });

        const payload = wantsHdr ?
            await this.encodeSlotHdr(slot, init?.signal) :
            await this.encodeSlotGlb(slot, init?.signal);
        writeCachedTile(cacheKey, payload);
        return new Response(payload, { headers: { 'Content-Type': contentType } });
    }

    private async decodeChunkSamples(
        ifd: TiffIfd,
        encoded: Uint8Array<ArrayBuffer>,
        width: number,
        height: number,
        bps: number,
        spp = ifd.samplesPerPixel
    ): Promise<{ raw: Uint8Array; littleEndian: boolean }> {
        const bytesPerSample = bps >> 3;
        const expectedSize = width * height * spp * bytesPerSample;
        let raw: Uint8Array = await decompressTileBytes(ifd.compression, encoded, expectedSize);
        let littleEndian = ifd.littleEndian;
        if (ifd.predictor === 2) {
            unapplyHorizontalPredictor(raw, width, height, spp, bps, littleEndian);
        } else if (ifd.predictor === 3) {
            raw = unapplyFloatingPointPredictor(raw, width, height, spp, bytesPerSample);
            littleEndian = true;
        }
        return { raw, littleEndian };
    }

    private async readTiledChunkSamples(
        ifd: TiffIfd,
        slot: TileSlot,
        bps: number,
        signal?: AbortSignal
    ): Promise<{ empty: boolean; raw: Uint8Array; littleEndian: boolean }> {
        const cols = Math.ceil(ifd.width / ifd.tileWidth);
        const rows = Math.ceil(ifd.height / ifd.tileHeight);
        const tilesPerPlane = cols * rows;
        const tileIndex = slot.ty * cols + slot.tx;

        if (ifd.planarConfig === 1) {
            const offset = ifd.offsets[tileIndex];
            const byteCount = ifd.byteCounts[tileIndex];
            const rawTile = await this.reader.read(offset, offset + byteCount, signal);
            if (!byteCount || !rawTile.length) {
                return { empty: true, raw: new Uint8Array(0), littleEndian: ifd.littleEndian };
            }
            const decoded = await this.decodeChunkSamples(ifd, new Uint8Array(rawTile), ifd.tileWidth, ifd.tileHeight, bps);
            return { empty: false, ...decoded };
        }

        if (ifd.planarConfig !== 2) {
            throw new Error(`Unsupported TIFF PlanarConfiguration: ${ifd.planarConfig}`);
        }

        const spp = ifd.samplesPerPixel;
        const bytesPerSample = bps >> 3;
        const pixelCount = ifd.tileWidth * ifd.tileHeight;
        const interleaved = new Uint8Array(pixelCount * spp * bytesPerSample);
        let anyNonEmpty = false;

        await Promise.all(Array.from({ length: spp }, async (_, band) => {
            const idx = band * tilesPerPlane + tileIndex;
            const offset = ifd.offsets[idx] ?? 0;
            const byteCount = ifd.byteCounts[idx] ?? 0;
            if (!byteCount) return;
            const rawTile = await this.reader.read(offset, offset + byteCount, signal);
            if (!rawTile.length) return;
            anyNonEmpty = true;
            const { raw } = await this.decodeChunkSamples(ifd, new Uint8Array(rawTile), ifd.tileWidth, ifd.tileHeight, bps, 1);
            for (let p = 0; p < pixelCount; p++) {
                const srcOff = p * bytesPerSample;
                const dstOff = (p * spp + band) * bytesPerSample;
                for (let b = 0; b < bytesPerSample; b++) {
                    interleaved[dstOff + b] = raw[srcOff + b] ?? 0;
                }
            }
        }));

        return { empty: !anyNonEmpty, raw: interleaved, littleEndian: ifd.predictor === 3 ? true : ifd.littleEndian };
    }

    private async encodeSlotHdr(slot: TileSlot, signal?: AbortSignal): Promise<ArrayBuffer> {
        const { ifd } = slot;
        const bps = ifd.bitsPerSample[0] ?? 8;
        if (!isHdrFloatIfd(ifd)) throw new Error(`Unsupported HDR TIFF SampleFormat/BitsPerSample: ${ifd.sampleFormat}/${bps}`);

        if (ifd.isTiled) {
            const { empty, raw, littleEndian } = await this.readTiledChunkSamples(ifd, slot, bps, signal);
            if (empty) {
                const emptyPixels = new Uint16Array(slot.validW * slot.validH * 4);
                return createHdrTilePayload({ ...slot, texW: slot.validW, texH: slot.validH, u0: 0, u1: 1, v0: 0, v1: 1 }, emptyPixels, true);
            }
            const { hasAlpha, pixels } = samplesToHdrFloat16(raw, ifd.tileWidth, ifd.tileHeight, ifd.samplesPerPixel, bps, littleEndian);
            return createHdrTilePayload(slot, pixels, hasAlpha);
        }

        const bandKey = `${slot.levelIndex}:${slot.y0}:${slot.validH}`;
        let bandPromise = this.hdrBandCache.get(bandKey);
        if (!bandPromise) {
            bandPromise = this.decodeHdrStripBand(ifd, slot.y0, slot.validH, signal).catch((error) => {
                this.hdrBandCache.delete(bandKey);
                throw error;
            });
            if (this.hdrBandCache.size >= 8) this.hdrBandCache.delete(this.hdrBandCache.keys().next().value!);
            this.hdrBandCache.set(bandKey, bandPromise);
        }
        const bandRgba = await bandPromise;
        const hasAlpha = ifd.samplesPerPixel === 2 || ifd.samplesPerPixel >= 4;
        const chunk = new Uint16Array(slot.validW * slot.validH * 4);
        const srcRowWords = ifd.width * 4;
        const dstRowWords = slot.validW * 4;
        for (let y = 0; y < slot.validH; y++) {
            const s = y * srcRowWords + slot.x0 * 4;
            chunk.set(bandRgba.subarray(s, s + dstRowWords), y * dstRowWords);
        }
        return createHdrTilePayload({ ...slot, texW: slot.validW, texH: slot.validH, u0: 0, u1: 1, v0: 0, v1: 1 }, chunk, hasAlpha);
    }

    private async decodeHdrStripBand(ifd: TiffIfd, y0: number, bandHeight: number, signal?: AbortSignal): Promise<Uint16Array> {
        const bps = ifd.bitsPerSample[0] ?? 32;
        const out = new Uint16Array(ifd.width * bandHeight * 4);
        const firstStrip = Math.floor(y0 / ifd.rowsPerStrip);
        const lastStrip = Math.floor((y0 + bandHeight - 1) / ifd.rowsPerStrip);
        if (ifd.planarConfig !== 1) throw new Error('Planar stripped GeoTIFF is not supported');

        const indices = Array.from({ length: lastStrip - firstStrip + 1 }, (_, i) => firstStrip + i);
        await Promise.all(indices.map(async (stripIdx) => {
            const stripY0 = stripIdx * ifd.rowsPerStrip;
            const stripRows = Math.min(ifd.rowsPerStrip, ifd.height - stripY0);
            const offset = ifd.offsets[stripIdx];
            const count = ifd.byteCounts[stripIdx];
            const encoded = await this.reader.read(offset, offset + count, signal);
            const { raw, littleEndian } = await this.decodeChunkSamples(ifd, new Uint8Array(encoded), ifd.width, stripRows, bps);
            const { pixels } = samplesToHdrFloat16(raw, ifd.width, stripRows, ifd.samplesPerPixel, bps, littleEndian);
            out.set(pixels, (stripY0 - y0) * ifd.width * 4);
        }));
        return out;
    }

    private async encodeSlotGlb(slot: TileSlot, signal?: AbortSignal): Promise<ArrayBuffer> {
        const { ifd } = slot;
        const bps = ifd.bitsPerSample[0] ?? 8;
        if (bps !== 8 && bps !== 16) throw new Error(`Unsupported TIFF BitsPerSample: ${bps}`);

        if (ifd.isTiled) {
            if ((ifd.compression === 50001 || ifd.compression === 7 || ifd.compression === 6) && ifd.planarConfig === 1) {
                const cols = Math.ceil(ifd.width / ifd.tileWidth);
                const tileIndex = slot.ty * cols + slot.tx;
                const offset = ifd.offsets[tileIndex];
                const byteCount = ifd.byteCounts[tileIndex];
                const rawTile = await this.reader.read(offset, offset + byteCount, signal);
                if (!byteCount || !rawTile.length) {
                    const empty = new Uint8Array(slot.validW * slot.validH * 4);
                    const png = await encodePng(slot.validW, slot.validH, 4, empty);
                    return createQuadGlb({ ...slot, u0: 0, u1: 1, v0: 0, v1: 1 }, png, 'image/png', true);
                }
                if (ifd.compression === 50001) {
                    return createQuadGlb(slot, rawTile, 'image/webp', ifd.samplesPerPixel >= 4);
                }
                const jpeg = mergeJpegTables(new Uint8Array(rawTile), ifd.jpegTables);
                return createQuadGlb(slot, jpeg, 'image/jpeg', false);
            }

            const { empty, raw } = await this.readTiledChunkSamples(ifd, slot, bps, signal);
            if (empty) {
                const emptyPixels = new Uint8Array(slot.validW * slot.validH * 4);
                const png = await encodePng(slot.validW, slot.validH, 4, emptyPixels);
                return createQuadGlb({ ...slot, u0: 0, u1: 1, v0: 0, v1: 1 }, png, 'image/png', true);
            }
            const { channels, pixels } = samplesToImageChannels(raw, ifd.tileWidth, ifd.tileHeight, ifd.samplesPerPixel, bps, ifd.photometric);
            const png = await encodePng(ifd.tileWidth, ifd.tileHeight, channels, pixels);
            return createQuadGlb(slot, png, 'image/png', channels === 4);
        }

        // Stripped GeoTIFF: decode the horizontal strip band once, then slice horizontally into GPU-safe quads.
        const bandKey = `${slot.levelIndex}:${slot.y0}:${slot.validH}`;
        let bandPromise = this.bandCache.get(bandKey);
        if (!bandPromise) {
            bandPromise = this.decodeStripBand(ifd, slot.y0, slot.validH, signal).catch((error) => {
                this.bandCache.delete(bandKey);
                throw error;
            });
            if (this.bandCache.size >= 8) this.bandCache.delete(this.bandCache.keys().next().value!);
            this.bandCache.set(bandKey, bandPromise);
        }
        const bandRgba = await bandPromise;
        const channels: 3 | 4 = ifd.samplesPerPixel >= 4 ? 4 : 3;
        const chunk = new Uint8Array(slot.validW * slot.validH * channels);
        const srcRowBytes = ifd.width * channels;
        const dstRowBytes = slot.validW * channels;
        for (let y = 0; y < slot.validH; y++) {
            const s = y * srcRowBytes + slot.x0 * channels;
            chunk.set(bandRgba.subarray(s, s + dstRowBytes), y * dstRowBytes);
        }
        const png = await encodePng(slot.validW, slot.validH, channels, chunk);
        return createQuadGlb({ ...slot, u0: 0, u1: 1, v0: 0, v1: 1 }, png, 'image/png', channels === 4);
    }

    private async decodeStripBand(ifd: TiffIfd, y0: number, bandHeight: number, signal?: AbortSignal): Promise<Uint8Array> {
        const channels: 3 | 4 = ifd.samplesPerPixel >= 4 ? 4 : 3;
        const out = new Uint8Array(ifd.width * bandHeight * channels);
        const bps = ifd.bitsPerSample[0] ?? 8;
        const firstStrip = Math.floor(y0 / ifd.rowsPerStrip);
        const lastStrip = Math.floor((y0 + bandHeight - 1) / ifd.rowsPerStrip);

        if (ifd.planarConfig !== 1) throw new Error('Planar stripped GeoTIFF is not supported');

        const indices = Array.from({ length: lastStrip - firstStrip + 1 }, (_, i) => firstStrip + i);
        await Promise.all(indices.map(async (stripIdx) => {
            const stripY0 = stripIdx * ifd.rowsPerStrip;
            const stripRows = Math.min(ifd.rowsPerStrip, ifd.height - stripY0);
            const offset = ifd.offsets[stripIdx];
            const count = ifd.byteCounts[stripIdx];
            const encoded = await this.reader.read(offset, offset + count, signal);
            const { raw } = await this.decodeChunkSamples(ifd, new Uint8Array(encoded), ifd.width, stripRows, bps);
            const { pixels } = samplesToImageChannels(raw, ifd.width, stripRows, ifd.samplesPerPixel, bps, ifd.photometric);
            const destRowOffset = (stripY0 - y0) * ifd.width * channels;
            out.set(pixels, destRowOffset);
        }));
        return out;
    }

    close() {
        this.bandCache.clear();
        this.hdrBandCache.clear();
        if (this.revokeSourceUrl) URL.revokeObjectURL(this.sourceUrl);
    }
}
