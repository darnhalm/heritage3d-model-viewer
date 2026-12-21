import type { Observer } from '@playcanvas/observer';
import {
    Color,
    Entity,
    StandardMaterial,
    Vec3,
    type AppBase,
    type XrInputSource
} from 'playcanvas';

import {
    DEFAULT_MARKUP_COLOR,
    hexToColor,
    type PoiDrawTool
} from '../poi-shape';
import { getHandPalmDotUp, getScaledRayOrigin } from './xr-ray-utils';
import type { WalkSurfaceProbeFn } from './xr-teleport';
import type { LiveShapeDraft } from '../viewer/poi-shape-renderer';

export type XrMarkupCallbacks = {
    onDraftChange: (draft: LiveShapeDraft | null) => void;
    onAddPin: (point: Vec3, normal: Vec3, color: string) => void;
    onCommitShape: (kind: 'stroke' | 'polygon', points: Vec3[], normals: Vec3[], color: string) => void;
    onUndoLast: () => void;
};

const tmpRayOrigin = new Vec3();
const tmpRayDir = new Vec3();
const tmpRayEnd = new Vec3();
const tmpColor = new Color(0.94, 0.27, 0.27, 1);

const isBtnPressed = (source: XrInputSource | null, index: number): boolean => {
    const btn = source?.gamepad?.buttons?.[index];
    return !!btn && (btn.pressed || btn.value > 0.5);
};

/**
 * Interactive VR POI Pin placement tool for both 3D Tiles/models and 2D GeoTIFFs
 * in Museum Wall / Dark Grid mode.
 *
 * Writes directly into the shared `poi.list` via callbacks so every pin authored in VR
 * appears identically in Desktop UI, VR POI Tour, and the universal Settings JSON export.
 */
export class XrMarkupTool {
    private readonly app: AppBase;

    private readonly observer: Observer;

    private readonly cameraEntity: Entity;

    private readonly callbacks: XrMarkupCallbacks;

    private readonly cursorMarker: Entity;

    private readonly cursorMat: StandardMaterial;

    private enabled = false;

    private wasTriggerHeld = false;

    private lastColorHex = DEFAULT_MARKUP_COLOR;

    private disposed = false;

    constructor(app: AppBase, observer: Observer, cameraEntity: Entity, callbacks: XrMarkupCallbacks) {
        this.app = app;
        this.observer = observer;
        this.cameraEntity = cameraEntity;
        this.callbacks = callbacks;

        this.cursorMat = new StandardMaterial();
        this.cursorMat.name = 'XrMarkupCursorMat';
        this.cursorMat.useLighting = false;
        this.cursorMat.useSkybox = false;
        this.cursorMat.useFog = false;
        this.cursorMat.diffuse = new Color(0, 0, 0);
        this.cursorMat.emissive = tmpColor.clone();
        this.cursorMat.update();

        this.cursorMarker = new Entity('XrMarkupCursor');
        this.cursorMarker.addComponent('render', {
            type: 'sphere',
            material: this.cursorMat,
            castShadows: false,
            receiveShadows: false
        });
        this.cursorMarker.enabled = false;
        this.app.root.addChild(this.cursorMarker);
    }

    get active(): boolean {
        return this.enabled;
    }

    get draftPointCount(): number {
        return 0;
    }

    get tool(): PoiDrawTool {
        return 'pin';
    }

    get color(): string {
        const raw = String(this.observer.get('poi.drawColor') ?? '').trim();
        return /^#[0-9a-f]{6}$/i.test(raw) ? raw : DEFAULT_MARKUP_COLOR;
    }

    setActive(active: boolean) {
        if (this.enabled === active) return;
        this.enabled = active;
        if (active) {
            this.observer.set('poi.drawTool', 'pin');
        } else {
            this.cursorMarker.enabled = false;
            this.wasTriggerHeld = false;
        }
    }

    setTool(_tool: PoiDrawTool) {
        this.observer.set('poi.drawTool', 'pin');
    }

    setColor(hex: string) {
        if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
        this.observer.set('poi.drawColor', hex);
    }

    finishDraft() {
        this.callbacks.onDraftChange(null);
    }

    cancelDraft() {
        this.callbacks.onDraftChange(null);
    }

    /** Remove the most recently created POI pin. */
    undo() {
        this.callbacks.onUndoLast();
    }

    reset() {
        this.setActive(false);
    }

    /**
     * Per-frame VR POI pin raycast, laser indicator, and trigger/pinch placement.
     *
     * @param dominantSource - Dominant controller / tracked hand.
     * @param pointingAtUi - True when aiming at any 2D VR panel (menu, help, map).
     * @param rigScale - Active XR rig scale (world units per physical meter).
     * @param maxDistance - Max raycast distance in world units.
     * @param probeSurface - Surface probe (3D mesh/tileset or 2D painting plane).
     * @returns True while POI pin placement is active and consuming the dominant ray.
     */
    update(
        dominantSource: XrInputSource | null,
        pointingAtUi: boolean,
        rigScale: number,
        maxDistance: number,
        probeSurface: WalkSurfaceProbeFn
    ): boolean {
        if (this.disposed || !this.enabled) {
            this.cursorMarker.enabled = false;
            return false;
        }

        const colorHex = this.color;
        if (colorHex !== this.lastColorHex) {
            this.lastColorHex = colorHex;
            hexToColor(colorHex, tmpColor);
            this.cursorMat.emissive.copy(tmpColor);
            this.cursorMat.setParameter('material_emissive', [tmpColor.r, tmpColor.g, tmpColor.b]);
        } else {
            hexToColor(colorHex, tmpColor);
        }

        if (pointingAtUi || !dominantSource) {
            this.cursorMarker.enabled = false;
            this.wasTriggerHeld = false;
            return false;
        }

        getScaledRayOrigin(dominantSource, this.cameraEntity, tmpRayOrigin);
        tmpRayDir.copy(dominantSource.getDirection()).normalize();

        const hit = probeSurface(tmpRayOrigin, tmpRayDir, maxDistance);
        if (hit) {
            this.app.drawLine(tmpRayOrigin, hit.point, tmpColor);
            this.cursorMarker.enabled = true;
            this.cursorMarker.setPosition(hit.point);
            const dotSize = 0.016 * rigScale;
            this.cursorMarker.setLocalScale(dotSize, dotSize, dotSize);
        } else {
            this.cursorMarker.enabled = false;
            tmpRayEnd.copy(tmpRayOrigin).addScaled(tmpRayDir, 3.0 * rigScale);
            this.app.drawLine(tmpRayOrigin, tmpRayEnd, tmpColor);
        }

        const palmDotUp = dominantSource.hand ? getHandPalmDotUp(dominantSource, this.cameraEntity) : null;
        const handInverted = palmDotUp !== null && palmDotUp > 0.35;
        const triggerHeld = !handInverted && (!!dominantSource.selecting || isBtnPressed(dominantSource, 0));
        const triggerJustPressed = triggerHeld && !this.wasTriggerHeld;

        if (triggerJustPressed && hit) {
            this.callbacks.onAddPin(hit.point.clone(), hit.normal.clone(), colorHex);
        }

        this.wasTriggerHeld = triggerHeld;
        return true;
    }

    destroy() {
        if (this.disposed) return;
        this.reset();
        this.disposed = true;
        this.cursorMarker.destroy();
        this.cursorMat.destroy();
    }
}
