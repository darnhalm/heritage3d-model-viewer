import { expect, test } from '@playwright/test';

import { CogResourceProvider } from '../src/tiles/cog-resource';
import { readOrthoRasterDetails } from '../src/tiles/ortho-profile';

const makeMinimalPngBytes = () => new Uint8Array([0x52, 0x49, 0x46, 0x46, 12, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0, 0, 0, 0]);

/** Build a minimal BigTIFF WebP COG matching Geoscan Cloud's RASTER_MAP_COG layout (1025x703 -> 513x352 -> 257x176). */
function buildSyntheticBigTiffCog(): Uint8Array {
    const webp = makeMinimalPngBytes();
    const scaleBytes = new Uint8Array(24);
    const scaleView = new DataView(scaleBytes.buffer);
    scaleView.setFloat64(0, 2e-6, true);
    scaleView.setFloat64(8, 1.07e-6, true);
    const tieBytes = new Uint8Array(48);
    const tieView = new DataView(tieBytes.buffer);
    tieView.setFloat64(24, 39.89, true);
    tieView.setFloat64(32, 57.628, true);
    const geoKeys = new Uint16Array([
        1, 1, 0, 3,
        1024, 0, 1, 2,
        1025, 0, 1, 1,
        2048, 0, 1, 4326
    ]);

    const levels = [
        { w: 1025, h: 703, tiles: 6 },
        { w: 513, h: 352, tiles: 2 },
        { w: 257, h: 176, tiles: 1 }
    ];

    const parts: Uint8Array[] = [];
    let cursor = 16; // BigTIFF header
    const alloc = (data: Uint8Array): number => {
        const off = cursor;
        parts.push(data);
        cursor += data.length;
        return off;
    };

    const offScale = alloc(scaleBytes);
    const offTie = alloc(tieBytes);
    const offKeys = alloc(new Uint8Array(geoKeys.buffer));
    const offWebp = alloc(webp);

    const makeIfdBlock = (w: number, h: number, tiles: number, offOffsets: number, offCounts: number, nextOff: number) => {
        const numEntries = 13;
        const buf = new Uint8Array(8 + numEntries * 20 + 8);
        const view = new DataView(buf.buffer);
        view.setBigUint64(0, BigInt(numEntries), true);
        let idx = 0;
        const entry = (tag: number, typ: number, cnt: number, val: bigint | number) => {
            const p = 8 + idx++ * 20;
            view.setUint16(p, tag, true);
            view.setUint16(p + 2, typ, true);
            view.setBigUint64(p + 4, BigInt(cnt), true);
            if (typ === 3 && cnt === 1) view.setUint16(p + 12, Number(val), true);
            else view.setBigUint64(p + 12, BigInt(val), true);
        };
        entry(256, 4, 1, w);
        entry(257, 4, 1, h);
        entry(259, 3, 1, 50001); // WebP
        entry(262, 3, 1, 2); // RGB
        entry(277, 3, 1, 4); // RGBA
        entry(322, 4, 1, 512);
        entry(323, 4, 1, 512);
        entry(324, 16, tiles, offOffsets);
        entry(325, 16, tiles, offCounts);
        entry(33550, 12, 3, offScale);
        entry(33922, 12, 6, offTie);
        entry(34735, 3, geoKeys.length, offKeys);
        entry(284, 3, 1, 1);
        view.setBigUint64(8 + numEntries * 20, BigInt(nextOff), true);
        return buf;
    };

    const ifdStartOffsets: number[] = [];
    for (let i = 0; i < levels.length; i++) {
        const { w, h, tiles } = levels[i];
        const offs = new BigUint64Array(tiles).fill(BigInt(offWebp));
        const cnts = new BigUint64Array(tiles).fill(BigInt(webp.length));
        const oOffs = alloc(new Uint8Array(offs.buffer));
        const oCnts = alloc(new Uint8Array(cnts.buffer));
        const dummy = makeIfdBlock(w, h, tiles, oOffs, oCnts, 0);
        const start = alloc(dummy);
        ifdStartOffsets.push(start);
        // Backfill previous IFD's nextIfdOff pointer.
        if (i > 0) {
            const prevIfd = parts[parts.length - 4];
            new DataView(prevIfd.buffer, prevIfd.byteOffset, prevIfd.byteLength).setBigUint64(8 + 13 * 20, BigInt(start), true);
        }
    }

    const total = new Uint8Array(cursor);
    const hv = new DataView(total.buffer);
    hv.setUint16(0, 0x4949, false); // 'II'
    hv.setUint16(2, 43, true); // BigTIFF
    hv.setUint16(4, 8, true);
    hv.setUint16(6, 0, true);
    hv.setBigUint64(8, BigInt(ifdStartOffsets[0]), true);

    let pos = 16;
    for (const p of parts) {
        total.set(p, pos);
        pos += p.length;
    }
    return total;
}

/** Build a classic uncompressed RGB stripped GeoTIFF (32x24, 1 strip). */
function buildSyntheticStrippedTiff(): Uint8Array {
    const w = 32, h = 24;
    const pixels = new Uint8Array(w * h * 3).fill(180);
    const numEntries = 9;
    const ifdOff = 8;
    const extOff = ifdOff + 2 + numEntries * 12 + 4;
    const bpsOff = extOff;
    const pixOff = bpsOff + 6;
    const total = new Uint8Array(pixOff + pixels.length);
    const view = new DataView(total.buffer);
    view.setUint16(0, 0x4949, false);
    view.setUint16(2, 42, true);
    view.setUint32(4, ifdOff, true);
    view.setUint16(ifdOff, numEntries, true);
    const entries: [number, number, number, number][] = [
        [256, 4, 1, w],
        [257, 4, 1, h],
        [258, 3, 3, bpsOff],
        [259, 3, 1, 1],
        [262, 3, 1, 2],
        [273, 4, 1, pixOff],
        [277, 3, 1, 3],
        [278, 4, 1, h],
        [279, 4, 1, pixels.length]
    ];
    entries.forEach(([tag, typ, cnt, val], i) => {
        const p = ifdOff + 2 + i * 12;
        view.setUint16(p, tag, true);
        view.setUint16(p + 2, typ, true);
        view.setUint32(p + 4, cnt, true);
        if (typ === 3 && cnt === 1) view.setUint16(p + 8, val, true);
        else view.setUint32(p + 8, val, true);
    });
    view.setUint16(bpsOff, 8, true);
    view.setUint16(bpsOff + 2, 8, true);
    view.setUint16(bpsOff + 4, 8, true);
    total.set(pixels, pixOff);
    return total;
}

test('CogResourceProvider parses BigTIFF WebP COG via Range and synthesizes heritage-2d tileset', async () => {
    const cogBytes = buildSyntheticBigTiffCog();
    const originalFetch = globalThis.fetch;
    const rangeCalls: string[] = [];
    globalThis.fetch = async (_input, init) => {
        if ((init?.method ?? 'GET') === 'HEAD') {
            return new Response(null, { status: 200, headers: { 'content-length': String(cogBytes.length) } });
        }
        const range = new Headers(init?.headers).get('range')!;
        rangeCalls.push(range);
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(s), end = Math.min(Number(e), cogBytes.length - 1);
        return new Response(cogBytes.slice(start, end + 1), {
            status: 206,
            headers: { 'content-range': `bytes ${start}-${end}/${cogBytes.length}` }
        });
    };

    try {
        const provider = await CogResourceProvider.open({ url: 'https://example.test/tileset.cog.tif' });
        const tilesetResp = await provider.fetch(provider.tilesetUrl);
        const tileset = await tilesetResp.json();
        expect(tileset.asset.extras.profile).toBe('heritage-2d');
        expect(tileset.asset.extras.widthPx).toBe(1025);
        expect(tileset.asset.extras.heightPx).toBe(703);
        expect(tileset.asset.extras.gsdMeters).toBeGreaterThan(0.11);
        expect(tileset.asset.extras.gsdMeters).toBeLessThan(0.13);
        expect(tileset.asset.extras.geo).toEqual({
            crs: 'EPSG:4326',
            originX: 39.89,
            originY: 57.628,
            scaleX: 2e-6,
            scaleY: 1.07e-6
        });
        expect(readOrthoRasterDetails(tileset.asset.extras)).toMatchObject({
            widthPx: 1025,
            heightPx: 703,
            levels: 3,
            tileSize: [512, 512],
            fileBytes: cogBytes.length,
            bitsPerSample: 8,
            sampleFormat: 'uint',
            samplesPerPixel: 4,
            compression: 'WebP',
            colorRange: 'sdr',
            crs: 'EPSG:4326',
            sourceFormat: 'BigTIFF (GeoTIFF)'
        });
        expect(tileset.root.content.uri).toBe('tiles/2_0_0.glb');
        expect(tileset.root.children.length).toBe(2);
        expect(tileset.root.children[0].children.length).toBe(4);
        expect(tileset.root.children[1].children.length).toBe(2);

        // Fetch full-res edge tile (0_2_1) and verify valid GLB + EXT_texture_webp + partial UV clip.
        const edgeUrl = provider.resolve('tiles/0_2_1.glb', provider.tilesetUrl);
        const edgeResp = await provider.fetch(edgeUrl);
        expect(edgeResp.ok).toBe(true);
        const glb = new Uint8Array(await edgeResp.arrayBuffer());
        const dv = new DataView(glb.buffer);
        expect(dv.getUint32(0, true)).toBe(0x46546c67); // glTF
        const jsonLen = dv.getUint32(12, true);
        const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
        expect(gltf.extensionsRequired).toContain('EXT_texture_webp');
        expect(gltf.images[0].mimeType).toBe('image/webp');
        // Rightmost column has 1025 - 1024 = 1 valid pixel out of 512; check u1 ~= 1/512.
        const binOff = 20 + jsonLen + 8;
        const binView = new DataView(glb.buffer, binOff);
        expect(binView.getFloat32(48 + 16, true)).toBeCloseTo(1 / 512, 5);
        expect(rangeCalls.length).toBe(1); // Header + all tiles fit in single 128 KiB prefetch!
        provider.close();
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('CogResourceProvider opens classic stripped uncompressed GeoTIFF Blob as PNG GLB', async () => {
    const tiffBytes = buildSyntheticStrippedTiff();
    const blob = new Blob([tiffBytes]);
    const provider = await CogResourceProvider.open({ url: 'blob:test', filename: 'strip.tif', blob });
    const tileset = await (await provider.fetch(provider.tilesetUrl)).json();
    expect(tileset.asset.extras.widthPx).toBe(32);
    expect(tileset.asset.extras.heightPx).toBe(24);
    const tileResp = await provider.fetch(provider.resolve(tileset.root.content.uri, provider.tilesetUrl));
    expect(tileResp.ok).toBe(true);
    const glb = new Uint8Array(await tileResp.arrayBuffer());
    const dv = new DataView(glb.buffer);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    const jsonLen = dv.getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
    expect(gltf.images[0].mimeType).toBe('image/png');
    provider.close();
});

test('CogResourceProvider opens float32 IEEEFP GeoTIFF as linear RGBA16F .h3hdr HDR tile', async () => {
    const w = 4, h = 2, spp = 3;
    const pixels = new Float32Array(w * h * spp);
    // Pixel 0: bright HDR emitter (2.5, 0.25, 0.5)
    pixels[0] = 2.5;
    pixels[1] = 0.25;
    pixels[2] = 0.5;
    // Pixel 1: negative / NaN noise sanitized to 0
    pixels[3] = -0.75;
    pixels[4] = Number.NaN;
    pixels[5] = 4.0;

    const pixelBytes = new Uint8Array(pixels.buffer);
    const bpsOff = 8 + 2 + 12 * 12 + 4;
    const pixelOff = bpsOff + 6;
    const buf = new Uint8Array(pixelOff + pixelBytes.length);
    const view = new DataView(buf.buffer);
    view.setUint16(0, 0x4949, false); // 'II'
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);

    view.setUint16(8, 12, true);
    let idx = 0;
    const entry = (tag: number, typ: number, cnt: number, val: number) => {
        const p = 10 + idx++ * 12;
        view.setUint16(p, tag, true);
        view.setUint16(p + 2, typ, true);
        view.setUint32(p + 4, cnt, true);
        if (typ === 3 && cnt === 1) view.setUint16(p + 8, val, true);
        else view.setUint32(p + 8, val, true);
    };
    entry(256, 4, 1, w);
    entry(257, 4, 1, h);
    entry(258, 3, 3, bpsOff);
    entry(259, 3, 1, 1); // Uncompressed
    entry(262, 3, 1, 2); // RGB
    entry(273, 4, 1, pixelOff);
    entry(277, 3, 1, spp);
    entry(278, 4, 1, h);
    entry(279, 4, 1, pixelBytes.length);
    entry(284, 3, 1, 1);
    entry(317, 3, 1, 1); // Predictor 1
    entry(339, 3, 1, 3); // SampleFormat = IEEEFP
    view.setUint32(10 + 12 * 12, 0, true);
    view.setUint16(bpsOff, 32, true);
    view.setUint16(bpsOff + 2, 32, true);
    view.setUint16(bpsOff + 4, 32, true);
    buf.set(pixelBytes, pixelOff);

    const provider = await CogResourceProvider.open({
        url: 'blob:hdr-test',
        filename: 'hdr-plate.tif',
        blob: new Blob([buf])
    });
    const tileset = await (await provider.fetch(provider.tilesetUrl)).json();
    expect(tileset.asset.extras.color).toEqual({
        range: 'hdr',
        space: 'linear-srgb',
        format: 'rgba16f'
    });
    expect(readOrthoRasterDetails(tileset.asset.extras)).toMatchObject({
        widthPx: 4,
        heightPx: 2,
        levels: 1,
        fileBytes: buf.length,
        bitsPerSample: 32,
        sampleFormat: 'float',
        samplesPerPixel: 3,
        compression: 'Uncompressed',
        colorRange: 'hdr',
        colorSpace: 'linear-srgb',
        sourceFormat: 'TIFF'
    });
    expect(tileset.root.content.uri).toBe('tiles/0_0_0.h3hdr');

    const tileResp = await provider.fetch(provider.resolve(tileset.root.content.uri, provider.tilesetUrl));
    expect(tileResp.ok).toBe(true);
    const tileBuf = await tileResp.arrayBuffer();
    const header = new DataView(tileBuf);
    expect(header.getUint32(0, true)).toBe(0x48443348); // 'H3DH'
    expect(header.getUint32(4, true)).toBe(0); // no alpha flag for 3-channel RGB
    expect(header.getUint32(8, true)).toBe(4);
    expect(header.getUint32(12, true)).toBe(2);

    const rgba = new Uint16Array(tileBuf, 48);
    expect(rgba.length).toBe(4 * 2 * 4);
    expect(rgba[0]).toBe(0x4100); // 2.5 in IEEE float16
    expect(rgba[1]).toBe(0x3400); // 0.25
    expect(rgba[2]).toBe(0x3800); // 0.5
    expect(rgba[3]).toBe(0x3c00); // 1.0 opaque alpha
    expect(rgba[4]).toBe(0); // negative clamped to 0
    expect(rgba[5]).toBe(0); // NaN clamped to 0
    expect(rgba[6]).toBe(0x4400); // 4.0 in IEEE float16
    provider.close();
});

test('CogResourceProvider opens planar BigTIFF float32 HDR COG with inline 4-channel tags', async () => {
    const w = 2, h = 2, spp = 4;
    const tileW = 2, tileH = 2;
    const planeR = new Float32Array([2.5, 0.5, 1.0, 4.0]);
    const planeG = new Float32Array([0.25, 0.5, 1.0, 4.0]);
    const planeB = new Float32Array([0.5, 0.5, 1.0, 4.0]);
    const planeA = new Float32Array([1.0, 1.0, 1.0, 0.5]);
    const planes = [planeR, planeG, planeB, planeA].map(a => new Uint8Array(a.buffer));

    const offOffsets = 16;
    const offCounts = offOffsets + 4 * 8;
    const offPlanes = offCounts + 4 * 8;
    const ifdOff = offPlanes + planes.reduce((s, p) => s + p.length, 0);
    const numEntries = 13;
    const buf = new Uint8Array(ifdOff + 8 + numEntries * 20 + 8);
    const view = new DataView(buf.buffer);

    // BigTIFF header: II, version 43, offset size 8, 0, IFD0 offset.
    view.setUint16(0, 0x4949, true);
    view.setUint16(2, 43, true);
    view.setUint16(4, 8, true);
    view.setUint16(6, 0, true);
    view.setBigUint64(8, BigInt(ifdOff), true);

    let cursor = offPlanes;
    planes.forEach((plane, idx) => {
        buf.set(plane, cursor);
        view.setBigUint64(offOffsets + idx * 8, BigInt(cursor), true);
        view.setBigUint64(offCounts + idx * 8, BigInt(plane.length), true);
        cursor += plane.length;
    });

    view.setBigUint64(ifdOff, BigInt(numEntries), true);
    let i = 0;
    const entry = (tag: number, typ: number, cnt: number, val: number) => {
        const p = ifdOff + 8 + i++ * 20;
        view.setUint16(p, tag, true);
        view.setUint16(p + 2, typ, true);
        view.setBigUint64(p + 4, BigInt(cnt), true);
        if (typ === 3 && cnt === 1) view.setUint16(p + 12, val, true);
        else view.setBigUint64(p + 12, BigInt(val), true);
    };
    const inlineShorts = (tag: number, vals: [number, number, number, number]) => {
        const p = ifdOff + 8 + i++ * 20;
        view.setUint16(p, tag, true);
        view.setUint16(p + 2, 3, true);
        view.setBigUint64(p + 4, 4n, true);
        vals.forEach((v, k) => view.setUint16(p + 12 + k * 2, v, true));
    };

    entry(256, 4, 1, w);
    entry(257, 4, 1, h);
    inlineShorts(258, [32, 32, 32, 32]); // triggers > MAX_SAFE_INTEGER if read eagerly as u64
    entry(259, 3, 1, 1); // Uncompressed
    entry(262, 3, 1, 2); // RGB
    entry(277, 3, 1, spp);
    entry(284, 3, 1, 2); // PlanarConfiguration = 2 (band-separate)
    entry(317, 3, 1, 1); // Predictor 1
    entry(322, 4, 1, tileW);
    entry(323, 4, 1, tileH);
    entry(324, 16, 4, offOffsets);
    entry(325, 16, 4, offCounts);
    inlineShorts(339, [3, 3, 3, 3]); // SampleFormat = IEEEFP
    view.setBigUint64(ifdOff + 8 + numEntries * 20, 0n, true);

    const provider = await CogResourceProvider.open({
        url: 'blob:hdr-planar-test',
        filename: 'hdr-planar.cog.tif',
        blob: new Blob([buf])
    });
    const tileset = await (await provider.fetch(provider.tilesetUrl)).json();
    const tileResp = await provider.fetch(provider.resolve(tileset.root.content.uri, provider.tilesetUrl));
    expect(tileResp.ok).toBe(true);
    const rgba = new Uint16Array(await tileResp.arrayBuffer(), 48);
    expect(rgba[0]).toBe(0x4100); // 2.5 R
    expect(rgba[1]).toBe(0x3400); // 0.25 G
    expect(rgba[2]).toBe(0x3800); // 0.5 B
    expect(rgba[3]).toBe(0x3c00); // 1.0 A
    expect(rgba[12]).toBe(0x4400); // 4.0 R
    expect(rgba[15]).toBe(0x3800); // 0.5 A
    provider.close();
});
