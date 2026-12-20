import {
    BLEND_NORMAL,
    Color,
    Entity,
    StandardMaterial,
    Vec3,
    XRHAND_LEFT,
    XRHAND_RIGHT,
    type AppBase,
    type Asset,
    type ContainerResource,
    type XrInputSource,
    type XrJoint
} from 'playcanvas';

import { getScaledRayOrigin } from './xr-ray-utils';

const PROFILES_BASE_URL = 'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets/dist/profiles';

type ControllerVisual = {
    entity: Entity;
    jointMap: Map<XrJoint, Entity>;
    asset: Asset | null;
    isFallback: boolean;
};

type WebXrProfileJson = {
    profileId?: string;
    layouts?: Record<string, { assetPath?: string }>;
};

const tmpRayOrigin = new Vec3();
const tmpRayEnd = new Vec3();
const tmpPointerColor = new Color(0.95, 0.95, 0.95, 0.72);

/**
 * Lightweight controller & hand-tracking visuals built on the official WebXR Input Profiles
 * registry (`@webxr-input-profiles/assets`, same mechanism as PlayCanvas `xr-controllers.mjs`),
 * with an instant minimal procedural fallback if the CDN is slow or unreachable.
 */
export class XrHandsVisuals {
    private readonly app: AppBase;

    private readonly cameraEntity: Entity;

    private readonly controllers = new Map<XrInputSource, ControllerVisual>();

    private readonly pending = new Set<XrInputSource>();

    private readonly fallbackControllerMat: StandardMaterial;

    private readonly fallbackHandMat: StandardMaterial;

    private readonly onAdd: (source: XrInputSource) => void;

    private readonly onRemove: (source: XrInputSource) => void;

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
        this.fallbackHandMat.diffuse = new Color(0.75, 0.78, 0.82);
        this.fallbackHandMat.emissive = new Color(0.18, 0.2, 0.22);
        this.fallbackHandMat.opacity = 0.78;
        this.fallbackHandMat.blendType = BLEND_NORMAL;
        this.fallbackHandMat.update();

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
        for (const source of Array.from(this.controllers.keys())) {
            this.destroyController(source);
        }
    }

    /**
     * Update controller and hand joint poses every XR frame.
     *
     * @param suppressDominantRay - True when menu, ruler, or teleport is already drawing a dominant-hand ray.
     * @param rigScale - Active XR rig scale (scene units per physical meter) so controllers stay 1:1 real size.
     * @param dominantHand - Active dominant hand (`'right'` or `'left'`).
     */
    update(suppressDominantRay: boolean, rigScale: number, dominantHand: 'left' | 'right' = 'right') {
        if (this.disposed || !this.app.xr?.active) return;

        const camPos = this.cameraEntity.getPosition();
        const minEyeDist = 0.16 * rigScale;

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
                }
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
                    const aimHand = dominantHand === 'left' ? XRHAND_LEFT : XRHAND_RIGHT;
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
            isFallback: false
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
            isFallback: true
        });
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
        this.fallbackControllerMat.destroy();
        this.fallbackHandMat.destroy();
    }
}
