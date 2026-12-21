import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NONE,
    BLEND_NORMAL,
    CULLFACE_BACK,
    CULLFACE_FRONT,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SHADERLANGUAGE_GLSL,
    SORTMODE_NONE,
    Color,
    Entity,
    Layer,
    Mat4,
    MeshInstance,
    Quat,
    StandardMaterial,
    Texture,
    Vec3,
    XRHAND_LEFT,
    XRHAND_RIGHT,
    type AppBase,
    type Asset,
    type ContainerResource,
    type XrInputSource,
    type XrJoint
} from 'playcanvas';

import { getRigUp, getScaledRayOrigin } from './xr-ray-utils';

const PROFILES_BASE_URL = 'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets/dist/profiles';

export type XrMicrogestureAction =
    | 'swipe-left'
    | 'swipe-right'
    | 'swipe-forward'
    | 'swipe-backward'
    | 'tap-thumb';

// Exact Meta ProjectFlowerbed microgesture posture thresholds (palm on edge + 3 fingers curled) with hysteresis:
const POSTURE_EDGE_SHOW = 0.50;
const POSTURE_EDGE_HIDE = 0.65;
const POSTURE_CURL_SHOW = 0.065;
const POSTURE_CURL_HIDE = 0.080;
const CURLED_TIPS = ['middle-finger-tip', 'ring-finger-tip', 'pinky-finger-tip'] as const;

const HUD_W = 256;
const HUD_H = 192;
const HUD_WORLD_W = 0.048;
const HUD_WORLD_H = HUD_WORLD_W * (HUD_H / HUD_W);
const PULSE_DURATION = 0.36;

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
    depthInstances: MeshInstance[];
    outlineInstances: MeshInstance[];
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

const DOWN = new Vec3(0, -1, 0);
const tmpRayOrigin = new Vec3();
const tmpRayEnd = new Vec3();
const tmpHudPos = new Vec3();
const tmpToThumb = new Vec3();
const tmpToCam = new Vec3();
const tmpRight = new Vec3();
const tmpUp = new Vec3();
const tmpRigUp = new Vec3();
const tmpPalmNormal = new Vec3();
const tmpMat = new Mat4();
const tmpRot = new Quat();
const tmpPointerColor = new Color(0.95, 0.95, 0.95, 0.72);

// Direct PlayCanvas port of Meta `immersive-web-sdk` `animated-hand.ts` 2-pass silhouette shader:
// Pass 1 (opaque depth-only FrontSide mask inset slightly inward) prevents internal back-finger overlap.
// Pass 2 (transparent BackSide inverted hull) renders a crisp white contour that fades smoothly at the wrist.
const HAND_DEPTH_MASK_DECL_VS = `
uniform float uHandOutlineThickness;
`;

const HAND_DEPTH_MASK_END_VS = `
#ifdef NORMALS
{
    vec3 nW = normalize(getNormal());
    vec3 pW = dPositionW - nW * uHandOutlineThickness;
    vPositionW = pW;
    gl_Position = matrix_viewProjection * vec4(pW, 1.0);
}
#endif
`;

const HAND_OUTLINE_DECL_PS = `
uniform vec3 uWristPosW;
uniform vec2 uHandFadeRange;
`;

const HAND_OUTLINE_END_PS = `
#ifdef FORWARD_PASS
{
    float wristDist = distance(vPositionW, uWristPosW);
    float alpha = clamp(smoothstep(uHandFadeRange.x, uHandFadeRange.y, wristDist), 0.0, 1.0);
    gl_FragColor = vec4(1.0, 1.0, 1.0, alpha * 0.92);
}
#endif
`;

const createHandDepthMaskMaterial = (): StandardMaterial => {
    const mat = new StandardMaterial();
    mat.name = 'XrMetaHandDepthMaskMat';
    mat.useLighting = true;
    mat.useSkybox = false;
    mat.useFog = false;
    mat.useTonemap = false;
    mat.blendType = BLEND_NONE;
    mat.cull = CULLFACE_BACK;
    mat.depthTest = true;
    mat.depthWrite = true;
    mat.redWrite = false;
    mat.greenWrite = false;
    mat.blueWrite = false;
    mat.alphaWrite = false;
    mat.shaderChunksVersion = '2.21';
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserDeclarationVS', HAND_DEPTH_MASK_DECL_VS);
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserMainEndVS', HAND_DEPTH_MASK_END_VS);
    mat.setParameter('uHandOutlineThickness', 0.0014);
    mat.update();
    return mat;
};

const createHandOutlineMaterial = (): StandardMaterial => {
    const mat = new StandardMaterial();
    mat.name = 'XrMetaHandOutlineMat';
    mat.useLighting = true;
    mat.useSkybox = false;
    mat.useFog = false;
    mat.useTonemap = false;
    mat.diffuse = new Color(1, 1, 1);
    mat.emissive = new Color(1, 1, 1);
    mat.opacity = 0.92;
    mat.blendType = BLEND_NORMAL;
    mat.cull = CULLFACE_FRONT;
    mat.depthTest = true;
    mat.depthWrite = false;
    mat.shaderChunksVersion = '2.21';
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserDeclarationPS', HAND_OUTLINE_DECL_PS);
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserMainEndPS', HAND_OUTLINE_END_PS);
    mat.setParameter('uWristPosW', [0, 0, 0]);
    mat.setParameter('uHandFadeRange', [0.03, 0.08]);
    mat.update();
    return mat;
};

const drawMinimalArrow = (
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
        ctx.scale(1.38, 1.38);
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const trace = () => {
        ctx.beginPath();
        if (dir === 'left') {
            ctx.moveTo(size * 0.42, -size * 0.72);
            ctx.lineTo(-size * 0.48, 0);
            ctx.lineTo(size * 0.42, size * 0.72);
        } else if (dir === 'right') {
            ctx.moveTo(-size * 0.42, -size * 0.72);
            ctx.lineTo(size * 0.48, 0);
            ctx.lineTo(-size * 0.42, size * 0.72);
        } else if (dir === 'up') {
            ctx.moveTo(-size * 0.72, size * 0.42);
            ctx.lineTo(0, -size * 0.48);
            ctx.lineTo(size * 0.72, size * 0.42);
        } else {
            ctx.moveTo(-size * 0.72, -size * 0.42);
            ctx.lineTo(0, size * 0.48);
            ctx.lineTo(size * 0.72, -size * 0.42);
        }
    };

    // Subtle dark halo behind the chevron so crisp white arrows stay readable against bright sky.
    ctx.strokeStyle = 'rgba(10, 14, 20, 0.55)';
    ctx.lineWidth = active ? 13 : 10;
    trace();
    ctx.stroke();

    ctx.strokeStyle = active ? accent : 'rgba(255, 255, 255, 0.92)';
    ctx.lineWidth = active ? 8 : 6;
    if (active) {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 14;
    }
    trace();
    ctx.stroke();
    ctx.restore();
};

/**
 * Render Meta-minimalist floating microgesture arrows with zero opaque box background:
 * - Idle in microgesture posture: only clean `◀` and `▶` chevrons (matching Meta IWSDK TurnSystem).
 * - On `swipe-forward` / `swipe-backward`: briefly illuminates `▲` or `▼` during the pulse.
 *
 * @param ctx - 2D canvas context.
 * @param activeAction - Active pulsing microgesture action or null when idle.
 * @param accent - Active theme accent color.
 */
const renderPhalanxHudCanvas = (
    ctx: CanvasRenderingContext2D,
    activeAction: XrMicrogestureAction | null,
    accent: string
) => {
    ctx.clearRect(0, 0, HUD_W, HUD_H);
    const cx = HUD_W * 0.5;
    const cy = HUD_H * 0.5;

    // Clean Meta-style left/right turn arrows with no background pill or clutter.
    drawMinimalArrow(ctx, 56, cy, 'left', 22, activeAction === 'swipe-left', accent);
    drawMinimalArrow(ctx, HUD_W - 56, cy, 'right', 22, activeAction === 'swipe-right', accent);

    // Show vertical step chevron only on active forward/backward swipe pulse.
    if (activeAction === 'swipe-forward') {
        drawMinimalArrow(ctx, cx, 40, 'up', 19, true, accent);
    } else if (activeAction === 'swipe-backward') {
        drawMinimalArrow(ctx, cx, HUD_H - 40, 'down', 19, true, accent);
    }
};

/**
 * Controller & hand-tracking visuals built on the official WebXR Input Profiles registry
 * (`@webxr-input-profiles/assets`), rendering bare hands with Meta IWSDK's 2-pass depth-masked
 * crisp white contour (`animated-hand.ts`) and posture-gated minimal `◀ ▶` microgesture arrows
 * (`ProjectFlowerbed` / `TurnSystem`).
 */
export class XrHandsVisuals {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly controllers = new Map<XrInputSource, ControllerVisual>();

    private readonly pending = new Set<XrInputSource>();

    private readonly fallbackControllerMat: StandardMaterial;

    private readonly fallbackHandMat: StandardMaterial;

    private readonly handDepthMaskMat: StandardMaterial;

    private readonly handOutlineMat: StandardMaterial;

    private readonly onAdd: (source: XrInputSource) => void;

    private readonly onRemove: (source: XrInputSource) => void;

    private readonly pulses: Record<'left' | 'right', PulseState> = {
        left: { action: null, remaining: 0 },
        right: { action: null, remaining: 0 }
    };

    private readonly postured: Record<'left' | 'right', boolean> = {
        left: false,
        right: false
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

        this.fallbackHandMat = new StandardMaterial();
        this.fallbackHandMat.name = 'XrFallbackHandMat';
        this.fallbackHandMat.useLighting = false;
        this.fallbackHandMat.useSkybox = false;
        this.fallbackHandMat.useFog = false;
        this.fallbackHandMat.emissive = new Color(0.85, 0.9, 0.98);
        this.fallbackHandMat.opacity = 0.35;
        this.fallbackHandMat.blendType = BLEND_NORMAL;
        this.fallbackHandMat.depthWrite = false;
        this.fallbackHandMat.update();

        this.handDepthMaskMat = createHandDepthMaskMaterial();
        this.handOutlineMat = createHandOutlineMaterial();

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
     * Trigger a brief feedback pulse on the specified hand's minimal microgesture arrows
     * when Meta Horizon OS fires a thumb swipe.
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
        this.postured.left = false;
        this.postured.right = false;
        for (const source of Array.from(this.controllers.keys())) {
            this.destroyController(source);
        }
    }

    /**
     * Update controller poses, Meta 2-pass contour hand silhouettes, and posture-gated microgesture arrows.
     *
     * @param suppressDominantRay - True when menu, ruler, markup, or teleport is active on the dominant hand.
     * @param rigScale - Active XR rig scale (scene units per physical meter) so hands/controllers stay 1:1 real size.
     * @param dominantHand - Active dominant hand (`'right'` or `'left'`).
     * @param dt - Frame delta time in seconds for microgesture pulse decay.
     * @param microgesturesEnabled - Whether Meta hand microgestures are enabled.
     * @param accentCss - Active theme accent CSS color string for illuminated arrows.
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
            if (!microgesturesEnabled) {
                this.pulses[side].action = null;
                this.pulses[side].remaining = 0;
                this.postured[side] = false;
            } else if (this.pulses[side].remaining > 0) {
                this.pulses[side].remaining = Math.max(0, this.pulses[side].remaining - dt);
                if (this.pulses[side].remaining === 0) {
                    this.pulses[side].action = null;
                }
            }
        }

        const camPos = this.cameraEntity.getPosition();
        const camUp = this.cameraEntity.up;
        getRigUp(this.cameraEntity, tmpRigUp);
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
                if (validHand && wristPos) {
                    for (const [joint, jointEntity] of visual.jointMap) {
                        const jPos = joint.getPosition();
                        const jRot = joint.getRotation();
                        if (jPos && jRot) {
                            jointEntity.setPosition(jPos);
                            jointEntity.setRotation(jRot);
                        }
                        if (visual.isFallback) {
                            const r = Math.max(0.005, Math.min(0.013, joint.radius || 0.008)) * 1.6 * rigScale;
                            jointEntity.setLocalScale(r, r, r);
                        }
                    }
                    if (!visual.isFallback) {
                        // Exact Meta `animated-hand.ts` scale & per-hand shader uniforms.
                        const handScale = rigScale * 1.03;
                        visual.entity.setLocalScale(handScale, handScale, handScale);
                        const thickness = 0.0018 * rigScale;
                        for (const mi of visual.depthInstances) {
                            mi.setParameter('uHandOutlineThickness', thickness);
                        }
                        const wristArr = [wristPos.x, wristPos.y, wristPos.z];
                        const fadeArr = [0.03 * rigScale, 0.08 * rigScale];
                        for (const mi of visual.outlineInstances) {
                            mi.setParameter('uWristPosW', wristArr);
                            mi.setParameter('uHandFadeRange', fadeArr);
                        }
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

                    // Short subtle aiming stub ONLY on physical Touch Plus controllers (never on bare hands).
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

    /**
     * Exact Meta `ProjectFlowerbed` microgesture posture check with hysteresis:
     * returns true only when the hand is held sideways on its edge (`|palmNormal · up| < 0.50..0.65`)
     * AND middle/ring/pinky fingertips are loosely curled toward the palm (`reach < 6.5..8.0 cm`).
     *
     * @param source - Tracked bare-hand XR input source.
     * @param side - `'left'` or `'right'`.
     * @param rigScale - Active XR rig scale.
     * @returns `true` while the hand is held ready for a thumb microgesture swipe.
     */
    private isMicrogesturePosture(source: XrInputSource, side: 'left' | 'right', rigScale: number): boolean {
        const hand = source.hand;
        if (!hand || !hand.tracking) {
            this.postured[side] = false;
            return false;
        }
        const wrist = hand.getJointById('wrist');
        const palm = hand.getJointById('middle-finger-metacarpal') ?? wrist;
        const wristRot = wrist?.getRotation();
        const palmPos = palm?.getPosition();
        if (!wristRot || !palmPos) {
            this.postured[side] = false;
            return false;
        }

        // WebXR wrist palm normal is local -Y.
        wristRot.transformVector(DOWN, tmpPalmNormal);
        const edge = Math.abs(tmpPalmNormal.dot(tmpRigUp));

        const invScale = 1 / Math.max(1e-4, rigScale);
        let reachSum = 0;
        let tipCount = 0;
        for (const jointId of CURLED_TIPS) {
            const tipPos = hand.getJointById(jointId)?.getPosition();
            if (tipPos) {
                reachSum += tipPos.distance(palmPos) * invScale;
                tipCount++;
            }
        }
        if (tipCount === 0) {
            this.postured[side] = false;
            return false;
        }
        const reach = reachSum / tipCount;
        const wasPostured = this.postured[side];
        this.postured[side] = wasPostured ?
            (edge < POSTURE_EDGE_HIDE && reach < POSTURE_CURL_HIDE) :
            (edge < POSTURE_EDGE_SHOW && reach < POSTURE_CURL_SHOW);
        return this.postured[side];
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
        material.opacity = 0.92;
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
        const inPosture = isDominant && !suppressDominantRay && this.isMicrogesturePosture(source, side, rigScale);

        // Exact Meta behavior: arrows stay completely hidden when hand is relaxed/open/pointing,
        // appearing ONLY when folded into the microgesture posture or during an active swipe pulse.
        if (!isPulsing && !inPosture) {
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

        const thumbJoint = source.hand.getJointById('thumb-tip') ?? source.hand.getJointById('thumb-phalanx-distal');
        const thumbPos = thumbJoint?.getPosition();
        if (thumbPos) {
            tmpToThumb.sub2(thumbPos, phalanxPos);
            const len = tmpToThumb.length();
            if (len > 1e-4) {
                tmpHudPos.addScaled(tmpToThumb, (0.010 * rigScale) / len);
            }
        }
        tmpHudPos.addScaled(camUp, 0.020 * rigScale);

        tmpToCam.sub2(camPos, tmpHudPos);
        if (tmpToCam.lengthSq() < 1e-6) {
            hud.entity.enabled = false;
            return;
        }
        tmpToCam.normalize();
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
        const scaleBoost = isPulsing ? 1 + pulseNorm * 0.16 : 1;
        quad?.setLocalScale(HUD_WORLD_W * rigScale * scaleBoost, 1, HUD_WORLD_H * rigScale * scaleBoost);
        hud.material.opacity = isPulsing ? 0.98 : 0.85;

        const key = `${isPulsing ? pulse.action : 'idle'}|${accentCss}`;
        if (key !== hud.lastKey && hud.ctx) {
            hud.lastKey = key;
            renderPhalanxHudCanvas(hud.ctx, isPulsing ? pulse.action : null, accentCss);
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
        const depthInstances: MeshInstance[] = [];
        const outlineInstances: MeshInstance[] = [];
        if (source.hand) {
            this.applyMetaTwoPassHandOutline(entity, depthInstances, outlineInstances);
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
            depthInstances,
            outlineInstances,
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
                    material: this.fallbackHandMat,
                    castShadows: false,
                    receiveShadows: false
                });
                const r = Math.max(0.005, Math.min(0.013, joint.radius || 0.008)) * 1.6;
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
            depthInstances: [],
            outlineInstances: [],
            asset: null,
            isFallback: true,
            phalanxHud: source.hand ? this.createPhalanxHud(source.handedness || 'hand') : null
        });
    }

    private applyMetaTwoPassHandOutline(
        root: Entity,
        depthOut: MeshInstance[],
        outlineOut: MeshInstance[]
    ) {
        // IMPORTANT: never reassign `r.meshInstances = ...` on an existing RenderComponent —
        // PlayCanvas's setter calls `destroyMeshInstances()` first, which destroys `mi.mesh`
        // and `mi.skinInstance`! Keep the original MeshInstance in place for Pass 1 and attach
        // Pass 2 on a dedicated sibling child Entity sharing the same mesh & GPU skinInstance.
        const renders = root.findComponents('render') as unknown as Array<{
            entity: Entity;
            meshInstances?: MeshInstance[];
        }>;
        const outlineList: MeshInstance[] = [];
        for (const r of renders) {
            if (!r.meshInstances?.length) continue;
            for (const mi of r.meshInstances) {
                // Pass 1: FrontSide depth-only mask (opaque sub-layer) preventing internal finger overlap.
                mi.material = this.handDepthMaskMat;
                mi.castShadow = false;
                mi.receiveShadow = false;
                mi.cull = false;
                depthOut.push(mi);

                // Pass 2: BackSide crisp white silhouette sharing the exact same mesh & GPU skinInstance.
                const outlineMi = new MeshInstance(mi.mesh, this.handOutlineMat, mi.node);
                outlineMi.skinInstance = mi.skinInstance;
                outlineMi.castShadow = false;
                outlineMi.receiveShadow = false;
                outlineMi.cull = false;
                outlineList.push(outlineMi);
                outlineOut.push(outlineMi);
            }
        }
        if (outlineList.length > 0) {
            const outlineEntity = new Entity('MetaHandOutline');
            outlineEntity.addComponent('render', {
                meshInstances: outlineList,
                castShadows: false,
                receiveShadows: false
            });
            root.addChild(outlineEntity);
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
        this.fallbackHandMat.destroy();
        this.handDepthMaskMat.destroy();
        this.handOutlineMat.destroy();
    }
}
