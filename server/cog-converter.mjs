/**
 * Local-only COG / 2D / HDR raster inspection and conversion handler for `server/dev.mjs`.
 * Powered by streaming `libvips` (`vips`, `vipsheader`) + zero-copy Node.js TIFF/GeoTIFF IFD tools.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const htmlPath = fileURLToPath(new URL('./cog-converter.html', import.meta.url));
const MIME_TYPES = {
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.geotiff': 'image/tiff',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp'
};
const EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

async function resolveBinary(name) {
    for (const dir of EXTRA_BIN_DIRS) {
        const candidate = path.join(dir, name);
        try {
            await access(candidate);
            return candidate;
        } catch { }
    }
    try {
        const { stdout } = await execFileAsync('which', [name], { timeout: 3000 });
        return stdout.trim() || null;
    } catch {
        return null;
    }
}

async function readToolVersion(bin) {
    if (!bin) return null;
    try {
        const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 5000 });
        return stdout.trim().split('\n')[0] || '';
    } catch {
        return null;
    }
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) throw new Error('Request body too large');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res, status, data) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
}

function readU64(view, offset, le) {
    return Number(view.getBigUint64(offset, le));
}

async function readFileSlice(fh, offset, length) {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
}

function decodeNumbers(buf, type, count, le) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out = [];
    for (let i = 0; i < count; i++) {
        switch (type) {
            case 1: case 7: out.push(view.getUint8(i)); break;
            case 3: out.push(view.getUint16(i * 2, le)); break;
            case 4: out.push(view.getUint32(i * 4, le)); break;
            case 12: out.push(view.getFloat64(i * 8, le)); break;
            case 16: case 18: out.push(readU64(view, i * 8, le)); break;
            default: out.push(0);
        }
    }
    return out;
}

function compressionName(code) {
    switch (code) {
        case 1: return 'Uncompressed';
        case 5: return 'LZW';
        case 6: case 7: return 'JPEG';
        case 8: case 32946: return 'Deflate';
        case 32773: return 'PackBits';
        case 50001: return 'WebP';
        default: return code ? `TIFF #${code}` : '';
    }
}

async function inspectTiffHeaders(filePath, fileSize) {
    const fh = await open(filePath, 'r');
    try {
        const head = await readFileSlice(fh, 0, Math.min(16, fileSize));
        if (head.length < 8) return null;
        const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const bom = hv.getUint16(0, false);
        if (bom !== 0x4949 && bom !== 0x4d4d) return null;
        const le = bom === 0x4949;
        const magic = hv.getUint16(2, le);
        if (magic !== 42 && magic !== 43) return null;
        const bigTiff = magic === 43;
        const ifd0Off = bigTiff ? readU64(hv, 8, le) : hv.getUint32(4, le);
        const entrySize = bigTiff ? 20 : 12;
        const inlineLimit = bigTiff ? 8 : 4;

        const readIfd = async (off) => {
            const cntBuf = await readFileSlice(fh, off, bigTiff ? 8 : 2);
            const cv = new DataView(cntBuf.buffer, cntBuf.byteOffset, cntBuf.byteLength);
            const count = bigTiff ? readU64(cv, 0, le) : cv.getUint16(0, le);
            if (!count || count > 4096) return null;
            const tableStart = off + (bigTiff ? 8 : 2);
            const tableBuf = await readFileSlice(fh, tableStart, count * entrySize + (bigTiff ? 8 : 4));
            const tv = new DataView(tableBuf.buffer, tableBuf.byteOffset, tableBuf.byteLength);
            const tags = new Map();
            for (let i = 0; i < count; i++) {
                const p = i * entrySize;
                const tag = tv.getUint16(p, le);
                const type = tv.getUint16(p + 2, le);
                const tCount = bigTiff ? readU64(tv, p + 4, le) : tv.getUint32(p + 4, le);
                const valOff = p + (bigTiff ? 12 : 8);
                const inline = tableBuf.subarray(valOff, valOff + inlineLimit);
                tags.set(tag, { type, count: tCount, inline, valOff, tv });
            }
            const nextOff = bigTiff ? readU64(tv, count * entrySize, le) : tv.getUint32(count * entrySize, le);
            return { tags, nextOff };
        };

        const readTagNums = async (tags, id) => {
            const e = tags.get(id);
            if (!e || !e.count) return null;
            const sz = (TIFF_TYPE_SIZES[e.type] ?? 0) * e.count;
            if (!sz || sz > 65536) return null;
            if (sz <= inlineLimit) return decodeNumbers(e.inline.subarray(0, sz), e.type, e.count, le);
            const extOff = bigTiff ? readU64(e.tv, e.valOff, le) : e.tv.getUint32(e.valOff, le);
            const raw = await readFileSlice(fh, extOff, sz);
            return decodeNumbers(raw, e.type, e.count, le);
        };

        const first = await readIfd(ifd0Off);
        if (!first) return null;
        let levels = 1;
        let cursor = first.nextOff;
        while (cursor && cursor < fileSize && levels < 32) {
            const sub = await readIfd(cursor);
            if (!sub) break;
            levels++;
            cursor = sub.nextOff;
        }
        const subIfds = await readTagNums(first.tags, 330);
        if (levels === 1 && subIfds?.length) levels += subIfds.length;

        const [wArr, hArr, sppArr, bpsArr, sfArr, compArr, twArr, thArr, scaleArr, tieArr, geoKeys] = await Promise.all([
            readTagNums(first.tags, 256),
            readTagNums(first.tags, 257),
            readTagNums(first.tags, 277),
            readTagNums(first.tags, 258),
            readTagNums(first.tags, 339),
            readTagNums(first.tags, 259),
            readTagNums(first.tags, 322),
            readTagNums(first.tags, 323),
            readTagNums(first.tags, 33550),
            readTagNums(first.tags, 33922),
            readTagNums(first.tags, 34735)
        ]);

        let crs = '';
        if (geoKeys && geoKeys.length >= 4) {
            const keyCount = geoKeys[3];
            let proj = 0, geog = 0, model = 0;
            for (let i = 0; i < keyCount && 4 + i * 4 + 3 < geoKeys.length; i++) {
                const kId = geoKeys[4 + i * 4];
                const tTag = geoKeys[4 + i * 4 + 1];
                const vOff = geoKeys[4 + i * 4 + 3];
                if (tTag === 0) {
                    if (kId === 3072) proj = vOff;
                    if (kId === 2048) geog = vOff;
                    if (kId === 1024) model = vOff;
                }
            }
            if (proj && proj !== 32767) crs = `EPSG:${proj}`;
            else if (geog && geog !== 32767) crs = `EPSG:${geog}`;
            else if (model === 1) crs = 'Projected';
            else if (model === 2) crs = 'Geographic';
        }

        const tiled = !!(twArr?.[0] && thArr?.[0]);
        const bps = bpsArr?.[0] ?? 8;
        const sf = sfArr?.[0] ?? 1;
        return {
            bigTiff,
            width: wArr?.[0] ?? 0,
            height: hArr?.[0] ?? 0,
            bands: sppArr?.[0] ?? 1,
            bps,
            sampleFormat: sf,
            compression: compressionName(compArr?.[0] ?? 1),
            tiled,
            tileSize: tiled ? [twArr[0], thArr[0]] : null,
            overviews: Math.max(0, levels - 1),
            crs,
            gsdMeters: scaleArr && scaleArr[0] > 0 && crs !== 'EPSG:4326' ? scaleArr[0] : 0,
            scaleRaw: scaleArr ?? null,
            tieRaw: tieArr ?? null
        };
    } finally {
        await fh.close();
    }
}

/**
 * Append GeoTIFF ModelPixelScale (33550), ModelTiepoint (33922), and optional EPSG:32637 GeoKeyDirectory (34735)
 * to a TIFF/BigTIFF file by appending an updated IFD0 at EOF and updating only the header IFD0 pointer.
 */
async function patchGeoTiffMetadata(filePath, { height, gsdMeters, scaleRaw, tieRaw, addEpsg32637, addMetricKeys }) {
    const fh = await open(filePath, 'r+');
    try {
        const st = await fh.stat();
        const head = await readFileSlice(fh, 0, 16);
        const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const bom = hv.getUint16(0, false);
        const le = bom === 0x4949;
        const bigTiff = hv.getUint16(2, le) === 43;
        const ifd0Off = bigTiff ? readU64(hv, 8, le) : hv.getUint32(4, le);
        const entrySize = bigTiff ? 20 : 12;
        const inlineLimit = bigTiff ? 8 : 4;

        const cntBuf = await readFileSlice(fh, ifd0Off, bigTiff ? 8 : 2);
        const cv = new DataView(cntBuf.buffer, cntBuf.byteOffset, cntBuf.byteLength);
        const oldCount = bigTiff ? readU64(cv, 0, le) : cv.getUint16(0, le);
        const tableStart = ifd0Off + (bigTiff ? 8 : 2);
        const oldTable = await readFileSlice(fh, tableStart, oldCount * entrySize + (bigTiff ? 8 : 4));
        const tv = new DataView(oldTable.buffer, oldTable.byteOffset, oldTable.byteLength);
        const nextIfdOff = bigTiff ? readU64(tv, oldCount * entrySize, le) : tv.getUint32(oldCount * entrySize, le);

        const entries = new Map();
        for (let i = 0; i < oldCount; i++) {
            const p = i * entrySize;
            const tag = tv.getUint16(p, le);
            entries.set(tag, Buffer.from(oldTable.subarray(p, p + entrySize)));
        }

        // Align appended metadata cleanly on an 8-byte boundary.
        let cursor = Math.ceil(st.size / 8) * 8;
        const padBytes = cursor - st.size;
        const chunks = padBytes ? [Buffer.alloc(padBytes)] : [];

        const appendTagArray = (tagId, tiffType, count, payloadBuf) => {
            const dataOff = cursor;
            chunks.push(payloadBuf);
            cursor += payloadBuf.length;
            const entry = Buffer.alloc(entrySize);
            const ev = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
            ev.setUint16(0, tagId, le);
            ev.setUint16(2, tiffType, le);
            if (bigTiff) {
                ev.setBigUint64(4, BigInt(count), le);
                if (payloadBuf.length <= inlineLimit) payloadBuf.copy(entry, 12);
                else ev.setBigUint64(12, BigInt(dataOff), le);
            } else {
                ev.setUint32(4, count, le);
                if (payloadBuf.length <= inlineLimit) payloadBuf.copy(entry, 8);
                else ev.setUint32(8, dataOff, le);
            }
            entries.set(tagId, entry);
        };

        const scaleBuf = Buffer.alloc(24);
        const sv = new DataView(scaleBuf.buffer);
        if (Array.isArray(scaleRaw) && scaleRaw.length >= 2) {
            sv.setFloat64(0, scaleRaw[0], le);
            sv.setFloat64(8, scaleRaw[1], le);
            sv.setFloat64(16, scaleRaw[2] ?? 0, le);
        } else {
            sv.setFloat64(0, gsdMeters, le);
            sv.setFloat64(8, gsdMeters, le);
            sv.setFloat64(16, 0, le);
        }
        appendTagArray(33550, 12, 3, scaleBuf);

        const tieBuf = Buffer.alloc(48);
        const tieView = new DataView(tieBuf.buffer);
        if (Array.isArray(tieRaw) && tieRaw.length >= 6) {
            for (let i = 0; i < 6; i++) tieView.setFloat64(i * 8, tieRaw[i], le);
        } else {
            tieView.setFloat64(32, height * gsdMeters, le);
        }
        appendTagArray(33922, 12, 6, tieBuf);

        if (addEpsg32637) {
            entries.delete(34737);
            const keys = [
                1, 1, 0, 3,
                1024, 0, 1, 1,     // GTModelTypeGeoKey = Projected
                1025, 0, 1, 1,     // GTRasterTypeGeoKey = PixelIsArea
                3072, 0, 1, 32637  // ProjectedCSTypeGeoKey = WGS 84 / UTM 37N
            ];
            const keyBuf = Buffer.alloc(keys.length * 2);
            const kv = new DataView(keyBuf.buffer);
            keys.forEach((v, i) => kv.setUint16(i * 2, v, le));
            appendTagArray(34735, 3, keys.length, keyBuf);
        } else if (addMetricKeys) {
            entries.delete(34737);
            const keys = [
                1, 1, 0, 2,
                1025, 0, 1, 1,     // GTRasterTypeGeoKey = PixelIsArea
                3076, 0, 1, 9001   // ProjLinearUnitsGeoKey = Linear_Meter
            ];
            const keyBuf = Buffer.alloc(keys.length * 2);
            const kv = new DataView(keyBuf.buffer);
            keys.forEach((v, i) => kv.setUint16(i * 2, v, le));
            appendTagArray(34735, 3, keys.length, keyBuf);
        }

        const sortedTags = [...entries.keys()].sort((a, b) => a - b);
        const newIfdOff = cursor;
        const countHdr = Buffer.alloc(bigTiff ? 8 : 2);
        const chv = new DataView(countHdr.buffer);
        if (bigTiff) chv.setBigUint64(0, BigInt(sortedTags.length), le);
        else chv.setUint16(0, sortedTags.length, le);
        chunks.push(countHdr);
        for (const tag of sortedTags) chunks.push(entries.get(tag));

        const nextBuf = Buffer.alloc(bigTiff ? 8 : 4);
        const nv = new DataView(nextBuf.buffer);
        if (bigTiff) nv.setBigUint64(0, BigInt(nextIfdOff), le);
        else nv.setUint32(0, nextIfdOff, le);
        chunks.push(nextBuf);

        const tail = Buffer.concat(chunks);
        await fh.write(tail, 0, tail.length, st.size);

        const ptrBuf = Buffer.alloc(bigTiff ? 8 : 4);
        const pv = new DataView(ptrBuf.buffer);
        if (bigTiff) pv.setBigUint64(0, BigInt(newIfdOff), le);
        else pv.setUint32(0, newIfdOff, le);
        await fh.write(ptrBuf, 0, ptrBuf.length, bigTiff ? 8 : 4);
    } finally {
        await fh.close();
    }
}

function runProcessWithProgress(bin, args, onLog, onProgress, registerChild, env) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, env ? { stdio: ['ignore', 'pipe', 'pipe'], env } : { stdio: ['ignore', 'pipe', 'pipe'] });
        registerChild(child);
        let stderr = '';
        const handleOutput = (chunk) => {
            const text = chunk.toString('utf8');
            const matches = [...text.matchAll(/(\d{1,3})\s*%\s*complete/gi)];
            if (matches.length) {
                const pct = Number(matches[matches.length - 1][1]);
                if (Number.isFinite(pct)) onProgress(pct);
            }
            const clean = text.replace(/[^\r\n]*\r/g, '').trim();
            if (clean && !/% complete|done in/i.test(clean)) onLog(clean);
        };
        child.stdout.on('data', handleOutput);
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
            handleOutput(chunk);
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            registerChild(null);
            if (signal) reject(new Error(`Отменено (${signal})`));
            else if (code !== 0) reject(new Error(stderr.trim() || `${path.basename(bin)} завершился с кодом ${code}`));
            else resolve();
        });
    });
}

export function createCogConverterHandler() {
    const jobs = [];
    const registeredFiles = new Map();
    let queueActive = false;
    let activeChild = null;
    let activeJobId = null;

    async function getTools() {
        const [vips, vipsHeader] = await Promise.all([resolveBinary('vips'), resolveBinary('vipsheader')]);
        return { vips, vipsHeader };
    }

    async function inspectRasterFile(filePath) {
        const absPath = path.resolve(filePath);
        const st = await stat(absPath);
        if (!st.isFile()) throw new Error('Указанный путь не является файлом');

        const { vipsHeader } = await getTools();
        const tiffInfo = await inspectTiffHeaders(absPath, st.size).catch(() => null);

        let width = tiffInfo?.width ?? 0;
        let height = tiffInfo?.height ?? 0;
        let bands = tiffInfo?.bands ?? 0;
        let dataType = tiffInfo ?
            (tiffInfo.sampleFormat === 3 ? `${tiffInfo.bps}-bit float` : `${tiffInfo.bps}-bit uint`) : '';
        let hasIcc = false;
        let iccName = '';

        if (vipsHeader) {
            try {
                const { stdout } = await execFileAsync(vipsHeader, ['-a', absPath], { timeout: 10000 });
                const getField = (name) => stdout.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1]?.trim() ?? '';
                if (!width) width = Number(getField('width')) || 0;
                if (!height) height = Number(getField('height')) || 0;
                if (!bands) bands = Number(getField('bands')) || 0;
                const vfmt = getField('format');
                if (!dataType && vfmt) dataType = vfmt;
                hasIcc = /^icc-profile-data:/m.test(stdout);
                const iccBytes = stdout.match(/^icc-profile-data:.*?\((\d+)\s*bytes\)/m)?.[1];
                if (hasIcc) iccName = iccBytes ? `ICC (${iccBytes} B)` : 'ICC профиль';
            } catch { }
        }

        return {
            name: path.basename(absPath),
            path: absPath,
            sizeBytes: st.size,
            width,
            height,
            bands,
            dataType,
            compression: tiffInfo?.compression ?? '',
            tiled: tiffInfo?.tiled ?? false,
            overviews: tiffInfo?.overviews ?? 0,
            isCog: !!(tiffInfo?.tiled && tiffInfo.overviews > 0),
            crs: tiffInfo?.crs ?? '',
            gsdMeters: tiffInfo?.gsdMeters ?? 0,
            scaleRaw: tiffInfo?.scaleRaw ?? null,
            tieRaw: tiffInfo?.tieRaw ?? null,
            hasIcc,
            iccName
        };
    }

    async function pickPaths(mode) {
        const script = mode === 'folder' ?
            'POSIX path of (choose folder with prompt "Выберите папку для сохранения COG")' :
            [
                'set picked to choose file with prompt "Выберите растровые файлы (.tif, .tiff, .png, .jpg, .webp, .exr)" with multiple selections allowed',
                'set outLines to {}',
                'repeat with itemRef in picked',
                '    set end of outLines to POSIX path of itemRef',
                'end repeat',
                'set AppleScript\'s text item delimiters to linefeed',
                'return outLines as text'
            ].join('\n');
        try {
            const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 120000 });
            return stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        } catch (err) {
            if (String(err.stderr || err.message).includes('-128')) return [];
            throw err;
        }
    }

    function appendLog(job, line) {
        const clean = String(line || '').trim();
        if (!clean) return;
        job.log = job.log ? `${job.log}\n${clean}`.split('\n').slice(-18).join('\n') : clean;
    }

    async function executeJob(job) {
        const { vips } = await getTools();
        if (!vips) throw new Error('vips не найден (установите: brew install vips)');

        job.status = 'running';
        job.stage = 'анализ';
        job.progress = 1;

        const info = await inspectRasterFile(job.inputPath);
        const { options } = job;
        const outDir = options.outputDir ? path.resolve(options.outputDir) : path.dirname(job.inputPath);
        await mkdir(outDir, { recursive: true });
        const procEnv = { ...process.env, TMPDIR: outDir };
        const stem = path.basename(job.inputPath).replace(/\.(cog\.)?(tiff?|geotiff|png|jpe?g|webp|exr)$/i, '');
        let outputPath = path.join(outDir, `${stem}.cog.tif`);
        if (outputPath === job.inputPath) {
            outputPath = path.join(outDir, `${stem}.converted.cog.tif`);
        }
        job.outputPath = outputPath;

        const tmpCastPath = path.join(outDir, `.h3d-cast-tmp-${job.id}.v`);
        const tmpOutPath = path.join(outDir, `.h3d-cog-tmp-${job.id}.tif`);

        try {
            const tiffSaveOpts = options.preset === 'painting' ?
                `tile,pyramid,tile-width=${options.tileSize},tile-height=${options.tileSize},compression=webp,Q=${options.quality},bigtiff` :
                options.preset === 'hdr' ?
                    `tile,pyramid,tile-width=${options.tileSize},tile-height=${options.tileSize},compression=deflate,predictor=float,bigtiff` :
                    `tile,pyramid,tile-width=${options.tileSize},tile-height=${options.tileSize},compression=deflate,predictor=horizontal,bigtiff`;

            const doIcc = options.convertIccToSrgb && info.hasIcc && options.preset !== 'hdr';
            const needsRgb = (options.geoscanCompat || options.forceRgb) && info.bands === 1 && options.preset !== 'hdr' && !doIcc;
            const is16Bit = /16-bit|ushort/i.test(info.dataType);
            const isFloat = /float/i.test(info.dataType);

            if (doIcc) {
                job.stage = 'ICC → sRGB + COG';
                appendLog(job, `vips icc_transform → ${path.basename(outputPath)}`);
                await runProcessWithProgress(
                    vips,
                    ['icc_transform', job.inputPath, `${tmpOutPath}[${tiffSaveOpts}]`, 'srgb', '--embedded', '--intent', 'perceptual', '--depth', options.preset === 'lossless' && is16Bit ? '16' : '8', '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = Math.min(98, pct); },
                    (child) => { activeChild = child; },
                    procEnv
                );
            } else if (options.preset === 'hdr' && !isFloat) {
                let hdrInput = job.inputPath;
                if (options.convertIccToSrgb && info.hasIcc) {
                    job.stage = 'ICC → 16-bit sRGB';
                    appendLog(job, 'Применение ICC (16-bit sRGB)...');
                    await runProcessWithProgress(
                        vips,
                        ['icc_transform', job.inputPath, tmpCastPath, 'srgb', '--embedded', '--intent', 'perceptual', '--depth', '16', '--vips-progress'],
                        line => appendLog(job, line),
                        (pct) => { job.progress = Math.min(45, pct * 0.45); },
                        (child) => { activeChild = child; },
                        procEnv
                    );
                    if (job.cancelled) throw new Error('Отменено');
                    hdrInput = tmpCastPath;
                }
                job.stage = 'linear scRGB Float32 COG';
                appendLog(job, 'Линеаризация в 32-bit float (scRGB) + HDR COG...');
                await runProcessWithProgress(
                    vips,
                    ['colourspace', hdrInput, `${tmpOutPath}[${tiffSaveOpts}]`, 'scrgb', '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = hdrInput === tmpCastPath ? 45 + pct * 0.53 : Math.min(98, pct); },
                    (child) => { activeChild = child; },
                    procEnv
                );
            } else if (needsRgb && options.preset === 'painting' && is16Bit) {
                job.stage = '16→8 bit + RGB COG';
                appendLog(job, 'Понижение 16-bit и конвертация Grayscale → RGB COG (VIPS)...');
                await runProcessWithProgress(
                    vips,
                    ['msb', job.inputPath, tmpCastPath, '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = Math.min(45, pct * 0.45); },
                    (child) => { activeChild = child; },
                    procEnv
                );
                if (job.cancelled) throw new Error('Отменено');
                await runProcessWithProgress(
                    vips,
                    ['colourspace', tmpCastPath, `${tmpOutPath}[${tiffSaveOpts}]`, 'srgb', '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = 45 + pct * 0.53; },
                    (child) => { activeChild = child; },
                    procEnv
                );
            } else if (needsRgb) {
                job.stage = 'Gray → RGB COG';
                appendLog(job, `Grayscale → 3-band sRGB ${options.preset === 'painting' ? 'WebP' : 'Deflate'} COG (vips colourspace)...`);
                await runProcessWithProgress(
                    vips,
                    ['colourspace', job.inputPath, `${tmpOutPath}[${tiffSaveOpts}]`, 'srgb', '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = Math.min(98, pct); },
                    (child) => { activeChild = child; },
                    procEnv
                );
            } else if (options.preset === 'painting' && is16Bit) {
                job.stage = '16→8 bit + WebP COG';
                appendLog(job, 'Понижение 16-bit → 8-bit WebP COG (vips msb)...');
                await runProcessWithProgress(
                    vips,
                    ['msb', job.inputPath, `${tmpOutPath}[${tiffSaveOpts}]`, '--vips-progress'],
                    line => appendLog(job, line),
                    (pct) => { job.progress = Math.min(98, pct); },
                    (child) => { activeChild = child; },
                    procEnv
                );
            } else {
                job.stage = 'сборка COG';
                const args = [
                    'tiffsave', job.inputPath, tmpOutPath,
                    '--tile', '--pyramid',
                    '--tile-width', String(options.tileSize),
                    '--tile-height', String(options.tileSize),
                    '--bigtiff', '--vips-progress'
                ];
                if (options.preset === 'painting') {
                    args.push('--compression', 'webp', '--Q', String(options.quality));
                } else if (options.preset === 'hdr') {
                    args.push('--compression', 'deflate', '--predictor', 'float');
                } else {
                    args.push('--compression', 'deflate', '--predictor', 'horizontal');
                }
                appendLog(job, `vips ${args.slice(0, 6).join(' ')} ...`);
                await runProcessWithProgress(
                    vips,
                    args,
                    line => appendLog(job, line),
                    (pct) => { job.progress = Math.min(98, pct); },
                    (child) => { activeChild = child; },
                    procEnv
                );
            }
            if (job.cancelled) throw new Error('Отменено');

            const hasSourceGeo = Array.isArray(info.scaleRaw) && info.scaleRaw.length >= 2 && Array.isArray(info.tieRaw) && info.tieRaw.length >= 6;
            const keepSourceGeo = options.scaleMode === 'keep' && hasSourceGeo;
            const needsScale = options.scaleMode !== 'keep' || (options.geoscanCompat && !info.crs);
            const needsEpsg = options.geoscanCompat && (!info.crs || info.crs === 'LOCALCS' || info.crs === 'Projected');
            if ((needsScale || needsEpsg || hasSourceGeo) && info.width > 0 && info.height > 0) {
                job.stage = 'гео-теги';
                let gsdMeters = info.gsdMeters > 0 ? info.gsdMeters : 0.001;
                if (options.scaleMode === 'widthMeters' && options.scaleValue > 0) {
                    gsdMeters = options.scaleValue / info.width;
                } else if (options.scaleMode === 'gsdMm' && options.scaleValue > 0) {
                    gsdMeters = options.scaleValue / 1000;
                }
                await patchGeoTiffMetadata(tmpOutPath, {
                    height: info.height,
                    gsdMeters,
                    scaleRaw: keepSourceGeo ? info.scaleRaw : null,
                    tieRaw: keepSourceGeo ? info.tieRaw : null,
                    addEpsg32637: needsEpsg,
                    addMetricKeys: keepSourceGeo && !needsEpsg
                });
                const gsdShown = keepSourceGeo ? info.scaleRaw[0] : gsdMeters;
                appendLog(job, `GeoTIFF метаданные: ${keepSourceGeo ? 'сохранены исходные ' : ''}GSD=${gsdShown.toFixed(6)} м/px${needsEpsg ? ', EPSG:32637' : ''}`);
            }

            await rename(tmpOutPath, outputPath);
            const outStat = await stat(outputPath);
            const token = randomUUID();
            const fileName = path.basename(outputPath);
            registeredFiles.set(token, { path: outputPath, name: fileName });

            job.outputBytes = outStat.size;
            job.viewerUrl = `/?load=${encodeURIComponent(`converter-file/${token}/${fileName}`)}`;
            job.progress = 100;
            job.stage = 'готово';
            job.status = 'done';
        } catch (err) {
            job.status = job.cancelled ? 'cancelled' : 'error';
            job.error = job.cancelled ? 'Конвертация остановлена пользователем' : (err?.message || String(err));
        } finally {
            await unlink(tmpCastPath).catch(() => {});
            await unlink(tmpOutPath).catch(() => {});
        }
    }

    async function processQueue() {
        if (queueActive) return;
        queueActive = true;
        try {
            while (true) {
                const next = jobs.find(j => j.status === 'queued');
                if (!next) break;
                activeJobId = next.id;
                // Sequential worker queue runs one heavy libvips job at a time to bound disk and CPU I/O.
                await executeJob(next);
                activeJobId = null;
                activeChild = null;
            }
        } finally {
            queueActive = false;
        }
    }

    function publicJobView(job) {
        return {
            id: job.id,
            inputName: path.basename(job.inputPath),
            inputPath: job.inputPath,
            outputPath: job.outputPath,
            outputBytes: job.outputBytes,
            viewerUrl: job.viewerUrl,
            status: job.status,
            stage: job.stage,
            progress: job.progress,
            error: job.error,
            log: job.log
        };
    }

    return async function handleConverterRequest(req, res, url) {
        if (url.pathname === '/converter' && ['GET', 'HEAD'].includes(req.method)) {
            const st = await stat(htmlPath);
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-length': String(st.size),
                'cache-control': 'no-cache'
            });
            if (req.method === 'HEAD') { res.end(); return true; }
            await pipeline(createReadStream(htmlPath), res);
            return true;
        }

        const fileMatch = url.pathname.match(/^\/converter-file\/([0-9a-f-]+)\//i);
        if (fileMatch && ['GET', 'HEAD'].includes(req.method)) {
            const entry = registeredFiles.get(fileMatch[1]);
            if (!entry) { res.writeHead(404).end(); return true; }
            const { size } = await stat(entry.path);
            let start = 0;
            let end = size - 1;
            const headers = {
                'content-type': MIME_TYPES[path.extname(entry.path).toLowerCase()] ?? 'application/octet-stream',
                'cache-control': 'no-cache',
                'accept-ranges': 'bytes'
            };
            if (req.headers.range) {
                const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
                if (range && (range[1] || range[2])) {
                    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
                    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
                } else start = size;
                if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
                    res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
                    return true;
                }
                headers['content-range'] = `bytes ${start}-${end}/${size}`;
            }
            headers['content-length'] = String(Math.max(0, end - start + 1));
            res.writeHead(req.headers.range ? 206 : 200, headers);
            if (req.method === 'HEAD' || !size) { res.end(); return true; }
            await pipeline(createReadStream(entry.path, { start, end }), res);
            return true;
        }

        if (url.pathname === '/api/converter/env' && req.method === 'GET') {
            const { vips, vipsHeader } = await getTools();
            const vipsVersion = await readToolVersion(vips);
            sendJson(res, 200, { vips: !!(vips && vipsHeader), vipsVersion });
            return true;
        }

        if (url.pathname === '/api/converter/jobs' && req.method === 'GET') {
            sendJson(res, 200, { jobs: jobs.map(publicJobView) });
            return true;
        }

        if (url.pathname === '/api/converter/pick' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const paths = await pickPaths(body.mode === 'folder' ? 'folder' : 'files');
            sendJson(res, 200, { paths });
            return true;
        }

        if (url.pathname === '/api/converter/inspect' && req.method === 'POST') {
            const body = await readJsonBody(req);
            if (!body.path || typeof body.path !== 'string') {
                sendJson(res, 400, { error: 'Missing path' });
                return true;
            }
            const info = await inspectRasterFile(body.path);
            sendJson(res, 200, info);
            return true;
        }

        if (url.pathname === '/api/converter/start' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const files = Array.isArray(body.files) ? body.files.filter(f => typeof f === 'string' && f.trim()) : [];
            if (!files.length) {
                sendJson(res, 400, { error: 'Нет файлов для конвертации' });
                return true;
            }
            const options = {
                preset: ['painting', 'lossless', 'hdr'].includes(body.preset) ? body.preset : 'painting',
                quality: Math.max(50, Math.min(100, Number(body.quality) || 95)),
                tileSize: Number(body.tileSize) === 256 ? 256 : 512,
                convertIccToSrgb: body.convertIccToSrgb !== false,
                scaleMode: ['keep', 'widthMeters', 'gsdMm'].includes(body.scaleMode) ? body.scaleMode : 'keep',
                scaleValue: Number(body.scaleValue) > 0 ? Number(body.scaleValue) : 1,
                geoscanCompat: body.geoscanCompat !== false,
                forceRgb: body.forceRgb === true,
                outputDir: typeof body.outputDir === 'string' ? body.outputDir.trim() : ''
            };
            const created = files.map((filePath) => {
                const job = {
                    id: randomUUID(),
                    inputPath: path.resolve(filePath),
                    outputPath: '',
                    outputBytes: 0,
                    viewerUrl: '',
                    status: 'queued',
                    stage: 'в очереди',
                    progress: 0,
                    error: '',
                    log: '',
                    cancelled: false,
                    options
                };
                jobs.unshift(job);
                return job;
            });
            void processQueue();
            sendJson(res, 200, { started: created.length });
            return true;
        }

        if (url.pathname === '/api/converter/cancel' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const job = jobs.find(j => j.id === body.id);
            if (job) {
                job.cancelled = true;
                if (job.status === 'queued') {
                    job.status = 'cancelled';
                    job.error = 'Отменено пользователем';
                } else if (activeJobId === job.id && activeChild) {
                    activeChild.kill('SIGTERM');
                }
            }
            sendJson(res, 200, { ok: true });
            return true;
        }

        if (url.pathname === '/api/converter/clear-finished' && req.method === 'POST') {
            for (let i = jobs.length - 1; i >= 0; i--) {
                if (['done', 'error', 'cancelled'].includes(jobs[i].status)) {
                    jobs.splice(i, 1);
                }
            }
            sendJson(res, 200, { ok: true });
            return true;
        }

        return false;
    };
}
