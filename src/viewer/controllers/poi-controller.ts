import { Observer } from '@playcanvas/observer';
import { MeshInstance, Vec3 } from 'playcanvas';

import { CachedMeshGeometry, intersectMeshTrianglesDetailed } from './mesh-raycast';
import { t } from '../../i18n/translations';
import { Picker } from '../../picker';
import { DEFAULT_POI_DURATION_SECONDS, DEFAULT_POI_HOLD_TIME_SECONDS } from '../../poi-defaults';
import { renderPoiMarkdown } from '../../poi-markdown';

const POI_CLICK_DRAG_THRESHOLD = 5;
const POI_MARKER_HIT_RADIUS = 18;
const POI_TITLE_MAX_LENGTH = 80;
const POI_DESCRIPTION_MAX_LENGTH = 636;

type PoiEntry = {
    id: string;
    number: number;
    title?: string;
    description?: string;
    color?: string;
    visible?: boolean;
    duration?: number;
    holdTime?: number;
    // Точка-триггер: без анимации/туров; systemName — системное имя (напр. нота "C#4").
    trigger?: boolean;
    systemName?: string;
    animClip?: string;
    animFrom?: number;
    animTo?: number;
    animFps?: number;
    camera?: {
        position: [number, number, number];
        focus: [number, number, number];
        fov?: number;
        roll?: number;
    };
    position: [number, number, number];
    normal: [number, number, number];
};

type PoiControllerArgs = {
    canvas: HTMLCanvasElement;
    observer: Observer;
    picker: Picker;
    getMeshInstances: () => Array<MeshInstance>;
    getPickRay: (x: number, y: number) => { origin: Vec3; direction: Vec3 };
    getCameraView: () => { position: [number, number, number]; focus: [number, number, number]; fov?: number } | null;
    applyCameraView: (view: { position: [number, number, number]; focus: [number, number, number]; fov?: number }, duration?: number, onComplete?: () => void) => void;
    renderNextFrame: () => void;
};

class PoiController {
    private canvas: HTMLCanvasElement;

    private observer: Observer;

    private picker: Picker;

    private getMeshInstances: () => Array<MeshInstance>;

    private getPickRay: (x: number, y: number) => { origin: Vec3; direction: Vec3 };

    private getCameraView: () => { position: [number, number, number]; focus: [number, number, number]; fov?: number } | null;

    private applyCameraView: (view: { position: [number, number, number]; focus: [number, number, number]; fov?: number }, duration?: number, onComplete?: () => void) => void;

    private renderNextFrame: () => void;

    private poiClickDown: { clientX: number; clientY: number; canvasX: number; canvasY: number } | null = null;

    private poiIsPotentialClick = false;

    private meshGeometryCache = new WeakMap<object, CachedMeshGeometry | null>();

    private overlay: HTMLDivElement | null = null;

    private markerEls = new Map<string, HTMLButtonElement>();

    private draggingPoiId: string | null = null;

    private poiScreenPositions = new Map<string, { x: number; y: number; visible: boolean }>();

    private hoverLabelEl: HTMLDivElement | null = null;

    private hoverLabelTitleEl: HTMLSpanElement | null = null;

    private descriptionToggle: HTMLButtonElement | null = null;

    private expandedPoiId: string | null = null;

    private hoverLabelDescriptionEl: HTMLDivElement | null = null;

    private lastRenderedDescription = '';

    private hoveredPoiId: string | null = null;

    private pinnedPoiId: string | null = null;

    private pinnedCardReady = false;

    private focusRequest = 0;

    private pulseUntil = 0;

    private pulsePoiId: string | null = null;

    private poiListCacheRaw: string | null = null;

    private poiListCache: PoiEntry[] = [];

    private onMouseDown: ((event: MouseEvent) => void) | null = null;

    private onMouseMove: ((event: MouseEvent) => void) | null = null;

    private onMouseUp: ((event: MouseEvent) => void) | null = null;

    constructor(args: PoiControllerArgs) {
        this.canvas = args.canvas;
        this.observer = args.observer;
        this.picker = args.picker;
        this.getMeshInstances = args.getMeshInstances;
        this.getPickRay = args.getPickRay;
        this.getCameraView = args.getCameraView;
        this.applyCameraView = args.applyCameraView;
        this.renderNextFrame = args.renderNextFrame;
        this.initOverlay();
        this.bindEvents();
        this.observer.on('poi.enabled:set', () => {
            if (this.observer.get('poi.enabled')) {
                this.pulseUntil = Date.now() + 650;
            }
            this.renderNextFrame();
        });
    }

    private shouldShowOverlay(poiCount: number) {
        if (poiCount === 0 || this.observer.get('ui.poiMarkersVisible') === false) return false;
        const embed = this.observer.get('ui.embed') as { enabled?: boolean; poi?: boolean } | undefined;
        if (embed?.enabled && !embed.poi) return false;

        const leftPanel = document.getElementById('panel-left');
        const panelExpanded = leftPanel?.classList.contains('expanded') ?? false;
        const editEnabled = !!this.observer.get('poi.enabled');

        return !panelExpanded || editEnabled;
    }

    private initOverlay() {
        const wrapper = this.canvas.parentElement;
        if (!wrapper) return;

        this.overlay = document.createElement('div');
        this.overlay.id = 'poi-overlay';
        this.overlay.className = 'poi-overlay';
        this.hoverLabelEl = document.createElement('div');
        this.hoverLabelEl.className = 'poi-hover-label';
        this.hoverLabelTitleEl = document.createElement('span');
        this.hoverLabelTitleEl.className = 'poi-hover-label-title';
        this.descriptionToggle = document.createElement('button');
        this.descriptionToggle.type = 'button';
        this.descriptionToggle.className = 'poi-description-toggle';
        this.descriptionToggle.hidden = true;
        this.descriptionToggle.setAttribute('aria-controls', 'poi-card-description');
        this.descriptionToggle.addEventListener('click', () => {
            this.expandedPoiId = this.expandedPoiId === this.pinnedPoiId ? null : this.pinnedPoiId;
            this.renderNextFrame();
        });
        this.hoverLabelDescriptionEl = document.createElement('div');
        this.hoverLabelDescriptionEl.className = 'poi-hover-label-description';
        this.hoverLabelDescriptionEl.id = 'poi-card-description';
        this.hoverLabelEl.style.display = 'none';
        this.hoverLabelEl.append(this.hoverLabelTitleEl, this.descriptionToggle);
        this.hoverLabelEl.appendChild(this.hoverLabelDescriptionEl);
        this.overlay.appendChild(this.hoverLabelEl);
        wrapper.appendChild(this.overlay);
    }

    private bindEvents() {
        this.onMouseDown = (event: MouseEvent) => {
            if (event.button !== 0 || (event.target !== this.canvas && !(event.target instanceof Element && event.target.closest('.poi-marker')))) return;
            if (!this.observer.get('poi.enabled') || this.observer.get('ui.poiMarkersVisible') === false) return;
            if (this.observer.get('measure.enabled')) return;

            const rect = this.canvas.getBoundingClientRect();
            const canvasX = event.clientX - rect.left;
            const canvasY = event.clientY - rect.top;
            const grabbedPoiId = this.findPoiNearScreenPoint(canvasX, canvasY);
            if (grabbedPoiId) {
                this.draggingPoiId = grabbedPoiId;
                // Select in list immediately — event.preventDefault() below will
                // suppress the subsequent click event in most browsers.
                this.setActivePoi(grabbedPoiId);
                this.poiIsPotentialClick = false;
                this.poiClickDown = null;
                event.preventDefault();
                return;
            }

            if (event.target !== this.canvas) return;
            this.poiClickDown = {
                clientX: event.clientX,
                clientY: event.clientY,
                canvasX,
                canvasY
            };
            this.poiIsPotentialClick = true;
        };

        this.onMouseMove = (event: MouseEvent) => {
            if (this.draggingPoiId) {
                const rect = this.canvas.getBoundingClientRect();
                this.movePoiTo(this.draggingPoiId, event.clientX - rect.left, event.clientY - rect.top).catch(() => {});
                return;
            }
            if (!this.poiIsPotentialClick || !this.poiClickDown) return;
            const dx = event.clientX - this.poiClickDown.clientX;
            const dy = event.clientY - this.poiClickDown.clientY;
            if (Math.hypot(dx, dy) > POI_CLICK_DRAG_THRESHOLD) {
                this.poiIsPotentialClick = false;
            }
        };

        this.onMouseUp = (event: MouseEvent) => {
            if (event.button !== 0) return;
            if (this.draggingPoiId) {
                this.draggingPoiId = null;
                this.renderNextFrame();
            }
            if (this.poiIsPotentialClick && this.poiClickDown && this.observer.get('poi.enabled') && !this.observer.get('measure.enabled')) {
                this.addPoiAt(this.poiClickDown.canvasX, this.poiClickDown.canvasY).catch(() => {});
            }
            this.poiIsPotentialClick = false;
            this.poiClickDown = null;
        };

        document.addEventListener('mousedown', this.onMouseDown, true);
        document.addEventListener('mousemove', this.onMouseMove);
        document.addEventListener('mouseup', this.onMouseUp);
    }

    dispose() {
        if (this.onMouseDown) {
            document.removeEventListener('mousedown', this.onMouseDown, true);
            this.onMouseDown = null;
        }
        if (this.onMouseMove) {
            document.removeEventListener('mousemove', this.onMouseMove);
            this.onMouseMove = null;
        }
        if (this.onMouseUp) {
            document.removeEventListener('mouseup', this.onMouseUp);
            this.onMouseUp = null;
        }
        this.markerEls.forEach(marker => marker.remove());
        this.markerEls.clear();
        this.poiScreenPositions.clear();
        this.overlay?.remove();
        this.overlay = null;
        this.hoverLabelEl = null;
        this.hoverLabelTitleEl = null;
        this.descriptionToggle = null;
        this.hoverLabelDescriptionEl = null;
    }

    private getPoiList() {
        const raw = String(this.observer.get('poi.list') ?? '[]');
        if (this.poiListCacheRaw === raw) {
            return this.poiListCache;
        }

        try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed as PoiEntry[] : [];
            this.poiListCacheRaw = raw;
            this.poiListCache = list;
            return list;
        } catch {
            this.poiListCacheRaw = raw;
            this.poiListCache = [];
            return this.poiListCache;
        }
    }

    private setPoiList(list: PoiEntry[]) {
        // Тур нумеруется ТОЛЬКО по обычным точкам. Триггеры — отдельный тип
        // (звукоизвлечение), в нумерацию/последовательность тура не входят.
        let tourN = 0;
        const renumbered = list.map(poi => (
            poi.trigger ? { ...poi, number: 0 } : { ...poi, number: ++tourN }
        ));
        const raw = JSON.stringify(renumbered);
        this.poiListCacheRaw = raw;
        this.poiListCache = renumbered;
        this.observer.set('poi.list', raw);
        this.renderNextFrame();
    }

    private setActivePoi(id: string | null) {
        this.observer.set('poi.activeId', id || '');
    }

    private findPoiNearScreenPoint(x: number, y: number) {
        let bestId: string | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;

        this.poiScreenPositions.forEach((screen, id) => {
            if (!screen.visible) return;
            const distance = Math.hypot(screen.x - x, screen.y - y);
            if (distance <= POI_MARKER_HIT_RADIUS && distance < bestDistance) {
                bestDistance = distance;
                bestId = id;
            }
        });

        return bestId;
    }

    private pickSurfaceHit(x: number, y: number) {
        const { origin, direction } = this.getPickRay(x, y);
        let bestHit: ReturnType<typeof intersectMeshTrianglesDetailed> = null;

        this.getMeshInstances().forEach((mi) => {
            const aabb = mi.aabb;
            if (!aabb) return;

            const min = aabb.getMin();
            const max = aabb.getMax();
            let tMin = -Infinity;
            let tMax = Infinity;

            const testAxis = (originValue: number, dirValue: number, minValue: number, maxValue: number) => {
                if (Math.abs(dirValue) <= 1e-8) {
                    return originValue >= minValue && originValue <= maxValue;
                }
                const invDir = 1 / dirValue;
                let t1 = (minValue - originValue) * invDir;
                let t2 = (maxValue - originValue) * invDir;
                if (t1 > t2) {
                    const tmp = t1;
                    t1 = t2;
                    t2 = tmp;
                }
                tMin = Math.max(tMin, t1);
                tMax = Math.min(tMax, t2);
                return tMax >= tMin;
            };

            if (!testAxis(origin.x, direction.x, min.x, max.x) ||
                !testAxis(origin.y, direction.y, min.y, max.y) ||
                !testAxis(origin.z, direction.z, min.z, max.z)) {
                return;
            }

            const hit = intersectMeshTrianglesDetailed(mi, origin, direction, bestHit?.t ?? Number.POSITIVE_INFINITY, this.meshGeometryCache);
            if (!hit) return;
            bestHit = hit;
        });

        return bestHit;
    }

    private async pickPoiPlacement(x: number, y: number) {
        if (!this.picker.planePick) {
            const hit = this.pickSurfaceHit(x, y);
            if (hit) {
                const offset = Math.max(0.001, Math.min(0.02, hit.t * 0.0005));
                return {
                    point: hit.point.clone().add(hit.normal.clone().mulScalar(offset)),
                    normal: hit.normal.clone()
                };
            }
        }

        const pickedPoint = await this.picker.pick(x, y);
        if (!pickedPoint) {
            return null;
        }

        const { direction } = this.getPickRay(x, y);
        const normal = direction.clone().mulScalar(-1).normalize();
        const anchored = pickedPoint.clone().add(normal.clone().mulScalar(0.002));
        return { point: anchored, normal };
    }

    async addPoiAt(x: number, y: number) {
        const placement = await this.pickPoiPlacement(x, y);
        if (!placement) return false;

        const list = this.getPoiList();
        const nextNumber = list.length + 1;
        const nextPoi: PoiEntry = {
            id: `poi-${Date.now()}-${nextNumber}`,
            number: nextNumber,
            title: `POI ${nextNumber}`,
            color: '#000000',
            duration: DEFAULT_POI_DURATION_SECONDS,
            holdTime: DEFAULT_POI_HOLD_TIME_SECONDS,
            position: [placement.point.x, placement.point.y, placement.point.z],
            normal: [placement.normal.x, placement.normal.y, placement.normal.z]
        };
        this.setActivePoi(nextPoi.id);
        this.setPoiList([...list, nextPoi]);
        return true;
    }

    private async movePoiTo(id: string, x: number, y: number) {
        const placement = await this.pickPoiPlacement(x, y);
        if (!placement) return false;

        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                position: [placement.point.x, placement.point.y, placement.point.z] as [number, number, number],
                normal: [placement.normal.x, placement.normal.y, placement.normal.z] as [number, number, number]
            };
        });
        this.setPoiList(updated);
        return true;
    }

    removePoi(id: string) {
        if (this.pinnedPoiId === id) {
            this.pinnedPoiId = null;
            this.expandedPoiId = null;
        }
        if (this.observer.get('poi.activeId') === id) {
            this.setActivePoi(null);
        }
        const remaining = this.getPoiList()
        .filter(poi => poi.id !== id)
        .map((poi, index) => ({ ...poi, number: index + 1, title: poi.title || `POI ${index + 1}` }));
        this.setPoiList(remaining);
    }

    updatePoiTitle(id: string, title: string) {
        const trimmedTitle = String(title ?? '').slice(0, POI_TITLE_MAX_LENGTH).trim();
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                title: trimmedTitle || `POI ${poi.number}`
            };
        });
        this.setPoiList(updated);
    }

    updatePoiDescription(id: string, description: string) {
        const nextDescription = String(description ?? '').slice(0, POI_DESCRIPTION_MAX_LENGTH);
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                description: nextDescription
            };
        });
        this.setPoiList(updated);
    }

    updatePoiColor(id: string, color: string) {
        const hex = /^#[0-9a-f]{6}$/i.test(color) ? color : '#000000';
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                color: hex
            };
        });
        this.setPoiList(updated);
    }

    updatePoiDuration(id: string, duration: number) {
        const safeDuration = Number.isFinite(duration) ? Math.max(0, Math.min(10, duration)) : DEFAULT_POI_DURATION_SECONDS;
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                duration: safeDuration
            };
        });
        this.setPoiList(updated);
    }

    updatePoiHoldTime(id: string, holdTime: number) {
        const safeHold = Number.isFinite(holdTime) ? Math.max(0, Math.min(60, holdTime)) : DEFAULT_POI_HOLD_TIME_SECONDS;
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                holdTime: safeHold
            };
        });
        this.setPoiList(updated);
    }

    updatePoiTrigger(id: string, trigger: boolean) {
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return { ...poi, trigger: !!trigger };
        });
        this.setPoiList(updated);
    }

    updatePoiSystemName(id: string, systemName: string) {
        const value = String(systemName ?? '').slice(0, 64).trim();
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return { ...poi, systemName: value };
        });
        this.setPoiList(updated);
    }

    updatePoiAnimClip(id: string, value: string) {
        const clip = String(value ?? '').slice(0, 256);
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animClip: clip || undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimFrom(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animFrom: value ?? undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimTo(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animTo: value ?? undefined }));
        this.setPoiList(updated);
    }

    updatePoiAnimFps(id: string, value: number | null) {
        const updated = this.getPoiList().map(poi => (poi.id !== id ? poi : { ...poi, animFps: value ?? undefined }));
        this.setPoiList(updated);
    }

    capturePoiCameraView(id: string) {
        const cameraView = this.getCameraView();
        if (!cameraView) {
            return;
        }

        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            return {
                ...poi,
                camera: cameraView
            };
        });
        this.setPoiList(updated);
    }

    clearPoiCameraView(id: string) {
        const updated = this.getPoiList().map((poi) => {
            if (poi.id !== id) return poi;
            const nextPoi = { ...poi };
            delete nextPoi.camera;
            return nextPoi;
        });
        this.setPoiList(updated);
    }

    focusPoi(id: string) {
        const poi = this.getPoiList().find(entry => entry.id === id);
        if (!poi) {
            return;
        }

        const request = ++this.focusRequest;
        this.expandedPoiId = null;
        this.pinnedPoiId = poi.id;
        this.pinnedCardReady = !poi.camera;
        if (this.hoverLabelEl) this.hoverLabelEl.style.display = 'none';
        this.setActivePoi(poi.id);
        if (poi.camera) {
            this.applyCameraView(poi.camera, poi.duration, () => {
                if (request !== this.focusRequest || this.pinnedPoiId !== poi.id) return;
                this.pinnedCardReady = true;
                this.renderNextFrame();
            });
        } else {
            this.renderNextFrame();
        }
    }

    clearFocusedPoi() {
        this.focusRequest++;
        this.pinnedCardReady = false;
        this.pinnedPoiId = null;
        this.expandedPoiId = null;
        this.setActivePoi(null);
        this.renderNextFrame();
    }

    focusNextPoi() {
        // Туры/навигация пропускают точки-триггеры (они только для звукоизвлечения).
        const list = this.getPoiList().filter(poi => !poi.trigger);
        if (list.length === 0) return;
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const activeIndex = list.findIndex(poi => poi.id === activeId);
        const nextIndex = activeIndex >= 0 ? (activeIndex + 1) % list.length : 0;
        this.focusPoi(list[nextIndex].id);
    }

    focusPrevPoi() {
        const list = this.getPoiList().filter(poi => !poi.trigger);
        if (list.length === 0) return;
        const activeId = String(this.observer.get('poi.activeId') ?? '');
        const activeIndex = list.findIndex(poi => poi.id === activeId);
        const prevIndex = activeIndex >= 0 ? (activeIndex - 1 + list.length) % list.length : list.length - 1;
        this.focusPoi(list[prevIndex].id);
    }

    reorderPoi(sourceId: string, targetId: string) {
        if (!sourceId || !targetId || sourceId === targetId) {
            return;
        }

        const list = this.getPoiList();
        const sourceIndex = list.findIndex(poi => poi.id === sourceId);
        const targetIndex = list.findIndex(poi => poi.id === targetId);
        if (sourceIndex === -1 || targetIndex === -1) {
            return;
        }

        const reordered = [...list];
        const [moved] = reordered.splice(sourceIndex, 1);
        reordered.splice(targetIndex, 0, moved);
        this.setPoiList(reordered.map((poi, index) => ({
            ...poi,
            number: index + 1,
            title: poi.title || `POI ${index + 1}`
        })));
    }

    pulseMarkers() {
        this.pulsePoiId = null;
        this.pulseUntil = Date.now() + 650;
        this.renderNextFrame();
    }

    pulsePoi(id: string) {
        this.pulsePoiId = id;
        this.pulseUntil = Date.now() + 650;
        // Принудительно перезапускаем CSS-анимацию (иначе повторный пульс не виден).
        const marker = this.markerEls.get(id);
        if (marker) {
            marker.classList.remove('poi-marker-pulse');
            // Форсируем reflow, чтобы CSS-анимация перезапускалась при ПОВТОРНОМ клике.
            // ВАЖНО: через вызов МЕТОДА (getBoundingClientRect), а не `void el.offsetWidth`
            // — минификатор считает чтение свойства «без побочек» и выкидывает строку,
            // из-за чего в прод-сборке пульс срабатывал только с первого раза.
            marker.getBoundingClientRect();
            marker.classList.add('poi-marker-pulse');
        }
        this.renderNextFrame();
    }

    clearPois() {
        this.focusRequest++;
        this.pinnedCardReady = false;
        this.hoveredPoiId = null;
        this.pinnedPoiId = null;
        this.expandedPoiId = null;
        this.setActivePoi(null);
        this.setPoiList([]);
    }

    updateOverlay(worldToScreen: (point: Vec3) => Vec3) {
        if (!this.overlay) return;

        const pois = this.getPoiList();
        const editEnabled = !!this.observer.get('poi.enabled');
        const showOverlay = this.shouldShowOverlay(pois.length);
        this.overlay.style.display = showOverlay ? '' : 'none';
        if (!showOverlay) {
            this.hoveredPoiId = null;
            if (this.hoverLabelEl) {
                this.hoverLabelEl.style.display = 'none';
            }
            return;
        }

        const pulseActive = this.pulseUntil > Date.now();
        const activeIds = new Set<string>();

        pois.forEach((poi) => {
            activeIds.add(poi.id);
            let marker = this.markerEls.get(poi.id);
            if (!marker) {
                marker = document.createElement('button');
                marker.type = 'button';
                marker.className = 'poi-marker';
                marker.setAttribute('aria-label', `POI ${poi.number}`);
                marker.draggable = false;
                marker.addEventListener('mouseenter', () => {
                    this.hoveredPoiId = poi.id;
                    this.renderNextFrame();
                });
                marker.addEventListener('mouseleave', () => {
                    if (this.hoveredPoiId === poi.id) {
                        this.hoveredPoiId = null;
                        this.renderNextFrame();
                    }
                });
                marker.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    // In edit mode mousedown on a marker starts a model-surface drag and
                    // selects the POI immediately. Some browsers still emit click after
                    // mouseup even when mousedown was prevented, which used to start the
                    // POI camera/clip animation at the end of every drag.
                    if (this.observer.get('poi.enabled')) {
                        this.setActivePoi(poi.id);
                        this.renderNextFrame();
                        return;
                    }
                    const cur = this.getPoiList().find(x => x.id === poi.id);
                    if (cur?.trigger) {
                        // Каждый клик по триггеру — отдельный «хит» (нота играется КАЖДЫЙ
                        // раз, даже повторно), мимо дедупликации по activeId.
                        // Анимационный диапазон точки кладём прямо в хит, чтобы плеер
                        // проиграл его сам, не завися от внешнего хоста.
                        this.observer.set('poi.triggerHit', JSON.stringify({
                            id: cur.id,
                            systemName: cur.systemName ?? '',
                            animClip: cur.animClip ?? null,
                            animFrom: cur.animFrom ?? null,
                            animTo: cur.animTo ?? null,
                            animFps: cur.animFps ?? null,
                            ts: Date.now()
                        }));
                        this.pulsePoi(cur.id);
                    } else {
                        this.focusPoi(poi.id);
                    }
                });
                this.overlay?.appendChild(marker);
                this.markerEls.set(poi.id, marker);
            }
            // Триггер-точки показывают короткое имя (его интерпретирует хост —
            // в нашем случае это нота), обычные точки — номер.
            const hasShortName = !!(poi.trigger && poi.systemName);
            // Обычные точки — номер тура; триггеры — короткое имя (ноту), без номера.
            marker.textContent = hasShortName ?
                String(poi.systemName) :
                (poi.trigger ? '♪' : String(poi.number));
            marker.classList.toggle('poi-marker-trigger', !!poi.trigger);
            marker.style.cursor = editEnabled ? 'grab' : 'default';
            marker.style.backgroundColor = poi.color || '#111111';
            marker.classList.toggle('poi-marker-pulse', pulseActive && (!this.pulsePoiId || this.pulsePoiId === poi.id));

            const screen = worldToScreen(new Vec3(poi.position[0], poi.position[1], poi.position[2]));
            const visible = screen.z > 0 && (editEnabled || poi.visible !== false);
            this.poiScreenPositions.set(poi.id, { x: screen.x, y: screen.y, visible });
            marker.style.display = visible ? 'flex' : 'none';
            if (visible) {
                marker.style.transform = `translate(${screen.x}px, ${screen.y}px) translate(-50%, -50%)`;
            }
        });

        [...this.markerEls.entries()].forEach(([id, marker]) => {
            if (activeIds.has(id)) return;
            marker.remove();
            this.markerEls.delete(id);
            this.poiScreenPositions.delete(id);
        });

        if (!this.hoverLabelEl) return;

        // Selection updates immediately, but its description belongs to the arrived view.
        // Hover-only hints retain their immediate behaviour when no point is pinned.
        const cardId = this.pinnedPoiId ? (this.pinnedCardReady ? this.pinnedPoiId : null) : this.hoveredPoiId;
        const activePoi = pois.find(poi => poi.id === cardId);
        const activeScreen = activePoi ? this.poiScreenPositions.get(activePoi.id) : null;
        if (!activePoi || !activeScreen?.visible) {
            this.hoverLabelEl.style.display = 'none';
            return;
        }

        const description = String(activePoi.description ?? '').trim();
        const canExpand = !!description && activePoi.id === this.pinnedPoiId;
        const expanded = canExpand && activePoi.id === this.expandedPoiId;
        if (this.hoverLabelTitleEl && this.descriptionToggle) {
            const title = activePoi.title || `POI ${activePoi.number}`;
            if (this.hoverLabelTitleEl.textContent !== title) this.hoverLabelTitleEl.textContent = title;
            const parent = canExpand ? this.descriptionToggle : this.hoverLabelEl;
            if (this.hoverLabelTitleEl.parentElement !== parent) parent.prepend(this.hoverLabelTitleEl);
            if (canExpand) this.descriptionToggle.setAttribute('aria-label', `${title} — ${t('Description', this.observer.get('ui.language'))}`);
            this.descriptionToggle.hidden = !canExpand;
            this.descriptionToggle.setAttribute('aria-expanded', String(expanded));
        }
        if (this.hoverLabelDescriptionEl) {
            this.hoverLabelDescriptionEl.hidden = !expanded;
            if (expanded && this.lastRenderedDescription !== description) {
                this.lastRenderedDescription = description;
                renderPoiMarkdown(this.hoverLabelDescriptionEl, description);
            }
        }
        this.hoverLabelEl.classList.toggle('expanded', expanded);
        this.hoverLabelEl.style.display = 'block';
        // Imported descriptions can be longer than hand-authored captions. Keep the whole
        // scrollable card within the viewport, above the central navigation buttons.
        const width = this.hoverLabelEl.offsetWidth;
        const height = this.hoverLabelEl.offsetHeight;
        const desiredX = activeScreen.x + 22 + width <= this.canvas.clientWidth - 8 ?
            activeScreen.x + 22 : activeScreen.x - width - 22;
        const x = Math.max(8, Math.min(this.canvas.clientWidth - width - 8, desiredX));
        const y = Math.max(8, Math.min(this.canvas.clientHeight - height - 90, activeScreen.y - height / 2));
        this.hoverLabelEl.style.transform = `translate(${x}px, ${y}px)`;
    }
}

export { PoiController };
