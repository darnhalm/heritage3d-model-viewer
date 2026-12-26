import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    BUFFER_DYNAMIC,
    CULLFACE_NONE,
    Color,
    Entity,
    FILTER_LINEAR,
    FUNC_LESSEQUAL,
    LAYERID_WORLD,
    Mesh,
    MeshInstance,
    PIXELFORMAT_RGBA8,
    SEMANTIC_COLOR,
    SEMANTIC_POSITION,
    SEMANTIC_TEXCOORD0,
    StandardMaterial,
    Texture,
    TYPE_FLOAT32,
    TYPE_UINT8,
    Vec3,
    VertexBuffer,
    VertexFormat,
    IndexBuffer,
    INDEXFORMAT_UINT16,
    PRIMITIVE_TRIANGLES,
    type AppBase
} from 'playcanvas';

const MOTE_COUNT = 110;
const BOX_XZ_M = 6.0;
const BOX_Y_M = 3.2;
const HALF_Y_M = BOX_Y_M * 0.5;
const NEAR_FADE_MIN_M = 0.45;
const NEAR_FADE_MAX_M = 0.95;
const FAR_FADE_START_M = 2.25;
const FAR_FADE_END_M = 3.0;
const TEX_SIZE = 64;

type MoteState = {
    /** Base position in meters (toroidally wrapped around camera). */
    x: number;
    y: number;
    z: number;
    /** Drift velocity in m/s. */
    vx: number;
    vy: number;
    vz: number;
    /** Half-size in meters (~4-10 mm radius). */
    halfSizeM: number;
    /** Harmonic bobbing phase & frequency. */
    phase: number;
    freq: number;
    /** Warm tint multiplier (0.85..1.0). */
    warmth: number;
};

const wrapCentered = (value: number, center: number, span: number): number => {
    const half = span * 0.5;
    let delta = value - center;
    delta = ((delta + half) % span + span) % span - half;
    return center + delta;
};

const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-5, edge1 - edge0)));
    return t * t * (3 - 2 * t);
};

const seededRandom = (seed: number): (() => number) => {
    let s = seed | 0;
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpCamPos = new Vec3();

/**
 * Ultra-lightweight (1 single draw call, 110 micro-quads) 6DoF floating dust motes in VR.
 *
 * Motes drift in true world space inside a 6 m x 3.2 m x 6 m toroidally wrapped volume around
 * the headset, fading smoothly near the eyes (<0.45 m) and outer boundary so they enhance
 * stereoscopic depth perception inside historic interiors without popping or distracting.
 * Allocates zero GPU resources until toggled on.
 */
export class XrDustMotes {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private initialized = false;

    private disposed = false;

    private motes: MoteState[] = [];

    private timeSec = 0;

    private entity: Entity | null = null;

    private mesh: Mesh | null = null;

    private vertexBuffer: VertexBuffer | null = null;

    private vertexData: ArrayBuffer | null = null;

    private floatView: Float32Array | null = null;

    private byteView: Uint8Array | null = null;

    private texture: Texture | null = null;

    private material: StandardMaterial | null = null;

    private intensityBlend = 0;

    constructor(app: AppBase, cameraEntity: Entity) {
        this.app = app;
        this.cameraEntity = cameraEntity;
    }

    private ensureInitialized(camPosMeters: Vec3) {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

        const rand = seededRandom(20260425);
        this.motes = [];
        for (let i = 0; i < MOTE_COUNT; i++) {
            const angle = rand() * Math.PI * 2;
            const speed = 0.012 + rand() * 0.028;
            this.motes.push({
                x: camPosMeters.x + (rand() - 0.5) * BOX_XZ_M,
                y: camPosMeters.y + (rand() - 0.5) * BOX_Y_M,
                z: camPosMeters.z + (rand() - 0.5) * BOX_XZ_M,
                vx: Math.cos(angle) * speed,
                vy: (rand() - 0.35) * 0.016,
                vz: Math.sin(angle) * speed,
                halfSizeM: 0.0045 + rand() * 0.0065,
                phase: rand() * Math.PI * 2,
                freq: 0.35 + rand() * 0.55,
                warmth: 0.86 + rand() * 0.14
            });
        }

        const device = this.app.graphicsDevice;

        // Soft warm radial Gaussian glow disc (64x64).
        const canvas = document.createElement('canvas');
        canvas.width = TEX_SIZE;
        canvas.height = TEX_SIZE;
        const ctx = canvas.getContext('2d')!;
        const c = TEX_SIZE * 0.5;
        const grad = ctx.createRadialGradient(c, c, 0, c, c, c);
        grad.addColorStop(0, 'rgba(255, 250, 236, 1.0)');
        grad.addColorStop(0.32, 'rgba(255, 246, 224, 0.72)');
        grad.addColorStop(0.68, 'rgba(255, 242, 212, 0.22)');
        grad.addColorStop(1, 'rgba(255, 240, 205, 0.0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);

        this.texture = new Texture(device, {
            name: 'XrDustMoteTex',
            width: TEX_SIZE,
            height: TEX_SIZE,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        this.texture.setSource(canvas);
        this.texture.upload();

        // Interleaved vertex format: pos (3x f32 = 12B), uv (2x f32 = 8B), color (4x u8 = 4B) -> 24B/vert.
        const format = new VertexFormat(device, [
            { semantic: SEMANTIC_POSITION, components: 3, type: TYPE_FLOAT32 },
            { semantic: SEMANTIC_TEXCOORD0, components: 2, type: TYPE_FLOAT32 },
            { semantic: SEMANTIC_COLOR, components: 4, type: TYPE_UINT8, normalize: true }
        ]);

        const numVerts = MOTE_COUNT * 4;
        const numIndices = MOTE_COUNT * 6;
        this.vertexBuffer = new VertexBuffer(device, format, numVerts, { usage: BUFFER_DYNAMIC });
        this.vertexData = new ArrayBuffer(numVerts * 24);
        this.floatView = new Float32Array(this.vertexData);
        this.byteView = new Uint8Array(this.vertexData);

        // Pre-populate static UVs (offsets 3 & 4 in float32 stride 6).
        const uvs = [
            0, 0,
            1, 0,
            1, 1,
            0, 1
        ];
        for (let i = 0; i < MOTE_COUNT; i++) {
            for (let v = 0; v < 4; v++) {
                const fBase = (i * 4 + v) * 6;
                this.floatView[fBase + 3] = uvs[v * 2];
                this.floatView[fBase + 4] = uvs[v * 2 + 1];
            }
        }

        const indexBuffer = new IndexBuffer(device, INDEXFORMAT_UINT16, numIndices);
        const idx = new Uint16Array(indexBuffer.lock() as ArrayBuffer);
        for (let i = 0; i < MOTE_COUNT; i++) {
            const v0 = i * 4;
            const o = i * 6;
            idx[o] = v0;
            idx[o + 1] = v0 + 1;
            idx[o + 2] = v0 + 2;
            idx[o + 3] = v0;
            idx[o + 4] = v0 + 2;
            idx[o + 5] = v0 + 3;
        }
        indexBuffer.unlock();

        this.mesh = new Mesh(device);
        this.mesh.vertexBuffer = this.vertexBuffer;
        this.mesh.indexBuffer[0] = indexBuffer;
        this.mesh.primitive[0].type = PRIMITIVE_TRIANGLES;
        this.mesh.primitive[0].base = 0;
        this.mesh.primitive[0].count = numIndices;
        this.mesh.primitive[0].indexed = true;

        this.material = new StandardMaterial();
        this.material.name = 'XrDustMoteMat';
        this.material.useLighting = false;
        this.material.useSkybox = false;
        this.material.useFog = false;
        this.material.useTonemap = false;
        this.material.diffuse = new Color(0, 0, 0);
        this.material.emissive = new Color(1, 1, 1);
        this.material.emissiveMap = this.texture;
        this.material.emissiveVertexColor = true;
        this.material.opacityMap = this.texture;
        this.material.opacityMapChannel = 'a';
        this.material.opacityVertexColor = true;
        this.material.opacityVertexColorChannel = 'a';
        this.material.blendType = BLEND_NORMAL;
        this.material.depthTest = true;
        this.material.depthFunc = FUNC_LESSEQUAL;
        this.material.depthWrite = false;
        this.material.cull = CULLFACE_NONE;
        this.material.update();

        const mi = new MeshInstance(this.mesh, this.material);
        mi.cull = false; // Motes wrap around the active camera dynamically.

        this.entity = new Entity('XrDustMotes');
        this.entity.addComponent('render', {
            meshInstances: [mi],
            layers: [LAYERID_WORLD],
            castShadows: false,
            receiveShadows: false
        });
        this.entity.enabled = false;
        this.app.root.addChild(this.entity);
    }

    /**
     * Advance dust motes drift and update dynamic billboard mesh (1 draw call).
     *
     * @param active - True when `xr.dustMotes` is enabled in VR (outside gallery wall).
     * @param interior - True inside an enclosed room (full subtle intensity) vs outdoors (softer).
     * @param dt - Frame delta time in seconds.
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     */
    update(active: boolean, interior: boolean, dt: number, metersPerSceneUnit: number) {
        if (this.disposed) return;

        if (!active) {
            this.intensityBlend = 0;
            if (this.entity) this.entity.enabled = false;
            return;
        }

        const scale = Math.max(1e-6, metersPerSceneUnit);
        const unitsPerMeter = 1 / scale;
        const clampedDt = Math.max(0.001, Math.min(0.05, dt));
        this.timeSec += clampedDt;

        tmpCamPos.copy(this.cameraEntity.getPosition());
        const camMetersX = tmpCamPos.x * scale;
        const camMetersY = tmpCamPos.y * scale;
        const camMetersZ = tmpCamPos.z * scale;

        if (!this.initialized) {
            this.ensureInitialized(new Vec3(camMetersX, camMetersY, camMetersZ));
        }
        if (!this.entity || !this.vertexBuffer || !this.floatView || !this.byteView || !this.vertexData) return;

        // Richer museum-room presence indoors (~0.36 peak alpha), whisper-subtle outdoors (~0.16).
        const targetIntensity = interior ? 0.36 : 0.16;
        this.intensityBlend += (targetIntensity - this.intensityBlend) * Math.min(1, clampedDt * 3.0);

        tmpRight.copy(this.cameraEntity.right);
        tmpUp.copy(this.cameraEntity.up);
        const rx = tmpRight.x;
        const ry = tmpRight.y;
        const rz = tmpRight.z;
        const ux = tmpUp.x;
        const uy = tmpUp.y;
        const uz = tmpUp.z;

        const fv = this.floatView;
        const bv = this.byteView;
        const t = this.timeSec;

        for (let i = 0; i < MOTE_COUNT; i++) {
            const m = this.motes[i];
            m.x = wrapCentered(m.x + m.vx * clampedDt, camMetersX, BOX_XZ_M);
            m.y = wrapCentered(m.y + m.vy * clampedDt, camMetersY, BOX_Y_M);
            m.z = wrapCentered(m.z + m.vz * clampedDt, camMetersZ, BOX_XZ_M);

            // Organic micro-turbulence.
            const wobble = Math.sin(t * m.freq + m.phase);
            const wxM = m.x + wobble * 0.045;
            const wyM = m.y + Math.cos(t * m.freq * 0.8 + m.phase) * 0.035;
            const wzM = m.z + Math.sin(t * m.freq * 0.65 - m.phase) * 0.045;

            const dxM = wxM - camMetersX;
            const dyM = wyM - camMetersY;
            const dzM = wzM - camMetersZ;
            const distM = Math.hypot(dxM, dyM, dzM);

            // Fade smoothly near eyes and near wrap box boundary.
            const nearFade = smoothstep(NEAR_FADE_MIN_M, NEAR_FADE_MAX_M, distM);
            const farFade = 1 - smoothstep(FAR_FADE_START_M, FAR_FADE_END_M, distM);
            const yFade = 1 - smoothstep(HALF_Y_M * 0.72, HALF_Y_M, Math.abs(dyM));
            const twinkle = 0.72 + 0.28 * Math.sin(t * (m.freq * 1.35) + m.phase * 2.1);
            const alpha = Math.max(0, Math.min(1, nearFade * farFade * yFade * twinkle * this.intensityBlend));

            const cx = wxM * unitsPerMeter;
            const cy = wyM * unitsPerMeter;
            const cz = wzM * unitsPerMeter;
            const hs = m.halfSizeM * unitsPerMeter;

            const rdx = rx * hs;
            const rdy = ry * hs;
            const rdz = rz * hs;
            const udx = ux * hs;
            const udy = uy * hs;
            const udz = uz * hs;

            const cr = Math.round(255 * m.warmth);
            const cg = Math.round(248 * m.warmth);
            const cb = Math.round(232 * m.warmth);
            const ca = Math.round(alpha * 255);

            // 4 billboard corners: BL, BR, TR, TL.
            const b0 = i * 4 * 6;
            fv[b0] = cx - rdx - udx;
            fv[b0 + 1] = cy - rdy - udy;
            fv[b0 + 2] = cz - rdz - udz;

            const b1 = b0 + 6;
            fv[b1] = cx + rdx - udx;
            fv[b1 + 1] = cy + rdy - udy;
            fv[b1 + 2] = cz + rdz - udz;

            const b2 = b1 + 6;
            fv[b2] = cx + rdx + udx;
            fv[b2 + 1] = cy + rdy + udy;
            fv[b2 + 2] = cz + rdz + udz;

            const b3 = b2 + 6;
            fv[b3] = cx - rdx + udx;
            fv[b3 + 1] = cy - rdy + udy;
            fv[b3 + 2] = cz - rdz + udz;

            for (let v = 0; v < 4; v++) {
                const cByte = (i * 4 + v) * 24 + 20;
                bv[cByte] = cr;
                bv[cByte + 1] = cg;
                bv[cByte + 2] = cb;
                bv[cByte + 3] = ca;
            }
        }

        const dst = new Uint8Array(this.vertexBuffer.lock() as ArrayBuffer);
        dst.set(bv);
        this.vertexBuffer.unlock();
        this.entity.enabled = true;
    }

    hide() {
        this.intensityBlend = 0;
        if (this.entity) this.entity.enabled = false;
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.entity?.destroy();
        this.entity = null;
        this.mesh?.destroy();
        this.mesh = null;
        this.material?.destroy();
        this.material = null;
        this.texture?.destroy();
        this.texture = null;
        this.vertexBuffer = null;
        this.vertexData = null;
        this.floatView = null;
        this.byteView = null;
    }
}
