import type { SpzModule } from '@adobe/spz';
import { serializeCompressedPly } from 'spz-js';

type DecodeRequest = {
    id: number;
    bytes: ArrayBuffer;
};

type DecodeSuccess = {
    id: number;
    ply: ArrayBuffer;
};

type DecodeFailure = {
    id: number;
    error: string;
};

type WorkerScope = {
    onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
    postMessage: (message: DecodeSuccess | DecodeFailure, transfer?: ArrayBuffer[]) => void;
};

const workerScope = self as unknown as WorkerScope;
let codecPromise: Promise<SpzModule> | null = null;

const getSpzCodec = () => {
    codecPromise ??= import('@adobe/spz').then(module => module.default());
    return codecPromise;
};

workerScope.onmessage = async ({ data }: MessageEvent<DecodeRequest>) => {
    try {
        const spz = await getSpzCodec();
        const cloud = spz.loadSpzFromBuffer(new Uint8Array(data.bytes), { to: spz.CoordinateSystem.RDF });
        if (!cloud || !Number.isFinite(cloud.numPoints) || cloud.numPoints <= 0) {
            throw new Error('Failed to decode SPZ stream: empty or unrecognized payload');
        }
        const ply = serializeCompressedPly(cloud);
        const out = ply.slice().buffer;
        workerScope.postMessage({ id: data.id, ply: out }, [out]);
    } catch (error) {
        workerScope.postMessage({
            id: data.id,
            error: error instanceof Error ? error.message : String(error)
        });
    }
};
