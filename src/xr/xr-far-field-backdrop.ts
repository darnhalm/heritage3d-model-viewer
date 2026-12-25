import {
    ADDRESS_CLAMP_TO_EDGE,
    AppBase,
    CULLFACE_NONE,
    Color,
    Entity,
    FILTER_LINEAR,
    FUNC_LESSEQUAL,
    LAYERID_SKYBOX,
    LAYERID_WORLD,
    Layer,
    Mesh,
    MeshInstance,
    PIXELFORMAT_RGBA8,
    PROJECTION_PERSPECTIVE,
    RenderTarget,
    SORTMODE_NONE,
    StandardMaterial,
    Texture,
    Vec3
} from 'playcanvas';

const FACE_RES = 1024;
const MOVE_RECAPTURE_METERS = 6.5;
const REFINE_COOLDOWN_MS = 1100;
const MIN_NEW_READY_FOR_REFINE = 4;

type FaceSpec = {
    name: string;
    dir: Vec3;
    up: Vec3;
    right: Vec3;
};

const makeFace = (name: string, dir: Vec3, up: Vec3): FaceSpec => {
    const d = dir.clone().normalize();
    const u = up.clone().normalize();
    const r = new Vec3().cross(d, u).normalize();
    return { name, dir: d, up: u, right: r };
};

const FACES: readonly FaceSpec[] = [
    makeFace('px', new Vec3(1, 0, 0), new Vec3(0, 1, 0)),
    makeFace('nx', new Vec3(-1, 0, 0), new Vec3(0, 1, 0)),
    makeFace('py', new Vec3(0, 1, 0), new Vec3(0, 0, 1)),
    makeFace('ny', new Vec3(0, -1, 0), new Vec3(0, 0, -1)),
    makeFace('pz', new Vec3(0, 0, 1), new Vec3(0, 1, 0)),
    makeFace('nz', new Vec3(0, 0, -1), new Vec3(0, 1, 0))
];

type FaceBufferSet = {
    textures: Texture[];
    targets: RenderTarget[];
};

const tmpLookTarget = new Vec3();
const tmpCamPos = new Vec3();

export type FarFieldBakeProgress = {
    pending: number;
    ready: number;
};

/**
 * High-resolution (`1024x1024`, 4x MSAA) double-buffered A/B 360° Far-Field Cubemap for VR.
 *
 * Implements Monoscopic Far-Field splitting at `Z_split ≈ 60 m` (where Quest 3 binocular
 * disparity drops below ~1 pixel):
 * - Pass 1 captures all 6 faces staggered (1 face/frame = ~66 ms) from currently loaded tiles.
 * - Pass 2 progressively requests crisp distant tiles (`depth 7-9`) only while the near 3D
 *   queue is light, bakes them into the offscreen back buffer with 4x MSAA, atomically swaps
 *   all 6 faces in 1 frame, and releases those distant 3D tiles so Quest 3 VRAM stays focused
 *   on ultra-crisp 0-60 m stereo geometry.
 */
export class XrFarFieldBackdrop {
    private readonly app: AppBase;

    private readonly mainCameraEntity: Entity;

    private readonly getExteriorEntities: (origin: Vec3, nearCutoff: number, maxDepth: number) => Entity[];

    private readonly requestBakeTiles: (origin: Vec3, minRadius: number, metersPerSceneUnit: number) => FarFieldBakeProgress;

    private readonly releaseBakeProtection: () => void;

    private initialized = false;

    private disposed = false;

    private layer: Layer | null = null;

    private rootEntity: Entity | null = null;

    private faceMeshes: Mesh[] = [];

    private faceMaterials: StandardMaterial[] = [];

    private buffers: [FaceBufferSet, FaceBufferSet] | null = null;

    private frontIndex: 0 | 1 = 0;

    private captureCamEntity: Entity | null = null;

    private hooksBound = false;

    private captureFaceIndex = -1;

    private captureTargetBuffer: 0 | 1 = 0;

    private captureEntities: Entity[] = [];

    private captureOrigin = new Vec3();

    private captureSplitRadiusScene = 0;

    private tempEnabledRestore: Array<{ entity: Entity; wasEnabled: boolean }> = [];

    private _hasBackdrop = false;

    private lastSwapMs = 0;

    private lastCapturedReadyCount = 0;

    private refinedAtOrigin = false;

    constructor(
        app: AppBase,
        mainCameraEntity: Entity,
        getExteriorEntities: (origin: Vec3, nearCutoff: number, maxDepth: number) => Entity[],
        requestBakeTiles: (origin: Vec3, minRadius: number, metersPerSceneUnit: number) => FarFieldBakeProgress,
        releaseBakeProtection: () => void
    ) {
        this.app = app;
        this.mainCameraEntity = mainCameraEntity;
        this.getExteriorEntities = getExteriorEntities;
        this.requestBakeTiles = requestBakeTiles;
        this.releaseBakeProtection = releaseBakeProtection;
    }

    /** @returns True once at least one complete 6-face cubemap is ready to render. */
    get hasBackdrop(): boolean {
        return this._hasBackdrop;
    }

    private ensureInitialized() {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

        const device = this.app.graphicsDevice;
        const msaaSamples = Math.max(1, Math.min(4, device.maxSamples || 1));

        this.layer = new Layer({
            name: 'XrFarFieldBackdrop',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });

        const skyboxLayer = this.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        const skyIdx = skyboxLayer ? this.app.scene.layers.getOpaqueIndex(skyboxLayer) : -1;
        if (skyIdx >= 0) {
            this.app.scene.layers.insertOpaque(this.layer, skyIdx + 1);
        } else {
            const worldLayer = this.app.scene.layers.getLayerById(LAYERID_WORLD);
            const worldIdx = worldLayer ? this.app.scene.layers.getOpaqueIndex(worldLayer) : -1;
            if (worldIdx >= 0) {
                this.app.scene.layers.insertOpaque(this.layer, worldIdx + 1);
            } else {
                this.app.scene.layers.pushOpaque(this.layer);
            }
        }

        const cam = this.mainCameraEntity.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        const createSet = (tag: string): FaceBufferSet => {
            const textures: Texture[] = [];
            const targets: RenderTarget[] = [];
            for (let i = 0; i < FACES.length; i++) {
                const face = FACES[i];
                const tex = new Texture(device, {
                    name: `XrFarField_${tag}_${face.name}`,
                    width: FACE_RES,
                    height: FACE_RES,
                    format: PIXELFORMAT_RGBA8,
                    mipmaps: false,
                    minFilter: FILTER_LINEAR,
                    magFilter: FILTER_LINEAR,
                    addressU: ADDRESS_CLAMP_TO_EDGE,
                    addressV: ADDRESS_CLAMP_TO_EDGE
                });
                const rt = new RenderTarget({
                    name: `XrFarFieldRT_${tag}_${face.name}`,
                    colorBuffer: tex,
                    depth: true,
                    flipY: false,
                    samples: msaaSamples
                });
                textures.push(tex);
                targets.push(rt);
            }
            return { textures, targets };
        };

        this.buffers = [createSet('A'), createSet('B')];
        this.frontIndex = 0;

        this.rootEntity = new Entity('XrFarFieldBackdropRoot');
        this.rootEntity.enabled = false;
        this.app.root.addChild(this.rootEntity);

        const flipV = Boolean(device.isWebGPU);
        const vBottom = flipV ? 1 : 0;
        const vTop = flipV ? 0 : 1;

        for (let i = 0; i < FACES.length; i++) {
            const face = FACES[i];
            const bl = face.dir.clone().sub(face.right).sub(face.up);
            const br = face.dir.clone().add(face.right).sub(face.up);
            const tr = face.dir.clone().add(face.right).add(face.up);
            const tl = face.dir.clone().sub(face.right).add(face.up);

            const mesh = new Mesh(device);
            mesh.setPositions([
                bl.x, bl.y, bl.z,
                br.x, br.y, br.z,
                tr.x, tr.y, tr.z,
                tl.x, tl.y, tl.z
            ]);
            mesh.setUvs(0, [
                0, vBottom,
                1, vBottom,
                1, vTop,
                0, vTop
            ]);
            mesh.setIndices([0, 1, 2, 0, 2, 3]);
            mesh.update();
            this.faceMeshes.push(mesh);

            const mat = new StandardMaterial();
            mat.name = `XrFarFieldMat_${face.name}`;
            mat.useLighting = false;
            mat.useSkybox = false;
            mat.useFog = false;
            mat.useTonemap = false;
            mat.diffuse = new Color(0, 0, 0);
            mat.emissive = new Color(1, 1, 1);
            mat.emissiveMap = this.buffers[this.frontIndex].textures[i];
            mat.depthTest = true;
            mat.depthFunc = FUNC_LESSEQUAL;
            mat.depthWrite = false;
            mat.cull = CULLFACE_NONE;
            mat.update();
            this.faceMaterials.push(mat);

            const quadEntity = new Entity(`XrFarFieldFace_${face.name}`);
            quadEntity.addComponent('render', {
                meshInstances: [new MeshInstance(mesh, mat)],
                layers: [this.layer.id],
                castShadows: false,
                receiveShadows: false
            });
            this.rootEntity.addChild(quadEntity);
        }

        this.captureCamEntity = new Entity('XrFarFieldCaptureCam');
        this.captureCamEntity.addComponent('camera', {
            projection: PROJECTION_PERSPECTIVE,
            fov: 90,
            horizontalFov: false,
            aspectRatio: 1,
            aspectRatioMode: 1, // ASPECT_MANUAL
            nearClip: 50,
            farClip: 4000,
            clearColor: new Color(0.5, 0.5, 0.5, 1),
            clearColorBuffer: true,
            clearDepthBuffer: true,
            layers: [LAYERID_WORLD, LAYERID_SKYBOX],
            priority: -14,
            renderTarget: this.buffers[0].targets[0]
        });
        this.captureCamEntity.enabled = false;
        this.app.root.addChild(this.captureCamEntity);
    }

    private bindHooks() {
        if (this.hooksBound) return;
        this.hooksBound = true;
        this.app.on('prerender', this.onPreRender);
        this.app.on('postrender', this.onPostRender);
    }

    private unbindHooks() {
        if (!this.hooksBound) return;
        this.hooksBound = false;
        this.app.off('prerender', this.onPreRender);
        this.app.off('postrender', this.onPostRender);
    }

    private restoreTempVisibility() {
        for (let i = 0; i < this.tempEnabledRestore.length; i++) {
            const item = this.tempEnabledRestore[i];
            if (item.entity.parent) {
                item.entity.enabled = item.wasEnabled;
            }
        }
        this.tempEnabledRestore = [];
    }

    private readonly onPreRender = () => {
        if (this.disposed || this.captureFaceIndex < 0 || this.captureFaceIndex >= FACES.length ||
            !this.captureCamEntity || !this.buffers) {
            return;
        }
        const camComp = this.captureCamEntity.camera;
        const mainCam = this.mainCameraEntity.camera;
        if (!camComp) return;

        this.tempEnabledRestore = this.captureEntities.map(entity => ({
            entity,
            wasEnabled: entity.enabled
        }));
        for (let i = 0; i < this.tempEnabledRestore.length; i++) {
            this.tempEnabledRestore[i].entity.enabled = true;
        }

        const face = FACES[this.captureFaceIndex];
        // Clip cleanly at 0.88 * Z_split so near 3D geometry never doubles in the cubemap while
        // straddling boundary tiles overlap seamlessly behind Early-Z.
        const nearClip = Math.max(1, this.captureSplitRadiusScene * 0.88);
        const farClip = Math.max(nearClip + 200, mainCam?.farClip ?? 4000);
        const skyLayer = this.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        camComp.layers = skyLayer?.enabled ? [LAYERID_WORLD, LAYERID_SKYBOX] : [LAYERID_WORLD];
        if (mainCam) {
            camComp.clearColor = mainCam.clearColor;
        }
        camComp.nearClip = nearClip;
        camComp.farClip = farClip;
        camComp.renderTarget = this.buffers[this.captureTargetBuffer].targets[this.captureFaceIndex];

        this.captureCamEntity.setPosition(this.captureOrigin);
        tmpLookTarget.copy(this.captureOrigin).add(face.dir);
        this.captureCamEntity.lookAt(tmpLookTarget, face.up);
        this.captureCamEntity.enabled = true;
    };

    private readonly onPostRender = () => {
        if (this.captureFaceIndex < 0) return;
        if (this.captureCamEntity) {
            this.captureCamEntity.enabled = false;
        }
        this.restoreTempVisibility();

        this.captureFaceIndex++;
        if (this.captureFaceIndex >= FACES.length) {
            this.captureFaceIndex = -1;
            this.captureEntities = [];
            this.unbindHooks();
            this.commitCapturedBuffer();
        }
    };

    private commitCapturedBuffer() {
        if (!this.buffers) return;
        this.frontIndex = this.captureTargetBuffer;
        const textures = this.buffers[this.frontIndex].textures;
        for (let i = 0; i < this.faceMaterials.length; i++) {
            this.faceMaterials[i].emissiveMap = textures[i];
            this.faceMaterials[i].update();
        }
        this._hasBackdrop = true;
        this.lastSwapMs = performance.now();
        if (this.refinedAtOrigin) {
            this.releaseBakeProtection();
        }
    }

    private startCapture(origin: Vec3, splitRadiusScene: number, isRefinementPass: boolean) {
        if (!this.buffers) return;
        const nearCutoff = Math.max(1, splitRadiusScene * 0.84);
        const entities = this.getExteriorEntities(origin, nearCutoff, 10);
        if (entities.length === 0) return;

        this.captureOrigin.copy(origin);
        this.captureSplitRadiusScene = splitRadiusScene;
        this.captureEntities = entities;
        this.captureTargetBuffer = this._hasBackdrop ? (this.frontIndex === 0 ? 1 : 0) : 0;
        this.captureFaceIndex = 0;
        if (isRefinementPass) {
            this.refinedAtOrigin = true;
        }
        this.bindHooks();
    }

    /**
     * Invalidate captured cubemaps (e.g. on scene change or XR exit).
     */
    invalidate() {
        this.captureFaceIndex = -1;
        this._hasBackdrop = false;
        this.refinedAtOrigin = false;
        this.lastCapturedReadyCount = 0;
        this.captureEntities = [];
        if (this.captureCamEntity) this.captureCamEntity.enabled = false;
        this.restoreTempVisibility();
        this.unbindHooks();
        this.releaseBakeProtection();
        if (this.rootEntity) this.rootEntity.enabled = false;
    }

    /**
     * Update far-field cubemap visibility, progressive high-res bake, and motion re-capture.
     *
     * @param active - True when VR Far-Field mode is enabled outdoors (not in Interior / 2D).
     * @param splitRadiusMeters - Far-field split distance in meters (e.g. 60 m for Quest 3).
     * @param metersPerSceneUnit - Scene unit scale (`measure.unitScale`).
     */
    update(active: boolean, splitRadiusMeters: number, metersPerSceneUnit: number) {
        if (this.disposed) return;

        if (!active || splitRadiusMeters <= 0) {
            if (this.captureFaceIndex >= 0) {
                this.captureFaceIndex = -1;
                this.captureEntities = [];
                if (this.captureCamEntity) this.captureCamEntity.enabled = false;
                this.restoreTempVisibility();
                this.unbindHooks();
            }
            this.releaseBakeProtection();
            if (this.rootEntity) this.rootEntity.enabled = false;
            return;
        }

        this.ensureInitialized();
        if (!this.rootEntity) return;

        const scale = Math.max(1e-6, metersPerSceneUnit);
        const splitRadiusScene = splitRadiusMeters / scale;
        tmpCamPos.copy(this.mainCameraEntity.getPosition());

        const mainCam = this.mainCameraEntity.camera;
        const farClip = mainCam?.farClip ?? 4000;
        const maxHalf = Math.max(splitRadiusScene + 20, farClip * 0.50);
        const cubeHalf = Math.min(maxHalf, Math.max(splitRadiusScene * 2.5, 220));
        this.rootEntity.setPosition(tmpCamPos);
        this.rootEntity.setLocalScale(cubeHalf, cubeHalf, cubeHalf);

        const movedMeters = this._hasBackdrop ? tmpCamPos.distance(this.captureOrigin) * scale : Infinity;
        const needsInitialOrMoveCapture = this.captureFaceIndex < 0 && (
            !this._hasBackdrop ||
            movedMeters >= MOVE_RECAPTURE_METERS
        );

        if (needsInitialOrMoveCapture) {
            this.refinedAtOrigin = false;
            this.lastCapturedReadyCount = 0;
            this.startCapture(tmpCamPos, splitRadiusScene, false);
        } else if (this.captureFaceIndex < 0 && this._hasBackdrop && !this.refinedAtOrigin) {
            // Pass 2: progressively stream sharper exterior tiles (depth 7-9) while near queue is light,
            // then re-bake into the back 1024x1024 MSAA buffer and atomically swap.
            const bake = this.requestBakeTiles(this.captureOrigin, splitRadiusScene * 0.84, scale);
            const now = performance.now();
            const newlyReady = bake.ready - this.lastCapturedReadyCount;
            const cooldownOk = now - this.lastSwapMs >= REFINE_COOLDOWN_MS;
            if (cooldownOk && (bake.pending === 0 && bake.ready > this.lastCapturedReadyCount)) {
                this.lastCapturedReadyCount = bake.ready;
                this.startCapture(this.captureOrigin, splitRadiusScene, true);
            } else if (cooldownOk && newlyReady >= MIN_NEW_READY_FOR_REFINE) {
                this.lastCapturedReadyCount = bake.ready;
                this.startCapture(this.captureOrigin, splitRadiusScene, false);
            }
        }

        this.rootEntity.enabled = this._hasBackdrop;
    }

    /** Release all GPU buffers immediately when the user turns off the experimental feature. */
    releaseGpuResources() {
        if (!this.initialized) return;
        this.invalidate();
        this.captureCamEntity?.destroy();
        this.captureCamEntity = null;
        this.rootEntity?.destroy();
        this.rootEntity = null;
        if (this.buffers) {
            for (const set of this.buffers) {
                for (const rt of set.targets) rt.destroy();
                for (const tex of set.textures) tex.destroy();
            }
            this.buffers = null;
        }
        for (const mat of this.faceMaterials) mat.destroy();
        this.faceMaterials = [];
        for (const mesh of this.faceMeshes) mesh.destroy();
        this.faceMeshes = [];
        if (this.layer) {
            const cam = this.mainCameraEntity.camera;
            if (cam) {
                cam.layers = cam.layers.filter(id => id !== this.layer!.id);
            }
            this.app.scene.layers.remove(this.layer);
            this.layer = null;
        }
        this.initialized = false;
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.releaseGpuResources();
    }
}
