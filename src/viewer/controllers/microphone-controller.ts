import { Observer } from '@playcanvas/observer';
import { Vec3 } from 'playcanvas';

export type HelperStatus = 'normal' | 'ok' | 'warn' | 'alarm';

export type HelperGeoPosition = {
    lat: number;
    lon: number;
    alt?: number;
};

export type SceneHelperEntry = {
    id: string;
    name: string;
    type?: string;
    group?: string;
    color?: string;
    position: [number, number, number];
    /** Optional WGS84 geographic coordinates resolved against georeferenced 3D Tiles. */
    geo?: HelperGeoPosition;
    /** Имя Google Material Icon (ligature), напр. "sensors"/"thermostat"/"directions_car"/"mic". */
    icon?: string;
    /** Можно ли выбирать/двигать этот хелпер гизмо. false → фиксирован для редактирования, но клик всё равно шлёт событие хосту. */
    editable?: boolean;
    /** Живое показание телеметрии рядом с названием (напр. "23.4 °C", "42%"). */
    value?: string;
    /** Статус объекта/датчика: 'normal' | 'ok' | 'warn' | 'alarm'. */
    status?: HelperStatus;
    /** Длительность плавной интерполяции перемещения в мс (0 = мгновенно, макс. 5000). */
    smoothingMs?: number;
    /** Длина 3D-хвоста траектории в точках (0 = выкл, макс. 200). */
    trailLength?: number;
    /** Произвольные метаданные хоста, возвращаемые при клике по маркеру. */
    meta?: Record<string, unknown>;
};

type MicrophoneControllerArgs = {
    canvas: HTMLCanvasElement;
    observer: Observer;
    onSelect?: (id: string) => void;
    onClick?: (helper: SceneHelperEntry, position: Vec3) => void;
};

type MarkerDomRecord = {
    el: HTMLDivElement;
    iconEl: HTMLSpanElement;
    nameEl: HTMLSpanElement;
    valueEl: HTMLSpanElement;
    iconKey: string;
    colorKey: string;
    statusKey: HelperStatus;
    nameText: string;
    valueText: string;
};

type HelperMotionState = {
    fromX: number;
    fromY: number;
    fromZ: number;
    targetX: number;
    targetY: number;
    targetZ: number;
    currentX: number;
    currentY: number;
    currentZ: number;
    startMs: number;
    durationMs: number;
};

const isMicHelper = (value: string) => /^mic(?:[_-]|$)/i.test(value) || /^mic[A-Z0-9]/.test(value);
const ICON_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;
const SAFE_COLOR_PATTERN = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s+-]{1,64}\)|[a-z]{3,24})$/i;
const DEFAULT_HELPER_COLOR = '#f5b642';
const MAX_SMOOTHING_MS = 5000;
const MAX_TRAIL_LENGTH = 200;
const TRAIL_MIN_STEP_SQ = 1e-8;

const sanitizeHelperIcon = (icon: string | undefined): string | undefined => {
    if (typeof icon !== 'string') return undefined;
    const trimmed = icon.trim();
    return ICON_NAME_PATTERN.test(trimmed) ? trimmed : undefined;
};

const sanitizeHelperColor = (color: string | undefined): string => {
    if (typeof color !== 'string') return DEFAULT_HELPER_COLOR;
    const trimmed = color.trim();
    return SAFE_COLOR_PATTERN.test(trimmed) ? trimmed : DEFAULT_HELPER_COLOR;
};

const sanitizeHelperStatus = (status: unknown): HelperStatus => {
    return status === 'ok' || status === 'warn' || status === 'alarm' ? status : 'normal';
};

const clampSmoothingMs = (value: unknown): number => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_SMOOTHING_MS, Math.round(n));
};

const clampTrailLength = (value: unknown): number => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_TRAIL_LENGTH, Math.floor(n));
};

/** Load the legacy ligature font only for hosts that actually send `helper.icon`. */
const ensureMaterialIconsFont = () => {
    if (document.getElementById('material-icons-font')) return;
    const link = document.createElement('link');
    link.id = 'material-icons-font';
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/icon?family=Material+Icons';
    link.referrerPolicy = 'no-referrer';
    document.head.appendChild(link);
};

class MicrophoneController {
    private canvas: HTMLCanvasElement;

    private observer: Observer;

    private onSelect?: (id: string) => void;

    private onClick?: (helper: SceneHelperEntry, position: Vec3) => void;

    private overlay: HTMLDivElement | null = null;

    private markers = new Map<string, MarkerDomRecord>();

    private helpers = new Map<string, SceneHelperEntry>();

    private motions = new Map<string, HelperMotionState>();

    private trails = new Map<string, Vec3[]>();

    private scratchPos = new Vec3();

    constructor(args: MicrophoneControllerArgs) {
        this.canvas = args.canvas;
        this.observer = args.observer;
        this.onSelect = args.onSelect;
        this.onClick = args.onClick;
        this.initOverlay();
    }

    private initOverlay() {
        const wrapper = this.canvas.parentElement;
        if (!wrapper) return;

        this.overlay = document.createElement('div');
        this.overlay.className = 'mic-overlay';
        this.overlay.style.position = 'absolute';
        this.overlay.style.inset = '0';
        this.overlay.style.pointerEvents = 'none';
        this.overlay.style.zIndex = '22'; // Above standard POIs
        wrapper.appendChild(this.overlay);
    }

    dispose() {
        this.clearAll();
        this.overlay?.remove();
        this.overlay = null;
    }

    setHelper(helper: SceneHelperEntry) {
        const now = performance.now();
        const prevMotion = this.motions.get(helper.id);
        const smoothingMs = clampSmoothingMs(helper.smoothingMs);
        const [tx, ty, tz] = helper.position;

        if (!prevMotion || smoothingMs <= 0) {
            this.motions.set(helper.id, {
                fromX: tx,
                fromY: ty,
                fromZ: tz,
                targetX: tx,
                targetY: ty,
                targetZ: tz,
                currentX: tx,
                currentY: ty,
                currentZ: tz,
                startMs: now,
                durationMs: 0
            });
        } else {
            this.advanceMotion(prevMotion, now);
            prevMotion.fromX = prevMotion.currentX;
            prevMotion.fromY = prevMotion.currentY;
            prevMotion.fromZ = prevMotion.currentZ;
            prevMotion.targetX = tx;
            prevMotion.targetY = ty;
            prevMotion.targetZ = tz;
            prevMotion.startMs = now;
            prevMotion.durationMs = smoothingMs;
        }

        const trailLen = clampTrailLength(helper.trailLength);
        if (trailLen > 0) {
            let pts = this.trails.get(helper.id);
            if (!pts) {
                pts = [];
                this.trails.set(helper.id, pts);
            }
            const last = pts[pts.length - 1];
            const dx = last ? tx - last.x : 1;
            const dy = last ? ty - last.y : 1;
            const dz = last ? tz - last.z : 1;
            if (!last || dx * dx + dy * dy + dz * dz > TRAIL_MIN_STEP_SQ) {
                pts.push(new Vec3(tx, ty, tz));
                if (pts.length > trailLen) {
                    pts.splice(0, pts.length - trailLen);
                }
            }
        } else {
            this.trails.delete(helper.id);
        }

        this.helpers.set(helper.id, helper);
        this.syncMarkerDom(helper);
    }

    setHelpers(helpers: SceneHelperEntry[]) {
        const activeIds = new Set<string>();
        helpers.forEach((helper) => {
            activeIds.add(helper.id);
            this.setHelper(helper);
        });
        [...this.helpers.keys()].forEach((id) => {
            if (!activeIds.has(id)) this.removeHelper(id);
        });
    }

    moveMicrophone(id: string, name: string, position: { x: number; y: number; z: number }) {
        this.setHelper({
            id,
            name: name || id,
            type: 'audio-source',
            group: 'mic',
            icon: 'mic',
            position: [position.x, position.y, position.z]
        });
    }

    private advanceMotion(m: HelperMotionState, now: number): boolean {
        if (m.durationMs <= 0) {
            m.currentX = m.targetX;
            m.currentY = m.targetY;
            m.currentZ = m.targetZ;
            return false;
        }
        const t = Math.min(1, Math.max(0, (now - m.startMs) / m.durationMs));
        m.currentX = m.fromX + (m.targetX - m.fromX) * t;
        m.currentY = m.fromY + (m.targetY - m.fromY) * t;
        m.currentZ = m.fromZ + (m.targetZ - m.fromZ) * t;
        if (t >= 1) {
            m.durationMs = 0;
            return false;
        }
        return true;
    }

    hasActiveMotion(): boolean {
        const now = performance.now();
        for (const m of this.motions.values()) {
            if (m.durationMs > 0 && now - m.startMs < m.durationMs) {
                return true;
            }
        }
        return false;
    }

    private syncMarkerDom(helper: SceneHelperEntry) {
        if (!this.overlay) return;

        let rec = this.markers.get(helper.id);
        if (!rec) {
            const el = document.createElement('div');
            el.className = 'mic-marker';
            el.draggable = false;
            el.style.position = 'absolute';
            el.style.pointerEvents = 'auto';

            const iconEl = document.createElement('span');
            iconEl.className = 'mic-icon';
            const nameEl = document.createElement('span');
            nameEl.className = 'mic-name';
            const valueEl = document.createElement('span');
            valueEl.className = 'mic-value';
            valueEl.style.display = 'none';
            el.append(iconEl, nameEl, valueEl);

            el.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const current = this.helpers.get(helper.id);
                if (!current) return;
                const pos = this.getHelperDisplayPosition(helper.id) ?? new Vec3(current.position[0], current.position[1], current.position[2]);
                this.onClick?.(current, pos);
                // Фиксированный хелпер (editable === false) не захватывается гизмо редактирования,
                // но событие клика хосту выше отправляется (карточка датчика / фокус).
                if (current.editable === false) return;
                this.observer.set('helpers.activeId', helper.id);
                this.onSelect?.(helper.id);
            });

            this.overlay.appendChild(el);
            rec = {
                el,
                iconEl,
                nameEl,
                valueEl,
                iconKey: '',
                colorKey: '',
                statusKey: 'normal',
                nameText: '',
                valueText: ''
            };
            this.markers.set(helper.id, rec);
        }

        const label = helper.name || helper.id;
        const safeIcon = sanitizeHelperIcon(helper.icon);
        const safeColor = sanitizeHelperColor(helper.color);
        const status = sanitizeHelperStatus(helper.status);
        const valueText = typeof helper.value === 'string' ? helper.value.trim() : '';

        const iconKey = safeIcon ? `mi:${safeIcon}` : 'dot';
        if (rec.iconKey !== iconKey) {
            rec.iconKey = iconKey;
            if (safeIcon) {
                ensureMaterialIconsFont();
                rec.iconEl.className = 'mic-icon material-icons';
                rec.iconEl.textContent = safeIcon;
            } else {
                rec.iconEl.className = 'mic-icon mic-icon-dot';
                rec.iconEl.textContent = '';
            }
        }

        if (rec.nameText !== label) {
            rec.nameText = label;
            rec.nameEl.textContent = label;
        }

        if (rec.valueText !== valueText) {
            rec.valueText = valueText;
            rec.valueEl.textContent = valueText;
            rec.valueEl.style.display = valueText ? '' : 'none';
        }

        if (rec.colorKey !== safeColor) {
            rec.colorKey = safeColor;
            rec.el.style.setProperty('--helper-color', safeColor);
        }

        if (rec.statusKey !== status) {
            rec.el.classList.remove(`mic-status-${rec.statusKey}`);
            rec.statusKey = status;
            if (status !== 'normal') {
                rec.el.classList.add(`mic-status-${status}`);
            }
        }
    }

    clearMicrophones() {
        [...this.helpers.keys()]
        .filter((id) => {
            const helper = this.helpers.get(id);
            return helper?.group === 'mic' || helper?.type === 'audio-source' || isMicHelper(id) || isMicHelper(helper?.name ?? '');
        })
        .forEach(id => this.removeHelper(id));
    }

    clearHelpers(group?: string) {
        const ids = [...this.helpers.keys()].filter(id => !group || this.helpers.get(id)?.group === group || this.helpers.get(id)?.type === group);
        ids.forEach(id => this.removeHelper(id));
    }

    private removeHelper(id: string) {
        this.markers.get(id)?.el.remove();
        this.markers.delete(id);
        this.helpers.delete(id);
        this.motions.delete(id);
        this.trails.delete(id);
    }

    getHelper(id: string) {
        return this.helpers.get(id) ?? null;
    }

    getHelperDisplayPosition(id: string, out?: Vec3): Vec3 | null {
        const motion = this.motions.get(id);
        if (motion) {
            this.advanceMotion(motion, performance.now());
            return (out ?? new Vec3()).set(motion.currentX, motion.currentY, motion.currentZ);
        }
        const helper = this.helpers.get(id);
        if (!helper) return null;
        return (out ?? new Vec3()).set(helper.position[0], helper.position[1], helper.position[2]);
    }

    getVisibleTrails(): Array<{ id: string; color: string; points: Vec3[] }> {
        const helpersVisible = !!this.observer.get('helpers.visible') && !this.observer.get('ui.spinner');
        if (!helpersVisible) return [];
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        if (embed?.enabled && !embed.poi) return [];

        const activeGroup = String(this.observer.get('helpers.group') ?? 'all');
        const result: Array<{ id: string; color: string; points: Vec3[] }> = [];
        const now = performance.now();
        this.trails.forEach((pts, id) => {
            if (pts.length < 2) return;
            const helper = this.helpers.get(id);
            if (!helper) return;
            const groupVisible = activeGroup === 'all' || helper.group === activeGroup || helper.type === activeGroup;
            if (!groupVisible) return;
            const motion = this.motions.get(id);
            if (motion) this.advanceMotion(motion, now);
            result.push({
                id,
                color: sanitizeHelperColor(helper.color),
                points: pts
            });
        });
        return result;
    }

    updateHelperPosition(id: string, position: { x: number; y: number; z: number }) {
        const helper = this.helpers.get(id);
        if (!helper) return;
        this.helpers.set(id, {
            ...helper,
            position: [position.x, position.y, position.z]
        });
        this.motions.set(id, {
            fromX: position.x,
            fromY: position.y,
            fromZ: position.z,
            targetX: position.x,
            targetY: position.y,
            targetZ: position.z,
            currentX: position.x,
            currentY: position.y,
            currentZ: position.z,
            startMs: performance.now(),
            durationMs: 0
        });
    }

    clearAll() {
        this.markers.forEach(rec => rec.el.remove());
        this.markers.clear();
        this.helpers.clear();
        this.motions.clear();
        this.trails.clear();
    }

    updateOverlay(worldToScreen: (point: Vec3) => Vec3) {
        if (!this.overlay) return;

        // Hide overlay if embed config disables POI-like items
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        if (embed?.enabled && !embed.poi) {
            this.overlay.style.display = 'none';
            return;
        }

        const helpersVisible = !!this.observer.get('helpers.visible') && !this.observer.get('ui.spinner');
        this.overlay.style.display = helpersVisible ? '' : 'none';
        if (!helpersVisible) return;

        const activeGroup = String(this.observer.get('helpers.group') ?? 'all');
        const editable = !!this.observer.get('helpers.editable');
        const activeId = String(this.observer.get('helpers.activeId') ?? '');
        const now = performance.now();

        this.helpers.forEach((helper, id) => {
            const rec = this.markers.get(id);
            if (!rec) return;
            const groupVisible = activeGroup === 'all' || helper.group === activeGroup || helper.type === activeGroup;
            if (!groupVisible) {
                rec.el.style.display = 'none';
                return;
            }

            const motion = this.motions.get(id);
            if (motion) {
                this.advanceMotion(motion, now);
                this.scratchPos.set(motion.currentX, motion.currentY, motion.currentZ);
            } else {
                this.scratchPos.set(helper.position[0], helper.position[1], helper.position[2]);
            }

            const screen = worldToScreen(this.scratchPos);
            const visible = screen.z > 0;
            rec.el.style.display = visible ? 'flex' : 'none';
            if (visible) {
                rec.el.style.transform = `translate(${screen.x}px, ${screen.y}px) translate(-50%, -50%)`;
            }
            rec.el.style.cursor = editable && helper.editable !== false ? 'grab' : 'pointer';
            rec.el.classList.toggle('mic-marker-active', id === activeId);
        });
    }
}

export { MicrophoneController };
