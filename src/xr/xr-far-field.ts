import {
    ADDRESS_CLAMP_TO_EDGE,
    ASPECT_MANUAL,
    BLEND_PREMULTIPLIED,
    CULLFACE_NONE,
    FILTER_LINEAR,
    FILTER_NEAREST,
    LAYERID_SKYBOX,
    LAYERID_WORLD,
    PIXELFORMAT_DEPTH,
    PIXELFORMAT_RGBA8,
    PROJECTION_PERSPECTIVE,
    SEMANTIC_POSITION,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    Quat,
    RenderTarget,
    ShaderMaterial,
    Texture,
    Vec3,
    type AppBase,
    type BoundingBox
} from 'playcanvas';

const FACE_RES = 768;
const DEFAULT_CUTOFF_M = 110;
const MIN_CUTOFF_M = 45;
const OVERLAP_M = 14;
const RECAPTURE_MOVE_M = 20;

// Exact PlayCanvas / OpenGL cubemap face camera rotations matching CUBEFACE_POSX..NEGZ (0..5).
const FACE_ROTATIONS: readonly Quat[] = [
    new Quat().setFromEulerAngles(0, 90, 180),   // 0: +X
    new Quat().setFromEulerAngles(0, -90, 180),  // 1: -X
    new Quat().setFromEulerAngles(90, 0, 0),     // 2: +Y
    new Quat().setFromEulerAngles(-90, 0, 0),    // 3: -Y
    new Quat().setFromEulerAngles(0, 180, 180),  // 4: +Z
    new Quat().setFromEulerAngles(0, 0, 180)     // 5: -Z
];

const farVertexGLSL = /* glsl */`
attribute vec3 vertex_position;

varying vec3 vDir;

uniform mat4 matrix_view;
uniform mat4 matrix_projection;

void main(void) {
    vDir = vertex_position.xyz;
    mat4 viewRot = matrix_view;
    viewRot[3][0] = 0.0;
    viewRot[3][1] = 0.0;
    viewRot[3][2] = 0.0;
    vec4 clip = matrix_projection * (viewRot * vec4(vertex_position, 1.0));
    // Place just in front of Skybox (w - 1e-7) and strictly behind all real opaque 3D geometry.
    clip.z = clip.w - 2.0e-6;
    gl_Position = clip;
}
`;

const farFragmentGLSL = /* glsl */`
precision highp float;

varying vec3 vDir;

uniform samplerCube uFarCubeMap;
uniform float uOpacity;

void main(void) {
    vec4 tex = textureCube(uFarCubeMap, normalize(vDir));
    if (tex.a <= 0.008) discard;
    gl_FragColor = tex * uOpacity;
}
`;

const farVertexWGSL = /* wgsl */`
attribute vertex_position: vec3f;

varying vDir: vec3f;

uniform matrix_view: mat4x4f;
uniform matrix_projection: mat4x4f;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    output.vDir = vertex_position.xyz;
    var viewRot = uniform.matrix_view;
    viewRot[3][0] = 0.0;
    viewRot[3][1] = 0.0;
    viewRot[3][2] = 0.0;
    var clip = uniform.matrix_projection * (viewRot * vec4f(vertex_position, 1.0));
    clip.z = clip.w - 2.0e-6;
    output.position = clip;
    return output;
}
`;

const farFragmentWGSL = /* wgsl */`
varying vDir: vec3f;

var uFarCubeMap: texture_cube<f32>;
var uFarCubeMapSampler: sampler;
uniform uOpacity: f32;

@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
    var output: FragmentOutput;
    let tex = textureSample(uFarCubeMap, uFarCubeMapSampler, normalize(input.vDir));
    if (tex.a <= 0.008) {
        discard;
    }
    output.color = tex * uniform.uOpacity;
    return output;
}
`;

type CaptureState = 'idle' | 'capturing' | 'ready';

/**
 * Experimental VR Far-Field Panorama Impostor (100% client-side, zero server prep).
 *
 * Captures distant 3D Tiles (`> cutoffM`) into an RGBA8 cubemap at 1 face per frame
 * (6 frames ≈ 80 ms in background with zero FPS hiccup), overlays it with premultiplied alpha
 * directly over the active HDRI skybox (so skies/HDRIs shine seamlessly through `alpha = 0`),
 * and lets `TileManager` cull far tiles beyond `cutoffM` to save GPU draw calls and eliminate
 * distant horizon aliasing on Quest 3.
 */
export class XrFarFieldImpostor {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly getHorizonTileEntities?: () => Entity[];

    private readonly setFarCullDistance?: (distanceWorld: number | null) => void;

    private initialized = false;

    private disposed = false;

    private layer: Layer | null = null;

    private cubemap: Texture | null = null;

    private depthTex: Texture | null = null;

    private faceTargets: RenderTarget[] = [];

    private captureCam: Entity | null = null;

    private boxEntity: Entity | null = null;

    private material: ShaderMaterial | null = null;

    private state: CaptureState = 'idle';

    private nextFace = 0;

    private capturedOnce = false;

    private fadeOpacity = 0;

    private readonly captureOrigin = new Vec3();

    private activeCutoffWorld: number | null = null;

    private needsRecapture = true;

    private captureCooldown = 0;

    private savedTileStates: Array<{ entity: Entity; enabled: boolean }> = [];

    private onPreRender: ((cam: unknown) => void) | null = null;

    private onPostRender: ((cam: unknown) => void) | null = null;

    constructor(
        app: AppBase,
        cameraEntity: Entity,
        getHorizonTileEntities?: () => Entity[],
        setFarCullDistance?: (distanceWorld: number | null) => void
    ) {
        this.app = app;
        this.cameraEntity = cameraEntity;
        this.getHorizonTileEntities = getHorizonTileEntities;
        this.setFarCullDistance = setFarCullDistance;
    }

    /** Request a fresh background 6-face re-capture (e.g. after teleport, haze toggle, or layer switch). */
    invalidate() {
        this.needsRecapture = true;
        this.captureCooldown = 0;
    }

    /** Disable rendering and clear any far-cull distance (called on XR session start/end or toggle off). */
    reset() {
        this.state = 'idle';
        this.nextFace = 0;
        this.capturedOnce = false;
        this.fadeOpacity = 0;
        this.needsRecapture = true;
        this.captureCooldown = 0;
        if (this.captureCam) {
            this.captureCam.enabled = false;
        }
        if (this.boxEntity) {
            this.boxEntity.enabled = false;
        }
        this.restoreSavedTiles();
        this.applyCullDistance(null);
    }

    /**
     * Per-frame update in VR. Lazy-initializes GPU resources only when `enabled` is true.
     *
     * @param enabled - Whether the experimental Far-Field Panorama option is active in VR right now.
     * @param dt - Frame delta time in seconds.
     * @param metersPerSceneUnit - Scene unit calibration (`measure.unitScale`).
     * @param bounds - Active scene bounding box.
     */
    update(enabled: boolean, dt: number, metersPerSceneUnit: number, bounds: BoundingBox) {
        if (this.disposed) return;
        if (!enabled) {
            if (this.state !== 'idle' || this.activeCutoffWorld !== null || this.boxEntity?.enabled) {
                this.reset();
            }
            return;
        }

        const units = 1 / Math.max(1e-6, metersPerSceneUnit);
        const sceneRadiusM = bounds.halfExtents.length() / units;
        // Skip small objects/statues where everything already sits within the near zone.
        if (!Number.isFinite(sceneRadiusM) || sceneRadiusM < MIN_CUTOFF_M * 1.45) {
            if (this.state !== 'idle' || this.activeCutoffWorld !== null) {
                this.reset();
            }
            return;
        }

        this.ensureInitialized();
        if (!this.captureCam || !this.boxEntity || !this.material) return;

        const cutoffM = Math.max(MIN_CUTOFF_M, Math.min(DEFAULT_CUTOFF_M, sceneRadiusM * 0.38));
        const cutoffWorld = cutoffM * units;
        const headPos = this.cameraEntity.getPosition();

        if (this.captureCooldown > 0) {
            this.captureCooldown = Math.max(0, this.captureCooldown - dt);
        }

        // Trigger background 6-face recapture if never captured, invalidated, or user walked > 20 m.
        if (this.state !== 'capturing' && this.captureCooldown <= 0) {
            const movedM = this.capturedOnce ? (headPos.distance(this.captureOrigin) / units) : Infinity;
            if (this.needsRecapture || !this.capturedOnce || movedM >= RECAPTURE_MOVE_M) {
                const horizonEntities = this.getHorizonTileEntities?.() ?? [];
                if (horizonEntities.length > 0) {
                    this.captureOrigin.copy(headPos);
                    this.state = 'capturing';
                    this.nextFace = 0;
                    this.needsRecapture = false;
                }
            }
        }

        if (this.state === 'capturing') {
            if (this.nextFace < 6) {
                const face = this.nextFace;
                const cam = this.captureCam.camera;
                if (cam) {
                    const nearWorld = Math.max(6 * units, (cutoffM - OVERLAP_M) * units);
                    const farWorld = Math.max(cutoffWorld * 4, bounds.halfExtents.length() * 6, 1500 * units);
                    cam.nearClip = nearWorld;
                    cam.farClip = farWorld;
                    cam.renderTarget = this.faceTargets[face];
                    const mainCam = this.cameraEntity.camera;
                    if (mainCam) {
                        cam.toneMapping = mainCam.toneMapping;
                    }
                }
                this.captureCam.setPosition(this.captureOrigin);
                this.captureCam.setRotation(FACE_ROTATIONS[face]);
                this.captureCam.enabled = true;
                this.nextFace++;
            } else {
                // All 6 faces rendered over the previous 6 frames.
                this.captureCam.enabled = false;
                this.capturedOnce = true;
                this.state = 'ready';
                this.captureCooldown = 0.35;
            }
        } else {
            this.captureCam.enabled = false;
        }

        if (this.capturedOnce) {
            this.fadeOpacity = Math.min(1, this.fadeOpacity + dt * 6.5);
            this.material.setParameter('uOpacity', this.fadeOpacity);
            this.boxEntity.enabled = true;
            // Cull far tiles once the far-field cubemap is opaque so there is zero pop-in.
            this.applyCullDistance(this.fadeOpacity >= 0.98 ? cutoffWorld : null);
        } else {
            this.boxEntity.enabled = false;
            this.applyCullDistance(null);
        }
    }

    private applyCullDistance(distanceWorld: number | null) {
        if (this.activeCutoffWorld === distanceWorld) return;
        this.activeCutoffWorld = distanceWorld;
        this.setFarCullDistance?.(distanceWorld);
    }

    private ensureInitialized() {
        if (this.initialized) return;
        this.initialized = true;

        const device = this.app.graphicsDevice;

        this.layer = new Layer({
            name: 'XrFarField',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        const layers = this.app.scene.layers;
        const skyboxLayer = layers.getLayerById(LAYERID_SKYBOX);
        const skyIdx = skyboxLayer ? layers.getOpaqueIndex(skyboxLayer) : -1;
        if (skyIdx >= 0) {
            layers.insertTransparent(this.layer, skyIdx + 1);
        } else {
            layers.pushTransparent(this.layer);
        }
        const mainCam = this.cameraEntity.camera;
        if (mainCam && !mainCam.layers.includes(this.layer.id)) {
            mainCam.layers = [...mainCam.layers, this.layer.id];
        }

        this.cubemap = new Texture(device, {
            name: 'XrFarFieldCubemap',
            width: FACE_RES,
            height: FACE_RES,
            format: PIXELFORMAT_RGBA8,
            cubemap: true,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });

        this.depthTex = new Texture(device, {
            name: 'XrFarFieldDepth',
            width: FACE_RES,
            height: FACE_RES,
            format: PIXELFORMAT_DEPTH,
            mipmaps: false,
            minFilter: FILTER_NEAREST,
            magFilter: FILTER_NEAREST,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });

        this.faceTargets = Array.from({ length: 6 }, (_, face) => new RenderTarget({
            colorBuffer: this.cubemap!,
            depthBuffer: this.depthTex!,
            face,
            samples: 1
        }));

        this.captureCam = new Entity('XrFarFieldCaptureCamera');
        this.captureCam.addComponent('camera', {
            projection: PROJECTION_PERSPECTIVE,
            fov: 90,
            aspectRatio: 1,
            aspectRatioMode: ASPECT_MANUAL,
            clearColor: new Color(0, 0, 0, 0),
            clearColorBuffer: true,
            clearDepthBuffer: true,
            layers: [LAYERID_WORLD],
            priority: -5
        });
        this.captureCam.enabled = false;
        this.app.root.addChild(this.captureCam);

        this.onPreRender = (cam: unknown) => {
            if (!this.captureCam?.enabled || cam !== this.captureCam.camera) return;
            this.restoreSavedTiles();
            const horizon = this.getHorizonTileEntities?.() ?? [];
            for (const entity of horizon) {
                this.savedTileStates.push({ entity, enabled: entity.enabled });
                entity.enabled = true;
            }
        };
        this.onPostRender = (cam: unknown) => {
            if (cam !== this.captureCam?.camera) return;
            this.restoreSavedTiles();
        };
        this.app.scene.on('prerender', this.onPreRender);
        this.app.scene.on('postrender', this.onPostRender);

        this.material = new ShaderMaterial({
            uniqueName: 'XrFarFieldBackdrop',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexGLSL: farVertexGLSL,
            fragmentGLSL: farFragmentGLSL,
            vertexWGSL: farVertexWGSL,
            fragmentWGSL: farFragmentWGSL
        });
        this.material.blendType = BLEND_PREMULTIPLIED;
        this.material.depthTest = true;
        this.material.depthWrite = false;
        this.material.cull = CULLFACE_NONE;
        this.material.setParameter('uFarCubeMap', this.cubemap);
        this.material.setParameter('uOpacity', 0);
        this.material.update();

        this.boxEntity = new Entity('XrFarFieldBackdropBox');
        this.boxEntity.addComponent('render', {
            type: 'box',
            material: this.material,
            layers: [this.layer.id],
            castShadows: false,
            receiveShadows: false
        });
        this.boxEntity.enabled = false;
        for (const mi of this.boxEntity.render?.meshInstances ?? []) {
            mi.cull = false;
        }
        this.app.root.addChild(this.boxEntity);
    }

    private restoreSavedTiles() {
        for (const saved of this.savedTileStates) {
            saved.entity.enabled = saved.enabled;
        }
        this.savedTileStates.length = 0;
    }

    destroy() {
        if (this.disposed) return;
        this.reset();
        this.disposed = true;
        if (this.onPreRender) {
            this.app.scene.off('prerender', this.onPreRender);
            this.onPreRender = null;
        }
        if (this.onPostRender) {
            this.app.scene.off('postrender', this.onPostRender);
            this.onPostRender = null;
        }
        this.boxEntity?.destroy();
        this.boxEntity = null;
        this.captureCam?.destroy();
        this.captureCam = null;
        this.material?.destroy();
        this.material = null;
        for (const rt of this.faceTargets) {
            rt.destroy();
        }
        this.faceTargets = [];
        this.cubemap?.destroy();
        this.cubemap = null;
        this.depthTex?.destroy();
        this.depthTex = null;
        if (this.layer) {
            const mainCam = this.cameraEntity.camera;
            if (mainCam) {
                mainCam.layers = mainCam.layers.filter(id => id !== this.layer!.id);
            }
            this.app.scene.layers.remove(this.layer);
            this.layer = null;
        }
    }
}
