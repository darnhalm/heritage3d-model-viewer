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

const TEXTURE_SIZE = 256;
// Clear central aperture and smooth feathered boundary inside [0..1] radial UV space.
// Beyond OUTER_RADIUS the mask is 100% solid black so the periphery stays completely sealed
// even as the quad dynamically contracts to narrow the field of view during motion/turns.
const INNER_RADIUS = 0.22;
const OUTER_RADIUS = 0.44;
const QUAD_DEPTH_M = -0.35;
const OPEN_SCALE_M = 2.4;
const CLOSED_SCALE_M = 1.42;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
};

/**
 * Stereo-safe dynamic tunneling comfort vignette attached to the active XR camera.
 * Contracts the peripheral aperture and fades in black vignetting smoothly during
 * smooth walking, smooth turning, snap turns, and teleports.
 */
export class XrComfortVignette {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly layer: Layer;

    private readonly quadEntity: Entity;

    private readonly material: StandardMaterial;

    private readonly texture: Texture;

    private currentIntensity = 0;

    private pulseIntensity = 0;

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

        this.quadEntity.setLocalPosition(0, 0, QUAD_DEPTH_M);
        this.quadEntity.setLocalEulerAngles(90, 0, 0);
        this.quadEntity.setLocalScale(OPEN_SCALE_M, 1, OPEN_SCALE_M);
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
     * @param strength - Peak vignette intensity in [0..1].
     */
    pulse(strength = 0.75) {
        if (this.disposed) return;
        this.pulseIntensity = Math.max(this.pulseIntensity, clamp01(strength));
    }

    /** Clear any active vignette immediately (e.g. on XR session end). */
    reset() {
        this.currentIntensity = 0;
        this.pulseIntensity = 0;
        this.quadEntity.enabled = false;
        this.quadEntity.setLocalScale(OPEN_SCALE_M, 1, OPEN_SCALE_M);
        this.material.setParameter('material_opacity', 0);
    }

    /**
     * Update tunneling aperture and opacity from turning speed, walking deflection, and pulses.
     *
     * @param angularRateDegPerSec - Signed yaw rate in degrees per second.
     * @param walkAmount - Normalized walking stick magnitude in [0..1].
     * @param dt - Frame delta time in seconds.
     * @param enabled - Whether the user enabled comfort vignette.
     * @param strength - Maximum vignette strength in [0..1].
     */
    update(
        angularRateDegPerSec: number,
        walkAmount: number,
        dt: number,
        enabled: boolean,
        strength: number
    ) {
        if (this.disposed) return;

        if (!enabled) {
            if (this.currentIntensity > 0 || this.quadEntity.enabled) {
                this.reset();
            }
            return;
        }

        const clampedStrength = clamp01(strength);
        const turnFactor = clamp01(Math.abs(angularRateDegPerSec) / 75);
        const walkFactor = clamp01(walkAmount);
        const motionFactor = Math.max(turnFactor, walkFactor * 0.9);
        const target = Math.max(motionFactor, this.pulseIntensity) * clampedStrength;

        // Fast attack so motion sickness is suppressed immediately, smooth release on stop.
        const rate = target > this.currentIntensity ? 18 : 7;
        const alpha = 1 - Math.exp(-rate * Math.max(0, dt));
        this.currentIntensity += (target - this.currentIntensity) * alpha;

        // Decay one-shot snap/teleport pulse.
        this.pulseIntensity = Math.max(0, this.pulseIntensity - dt * 3.8);

        if (this.currentIntensity < 0.008) {
            this.currentIntensity = 0;
            this.quadEntity.enabled = false;
            return;
        }

        // Contract the tunnel physically as intensity rises, while keeping corners sealed.
        const scale = OPEN_SCALE_M + (CLOSED_SCALE_M - OPEN_SCALE_M) * clamp01(this.currentIntensity);
        const opacity = clamp01(0.18 + this.currentIntensity * 0.8);

        this.quadEntity.enabled = true;
        this.quadEntity.setLocalScale(scale, 1, scale);
        this.material.setParameter('material_opacity', opacity);
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this.quadEntity.destroy();
        this.material.destroy();
        this.texture.destroy();
        const cam = this.cameraEntity.camera;
        if (cam) {
            cam.layers = cam.layers.filter(id => id !== this.layer.id);
        }
        this.app.scene.layers.remove(this.layer);
    }
}
