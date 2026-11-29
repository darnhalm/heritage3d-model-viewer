import { Copc } from 'copc';
import { createLazPerf } from 'laz-perf/lib/worker/index.js';

import { fetchRangeBytes } from './range-reader';

type CopcData = Awaited<ReturnType<typeof Copc.create>>;
type CopcNode = Parameters<typeof Copc.loadPointDataView>[2];

type DecodeRequest = {
    id: number;
    url: string;
    copc: CopcData;
    node: CopcNode;
    maxPoints: number;
};

type DecodeSuccess = {
    id: number;
    positions: ArrayBuffer;
    colors: ArrayBuffer;
    pointCount: number;
    min: [number, number, number];
    max: [number, number, number];
};

type DecodeFailure = { id: number; error: string };

type WorkerScope = {
    location: Location;
    onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
    postMessage: (message: DecodeSuccess | DecodeFailure, transfer?: ArrayBuffer[]) => void;
};

const workerScope = self as unknown as WorkerScope;
const lazPerf = createLazPerf({
    locateFile: () => new URL('static/lib/laz-perf/laz-perf.wasm', workerScope.location.href).href
});

workerScope.onmessage = async ({ data }: MessageEvent<DecodeRequest>) => {
    try {
        const decoder = await lazPerf;
        const getter = (begin: number, end: number) => fetchRangeBytes(data.url, begin, end);
        const view = await Copc.loadPointDataView(getter, data.copc, data.node, {
            lazPerf: decoder,
            include: ['X', 'Y', 'Z', 'Red', 'Green', 'Blue']
        });
        const sourceCount = view.pointCount;
        const stride = Math.max(1, Math.ceil(sourceCount / Math.max(1, data.maxPoints)));
        const pointCount = Math.ceil(sourceCount / stride);
        const positions = new Float32Array(pointCount * 3);
        const colors16 = new Uint16Array(pointCount * 3);
        const colors = new Uint8Array(pointCount * 4);
        const getX = view.getter('X');
        const getY = view.getter('Y');
        const getZ = view.getter('Z');
        const hasRgb = !!view.dimensions.Red && !!view.dimensions.Green && !!view.dimensions.Blue;
        const getRed = hasRgb ? view.getter('Red') : null;
        const getGreen = hasRgb ? view.getter('Green') : null;
        const getBlue = hasRgb ? view.getter('Blue') : null;
        const min: [number, number, number] = [Infinity, Infinity, Infinity];
        const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
        let maxColor = 0;

        for (let source = 0, target = 0; source < sourceCount; source += stride, target++) {
            const x = getX(source);
            const y = getY(source);
            const z = getZ(source);
            const p = target * 3;
            // COPC and 3D Tiles are Z-up, while glTF content is Y-up. TileManager applies
            // the inverse glTF→tile rotation to every content entity, so store the points
            // in glTF coordinates here: (x, y, z) -> (x, z, -y).
            const gltfX = x;
            const gltfY = z;
            const gltfZ = -y;
            positions[p] = gltfX;
            positions[p + 1] = gltfY;
            positions[p + 2] = gltfZ;
            min[0] = Math.min(min[0], gltfX); min[1] = Math.min(min[1], gltfY); min[2] = Math.min(min[2], gltfZ);
            max[0] = Math.max(max[0], gltfX); max[1] = Math.max(max[1], gltfY); max[2] = Math.max(max[2], gltfZ);
            if (hasRgb) {
                const r = getRed!(source);
                const g = getGreen!(source);
                const b = getBlue!(source);
                colors16[p] = r;
                colors16[p + 1] = g;
                colors16[p + 2] = b;
                maxColor = Math.max(maxColor, r, g, b);
            }
        }

        const divisor = maxColor > 255 ? 257 : 1;
        for (let i = 0; i < pointCount; i++) {
            const source = i * 3;
            const target = i * 4;
            colors[target] = hasRgb ? Math.min(255, Math.round(colors16[source] / divisor)) : 255;
            colors[target + 1] = hasRgb ? Math.min(255, Math.round(colors16[source + 1] / divisor)) : 255;
            colors[target + 2] = hasRgb ? Math.min(255, Math.round(colors16[source + 2] / divisor)) : 255;
            colors[target + 3] = 255;
        }

        const result: DecodeSuccess = {
            id: data.id,
            positions: positions.buffer,
            colors: colors.buffer,
            pointCount,
            min,
            max
        };
        workerScope.postMessage(result, [result.positions, result.colors]);
    } catch (error) {
        const result: DecodeFailure = {
            id: data.id,
            error: error instanceof Error ? error.message : String(error)
        };
        workerScope.postMessage(result);
    }
};
