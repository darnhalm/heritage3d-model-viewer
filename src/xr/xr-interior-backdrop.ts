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
    PIXELFORMAT_DEPTH,
    PIXELFORMAT_RGBA8,
    PROJECTION_PERSPECTIVE,
    RenderTarget,
    SORTMODE_NONE,
    StandardMaterial,
    Texture,
    Vec3
} from 'playcanvas';

const FACE_RES = 512;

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

// Six axis-aligned cube directions. Each face's `right = dir x up` matches PlayCanvas
// `camera.lookAt(origin + dir, up)` exactly, guaranteeing zero face seam rotation/flip.
const FACES: readonly FaceSpec[] = [
    makeFace('px', new Vec3(1, 0, 0), new Vec3(0, 1, 0)),
    makeFace('nx', new Vec3(-1, 0, 0), new Vec3(0, 1, 0)),
    makeFace('py', new Vec3(0, 1, 0), new Vec3(0, 0, 1)),
    makeFace('ny', new Vec3(0, -1, 0), new Vec3(0, 0, -1)),
    makeFace('pz', new Vec3(0, 0, 1), new Vec3(0, 1, 0)),
    makeFace('nz', new Vec3(0, 0, -1), new Vec3(0, 1, 0))
];

const tmpLookTarget = new Vec3();
const tmpCamPos = new Vec3();

/**
 * Renders a lightweight 6-face 360° exterior panorama (`512x512` per face, ~6 MB VRAM)
 * whenever VR Interior mode is active, using `nearClip ≈ 0.92 * sphereRadius` to clip
 * away the interior room's walls and capture the real landscape outside windows/doorways.
 *
 * The backdrop cube sits on its own opaque layer right after `LAYERID_SKYBOX` with
 * `depthTest = true` and `depthWrite = false`, so hardware early-Z rejects every solid
 * room pixel while open windows and doorways reveal the real exterior view with zero
 * geometry doubling and only 1 cube (6 quads) of draw overhead.
 */
export class XrInteriorBackdrop {
    private readonly app: AppBase;

    private readonly mainCameraEntity: Entity;

    private readonly getExteriorEntities: (origin: Vec3, nearCutoff: number) => Entity[];

    private initialized = false;

    private disposed = false;

    private layer: Layer | null = null;

    private rootEntity: Entity | null = null;

    private faceMeshes: Mesh[] = [];

    private faceMaterials: StandardMaterial[] = [];

    private faceTextures: Texture[] = [];

    private faceTargets: RenderTarget[] = [];

    private depthTexture: Texture | null = null;

    private captureCamEntity: Entity | null = null;

    private hooksBound = false;

    private captureFaceIndex = -1;

    private hasCapturedBackdrop = false;

    private captureOrigin = new Vec3();

    private captureRadiusScene = 0;

    private captureEntities: Entity[] = [];

    private tempEnabledRestore: Array<{ entity: Entity; wasEnabled: boolean }> = [];

    constructor(
        app: AppBase,
        mainCameraEntity: Entity,
        getExteriorEntities: (origin: Vec3, nearCutoff: number) => Entity[]
    ) {
        this.app = app;
        this.mainCameraEntity = mainCameraEntity;
        this.getExteriorEntities = getExteriorEntities;
    }

    private ensureInitialized() {
        if (this.initialized || this.disposed) return;
        this.initialized = true;

        const device = this.app.graphicsDevice;

        this.layer = new Layer({
            name: 'XrInteriorBackdrop',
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

        this.depthTexture = new Texture(device, {
            name: 'XrInteriorBackdropDepth',
            width: FACE_RES,
            height: FACE_RES,
            format: PIXELFORMAT_DEPTH,
            mipmaps: false
        });

        this.rootEntity = new Entity('XrInteriorBackdropRoot');
        this.rootEntity.enabled = false;
        this.app.root.addChild(this.rootEntity);

        const flipV = Boolean(device.isWebGPU);
        const vBottom = flipV ? 1 : 0;
        const vTop = flipV ? 0 : 1;

        for (let i = 0; i < FACES.length; i++) {
            const face = FACES[i];
            const tex = new Texture(device, {
                name: `XrInteriorBackdrop_${face.name}`,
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
                name: `XrInteriorBackdropRT_${face.name}`,
                colorBuffer: tex,
                depthBuffer: this.depthTexture,
                flipY: false,
                samples: 1
            });
            this.faceTextures.push(tex);
            this.faceTargets.push(rt);

            // Unit cube face corners in world-axis orientation, centered at origin.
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
            mat.name = `XrInteriorBackdropMat_${face.name}`;
            mat.useLighting = false;
            mat.useSkybox = false;
            mat.useFog = false;
            mat.useTonemap = false;
            mat.diffuse = new Color(0, 0, 0);
            mat.emissive = new Color(1, 1, 1);
            mat.emissiveMap = tex;
            mat.depthTest = true;
            mat.depthFunc = FUNC_LESSEQUAL;
            mat.depthWrite = false;
            mat.cull = CULLFACE_NONE;
            mat.update();
            this.faceMaterials.push(mat);

            const quadEntity = new Entity(`XrInteriorBackdropFace_${face.name}`);
            quadEntity.addComponent('render', {
                meshInstances: [new MeshInstance(mesh, mat)],
                layers: [this.layer.id],
                castShadows: false,
                receiveShadows: false
            });
            this.rootEntity.addChild(quadEntity);
        }

        this.captureCamEntity = new Entity('XrInteriorBackdropCaptureCam');
        this.captureCamEntity.addComponent('camera', {
            projection: PROJECTION_PERSPECTIVE,
            fov: 90,
            horizontalFov: false,
            aspectRatio: 1,
            aspectRatioMode: 1, // ASPECT_MANUAL
            nearClip: 5,
            farClip: 2000,
            clearColor: new Color(0.5, 0.5, 0.5, 1),
            clearColorBuffer: true,
            clearDepthBuffer: true,
            layers: [LAYERID_WORLD, LAYERID_SKYBOX],
            priority: -12,
            renderTarget: this.faceTargets[0]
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
        if (this.disposed || this.captureFaceIndex < 0 || this.captureFaceIndex >= FACES.length || !this.captureCamEntity) {
            return;
        }
        const camComp = this.captureCamEntity.camera;
        const mainCam = this.mainCameraEntity.camera;
        if (!camComp) return;

        // Enable loaded exterior tiles for this single offscreen face capture.
        this.tempEnabledRestore = this.captureEntities.map(entity => ({
            entity,
            wasEnabled: entity.enabled
        }));
        for (let i = 0; i < this.tempEnabledRestore.length; i++) {
            this.tempEnabledRestore[i].entity.enabled = true;
        }

        const face = FACES[this.captureFaceIndex];
        const nearClip = Math.max(0.5, this.captureRadiusScene * 0.92);
        const farClip = Math.max(nearClip + 50, mainCam?.farClip ?? 2000);
        const skyLayer = this.app.scene.layers.getLayerById(LAYERID_SKYBOX);
        camComp.layers = skyLayer?.enabled ? [LAYERID_WORLD, LAYERID_SKYBOX] : [LAYERID_WORLD];
        if (mainCam) {
            camComp.clearColor = mainCam.clearColor;
        }
        camComp.nearClip = nearClip;
        camComp.farClip = farClip;
        camComp.renderTarget = this.faceTargets[this.captureFaceIndex];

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
            this.hasCapturedBackdrop = true;
            this.unbindHooks();
        }
    };

    /**
     * Invalidate any captured window panorama (e.g. when switching scenes or exiting XR).
     */
    invalidate() {
        this.captureFaceIndex = -1;
        this.hasCapturedBackdrop = false;
        this.captureEntities = [];
        if (this.captureCamEntity) this.captureCamEntity.enabled = false;
        this.restoreTempVisibility();
        this.unbindHooks();
        if (this.rootEntity) this.rootEntity.enabled = false;
    }

    /**
     * Update backdrop visibility, position (centered on the camera), and trigger staggered
     * 6-frame capture whenever entering a room or moving into a new room.
     *
     * @param active - True when VR Interior streaming is active (outside gallery wall).
     * @param sphereRadiusScene - Active interior sphere radius in scene units.
     */
    update(active: boolean, sphereRadiusScene: number) {
        if (this.disposed) return;

        if (!active || sphereRadiusScene <= 0) {
            if (this.captureFaceIndex >= 0) {
                this.captureFaceIndex = -1;
                this.captureEntities = [];
                if (this.captureCamEntity) this.captureCamEntity.enabled = false;
                this.restoreTempVisibility();
                this.unbindHooks();
            }
            if (this.rootEntity) this.rootEntity.enabled = false;
            return;
        }

        this.ensureInitialized();
        if (!this.rootEntity) return;

        tmpCamPos.copy(this.mainCameraEntity.getPosition());
        const mainCam = this.mainCameraEntity.camera;
        const farClip = mainCam?.farClip ?? 2000;
        // Keep the cube safely beyond the interior sphere and inside mainCamera.farClip
        // (diagonal distance to cube corners is sqrt(3) * halfExtent).
        const maxHalf = Math.max(sphereRadiusScene + 5, farClip * 0.50);
        const cubeHalf = Math.min(maxHalf, Math.max(sphereRadiusScene * 2.5, 120));
        this.rootEntity.setPosition(tmpCamPos);
        this.rootEntity.setLocalScale(cubeHalf, cubeHalf, cubeHalf);

        const movedDist = this.hasCapturedBackdrop ? tmpCamPos.distance(this.captureOrigin) : Infinity;
        const radiusRatio = this.captureRadiusScene > 1e-4 ?
            Math.abs(sphereRadiusScene - this.captureRadiusScene) / this.captureRadiusScene : 1;
        const needsCapture = this.captureFaceIndex < 0 && (
            !this.hasCapturedBackdrop ||
            movedDist > Math.max(sphereRadiusScene * 0.65, 4) ||
            radiusRatio > 0.40
        );

        if (needsCapture) {
            const nearCutoff = Math.max(0.5, sphereRadiusScene * 0.85);
            const entities = this.getExteriorEntities(tmpCamPos, nearCutoff);
            if (entities.length > 0) {
                this.captureOrigin.copy(tmpCamPos);
                this.captureRadiusScene = sphereRadiusScene;
                this.captureEntities = entities;
                this.captureFaceIndex = 0;
                this.bindHooks();
            }
        }

        this.rootEntity.enabled = this.hasCapturedBackdrop;
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.invalidate();
        this.captureCamEntity?.destroy();
        this.captureCamEntity = null;
        this.rootEntity?.destroy();
        this.rootEntity = null;
        for (const rt of this.faceTargets) rt.destroy();
        this.faceTargets = [];
        for (const tex of this.faceTextures) tex.destroy();
        this.faceTextures = [];
        this.depthTexture?.destroy();
        this.depthTexture = null;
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
    }
}
