import {
    ADDRESS_CLAMP_TO_EDGE,
    BLEND_NORMAL,
    CULLFACE_BACK,
    CULLFACE_NONE,
    FILTER_LINEAR,
    PIXELFORMAT_RGBA8,
    SHADERLANGUAGE_GLSL,
    SORTMODE_BACK2FRONT,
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

import { isXrPoseInHumanReach, isXrSourceTracked } from './xr-pose-guard';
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

type ControllerTransformResponse = {
    property: 'button' | 'xAxis' | 'yAxis';
    valueNode: Entity;
    minPos: Vec3;
    maxPos: Vec3;
    minRot: Quat;
    maxRot: Quat;
    lastT: number;
};

type ControllerComponentBinding = {
    type: string;
    buttonIndex: number | null;
    xAxisIndex: number | null;
    yAxisIndex: number | null;
    responses: ControllerTransformResponse[];
    meshes: MeshInstance[];
    lastGlowKey: string;
};

type ControllerVisual = {
    entity: Entity;
    jointMap: Map<XrJoint, Entity>;
    handInstances: MeshInstance[];
    componentBindings: ControllerComponentBinding[];
    asset: Asset | null;
    isFallback: boolean;
    phalanxHud: PhalanxHud | null;
};

type WebXrProfileVisualResponse = {
    componentProperty?: 'button' | 'xAxis' | 'yAxis' | 'state';
    valueNodeProperty?: 'transform' | 'visibility';
    valueNodeName?: string;
    minNodeName?: string;
    maxNodeName?: string;
};

type WebXrProfileComponent = {
    type?: string;
    gamepadIndices?: {
        button?: number;
        xAxis?: number;
        yAxis?: number;
    };
    rootNodeName?: string;
    visualResponses?: Record<string, WebXrProfileVisualResponse>;
};

type WebXrProfileLayout = {
    assetPath?: string;
    components?: Record<string, WebXrProfileComponent>;
};

type WebXrProfileJson = {
    profileId?: string;
    layouts?: Record<string, WebXrProfileLayout>;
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
const tmpAnimPos = new Vec3();
const tmpAnimRot = new Quat();
const tmpPointerColor = new Color(0.95, 0.95, 0.95, 0.72);

const parseCssToLinearRgb = (css: string): [number, number, number] => {
    const srgb = (v: number) => {
        const c = Math.max(0, Math.min(1, v));
        return c * c;
    };
    const rgbMatch = css.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        return [srgb(Number(rgbMatch[1]) / 255), srgb(Number(rgbMatch[2]) / 255), srgb(Number(rgbMatch[3]) / 255)];
    }
    const hex = css.trim().replace('#', '');
    if (hex.length === 6) {
        const n = parseInt(hex, 16);
        if (Number.isFinite(n)) {
            return [srgb(((n >> 16) & 255) / 255), srgb(((n >> 8) & 255) / 255), srgb((n & 255) / 255)];
        }
    }
    return [1.0, 0.04, 0.0];
};

// Single-pass translucent Meta-style contour shader on PlayCanvas StandardMaterial:
// - Keeps 100% stock PlayCanvas GPU bone skinning (ZERO vertex shader overrides, ZERO shared skinInstances).
// - Uses `depthWrite = true` so back fingers never bleed through front fingers.
// - Renders a clean subtle interior + crisp bright white rim fading smoothly at the wrist.
const HAND_CONTOUR_DECL_PS = `
uniform vec3 uWristPosW;
uniform vec2 uHandFadeRange;
`;

const HAND_CONTOUR_END_PS = `
#if defined(FORWARD_PASS) && defined(LIT_NEEDS_NORMAL)
{
    float ndv = clamp(abs(dot(normalize(dVertexNormalW), normalize(dViewDirW))), 0.0, 1.0);
    float rim = pow(1.0 - ndv, 2.2);
    float wristFade = clamp(smoothstep(uHandFadeRange.x, uHandFadeRange.y, distance(vPositionW, uWristPosW)), 0.0, 1.0);
    vec3 coreCol = vec3(0.72, 0.82, 0.95);
    vec3 rimCol = vec3(1.0, 1.0, 1.0);
    gl_FragColor.rgb = mix(coreCol, rimCol, rim);
    gl_FragColor.a = clamp((0.14 + rim * 0.78) * wristFade, 0.0, 0.92);
}
#endif
`;

const createCleanHandMaterial = (): StandardMaterial => {
    const mat = new StandardMaterial();
    mat.name = 'XrMetaHandContourMat';
    mat.useLighting = true;
    mat.useSkybox = false;
    mat.useFog = false;
    mat.useTonemap = false;
    mat.diffuse = new Color(0.72, 0.82, 0.95);
    mat.emissive = new Color(0.45, 0.56, 0.7);
    mat.opacity = 0.25;
    mat.blendType = BLEND_NORMAL;
    mat.cull = CULLFACE_BACK;
    mat.depthTest = true;
    mat.depthWrite = true;
    mat.shaderChunksVersion = '2.21';
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserDeclarationPS', HAND_CONTOUR_DECL_PS);
    mat.getShaderChunks(SHADERLANGUAGE_GLSL).set('litUserMainEndPS', HAND_CONTOUR_END_PS);
    mat.setParameter('uWristPosW', [0, 0, 0]);
    mat.setParameter('uHandFadeRange', [0.025, 0.075]);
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

const renderPhalanxHudCanvas = (
    ctx: CanvasRenderingContext2D,
    activeAction: XrMicrogestureAction | null,
    accent: string
) => {
    ctx.clearRect(0, 0, HUD_W, HUD_H);
    const cx = HUD_W * 0.5;
    const cy = HUD_H * 0.5;

    drawMinimalArrow(ctx, 56, cy, 'left', 22, activeAction === 'swipe-left', accent);
    drawMinimalArrow(ctx, HUD_W - 56, cy, 'right', 22, activeAction === 'swipe-right', accent);

    if (activeAction === 'swipe-forward') {
        drawMinimalArrow(ctx, cx, 40, 'up', 19, true, accent);
    } else if (activeAction === 'swipe-backward') {
        drawMinimalArrow(ctx, cx, HUD_H - 40, 'down', 19, true, accent);
    }
};

/**
 * Controller & hand-tracking visuals built on the official WebXR Input Profiles registry
 * (`@webxr-input-profiles/assets`), rendering bare hands with a clean single-pass depth-written
 * Fresnel contour and posture-gated minimal `◀ ▶` microgesture arrows (`ProjectFlowerbed`).
 */
export class XrHandsVisuals {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly controllers = new Map<XrInputSource, ControllerVisual>();

    private readonly pending = new Set<XrInputSource>();

    private readonly fallbackControllerMat: StandardMaterial;

    private readonly fallbackHandMat: StandardMaterial;

    private readonly cleanHandMat: StandardMaterial;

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

    private handsLayer: Layer | null = null;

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
        this.fallbackHandMat.depthWrite = true;
        this.fallbackHandMat.update();

        this.cleanHandMat = createCleanHandMaterial();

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
     * Trigger a brief feedback pulse on the specified hand's minimal microgesture arrows.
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
     * Update controller poses, translucent hand silhouettes, and posture-gated microgesture arrows.
     *
     * @param suppressDominantRay - True when menu, ruler, markup, or teleport is active on the dominant hand.
     * @param rigScale - Active XR rig scale (scene units per physical meter) so hands/controllers stay 1:1 real size.
     * @param dominantHand - Active dominant hand (`'right'` or `'left'`).
     * @param dt - Frame delta time in seconds for microgesture pulse decay.
     * @param microgesturesEnabled - Whether Meta hand microgestures are enabled.
     * @param accentCss - Active theme accent CSS color string for illuminated arrows.
     * @param sustainedAction - Active continuous smooth-cruise microgesture direction, if any.
     * @param sustainedSide - Hand side driving the active smooth-cruise motion, if any.
     */
    update(
        suppressDominantRay: boolean,
        rigScale: number,
        dominantHand: 'left' | 'right' = 'right',
        dt = 0.016,
        microgesturesEnabled = true,
        accentCss = '#ff3300',
        sustainedAction: XrMicrogestureAction | null = null,
        sustainedSide: 'left' | 'right' | null = null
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

        const activeBareHands = new Set<string>();
        for (const source of this.controllers.keys()) {
            if (source.hand && isXrSourceTracked(source) && source.handedness) {
                activeBareHands.add(source.handedness);
            }
        }

        for (const [source, visual] of this.controllers) {
            if (source.hand) {
                const wrist = source.hand.getJointById('wrist');
                const tip = source.hand.getJointById('index-finger-tip');
                const wristPos = wrist?.getPosition();
                const tipPos = tip?.getPosition();

                const validHand = isXrSourceTracked(source) &&
                    !!wristPos &&
                    wristPos.lengthSq() > 1e-4 &&
                    wristPos.distance(camPos) > minEyeDist &&
                    isXrPoseInHumanReach(wristPos, camPos, rigScale) &&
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
                        visual.entity.setLocalScale(rigScale, rigScale, rigScale);
                        const wristArr = [wristPos.x, wristPos.y, wristPos.z];
                        const fadeArr = [0.025 * rigScale, 0.075 * rigScale];
                        for (const mi of visual.handInstances) {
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
                    accentCss,
                    sustainedAction,
                    sustainedSide
                );
            } else {
                const localPos = source.getLocalPosition();
                const pos = source.getPosition();
                const rot = source.getRotation();
                const overriddenByHand = !!source.handedness && activeBareHands.has(source.handedness);
                const hasValidGrip = !overriddenByHand &&
                    isXrSourceTracked(source) &&
                    !!localPos &&
                    !!pos &&
                    !!rot &&
                    localPos.lengthSq() > 1e-4 &&
                    pos.distance(camPos) > minEyeDist &&
                    isXrPoseInHumanReach(pos, camPos, rigScale);

                if (hasValidGrip) {
                    visual.entity.enabled = true;
                    visual.entity.setPosition(pos);
                    visual.entity.setRotation(rot);
                    visual.entity.setLocalScale(rigScale, rigScale, rigScale);
                    if (visual.componentBindings.length > 0) {
                        this.updateControllerBindings(source, visual.componentBindings, accentCss);
                    }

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

    private ensureHandsLayer(): Layer {
        if (this.handsLayer) return this.handsLayer;
        this.handsLayer = new Layer({
            name: 'XrHands',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_BACK2FRONT
        });
        // Render hands & controllers strictly AFTER XrWristMenu (which writes its panel depth
        // via depthFunc = FUNC_ALWAYS + depthWrite = true) so fingers in front of the menu
        // naturally appear over the canvas while hands behind the menu are occluded by it.
        const wristLayer = this.app.scene.layers.getLayerByName('XrWristMenu');
        const wristIdx = wristLayer ? this.app.scene.layers.getTransparentIndex(wristLayer) : -1;
        if (wristIdx >= 0) {
            this.app.scene.layers.insert(this.handsLayer, wristIdx + 1);
        } else {
            this.app.scene.layers.push(this.handsLayer);
        }
        const cam = this.cameraEntity.camera;
        if (cam && !cam.layers.includes(this.handsLayer.id)) {
            cam.layers = [...cam.layers, this.handsLayer.id];
        }
        return this.handsLayer;
    }

    private assignEntityToHandsLayer(root: Entity, layerId: number) {
        const renders = root.findComponents('render') as unknown as Array<{ layers: number[] }>;
        for (const r of renders) {
            r.layers = [layerId];
        }
    }

    private ensureHudLayer(): Layer {
        if (this.hudLayer) return this.hudLayer;
        const handsLayer = this.ensureHandsLayer();
        this.hudLayer = new Layer({
            name: 'XrHandPhalanxHud',
            opaqueSortMode: SORTMODE_NONE,
            transparentSortMode: SORTMODE_NONE
        });
        const handsTransIdx = this.app.scene.layers.getTransparentIndex(handsLayer);
        if (handsTransIdx >= 0) {
            this.app.scene.layers.insertTransparent(this.hudLayer, handsTransIdx + 1);
        } else {
            this.app.scene.layers.pushTransparent(this.hudLayer);
        }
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
        material.depthTest = true;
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
        accentCss: string,
        sustainedAction: XrMicrogestureAction | null,
        sustainedSide: 'left' | 'right' | null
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
        const activeSustained = sustainedAction && sustainedSide === side ? sustainedAction : null;
        const isDominant = side === dominantHand;
        const inPosture = isDominant && !suppressDominantRay && this.isMicrogesturePosture(source, side, rigScale);

        if (!isPulsing && !activeSustained && !inPosture) {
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
        const activeAction = isPulsing ? pulse.action : activeSustained;
        const pulseNorm = isPulsing ? Math.min(1, pulse.remaining / PULSE_DURATION) : (activeSustained ? 0.45 : 0);
        const scaleBoost = activeAction ? 1 + pulseNorm * 0.16 : 1;
        quad?.setLocalScale(HUD_WORLD_W * rigScale * scaleBoost, 1, HUD_WORLD_H * rigScale * scaleBoost);
        hud.material.opacity = activeAction ? 0.98 : 0.85;

        const key = `${activeAction ?? 'idle'}|${accentCss}`;
        if (key !== hud.lastKey && hud.ctx) {
            hud.lastKey = key;
            renderPhalanxHudCanvas(hud.ctx, activeAction, accentCss);
            hud.texture.upload();
        }
    }

    private async handleInputSourceAdd(source: XrInputSource) {
        if (this.disposed) return;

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

        this.destroyController(source);

        const handsLayer = this.ensureHandsLayer();
        const entity = container.instantiateRenderEntity();
        this.disableShadows(entity);
        this.assignEntityToHandsLayer(entity, handsLayer.id);
        const handInstances: MeshInstance[] = [];
        if (source.hand) {
            this.applyCleanHandMaterial(entity, handInstances);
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
        const componentBindings = source.hand ? [] : this.buildControllerBindings(entity, loaded.layout);

        this.controllers.set(source, {
            entity,
            jointMap,
            handInstances,
            componentBindings,
            asset: loaded.asset,
            isFallback: false,
            phalanxHud: source.hand ? this.createPhalanxHud(source.handedness || 'hand') : null
        });
    }

    /**
     * Build live WebXR Input Profiles animation & emissive highlight bindings from the loaded
     * controller GLB hierarchy and `profile.json` layout (0 extra draw calls / 0 extra VRAM).
     *
     * @param root - Instantiated controller GLB entity.
     * @param layout - Handedness layout section from `profile.json`.
     * @returns List of bound interactive components (triggers, grips, thumbsticks, face buttons).
     */
    private buildControllerBindings(root: Entity, layout?: WebXrProfileLayout): ControllerComponentBinding[] {
        const components = layout?.components;
        if (!components) return [];
        const bindings: ControllerComponentBinding[] = [];

        for (const comp of Object.values(components)) {
            if (!comp) continue;
            const indices = comp.gamepadIndices;
            const buttonIndex = typeof indices?.button === 'number' ? indices.button : null;
            const xAxisIndex = typeof indices?.xAxis === 'number' ? indices.xAxis : null;
            const yAxisIndex = typeof indices?.yAxis === 'number' ? indices.yAxis : null;
            if (buttonIndex === null && xAxisIndex === null && yAxisIndex === null) continue;

            const responses: ControllerTransformResponse[] = [];
            let fallbackMeshNode: Entity | null = null;
            for (const vr of Object.values(comp.visualResponses ?? {})) {
                if (
                    vr?.valueNodeProperty !== 'transform' ||
                    (vr.componentProperty !== 'button' && vr.componentProperty !== 'xAxis' && vr.componentProperty !== 'yAxis') ||
                    !vr.valueNodeName ||
                    !vr.minNodeName ||
                    !vr.maxNodeName
                ) {
                    continue;
                }
                const valueNode = root.findByName(vr.valueNodeName) as Entity | null;
                const minNode = root.findByName(vr.minNodeName) as Entity | null;
                const maxNode = root.findByName(vr.maxNodeName) as Entity | null;
                if (!valueNode || !minNode || !maxNode) continue;
                if (!fallbackMeshNode) fallbackMeshNode = valueNode;
                responses.push({
                    property: vr.componentProperty,
                    valueNode,
                    minPos: minNode.getLocalPosition().clone(),
                    maxPos: maxNode.getLocalPosition().clone(),
                    minRot: minNode.getLocalRotation().clone(),
                    maxRot: maxNode.getLocalRotation().clone(),
                    lastT: Number.NaN
                });
            }

            const meshRoot = (comp.rootNodeName ? root.findByName(comp.rootNodeName) as Entity | null : null) ?? fallbackMeshNode;
            const meshes: MeshInstance[] = [];
            if (meshRoot) {
                const renders = meshRoot.findComponents('render') as unknown as Array<{ meshInstances?: MeshInstance[] }>;
                for (const r of renders) {
                    if (!r.meshInstances?.length) continue;
                    for (const mi of r.meshInstances) {
                        meshes.push(mi);
                    }
                }
            }

            if (responses.length > 0 || meshes.length > 0) {
                bindings.push({
                    type: comp.type || 'button',
                    buttonIndex,
                    xAxisIndex,
                    yAxisIndex,
                    responses,
                    meshes,
                    lastGlowKey: ''
                });
            }
        }

        return bindings;
    }

    /**
     * Animate physical button/trigger/thumbstick travel and drive subtle capacitive-touch
     * + vivid accent-color press emissive glow on the controller mesh instances.
     *
     * @param source - Active WebXR controller input source.
     * @param bindings - Pre-resolved component bindings for this controller.
     * @param accentCss - Active theme accent CSS color.
     */
    private updateControllerBindings(
        source: XrInputSource,
        bindings: ControllerComponentBinding[],
        accentCss: string
    ) {
        const gp = source.gamepad;
        if (!gp) return;
        const buttons = gp.buttons ?? [];
        const axes = gp.axes ?? [];
        const [accR, accG, accB] = parseCssToLinearRgb(accentCss);

        for (const b of bindings) {
            const btn = b.buttonIndex !== null ? buttons[b.buttonIndex] : undefined;
            const btnVal = btn ? Math.max(0, Math.min(1, btn.value || (btn.pressed ? 1 : 0))) : 0;
            const rawX = b.xAxisIndex !== null && Number.isFinite(axes[b.xAxisIndex]) ? axes[b.xAxisIndex] : 0;
            const rawY = b.yAxisIndex !== null && Number.isFinite(axes[b.yAxisIndex]) ? axes[b.yAxisIndex] : 0;
            const xAxis = Math.max(-1, Math.min(1, rawX));
            const yAxis = Math.max(-1, Math.min(1, rawY));

            for (const resp of b.responses) {
                let t = 0;
                if (resp.property === 'button') {
                    t = btnVal;
                } else if (resp.property === 'xAxis') {
                    t = (xAxis + 1) * 0.5;
                } else {
                    t = (yAxis + 1) * 0.5;
                }
                if (Number.isNaN(resp.lastT) || Math.abs(t - resp.lastT) > 0.002) {
                    resp.lastT = t;
                    tmpAnimPos.lerp(resp.minPos, resp.maxPos, t);
                    tmpAnimRot.slerp(resp.minRot, resp.maxRot, t);
                    resp.valueNode.setLocalPosition(tmpAnimPos);
                    resp.valueNode.setLocalRotation(tmpAnimRot);
                }
            }

            if (b.meshes.length === 0) continue;

            const axisMag = (b.xAxisIndex !== null || b.yAxisIndex !== null) ? Math.hypot(xAxis, yAxis) : 0;
            const axisStrength = axisMag > 0.14 ? Math.min(1, (axisMag - 0.14) / 0.86) : 0;
            const pressStrength = Math.max(btn?.pressed ? 1 : (btnVal > 0.06 ? btnVal : 0), axisStrength);
            const touched = !!btn?.touched;

            let er = 0;
            let eg = 0;
            let eb = 0;
            let glowKey = '0';
            if (pressStrength > 0.02) {
                const intensity = 0.45 + 0.95 * pressStrength;
                er = accR * intensity;
                eg = accG * intensity;
                eb = accB * intensity;
                glowKey = `p:${Math.round(pressStrength * 20)}:${accentCss}`;
            } else if (touched) {
                er = 0.14;
                eg = 0.17;
                eb = 0.22;
                glowKey = 't';
            }

            if (glowKey !== b.lastGlowKey) {
                b.lastGlowKey = glowKey;
                const emissiveArr = [er, eg, eb];
                for (const mi of b.meshes) {
                    mi.setParameter('material_emissive', emissiveArr);
                    mi.setParameter('material_emissiveIntensity', 1);
                }
            }
        }
    }

    private attachFallbackVisual(source: XrInputSource) {
        this.destroyController(source);

        const handsLayer = this.ensureHandsLayer();
        const root = new Entity(`XrFallback_${source.handedness}`);
        const jointMap = new Map<XrJoint, Entity>();

        if (source.hand) {
            for (const joint of source.hand.joints) {
                const dot = new Entity(joint.id);
                dot.addComponent('render', {
                    type: 'sphere',
                    material: this.fallbackHandMat,
                    castShadows: false,
                    receiveShadows: false,
                    layers: [handsLayer.id]
                });
                const r = Math.max(0.005, Math.min(0.013, joint.radius || 0.008)) * 1.6;
                dot.setLocalScale(r, r, r);
                root.addChild(dot);
                jointMap.set(joint, dot);
            }
        } else {
            const handle = new Entity('Handle');
            handle.addComponent('render', {
                type: 'capsule',
                material: this.fallbackControllerMat,
                castShadows: false,
                receiveShadows: false,
                layers: [handsLayer.id]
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
                receiveShadows: false,
                layers: [handsLayer.id]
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
            handInstances: [],
            componentBindings: [],
            asset: null,
            isFallback: true,
            phalanxHud: source.hand ? this.createPhalanxHud(source.handedness || 'hand') : null
        });
    }

    private applyCleanHandMaterial(root: Entity, outInstances: MeshInstance[]) {
        const renders = root.findComponents('render') as unknown as Array<{ meshInstances?: MeshInstance[] }>;
        for (const r of renders) {
            if (!r.meshInstances?.length) continue;
            for (const mi of r.meshInstances) {
                mi.material = this.cleanHandMat;
                mi.castShadow = false;
                mi.receiveShadow = false;
                mi.cull = false;
                outInstances.push(mi);
            }
        }
    }

    private async tryLoadProfiles(
        source: XrInputSource,
        profiles: string[],
        index = 0
    ): Promise<{ profileId: string; asset: Asset; layout?: WebXrProfileLayout } | null> {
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
    ): Promise<{ profileId: string; asset: Asset; layout?: WebXrProfileLayout } | null> {
        const profileUrl = `${PROFILES_BASE_URL}/${profileId}/profile.json`;
        try {
            const response = await fetch(profileUrl);
            if (!response.ok) return null;

            const profile = (await response.json()) as WebXrProfileJson;
            const handedness = source.handedness || 'none';
            const layout = profile.layouts?.[handedness];
            const layoutPath = layout?.assetPath || '';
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

            return { profileId: resolvedProfileId, asset, layout };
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
        if (this.handsLayer) {
            const cam = this.cameraEntity.camera;
            if (cam) {
                cam.layers = cam.layers.filter(id => id !== this.handsLayer!.id);
            }
            this.app.scene.layers.remove(this.handsLayer);
            this.handsLayer = null;
        }
        this.fallbackControllerMat.destroy();
        this.fallbackHandMat.destroy();
        this.cleanHandMat.destroy();
    }
}
