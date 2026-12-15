import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    StandardMaterial,
    Texture,
    type AppBase
} from 'playcanvas';

const TEXTURE_SIZE = 128;
const INNER_RADIUS = 0.34;
const OUTER_RADIUS = 0.96;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
};

/**
 * Stereo-safe peripheral comfort vignette attached to the active XR camera.
 * Uses a radial opacity texture on a camera-locked quad in a late transparent
 * layer so it works identically across WebGL 2, WebGPU, and both XR eye views
 * without allocating extra render targets or custom GLSL post-passes.
 */
export class XrComfortVignette {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly layer: Layer;

    private readonly quadEntity: Entity;

    private readonly material: StandardMaterial;

    private readonly texture: Texture;

    private currentOpacity = 0;

    private pulseOpacity = 0;

    private disposed = false;

    constructor(app: AppBase, cameraEntity: Entity) {
        this.app = app;
        this.cameraEntity = cameraEntity;

        this.layer = new Layer({
            name: 'XrComfortVignette',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.layer);

        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.layer.id)) {
            cam.layers = [...cam.layers, this.layer.id];
        }

        this.texture = this.createRadialTexture();

        this.material = new StandardMaterial();
        this.material.name = 'XrComfortVignetteMaterial';
        this.material.useLighting = false;
        this.material.useSkybox = false;
        this.material.useFog = false;
        this.material.useTonemap = false;
        this.material.diffuse = new Color(0, 0, 0);
        this.material.emissive = new Color(0, 0, 0);
        this.material.opacityMap = this.texture;
        this.material.opacityMapChannel = 'a';
        this.material.opacity = 1;
        this.material.blendType = BLEND_NORMAL;
        this.material.depthTest = false;
        this.material.depthWrite = false;
        this.material.cull = CULLFACE_NONE;
        this.material.update();
        this.material.setParameter('material_opacity', 0);

        this.quadEntity = new Entity('XrComfortVignetteQuad');
        this.quadEntity.addComponent('render', {
            type: 'plane',
            material: this.material,
            castShadows: false,
            receiveShadows: false,
            layers: [this.layer.id]
        });

        this.quadEntity.setLocalPosition(0, 0, -0.8);
        this.quadEntity.setLocalEulerAngles(90, 0, 0);
        this.quadEntity.setLocalScale(4.5, 1, 4.5);
        this.quadEntity.enabled = false;
        this.cameraEntity.addChild(this.quadEntity);

        const instances = this.quadEntity.render?.meshInstances ?? [];
        for (const mi of instances) {
            mi.cull = false;
        }
    }

    private createRadialTexture(): Texture {
        const data = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4);
        const half = (TEXTURE_SIZE - 1) * 0.5;
        for (let y = 0; y < TEXTURE_SIZE; y++) {
            const ny = (y - half) / half;
            for (let x = 0; x < TEXTURE_SIZE; x++) {
                const nx = (x - half) / half;
                const dist = Math.hypot(nx, ny);
                const alpha = smoothstep(INNER_RADIUS, OUTER_RADIUS, dist);
                const idx = (y * TEXTURE_SIZE + x) * 4;
                data[idx] = 0;
                data[idx + 1] = 0;
                data[idx + 2] = 0;
                data[idx + 3] = Math.round(alpha * 255);
            }
        }
        return new Texture(this.app.graphicsDevice, {
            name: 'XrComfortVignetteTexture',
            width: TEXTURE_SIZE,
            height: TEXTURE_SIZE,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE,
            levels: [data]
        });
    }

    /**
     * Trigger a short peripheral pulse (e.g. on snap turn or teleport).
     *
     * @param strength - Peak vignette opacity in [0..1].
     */
    pulse(strength = 0.6) {
        if (this.disposed) return;
        this.pulseOpacity = Math.max(this.pulseOpacity, clamp01(strength));
    }

    /** Clear any active vignette immediately (e.g. on XR session end). */
    reset() {
        this.currentOpacity = 0;
        this.pulseOpacity = 0;
        if (!this.disposed) {
            this.material.setParameter('material_opacity', 0);
            this.quadEntity.enabled = false;
        }
    }

    /**
     * Smoothly drive peripheral darkening from angular turning rate and optional snap pulse.
     *
     * @param angularSpeedDegPerSec - Turning speed in degrees/sec (e.g. right-stick yaw).
     * @param dt - Frame delta time in seconds.
     * @param enabled - Whether comfort vignette is enabled in user settings.
     * @param maxStrength - Maximum vignette opacity in [0..1].
     */
    update(angularSpeedDegPerSec: number, dt: number, enabled: boolean, maxStrength: number) {
        if (this.disposed) return;

        if (!enabled || maxStrength <= 0.01) {
            if (this.currentOpacity > 0 || this.quadEntity.enabled) {
                this.reset();
            }
            return;
        }

        const stepDt = Math.max(0, Math.min(0.1, dt));
        this.pulseOpacity = Math.max(0, this.pulseOpacity - stepDt * 3.5);

        // Ramp vignette between 20 deg/s (below deadzone noise) and 110 deg/s.
        const turnRatio = clamp01((Math.abs(angularSpeedDegPerSec) - 20) / 90);
        const target = Math.max(turnRatio, this.pulseOpacity) * clamp01(maxStrength);

        const rate = target > this.currentOpacity ? 18 : 7;
        const alpha = 1 - Math.exp(-stepDt * rate);
        this.currentOpacity += (target - this.currentOpacity) * alpha;

        if (this.currentOpacity < 0.005 && target < 0.005) {
            this.currentOpacity = 0;
            this.quadEntity.enabled = false;
            return;
        }

        // Keep quad comfortably inside camera near/far clip planes.
        const farClip = this.cameraEntity.camera?.farClip ?? 1000;
        const dist = Math.max(0.12, Math.min(0.8, farClip * 0.4));
        const size = dist * 5.6;
        this.quadEntity.setLocalPosition(0, 0, -dist);
        this.quadEntity.setLocalScale(size, 1, size);

        const instances = this.quadEntity.render?.meshInstances ?? [];
        for (const mi of instances) {
            mi.cull = false;
        }

        this.material.setParameter('material_opacity', this.currentOpacity);
        this.quadEntity.enabled = true;
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;

        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.app.scene.layers.removeTransparent(this.layer);
        this.quadEntity.destroy();
        this.material.destroy();
        this.texture.destroy();
    }
}
