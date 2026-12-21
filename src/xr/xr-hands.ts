import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_BACK,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SHADERLANGUAGE_GLSL,
    SHADERLANGUAGE_WGSL,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    Mat4,
    Quat,
    StandardMaterial,
    Texture,
    Vec3,
    XRHAND_LEFT,
    XRHAND_RIGHT,
    type AppBase,
    type Asset,
    type ContainerResource,
    type MeshInstance,
    type XrInputSource,
    type XrJoint
} from 'playcanvas';

import { getScaledRayOrigin } from './xr-ray-utils';

const PROFILES_BASE_URL = 'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets/dist/profiles';

export type XrMicrogestureAction =
    | 'swipe-left'
    | 'swipe-right'
    | 'swipe-forward'
    | 'swipe-backward'
    | 'tap-thumb';

const HUD_W = 256;
const HUD_H = 192;
const HUD_WORLD_W = 0.044;
const HUD_WORLD_H = HUD_WORLD_W * (HUD_H / HUD_W);
const PULSE_DURATION = 0.42;

type PhalanxHud = {
    entity: Entity;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D | null;
    texture: Texture;
    material: StandardMaterial;
    lastKey: string;
};

type ControllerVisual = {
    entity: Entity;
    jointMap: Map<XrJoint, Entity>;
    asset: Asset | null;
    isFallback: boolean;
    phalanxHud: PhalanxHud | null;
};

type WebXrProfileJson = {
    profileId?: string;
    layouts?: Record<string, { assetPath?: string }>;
};

type PulseState = {
    action: XrMicrogestureAction | null;
    remaining: number;
};

const tmpRayOrigin = new Vec3();
const tmpRayEnd = new Vec3();
const tmpHudPos = new Vec3();
const tmpToThumb = new Vec3();
const tmpToCam = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpMat = new Mat4();
const tmpRot = new Quat();
const tmpPointerColor = new Color(0.95, 0.95, 0.95, 0.72);

// Meta Horizon OS style translucent frosted-glass Fresnel shader chunk for skinned hand meshes.
// Preserves full 25-joint GPU bone skinning via StandardMaterial while replacing the final
// forward color with a clean cool-blue interior + crisp bright contour rim.
const HAND_FRESNEL_GLSL = `
#if defined(FORWARD_PASS) && defined(LIT_NEEDS_NORMAL)
{
    float ndv = clamp(abs(dot(normalize(dVertexNormalW), normalize(dViewDirW))), 0.0, 1.0);
    float rim = pow(1.0 - ndv, 2.15);
    vec3 coreCol = vec3(0.54, 0.73, 0.96);
    vec3 rimCol = vec3(0.95, 0.98, 1.0);
    gl_FragColor.rgb = mix(coreCol, rimCol, rim);
    gl_FragColor.a = clamp(0.11 + rim * 0.78, 0.0, 0.92);
}
#endif
`;

const HAND_FRESNEL_WGSL = `
#if defined(FORWARD_PASS) && defined(LIT_NEEDS_NORMAL)
{
    let ndv: f32 = clamp(abs(dot(normalize(dVertexNormalW), normalize(dViewDirW))), 0.0, 1.0);
    let rim: f32 = pow(1.0 - ndv, 2.15);
    let coreCol: vec3f = vec3f(0.54, 0.73, 0.96);
    let rimCol: vec3f = vec3f(0.95, 0.98, 1.0);
    output.color = vec4f(mix(coreCol, rimCol, rim), clamp(0.11 + rim * 0.78, 0.0, 0.92));
}
#endif
`;

const createTranslucentHandMaterial = (name: string): StandardMaterial => {
    const mat = new StandardMaterial();
    mat.name = name;
    mat.useLighting = true;
    mat.useSkybox = false;
    mat.useFog = false;
    mat.useTonemap = false;
    mat.diffuse = new Color(0.54, 0.73, 0.96);
    mat.emissive = new Color(0.36, 0.52, 0.74);
    mat.opacity = 0.25;
    mat.blendType = BLEND_NORMAL;
    mat.depthTest = true;
    mat.depthWrite = false;
    mat.cull = CULLFACE_BACK;
    mat.shaderChunksVersion = '2.21';
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserMainEndPS', HAND_FRESNEL_GLSL);
    mat.getShaderChunks(SHADERLANGUAGE_WGSL).set('litUserMainEndPS', HAND_FRESNEL_WGSL);
    mat.update();
    return mat;
};

const drawRoundedPill = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
) => {
    const radius = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
};

const drawChevron = (
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    dir: 'left' | 'right' | 'up' | 'down',
    size: number,
    active: boolean,
    accent: string
) => {
    ctx.save();
    ctx.translate(cx, cy);
    if (active) {
        ctx.scale(1.18, 1.18);
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = active ? 9 : 6;
    ctx.strokeStyle = active ? accent : 'rgba(235, 244, 255, 0.78)';
    if (active) {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 16;
    }

    ctx.beginPath();
    if (dir === 'left') {
        ctx.moveTo(size * 0.42, -size * 0.78);
        ctx.lineTo(-size * 0.45, 0);
        ctx.lineTo(size * 0.42, size * 0.78);
    } else if (dir === 'right') {
        ctx.moveTo(-size * 0.42, -size * 0.78);
        ctx.lineTo(size * 0.45, 0);
        ctx.lineTo(-size * 0.42, size * 0.78);
    } else if (dir === 'up') {
        ctx.moveTo(-size * 0.78, size * 0.42);
        ctx.lineTo(0, -size * 0.45);
        ctx.lineTo(size * 0.78, size * 0.42);
    } else {
        ctx.moveTo(-size * 0.78, -size * 0.42);
        ctx.lineTo(0, size * 0.45);
        ctx.lineTo(size * 0.78, -size * 0.42);
    }
    ctx.stroke();
    ctx.restore();
};

const renderPhalanxHudCanvas = (
    ctx: CanvasRenderingContext2D,
    activeAction: XrMicrogestureAction | null,
    pulseStrength: number,
    accent: string
) => {
    ctx.clearRect(0, 0, HUD_W, HUD_H);
    const cx = HUD_W * 0.5;
    const cy = HUD_H * 0.5;
    const pulsing = activeAction !== null && pulseStrength > 0.01;

    // Sleek frosted pill behind horizontal turn arrows + subtle vertical step chevrons.
    drawRoundedPill(ctx, 18, 52, HUD_W - 36, 88, 44);
    ctx.fillStyle = pulsing ? 'rgba(14, 18, 26, 0.74)' : 'rgba(14, 18, 26, 0.42)';
    ctx.fill();
    ctx.lineWidth = pulsing ? 3 : 2;
    ctx.strokeStyle = pulsing ? 'rgba(235, 245, 255, 0.55)' : 'rgba(220, 236, 255, 0.26)';
    ctx.stroke();

    // Subtle vertical extension pill for forward/backward microgestures.
    drawRoundedPill(ctx, cx - 34, 12, 68, HUD_H - 24, 34);
    ctx.fillStyle = (activeAction === 'swipe-forward' || activeAction === 'swipe-backward') ?
        'rgba(14, 18, 26, 0.72)' :
        'rgba(14, 18, 26, 0.28)';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = (activeAction === 'swipe-forward' || activeAction === 'swipe-backward') ?
        'rgba(235, 245, 255, 0.5)' :
        'rgba(220, 236, 255, 0.18)';
    ctx.stroke();

    // Center thumb anchor dot.
    const tapActive = pulsing && activeAction === 'tap-thumb';
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, tapActive ? 11 : 6.5, 0, Math.PI * 2);
    ctx.fillStyle = tapActive ? accent : 'rgba(235, 244, 255, 0.55)';
    if (tapActive) {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 14;
    }
    ctx.fill();
    ctx.restore();

    // Primary left/right turn arrows (matching Meta Horizon OS index-phalanx arrows).
    drawChevron(ctx, 64, cy, 'left', 22, pulsing && activeAction === 'swipe-left', accent);
    drawChevron(ctx, HUD_W - 64, cy, 'right', 22, pulsing && activeAction === 'swipe-right', accent);

    // Secondary forward/backward step arrows.
    drawChevron(ctx, cx, 38, 'up', 16, pulsing && activeAction === 'swipe-forward', accent);
    drawChevron(ctx, cx, HUD_H - 38, 'down', 16, pulsing && activeAction === 'swipe-backward', accent);
};

/**
 * Lightweight controller & hand-tracking visuals built on the official WebXR Input Profiles
 * registry (`@webxr-input-profiles/assets`, same mechanism as PlayCanvas `xr-controllers.mjs`),
 * styled with Meta-inspired translucent Fresnel bare-hand silhouettes and index-phalanx
 * microgesture arrows, with an instant procedural fallback if the CDN is slow or unreachable.
 */
export class XrHandsVisuals {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly controllers = new Map<XrInputSource, ControllerVisual>();

    private readonly pending = new Set<XrInputSource>();

    private readonly fallbackControllerMat: StandardMaterial;

    private readonly translucentHandMat: StandardMaterial;

    private readonly onAdd: (source: XrInputSource) => void;

    private readonly onRemove: (source: XrInputSource) => void;

    private readonly pulses: Record<'left' | 'right', PulseState> = {
        left: { action: null, remaining: 0 },
        right: { action: null, remaining: 0 }
    };

    private hudLayer: Layer | null = null;

    private disposed = false;

    constructor(app: AppBase, cameraEntity: Entity) {
        this.app = app;
        this.cameraEntity = cameraEntity;

        this.fallbackControllerMat = new StandardMaterial();
        this.fallbackControllerMat.name = 'XrFallbackControllerMat';
        this.fallbackControllerMat.diffuse = new Color(0.18, 0.18, 0.18);
        this.fallbackControllerMat.emissive = new Color(0.06, 0.06, 0.06);
        this.fallbackControllerMat.gloss = 0.45;
        this.fallbackControllerMat.update();

        this.translucentHandMat = createTranslucentHandMaterial('XrTranslucentHandMat');

        this.onAdd = (source: XrInputSource) => {
            this.handleInputSourceAdd(source).catch(() => {});
        };
        this.onRemove = (source: XrInputSource) => {
            this.pending.delete(source);
            this.destroyController(source);
        };

        if (app.xr?.input) {
            app.xr.input.on('add', this.onAdd);
            app.xr.input.on('remove', this.onRemove);
        }
    }

    /**
     * Trigger a brief illuminated feedback pulse on the specified hand's index-phalanx
     * microgesture arrows when Meta Horizon OS fires a thumb swipe or tap.
     *
     * @param handedness - Hand that performed the microgesture (`'left'` or `'right'`).
     * @param action - Recognized Meta microgesture action.
     */
    notifyMicrogesture(handedness: 'left' | 'right', action: XrMicrogestureAction) {
        this.pulses[handedness].action = action;
        this.pulses[handedness].remaining = PULSE_DURATION;
    }

    /** Synchronize any input sources already active when XR starts. */
    syncExisting() {
        if (this.disposed || !this.app.xr?.input) return;
        for (const source of this.app.xr.input.inputSources) {
            if (!this.controllers.has(source) && !this.pending.has(source)) {
                this.handleInputSourceAdd(source).catch(() => {});
            }
        }
    }

    /** Remove all controller/hand entities (e.g. on XR session end). */
    clear() {
        this.pending.clear();
        this.pulses.left.action = null;
        this.pulses.left.remaining = 0;
        this.pulses.right.action = null;
        this.pulses.right.remaining = 0;
        for (const source of Array.from(this.controllers.keys())) {
            this.destroyController(source);
        }
    }

    /**
     * Update controller, translucent hand joint poses, and index-phalanx microgesture arrows.
     *
     * @param suppressDominantRay - True when menu, ruler, markup, or teleport is already drawing a dominant-hand ray.
     * @param rigScale - Active XR rig scale (scene units per physical meter) so hands/controllers stay 1:1 real size.
     * @param dominantHand - Active dominant hand (`'right'` or `'left'`).
     * @param dt - Frame delta time in seconds for microgesture pulse decay.
     * @param microgesturesEnabled - Whether Meta hand microgestures are currently enabled.
     * @param accentCss - Active theme accent CSS color string for highlighted microgesture arrows.
     */
    update(
        suppressDominantRay: boolean,
        rigScale: number,
        dominantHand: 'left' | 'right' = 'right',
        dt = 0.016,
        microgesturesEnabled = true,
        accentCss = '#ff3300'
    ) {
        if (this.disposed || !this.app.xr?.active) return;

        for (const side of ['left', 'right'] as const) {
            if (this.pulses[side].remaining > 0) {
                this.pulses[side].remaining = Math.max(0, this.pulses[side].remaining - dt);
                if (this.pulses[side].remaining === 0) {
                    this.pulses[side].action = null;
                }
            }
        }

        const camPos = this.cameraEntity.getPosition();
        const camUp = this.cameraEntity.up;
        const minEyeDist = 0.16 * rigScale;
        const aimHand = dominantHand === 'left' ? XRHAND_LEFT : XRHAND_RIGHT;

        // Track which handedness currently has an actively tracked bare hand, so stale
        // controller sources for the same hand are immediately hidden during hand-tracking switch.
        const activeBareHands = new Set<string>();
        for (const source of this.controllers.keys()) {
            if (source.hand?.tracking && source.handedness) {
                activeBareHands.add(source.handedness);
            }
        }

        for (const [source, visual] of this.controllers) {
            if (source.hand) {
                const wrist = source.hand.getJointById('wrist');
                const tip = source.hand.getJointById('index-finger-tip');
                const wristPos = wrist?.getPosition();
                const tipPos = tip?.getPosition();

                // Verify the hand skeleton is genuinely tracked (not collapsed at origin or stuck at eye level).
                const validHand = !!source.hand.tracking &&
                    !!wristPos &&
                    wristPos.lengthSq() > 1e-4 &&
                    wristPos.distance(camPos) > minEyeDist &&
                    (!tipPos || tipPos.distance(wristPos) > 0.02 * rigScale);

                visual.entity.enabled = validHand;
                if (validHand) {
                    for (const [joint, jointEntity] of visual.jointMap) {
                        const jPos = joint.getPosition();
                        const jRot = joint.getRotation();
                        if (jPos && jRot) {
                            jointEntity.setPosition(jPos);
                            jointEntity.setRotation(jRot);
                        }
                        if (visual.isFallback) {
                            const r = Math.max(0.006, Math.min(0.016, joint.radius || 0.009)) * 2 * rigScale;
                            jointEntity.setLocalScale(r, r, r);
                        }
                    }
                    if (!visual.isFallback) {
                        visual.entity.setLocalScale(rigScale, rigScale, rigScale);
                    }

                    // Subtle aiming pointer ray from dominant bare hand when idle.
                    if (!suppressDominantRay && source.handedness === aimHand) {
                        getScaledRayOrigin(source, this.cameraEntity, tmpRayOrigin);
                        const dir = source.getDirection();
                        tmpRayEnd.copy(tmpRayOrigin).addScaled(dir, 0.42 * rigScale);
                        this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpPointerColor);
                    }
                }

                this.updatePhalanxHud(
                    source,
                    visual,
                    validHand,
                    rigScale,
                    camPos,
                    camUp,
                    dominantHand,
                    suppressDominantRay,
                    microgesturesEnabled,
                    accentCss
                );
            } else {
                const localPos = source.getLocalPosition();
                const pos = source.getPosition();
                const rot = source.getRotation();
                const overriddenByHand = !!source.handedness && activeBareHands.has(source.handedness);
                const hasValidGrip = !overriddenByHand &&
                    !!source.grip &&
                    !!localPos &&
                    !!pos &&
                    !!rot &&
                    localPos.lengthSq() > 1e-4 &&
                    pos.distance(camPos) > minEyeDist;

                if (hasValidGrip) {
                    visual.entity.enabled = true;
                    visual.entity.setPosition(pos);
                    visual.entity.setRotation(rot);
                    visual.entity.setLocalScale(rigScale, rigScale, rigScale);

                    // Draw a short, subtle aiming indicator from the dominant controller so the user
                    // can always see where they are pointing before pressing the trigger.
                    if (!suppressDominantRay && source.handedness === aimHand) {
                        getScaledRayOrigin(source, this.cameraEntity, tmpRayOrigin);
                        const dir = source.getDirection();
                        tmpRayEnd.copy(tmpRayOrigin).addScaled(dir, 0.42 * rigScale);
                        this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpPointerColor);
                    }
                } else {
                    visual.entity.enabled = false;
                }
            }
        }
    }

    private ensureHudLayer(): Layer {
        if (this.hudLayer) return this.hudLayer;
        this.hudLayer = new Layer({
            name: 'XrHandPhalanxHud',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        this.app.scene.layers.pushTransparent(this.hudLayer);
        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.hudLayer.id)) {
            cam.layers = [...cam.layers, this.hudLayer.id];
        }
        return this.hudLayer;
    }

    private createPhalanxHud(handedness: string): PhalanxHud {
        const layer = this.ensureHudLayer();
        const canvas = document.createElement('canvas');
        canvas.width = HUD_W;
        canvas.height = HUD_H;
        const ctx = canvas.getContext('2d');

        const texture = new Texture(this.app.graphicsDevice, {
            name: `XrPhalanxHudTex_${handedness}`,
            width: HUD_W,
            height: HUD_H,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            flipY: false,
            minFilter: FILTER_LINEAR,
            magFilter: FILTER_LINEAR,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        });
        texture.setSource(canvas);

        const material = new StandardMaterial();
        material.name = `XrPhalanxHudMat_${handedness}`;
        material.useLighting = false;
        material.useSkybox = false;
        material.useFog = false;
        material.useTonemap = false;
        material.diffuse = new Color(0, 0, 0);
        material.emissive = new Color(1, 1, 1);
        material.emissiveMap = texture;
        material.opacityMap = texture;
        material.opacityMapChannel = 'a';
        material.opacity = 0.88;
        material.blendType = BLEND_NORMAL;
        material.depthTest = false;
        material.depthWrite = false;
        material.cull = CULLFACE_NONE;
        material.update();

        const root = new Entity(`XrPhalanxHud_${handedness}`);
        const quad = new Entity('Quad');
        quad.addComponent('render', {
            type: 'plane',
            material,
            castShadows: false,
            receiveShadows: false,
            layers: [layer.id]
        });
        quad.setLocalEulerAngles(90, 0, 0);
        root.addChild(quad);
        root.enabled = false;
        this.app.root.addChild(root);

        return {
            entity: root,
            canvas,
            ctx,
            texture,
            material,
            lastKey: ''
        };
    }

    private destroyPhalanxHud(hud: PhalanxHud | null) {
        if (!hud) return;
        hud.entity.destroy();
        hud.material.destroy();
        hud.texture.destroy();
    }

    private updatePhalanxHud(
        source: XrInputSource,
        visual: ControllerVisual,
        validHand: boolean,
        rigScale: number,
        camPos: Vec3,
        camUp: Vec3,
        dominantHand: 'left' | 'right',
        suppressDominantRay: boolean,
        microgesturesEnabled: boolean,
        accentCss: string
    ) {
        const hud = visual.phalanxHud;
        if (!hud) return;

        const side: 'left' | 'right' | null =
            source.handedness === XRHAND_LEFT ? 'left' :
                (source.handedness === XRHAND_RIGHT ? 'right' : null);

        if (!validHand || !microgesturesEnabled || !side || !source.hand) {
            hud.entity.enabled = false;
            return;
        }

        const pulse = this.pulses[side];
        const isPulsing = pulse.remaining > 0 && pulse.action !== null;
        const isDominant = side === dominantHand;

        // Show subtle arrows on the dominant hand (when not interacting with 2D panels/tools),
        // and briefly illuminate the off-hand arrows whenever a microgesture triggers on it.
        const shouldShow = isPulsing || (isDominant && !suppressDominantRay);
        if (!shouldShow) {
            hud.entity.enabled = false;
            return;
        }

        const phalanx =
            source.hand.getJointById('index-finger-phalanx-intermediate') ??
            source.hand.getJointById('index-finger-phalanx-proximal');
        const phalanxPos = phalanx?.getPosition();
        if (!phalanxPos) {
            hud.entity.enabled = false;
            return;
        }

        tmpHudPos.copy(phalanxPos);

        // Nudge gently toward the thumb side of the index phalanx + slightly above finger silhouette.
        const thumbJoint = source.hand.getJointById('thumb-tip') ?? source.hand.getJointById('thumb-phalanx-distal');
        const thumbPos = thumbJoint?.getPosition();
        if (thumbPos) {
            tmpToThumb.sub2(thumbPos, phalanxPos);
            const len = tmpToThumb.length();
            if (len > 1e-4) {
                tmpHudPos.addScaled(tmpToThumb, (0.011 * rigScale) / len);
            }
        }
        tmpHudPos.addScaled(camUp, 0.022 * rigScale);

        // Billboard cleanly toward the user's headset so left/right arrows always match view orientation.
        tmpToCam.sub2(camPos, tmpHudPos);
        if (tmpToCam.lengthSq() < 1e-6) {
            hud.entity.enabled = false;
            return;
        }
        tmpToCam.normalize();
        // Slight offset toward camera prevents clipping with translucent skin fingers.
        tmpHudPos.addScaled(tmpToCam, 0.014 * rigScale);

        tmpRight.cross(camUp, tmpToCam);
        if (tmpRight.lengthSq() < 1e-6) tmpRight.set(1, 0, 0);
        else tmpRight.normalize();
        tmpUp.cross(tmpToCam, tmpRight).normalize();

        tmpMat.set([
            tmpRight.x, tmpRight.y, tmpRight.z, 0,
            tmpUp.x, tmpUp.y, tmpUp.z, 0,
            tmpToCam.x, tmpToCam.y, tmpToCam.z, 0,
            0, 0, 0, 1
        ]);
        tmpRot.setFromMat4(tmpMat);

        hud.entity.enabled = true;
        hud.entity.setPosition(tmpHudPos);
        hud.entity.setRotation(tmpRot);

        const quad = hud.entity.children[0] as Entity | undefined;
        const pulseNorm = isPulsing ? Math.min(1, pulse.remaining / PULSE_DURATION) : 0;
        const scaleBoost = isPulsing ? 1 + pulseNorm * 0.14 : 1;
        quad?.setLocalScale(HUD_WORLD_W * rigScale * scaleBoost, 1, HUD_WORLD_H * rigScale * scaleBoost);

        hud.material.opacity = isPulsing ? 0.96 : 0.72;

        const key = `${isPulsing ? pulse.action : 'idle'}|${accentCss}`;
        if (key !== hud.lastKey && hud.ctx) {
            hud.lastKey = key;
            renderPhalanxHudCanvas(hud.ctx, isPulsing ? pulse.action : null, pulseNorm, accentCss);
            hud.texture.upload();
        }
    }

    private async handleInputSourceAdd(source: XrInputSource) {
        if (this.disposed) return;

        // Show lightweight fallback immediately so hands/controllers are visible on frame 1.
        this.attachFallbackVisual(source);

        const profiles = source.profiles;
        if (!profiles?.length) return;

        this.pending.add(source);
        const loaded = await this.tryLoadProfiles(source, profiles);

        if (this.disposed || !this.pending.has(source)) {
            if (loaded?.asset) {
                this.app.assets.remove(loaded.asset);
                loaded.asset.unload();
            }
            return;
        }
        this.pending.delete(source);

        if (!loaded) return;

        const container = loaded.asset.resource as ContainerResource | undefined;
        if (!container || typeof container.instantiateRenderEntity !== 'function') {
            this.app.assets.remove(loaded.asset);
            loaded.asset.unload();
            return;
        }

        // Replace procedural fallback with the official WebXR Input Profiles GLB model.
        this.destroyController(source);

        const entity = container.instantiateRenderEntity();
        this.disableShadows(entity);
        if (source.hand) {
            this.applyTranslucentHandMaterial(entity);
        }
        entity.enabled = false;
        this.app.root.addChild(entity);

        const jointMap = new Map<XrJoint, Entity>();
        if (source.hand) {
            for (const joint of source.hand.joints) {
                const jointEntity = entity.findByName(joint.id) as Entity | null;
                if (jointEntity) {
                    jointMap.set(joint, jointEntity);
                }
            }
        }

        this.controllers.set(source, {
            entity,
            jointMap,
            asset: loaded.asset,
            isFallback: false,
            phalanxHud: source.hand ? this.createPhalanxHud(source.handedness || 'hand') : null
        });
    }

    private attachFallbackVisual(source: XrInputSource) {
        this.destroyController(source);

        const root = new Entity(`XrFallback_${source.handedness}`);
        const jointMap = new Map<XrJoint, Entity>();

        if (source.hand) {
            for (const joint of source.hand.joints) {
                const dot = new Entity(joint.id);
                dot.addComponent('render', {
                    type: 'sphere',
                    material: this.translucentHandMat,
                    castShadows: false,
                    receiveShadows: false
                });
                const r = Math.max(0.006, Math.min(0.016, joint.radius || 0.009)) * 2;
                dot.setLocalScale(r, r, r);
                root.addChild(dot);
                jointMap.set(joint, dot);
            }
        } else {
            // Minimalist dark-graphite handle + tip approximating a Touch Plus grip.
            const handle = new Entity('Handle');
            handle.addComponent('render', {
                type: 'capsule',
                material: this.fallbackControllerMat,
                castShadows: false,
                receiveShadows: false
            });
            handle.setLocalPosition(0, -0.025, 0.02);
            handle.setLocalEulerAngles(-32, 0, 0);
            handle.setLocalScale(0.032, 0.055, 0.032);
            root.addChild(handle);

            const cap = new Entity('Cap');
            cap.addComponent('render', {
                type: 'cylinder',
                material: this.fallbackControllerMat,
                castShadows: false,
                receiveShadows: false
            });
            cap.setLocalPosition(0, 0.01, -0.015);
            cap.setLocalScale(0.048, 0.014, 0.048);
            root.addChild(cap);
        }

        root.enabled = false;
        this.app.root.addChild(root);
        this.controllers.set(source, {
            entity: root,
            jointMap,
            asset: null,
            isFallback: true,
            phalanxHud: source.hand ? this.createPhalanxHud(source.handedness || 'hand') : null
        });
    }

    private applyTranslucentHandMaterial(root: Entity) {
        const renders = root.findComponents('render') as unknown as Array<{ meshInstances?: MeshInstance[] }>;
        for (const r of renders) {
            if (!r.meshInstances) continue;
            for (const mi of r.meshInstances) {
                mi.material = this.translucentHandMat;
            }
        }
    }

    private async tryLoadProfiles(
        source: XrInputSource,
        profiles: string[],
        index = 0
    ): Promise<{ profileId: string; asset: Asset } | null> {
        if (index >= profiles.length || this.disposed || !this.pending.has(source)) {
            return null;
        }
        const loaded = await this.loadProfile(source, profiles[index]);
        if (loaded) return loaded;
        return this.tryLoadProfiles(source, profiles, index + 1);
    }

    private async loadProfile(
        source: XrInputSource,
        profileId: string
    ): Promise<{ profileId: string; asset: Asset } | null> {
        const profileUrl = `${PROFILES_BASE_URL}/${profileId}/profile.json`;
        try {
            const response = await fetch(profileUrl);
            if (!response.ok) return null;

            const profile = (await response.json()) as WebXrProfileJson;
            const handedness = source.handedness || 'none';
            const layoutPath = profile.layouts?.[handedness]?.assetPath || '';
            if (!layoutPath) return null;

            const resolvedProfileId = profile.profileId || profileId;
            const assetPath = `${PROFILES_BASE_URL}/${resolvedProfileId}/${handedness}${layoutPath.replace(/^\/?(left|right)/, '')}`;

            const asset = await new Promise<Asset>((resolve, reject) => {
                this.app.assets.loadFromUrl(assetPath, 'container', (err, loadedAsset) => {
                    if (err || !loadedAsset) {
                        reject(new Error(err || 'Failed to load XR controller model'));
                    } else {
                        resolve(loadedAsset);
                    }
                });
            });

            return { profileId: resolvedProfileId, asset };
        } catch {
            return null;
        }
    }

    private disableShadows(root: Entity) {
        const renders = root.findComponents('render') as unknown as Array<{ castShadows: boolean; receiveShadows: boolean }>;
        for (const r of renders) {
            r.castShadows = false;
            r.receiveShadows = false;
        }
    }

    private destroyController(source: XrInputSource) {
        const visual = this.controllers.get(source);
        if (!visual) return;

        this.destroyPhalanxHud(visual.phalanxHud);
        visual.entity.destroy();
        if (visual.asset) {
            this.app.assets.remove(visual.asset);
            visual.asset.unload();
        }
        this.controllers.delete(source);
    }

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        if (this.app.xr?.input) {
            this.app.xr.input.off('add', this.onAdd);
            this.app.xr.input.off('remove', this.onRemove);
        }
        this.clear();
        if (this.hudLayer) {
            const cam = this.cameraEntity.camera;
            if (cam) {
                cam.layers = cam.layers.filter(id => id !== this.hudLayer!.id);
            }
            this.app.scene.layers.remove(this.hudLayer);
            this.hudLayer = null;
        }
        this.fallbackControllerMat.destroy();
        this.translucentHandMat.destroy();
    }
}
