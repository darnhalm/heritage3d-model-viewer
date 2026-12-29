import { Panel, Container, Button, BooleanInput, ColorPicker, Label, NumericInput, SelectInput, TextAreaInput, TextInput } from '@playcanvas/pcui/react';
import React from 'react';

import { hasSeenTour } from './tour-seen';
import colorVisionManifest from '../../../static/luts/color-vision/manifest.json';
import { postToViewerParent } from '../../embed-messaging';
import { persistRequestedBackend, withoutBackendOverride, GraphicsBackend } from '../../graphics-backend';
import { extract, isMobileLayout } from '../../helpers';
import { t } from '../../i18n/translations';
import { DEFAULT_POI_DURATION_SECONDS, DEFAULT_POI_HOLD_TIME_SECONDS } from '../../poi-defaults';
import {
    DEFAULT_MARKUP_COLOR,
    formatShapeSummary,
    parsePoiShape,
    type PoiDrawTool,
    type PoiShape
} from '../../poi-shape';
import type { SceneRepresentation } from '../../representations';
import {
    classifySpectralMaterialVariant,
    colorArrayToHex,
    hexToColorArray,
    ORIGINAL_VARIANT_COLOR_KEY,
    parseVariantColorMap
} from '../../spectral-material-variants';
import { DEFAULT_THEME_COLOR } from '../../theme';
import { SetProperty, ObserverData, Option } from '../../types';
import { Detail, Select, Slider, Toggle, ColorPickerControl, Numeric, NakedSlider } from '../components';
import { CloseUpBlurControls } from '../components/close-up-blur-controls';

/**
 * Делители разрешения сцены.
 *
 * Дробные ступени взяты из пресетов FSR 1: там качество задают долей стороны — Ultra Quality
 * 77%, Quality 67%, Balanced 59%, Performance 50%. В делителях это 1.3, 1.5, 1.7 и 2. Целые
 * 4/8/16 оставлены как были: пользы в них немного, но на них удобно смотреть, во что упирается
 * сцена.
 *
 * Почему дробные вообще нужны: пиксели считаются по площади, поэтому шаг с 1 сразу на 2 — это
 * не «вдвое меньше работы», а вчетверо, и картинка проседает соответственно. 1.5 даёт 44%
 * пикселей — почти весь выигрыш при заметно меньшей потере чёткости.
 *
 * Значения строковые, и это не небрежность: `SelectInput` из pcui при `type='number'`
 * прогоняет выбранное через `parseInt(value, 10)`, то есть 1.5 превратилась бы в 1 и
 * переключатель бы просто отскакивал назад. Поэтому список строковый, а обратно в число
 * значение переводит уже обработчик.
 */
const PIXEL_SCALES: Option[] = [
    { v: '1', t: '1 — 100%' },
    { v: '1.3', t: '1.3 — 77%' },
    { v: '1.5', t: '1.5 — 67%' },
    { v: '1.7', t: '1.7 — 59%' },
    { v: '2', t: '2 — 50%' },
    { v: '4', t: '4 — 25%' },
    { v: '8', t: '8' },
    { v: '16', t: '16' }
];

const COLOR_VISION_PROFILES = colorVisionManifest.profiles.filter(profile => profile.kind === 'correction' || profile.kind === 'simulation');
const NO_COLOR_VISION_PROFILE_VALUE = '__no_color_vision_profile__';

const colorVisionProfileTitle = (
    profile: (typeof COLOR_VISION_PROFILES)[number],
    language: unknown
) => {
    const lang = language === 'ru' || language === 'zh' ? language : 'en';
    const title = profile.title[lang] ?? profile.title.en;
    const kind = profile.kind === 'correction' ? t('compensation profile suffix', lang) : t('simulation profile suffix', lang);
    return `${title} — ${kind}`;
};

type PoiItem = {
    id: string;
    number: number;
    title?: string;
    color?: string;
    description?: string;
    duration?: number;
    holdTime?: number;
    trigger?: boolean;
    systemName?: string;
    animClip?: string;
    animFrom?: number;
    animTo?: number;
    animFps?: number;
    camera?: unknown;
    shape?: PoiShape;
    visible?: boolean;
    layer?: string;
    layerType?: 'tour' | 'vector';
};

type SceneCameraOption = {
    name: string;
    path: string;
};

type ViewerApi = {
    switchRepresentation?: (id: string) => Promise<void>;
    exportViewerSettings?: () => void;
    graphicsBackend?: 'webgpu' | 'webgl';
    observer?: { get?: (path: string) => unknown, set?: (path: string, value: unknown) => void };
    cameraControls?: {
        mode?: string;
        getPosition: () => { x: number; y: number; z: number };
        getFocus: () => { x: number; y: number; z: number };
    };
    setObjectToCenter?: () => void;
    setObjectPivotToCenter?: () => void;
    resetObjectPivot?: () => void;
    resetObjectTransform?: () => void;
    setModelPosition?: (position: [number, number, number]) => void;
    setModelRotation?: (rotation: [number, number, number]) => void;
    setModelPositionAxis?: (axis: 0 | 1 | 2, value: number) => void;
    setModelRotationAxis?: (axis: 0 | 1 | 2, degrees: number) => void;
    nudgeModelRotation?: (axis: 0 | 1 | 2, deltaDegrees: number) => void;
    frameScene?: () => void;
    resetCameraView?: () => void;
    setDimensionBoxFromModelBounds?: () => void;
    setDimensionBoxFittedToModel?: () => void;
    setStandardView?: (view: string) => void;
    setCameraProjection?: (ortho: boolean) => void;
    isOrthographic?: () => boolean;
    pulsePois?: () => void;
    exitTileDebugMode?: () => void;
    reorderPoi?: (sourceId: string, targetId: string) => void;
    setSelectedMaterialFactor?: (channel: 'metallic' | 'roughness' | 'opacity', value: number) => void;
    setSelectedDiffuseColor?: (value: { r: number; g: number; b: number }) => void;
    setSelectedSpecularColor?: (value: { r: number; g: number; b: number }) => void;
    updatePoiTitle?: (id: string, value: string) => void;
    finishPoiShape?: () => void;
    cancelPoiShape?: () => void;
    undoPoiEdit?: () => void;
    redoPoiEdit?: () => void;
    exportPoiGeoJson?: (kind: 'tour' | 'vector' | 'all', tourName?: string) => number;
    importPoiGeoJson?: (text: string, fileName: string) => { count: number; detectedType: 'tour' | 'vector' };
    createPoiTour?: (name?: string) => string;
    setPoiTourVisibility?: (tourName: string, visible: boolean) => void;
    renamePoiTour?: (oldName: string, newName: string) => void;
    removePoiTour?: (tourName: string) => void;
    setPoiLayerVisibility?: (layerName: string, visible: boolean) => void;
    removePoiLayer?: (layerName: string) => void;
    updatePoiColor?: (id: string, hexColor: string) => void;
    updatePoiDescription?: (id: string, value: string) => void;
    capturePoiCameraView?: (id: string) => void;
    clearPoiCameraView?: (id: string) => void;
    loadColorLut?: (file: File) => Promise<void>;
    clearColorLut?: () => void;
    loadHdrSurfaceFiles?: (files: File[]) => Promise<void>;
    clearHdrSurface?: () => void;
    updatePoiDuration?: (id: string, value: number) => void;
    updatePoiHoldTime?: (id: string, value: number) => void;
    updatePoiTrigger?: (id: string, value: boolean) => void;
    updatePoiSystemName?: (id: string, value: string) => void;
    updatePoiAnimClip?: (id: string, value: string) => void;
    updatePoiAnimFrom?: (id: string, value: number | null) => void;
    updatePoiAnimTo?: (id: string, value: number | null) => void;
    updatePoiAnimFps?: (id: string, value: number | null) => void;
    removePoi?: (id: string) => void;
};

const getViewer = (): ViewerApi | undefined => (window as Window & { viewer?: ViewerApi }).viewer;
const isHTMLElement = (value: EventTarget | null): value is HTMLElement => value instanceof HTMLElement;
const unitDisplayFactor = (unit: string | undefined) => (unit === 'mm' ? 1000 : (unit === 'cm' ? 100 : 1));
const safeUnitScale = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 1;
};
const sceneToDisplaySize = (sceneValue: number, unitScale: number, unit: string | undefined) => sceneValue * unitScale * unitDisplayFactor(unit);
const displayToSceneSize = (displayValue: number, unitScale: number, unit: string | undefined) => {
    const sceneValue = displayValue / unitDisplayFactor(unit) / unitScale;
    return Number.isFinite(sceneValue) && sceneValue > 0 ? sceneValue : 0.000001;
};
const parseVec3String = (value: unknown): [number, number, number] | null => {
    if (Array.isArray(value) && value.length >= 3) {
        const tuple = value.slice(0, 3).map(entry => Number(entry));
        return tuple.every(entry => Number.isFinite(entry)) ? tuple as [number, number, number] : null;
    }
    const matches = String(value ?? '').match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi);
    if (!matches || matches.length < 3) return null;
    const tuple = matches.slice(0, 3).map(entry => Number(entry));
    return tuple.every(entry => Number.isFinite(entry)) ? tuple as [number, number, number] : null;
};

const parseJsonArray = <T, >(raw: string | undefined, mapItem?: (value: unknown) => T | null): T[] => {
    try {
        const parsed = JSON.parse(raw ?? '[]');
        if (!Array.isArray(parsed)) return [];
        if (!mapItem) return parsed as T[];
        return parsed.map(mapItem).filter((value): value is T => value !== null);
    } catch {
        return [];
    }
};

const parseStringArray = (raw: string | undefined): string[] => parseJsonArray<string>(raw, value => (typeof value === 'string' ? value : null));

const parseSceneCameras = (raw: string | undefined): SceneCameraOption[] => parseJsonArray<SceneCameraOption>(raw, (value) => {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { name?: unknown; path?: unknown };
    if (typeof candidate.name !== 'string' || typeof candidate.path !== 'string') return null;
    return { name: candidate.name, path: candidate.path };
});

const parseSceneRepresentations = (raw: string | undefined): SceneRepresentation[] => parseJsonArray<SceneRepresentation>(raw, (value) => {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { id?: unknown; label?: unknown; url?: unknown; unlit?: unknown; sceneTransform?: SceneRepresentation['sceneTransform'] };
    if (typeof candidate.id !== 'string' || typeof candidate.label !== 'string' || typeof candidate.url !== 'string') return null;
    return {
        id: candidate.id,
        label: candidate.label,
        url: candidate.url,
        ...(candidate.unlit === true ? { unlit: true } : {}),
        ...(candidate.sceneTransform ? { sceneTransform: candidate.sceneTransform } : {})
    };
});

const parseOptions = (raw: string | undefined): Option[] => parseJsonArray<Option>(raw, (value) => {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { v?: unknown; t?: unknown };
    if (typeof candidate.t !== 'string') return null;
    const v = candidate.v;
    if (typeof v === 'string' || typeof v === 'number' || v === null) {
        return { v: v as Option['v'], t: candidate.t };
    }
    return null;
});

const parseStringRecord = (raw: string | undefined): Record<string, string> => {
    try {
        const parsed = JSON.parse(raw ?? '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out: Record<string, string> = {};
        Object.entries(parsed).forEach(([key, value]) => {
            if (typeof value === 'string') out[key] = value;
        });
        return out;
    } catch {
        return {};
    }
};

const parsePoiList = (raw: string | undefined): PoiItem[] => parseJsonArray<PoiItem>(raw, (value) => {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as Record<string, unknown>;
    const id = candidate.id;
    const number = candidate.number;
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof number !== 'number') return null;
    return {
        id: String(id),
        number,
        title: typeof candidate.title === 'string' ? candidate.title : undefined,
        color: typeof candidate.color === 'string' ? candidate.color : undefined,
        description: typeof candidate.description === 'string' ? candidate.description : undefined,
        duration: typeof candidate.duration === 'number' ? candidate.duration : undefined,
        holdTime: typeof candidate.holdTime === 'number' ? candidate.holdTime : undefined,
        trigger: typeof candidate.trigger === 'boolean' ? candidate.trigger : undefined,
        systemName: typeof candidate.systemName === 'string' ? candidate.systemName : undefined,
        animClip: typeof candidate.animClip === 'string' ? candidate.animClip : undefined,
        animFrom: typeof candidate.animFrom === 'number' ? candidate.animFrom : undefined,
        animTo: typeof candidate.animTo === 'number' ? candidate.animTo : undefined,
        animFps: typeof candidate.animFps === 'number' ? candidate.animFps : undefined,
        camera: candidate.camera,
        shape: parsePoiShape(candidate.shape) ?? undefined,
        visible: typeof candidate.visible === 'boolean' ? candidate.visible : undefined,
        layer: typeof candidate.layer === 'string' ? candidate.layer : undefined,
        layerType: candidate.layerType === 'vector' || candidate.layerType === 'tour' ? candidate.layerType : undefined
    };
});

const rgbToArr = (rgb: { r: number, g: number, b: number }) => [rgb.r, rgb.g, rgb.b, 1];
const arrToRgb = (arr: number[]) => ({ r: arr[0], g: arr[1], b: arr[2] });
const hexToArr = (hex?: string) => {
    const normalized = /^#[0-9a-f]{6}$/i.test(hex || '') ? String(hex) : '#000000';
    const value = parseInt(normalized.slice(1), 16);
    return [
        ((value >> 16) & 255) / 255,
        ((value >> 8) & 255) / 255,
        (value & 255) / 255,
        1
    ];
};
const arrToHex = (arr: number[]) => {
    const toByte = (value: number) => Math.max(0, Math.min(255, Math.round((value ?? 0) * 255)));
    return `#${[toByte(arr[0]), toByte(arr[1]), toByte(arr[2])].map(value => value.toString(16).padStart(2, '0')).join('')}`;
};
const texelDensityUnitLabel = (unit?: string) => (unit === 'mm' ? 'px/mm' : (unit === 'cm' ? 'px/cm' : 'px/m'));
const texelDensityDisplayValue = (td: number, unit?: string) => {
    const divisor = unit === 'mm' ? 1000 : (unit === 'cm' ? 100 : 1);
    const precision = unit === 'm' ? 0 : 2;
    return `${(td / divisor).toFixed(precision)} ${texelDensityUnitLabel(unit)}`;
};
const texelDensityAreaValue = (areaM2: number, unit?: string) => {
    const factor = unit === 'mm' ? 1000000 : (unit === 'cm' ? 10000 : 1);
    const suffix = unit === 'mm' ? 'mm²' : (unit === 'cm' ? 'cm²' : 'm²');
    const precision = unit === 'm' ? 2 : 0;
    return `${(areaM2 * factor).toFixed(precision)} ${suffix}`;
};

/**
 * Выгрузить настройки вьюера в файл рядом с моделью.
 *
 * Состав файла определяет только `SettingsService.getSettingsData`: он отбирает из измерений
 * одну калибровку, а результаты сеанса — режим, последние расстояние, угол и площадь —
 * оставляет за бортом, чтобы они не уезжали вместе с моделью к следующему зрителю. Прежняя
 * запасная ветка собирала объект здесь же и клала `measure` целиком; она не вызывалась, но
 * держала второе определение того, что считать настройками.
 */
const exportViewerSettings = () => {
    getViewer()?.exportViewerSettings?.();
};

type LeftPanelTab = 'scene' | 'alignment' | 'materials' | 'poi';

// Метаданные (Dublin Core/ЕГРОКН/Госкаталог) убраны из плеера: источник правды —
// портал. Здесь остаётся лишь невидимый identifier (см. types/index defaults).

const toggleCollapsed = () => {
    const leftPanel = document.getElementById('panel-left');
    if (leftPanel) {
        leftPanel.classList.toggle('expanded');
    }
};

/**
 * Записать нынешнее расстояние камеры в один из пределов.
 *
 * Расстояние читается живым, из наблюдателя: React-обёртка pcui вешает `onClick` один раз при
 * монтировании и больше не переустанавливает, поэтому значение, захваченное при рендере, вечно
 * осталось бы нулевым — кнопка выглядела бы рабочей и ничего не записывала.
 *
 * Нажатие само включает ручной режим: просить сначала передвинуть переключатель, а потом
 * нажать кнопку — лишний шаг, а смысл нажатия и так однозначен.
 *
 * @param path - Путь настройки: ближний или дальний предел.
 */
const takeDistanceFromView = (path: 'camera.distanceMin' | 'camera.distanceMax') => {
    const observer = getViewer()?.observer;
    const distance = Number(observer?.get?.('runtime.cameraDistance')) || 0;
    if (!observer || distance <= 0) return;
    observer.set?.('camera.distanceLimitsManual', true);
    observer.set?.(path, distance);
};

class RepresentationPanel extends React.Component <{ observerData: ObserverData }> {
    state: { drag: { id: string; index: number; width: number } | null } = { drag: null };

    private list = React.createRef<HTMLDivElement>();

    private ghost = React.createRef<HTMLDivElement>();

    private dragFrame: number | null = null;

    private gesture: {
        id: string; pointerId: number; startX: number; startY: number; x: number; y: number;
        offsetX: number; offsetY: number; width: number; index: number; active: boolean;
        order: string[]; scroller: HTMLElement | null;
    } | null = null;

    componentWillUnmount() {
        this.finishDrag(false);
    }

    componentDidUpdate() {
        if (!this.gesture) return;
        const ids = parseSceneRepresentations(this.props.observerData.scene.representations?.list).map(item => item.id);
        if (this.props.observerData.debug?.tileRecording || JSON.stringify(ids) !== JSON.stringify(this.gesture.order)) this.finishDrag();
    }

    private finishDrag = (updateState = true) => {
        const gesture = this.gesture;
        this.gesture = null;
        if (this.dragFrame !== null) cancelAnimationFrame(this.dragFrame);
        this.dragFrame = null;
        document.removeEventListener('keydown', this.cancelOnEscape);
        if (gesture && this.list.current?.hasPointerCapture(gesture.pointerId)) this.list.current.releasePointerCapture(gesture.pointerId);
        if (updateState && this.state.drag) this.setState({ drag: null });
    };

    private cancelOnEscape = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.preventDefault(); this.finishDrag();
        }
    };

    private dropIndex(y: number): number {
        const gesture = this.gesture;
        if (!gesture) return 0;
        const rows = Array.from(this.list.current?.querySelectorAll<HTMLElement>('[data-representation-id]') ?? [])
        .filter(row => row.dataset.representationId !== gesture.id);
        const index = rows.findIndex((row) => {
            const rect = row.getBoundingClientRect();
            const middle = rect.top + rect.height / 2;
            return y < middle || y === middle && y <= gesture.startY;
        });
        return index < 0 ? rows.length : index;
    }

    private updateDrag = () => {
        this.dragFrame = null;
        const gesture = this.gesture;
        if (!gesture?.active) return;
        if (this.ghost.current) this.ghost.current.style.transform = `translate3d(${gesture.x - gesture.offsetX}px, ${gesture.y - gesture.offsetY}px, 0)`;
        const index = this.dropIndex(gesture.y);
        if (index !== this.state.drag?.index) this.setState({ drag: { id: gesture.id, index, width: gesture.width } });
        // Long lists scroll only their own sidebar while the pointer is held at an edge.
        const scroller = gesture.scroller;
        if (scroller) {
            const rect = scroller.getBoundingClientRect();
            const before = scroller.scrollTop;
            if (gesture.x >= rect.left && gesture.x <= rect.right) {
                if (gesture.y < rect.top + 24) scroller.scrollTop -= 6;
                else if (gesture.y > rect.bottom - 24) scroller.scrollTop += 6;
            }
            if (before !== scroller.scrollTop) this.dragFrame = requestAnimationFrame(this.updateDrag);
        }
    };

    private startDrag = (id: string, event: React.PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0 || this.gesture || this.props.observerData.debug?.tileRecording) return;
        const list = this.list.current;
        const row = event.currentTarget.closest<HTMLElement>('[data-representation-id]');
        if (!list || !row) return;
        event.preventDefault();
        const rect = row.getBoundingClientRect();
        const order = parseSceneRepresentations(this.props.observerData.scene.representations?.list).map(item => item.id);
        let scroller: HTMLElement | null = list.parentElement;
        while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
        this.gesture = { id,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            x: event.clientX,
            y: event.clientY,
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top,
            width: rect.width,
            index: order.indexOf(id),
            active: false,
            order,
            scroller };
        list.setPointerCapture(event.pointerId);
        document.addEventListener('keydown', this.cancelOnEscape);
    };

    private moveDrag = (event: React.PointerEvent<HTMLDivElement>) => {
        const gesture = this.gesture;
        if (!gesture || gesture.pointerId !== event.pointerId) return;
        gesture.x = event.clientX; gesture.y = event.clientY;
        if (!gesture.active) {
            if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 4) return;
            gesture.active = true;
            this.setState({ drag: { id: gesture.id, index: gesture.index, width: gesture.width } }, this.updateDrag);
        } else if (this.dragFrame === null) this.dragFrame = requestAnimationFrame(this.updateDrag);
    };

    private endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
        const gesture = this.gesture;
        if (!gesture || gesture.pointerId !== event.pointerId) return;
        const bounds = (gesture.scroller ?? this.list.current)?.getBoundingClientRect();
        const valid = bounds && event.clientX >= bounds.left && event.clientX <= bounds.right &&
            event.clientY >= bounds.top - 24 && event.clientY <= bounds.bottom + 24;
        const index = this.dropIndex(event.clientY);
        const viewer = getViewer();
        const commit = gesture.active && valid && viewer?.observer?.get?.('debug.tileRecording') !== true;
        this.finishDrag();
        if (commit) {
            const items = parseSceneRepresentations(viewer?.observer?.get?.('scene.representations.list') as string);
            const from = items.findIndex(item => item.id === gesture.id);
            if (from < 0 || from === index) return;
            const [item] = items.splice(from, 1);
            items.splice(index, 0, item);
            viewer?.observer?.set?.('scene.representations.list', JSON.stringify(items));
        }
    };

    moveRepresentation(id: string, delta: -1 | 1) {
        const viewer = getViewer();
        if (viewer?.observer?.get?.('debug.tileRecording') === true) return;
        const representations = parseSceneRepresentations(viewer?.observer?.get?.('scene.representations.list') as string);
        const index = representations.findIndex(item => item.id === id);
        const target = index + delta;
        if (index < 0 || target < 0 || target >= representations.length) return;
        [representations[index], representations[target]] = [representations[target], representations[index]];
        viewer?.observer?.set?.('scene.representations.list', JSON.stringify(representations));
    }

    render() {
        const embed = this.props.observerData.ui?.embed;
        if (embed?.enabled && embed.models === false) return null;
        const scene = this.props.observerData.scene;
        const state = scene.representations;
        const representations = parseSceneRepresentations(state?.list);
        const lang = this.props.observerData.ui?.language;
        if (representations.length < 2 && !state?.loading && !state?.error) return null;

        const drag = this.state.drag;
        const dragged = drag ? representations.find(item => item.id === drag.id) : null;
        const visible = drag ? representations.filter(item => item.id !== drag.id) : representations;
        const options = representations.map(item => ({ v: item.id, t: item.label }));
        const loadingEntry = representations.find(item => item.id === state?.loading);
        const selected = state?.loading || state?.selected || representations[0]?.id || '';
        const recording = this.props.observerData.debug?.tileRecording === true;

        return (
            <Panel headerText={t('Model representations', lang)} id='representations-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                {representations.length > 1 && (
                    <>
                        <Select
                            label={t('Representation', lang)}
                            type='string'
                            options={options}
                            value={selected}
                            enabled={!recording}
                            setProperty={(value: string) => {
                                if (value) getViewer()?.switchRepresentation?.(value);
                            }} />
                        <div className='representation-order-list' ref={this.list}
                            onPointerMove={this.moveDrag} onPointerUp={this.endDrag}
                            onPointerCancel={() => this.finishDrag()} onLostPointerCapture={() => {
                                if (this.gesture) this.finishDrag();
                            }}>
                            <div className='representation-order-title'>{t('Display order', lang)}</div>
                            {visible.map((representation, index) => (
                                <React.Fragment key={representation.id}>
                                    {drag?.index === index && <div className='representation-order-placeholder' aria-hidden='true' />}
                                    <div className='representation-order-row' data-representation-id={representation.id}>
                                        <button type='button' className='representation-order-handle poi-list-drag-handle'
                                            disabled={recording} aria-label={`${t('Drag to reorder', lang)}: ${representation.label}`}
                                            title={`${t('Drag to reorder', lang)} (Alt + ↑/↓)`}
                                            onPointerDown={event => this.startDrag(representation.id, event)}
                                            onKeyDown={(event) => {
                                                if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                                                    event.preventDefault();
                                                    this.moveRepresentation(representation.id, event.key === 'ArrowUp' ? -1 : 1);
                                                }
                                            }} />
                                        <span className='representation-order-label' title={representation.label}>
                                            {`${representations.findIndex(item => item.id === representation.id) + 1}. ${representation.label}`}
                                        </span>
                                    </div>
                                </React.Fragment>
                            ))}
                            {drag?.index === visible.length && <div className='representation-order-placeholder' aria-hidden='true' />}
                        </div>
                        {drag && dragged && <div className='representation-order-row representation-order-ghost' ref={this.ghost}
                            style={{ width: drag.width }} aria-hidden='true'>
                            <span className='representation-order-handle poi-list-drag-handle' />
                            <span className='representation-order-label'>{dragged.label}</span>
                        </div>}
                    </>
                )}
                {!!state?.loading && (
                    <Detail label={t('Status', lang)} value={`${t('Waiting for first visible tile', lang)}${loadingEntry ? `: ${loadingEntry.label}` : ''}`} />
                )}
                {!!state?.error && <Detail label={t('Error', lang)} value={state.error} />}
            </Panel>
        );
    }
}

class CameraPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>): boolean {
        const a = nextProps.observerData;
        const b = this.props.observerData;
        return a.ui?.language !== b.ui?.language ||
               a.scene?.cameras !== b.scene?.cameras ||
               a.scene?.selectedCamera !== b.scene?.selectedCamera ||
               a.scene?.imageHd !== b.scene?.imageHd ||
               a.scene?.imageFilter !== b.scene?.imageFilter ||
               a.camera?.mode !== b.camera?.mode ||
               a.camera?.fov !== b.camera?.fov ||
               a.camera?.tonemapping !== b.camera?.tonemapping ||
               a.camera?.pixelScale !== b.camera?.pixelScale ||
               a.camera?.dynamicScale !== b.camera?.dynamicScale ||
               a.camera?.distanceLimitsManual !== b.camera?.distanceLimitsManual ||
               a.camera?.distanceLimitsHelper !== b.camera?.distanceLimitsHelper ||
               a.camera?.distanceMin !== b.camera?.distanceMin ||
               a.camera?.distanceMax !== b.camera?.distanceMax ||
               a.camera?.hq !== b.camera?.hq ||
               a.camera?.hdrExposure !== b.camera?.hdrExposure ||
               a.runtime?.hdrSource !== b.runtime?.hdrSource ||
               a.runtime?.cameraDistance !== b.runtime?.cameraDistance ||
               a.runtime?.viewportWidth !== b.runtime?.viewportWidth ||
               a.runtime?.viewportHeight !== b.runtime?.viewportHeight;
    }

    render() {
        const props = this.props;
        const sceneCameras = parseSceneCameras(props.observerData.scene?.cameras);
        const cameraOptions = [{ v: 'viewer', t: 'Viewer' }].concat(
            sceneCameras.map(c => ({ v: c.path, t: c.name }))
        );
        const selectedCamera = props.observerData.scene?.selectedCamera || 'viewer';
        const isViewerCamera = selectedCamera === 'viewer';

        const lang = props.observerData?.ui?.language;
        const is2d = props.observerData.camera.mode === '2d';
        return (
            <Panel headerText={t('Camera', lang)} id='camera-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                {is2d ? (
                    <>
                        <Detail label={t('Viewport', lang)} value={`${props.observerData.runtime?.viewportWidth ?? 0} x ${props.observerData.runtime?.viewportHeight ?? 0}`} />
                        <Toggle
                            label={t('HD', lang)}
                            value={props.observerData.scene.imageHd !== false}
                            setProperty={(value: boolean) => props.setProperty('scene.imageHd', value)}
                        />
                        <Select
                            label={t('Texture Filter', lang)}
                            type='string'
                            options={[
                                { v: 'auto', t: t('Auto', lang) },
                                { v: 'nearest', t: t('Nearest', lang) },
                                { v: 'linear', t: t('Linear', lang) }
                            ]}
                            value={props.observerData.scene.imageFilter ?? 'auto'}
                            setProperty={(value: string) => props.setProperty('scene.imageFilter', value)}
                        />
                        {props.observerData.runtime?.hdrSource && (
                            <Slider
                                label={t('Exposure (EV)', lang)}
                                min={-16}
                                max={16}
                                precision={2}
                                step={0.25}
                                value={props.observerData.camera.hdrExposure ?? 0}
                                setProperty={(value: number) => props.setProperty('camera.hdrExposure', value)}
                            />
                        )}
                    </>
                ) : (
                    <>
                        <Select
                            selectKey={props.observerData.scene?.cameras}
                            label={t('Active Camera', lang)}
                            type='string'
                            options={cameraOptions}
                            value={selectedCamera}
                            setProperty={(value: string) => props.setProperty('scene.selectedCamera', value === 'viewer' ? '' : value)}
                            enabled={sceneCameras.length > 0} />
                        <Slider
                            label={t('Fov', lang)}
                            precision={0}
                            min={35}
                            max={150}
                            value={props.observerData.camera.fov}
                            setProperty={(value: number) => props.setProperty('camera.fov', value)}
                            enabled={isViewerCamera} />
                        <Select
                            label={t('Tonemap', lang)}
                            type='string'
                            options={(props.observerData.runtime.hdrSource ? ['Linear'] : ['None', 'Linear', 'Neutral', 'Filmic', 'Hejl', 'ACES', 'ACES2']).map(v => ({ v, t: v }))}
                            enabled={!props.observerData.runtime.hdrSource}
                            value={props.observerData.runtime.hdrSource ? 'Linear' : props.observerData.camera.tonemapping}
                            setProperty={(value: string) => props.setProperty('camera.tonemapping', value)} />
                        <Select
                            label={t('Pixel Scale', lang)}
                            value={String(props.observerData.camera.pixelScale)}
                            type='string'
                            options={PIXEL_SCALES}
                            setProperty={(value: string) => props.setProperty('camera.pixelScale', Number(value))} />
                        <Toggle
                            label={t('Lower while moving', lang)}
                            value={props.observerData.camera.dynamicScale !== false}
                            setProperty={(value: boolean) => props.setProperty('camera.dynamicScale', value)}
                        />
                        <Detail label={t('Viewport', lang)} value={`${props.observerData.runtime?.viewportWidth ?? 0} x ${props.observerData.runtime?.viewportHeight ?? 0}`} />
                        <Toggle
                            label={t('HD', lang)}
                            value={props.observerData.camera.hq}
                            setProperty={(value: boolean) => props.setProperty('camera.hq', value)}
                        />
                    </>
                )}
            </Panel>
        );
    }
}

const ColorLutControl = (props: {
    name: string;
    loadText: string;
    tooltip: string;
    onLoad: () => void;
    onClear: () => void;
}) => (
    <Container class={['panel-option', 'postprocessing-lut-row']}>
        <span title={props.tooltip} style={{ display: 'contents' }}>
            <Label class='panel-label' text='Color LUT' />
        </span>
        <Container class={['panel-value', 'postprocessing-lut-actions']}>
            <Button
                class='postprocessing-lut-button'
                text={props.name || props.loadText}
                onClick={props.onLoad} />
            <Button
                class='postprocessing-lut-clear'
                text='×'
                enabled={!!props.name}
                onClick={props.onClear} />
        </Container>
    </Container>
);

class PostProcessingPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    private chooseLut = () => {
        // A native input nested inside a pcui Container is interpreted as a pcui component.
        // Keep the short-lived picker outside that tree and discard it after one selection.
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.png,.jpg,.jpeg,.webp,.cube';
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) return;
            try {
                await getViewer()?.loadColorLut?.(file);
            } catch (err) {
                getViewer()?.observer?.set?.('ui.error', err instanceof Error ? err.message : String(err));
            }
        }, { once: true });
        input.click();
    };

    private chooseColorVisionProfile = async (profileId: string) => {
        const viewer = getViewer();
        if (!viewer) return;
        if (!profileId || profileId === NO_COLOR_VISION_PROFILE_VALUE) {
            viewer.clearColorLut?.();
            return;
        }

        const profile = COLOR_VISION_PROFILES.find(item => item.id === profileId);
        if (!profile) return;

        try {
            const url = new URL(`static/luts/color-vision/${profile.file}`, document.baseURI);
            const response = await fetch(url);
            if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
            const blob = await response.blob();
            await viewer.loadColorLut?.(new File([blob], profile.file, { type: blob.type || 'image/png' }));
            viewer.observer?.set?.('camera.colorLutIntensity', profile.intensity);
        } catch (err) {
            const lang = this.props.observerData?.ui?.language;
            const detail = err instanceof Error ? err.message : String(err);
            viewer.observer?.set?.('ui.error', `${t('Colour vision profile could not be loaded', lang)}: ${detail}`);
        }
    };

    render() {
        const { observerData, setProperty } = this.props;
        const camera = observerData.camera;
        const lang = observerData?.ui?.language;
        const lutName = camera.colorLutName || '';
        const selectedColorVisionProfile = COLOR_VISION_PROFILES.find(profile => profile.file === lutName)?.id ?? NO_COLOR_VISION_PROFILE_VALUE;
        const colorVisionProfileOptions: Option[] = [
            { v: NO_COLOR_VISION_PROFILE_VALUE, t: t('No colour vision profile', lang) },
            ...COLOR_VISION_PROFILES.map(profile => ({
                v: profile.id,
                t: colorVisionProfileTitle(profile, lang)
            }))
        ];
        return (
            <Panel headerText={t('Post-processing', lang)} id='postprocessing-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                {observerData.runtime.hdrSource && <>
                    <Slider label={t('Exposure (EV)', lang)} min={-16} max={16} precision={2} step={0.25}
                        value={camera.hdrExposure ?? 0} setProperty={(value: number) => setProperty('camera.hdrExposure', value)} />
                    <div className='materials-layer-inline-hint'>{t('SDR LUT is applied in SDR preview only. Disable HDR output to see it.', lang)}</div>
                </>}
                <>

                    <span title={t('TAA combines current and previous frames to reduce jagged edges and shimmer. It can leave trails on moving objects.', lang)} style={{ display: 'contents' }}>
                        <Toggle
                            label='TAA'
                            value={camera.taa === true}
                            setProperty={(value: boolean) => setProperty('camera.taa', value)} />
                    </span>
                    <span title={t('EASU: edge-preserving upscaling from AMD FidelityFX FSR 1.0. Works only when pixel scale is above one.', lang)} style={{ display: 'contents' }}>
                        <Toggle
                            label='EASU'
                            value={camera.easu !== false}
                            setProperty={(value: boolean) => setProperty('camera.easu', value)} />
                    </span>
                    <span title={t('RCAS: contrast-adaptive sharpening from AMD FidelityFX FSR 1.0. Boosts edges and leaves flat areas untouched.', lang)} style={{ display: 'contents' }}>
                        <Slider
                            label={t('Sharpness (RCAS)', lang)}
                            precision={2}
                            min={0}
                            max={1}
                            step={0.05}
                            value={camera.sharpness ?? 1}
                            setProperty={(value: number) => setProperty('camera.sharpness', value)} />
                    </span>
                    <ColorLutControl
                        name={lutName}
                        loadText={t('Load LUT', lang)}
                        tooltip={t('Color LUT remaps the image colors using a lookup texture for consistent color grading.', lang)}
                        onLoad={this.chooseLut}
                        onClear={() => getViewer()?.clearColorLut?.()} />
                    <span title={t('The list contains author simulations and experimental compensation profiles; the profile purpose is shown after its name.', lang)} style={{ display: 'contents' }}>
                        <Select
                            label={t('Colour vision profile', lang)}
                            type='string'
                            options={colorVisionProfileOptions}
                            value={selectedColorVisionProfile}
                            selectKey={`${String(lang)}:${selectedColorVisionProfile}:${lutName}`}
                            setProperty={value => this.chooseColorVisionProfile(String(value ?? ''))} />
                    </span>
                    <Slider
                        label={t('LUT intensity', lang)}
                        precision={2}
                        min={0}
                        max={1}
                        step={0.05}
                        enabled={!!lutName}
                        value={camera.colorLutIntensity ?? 1}
                        setProperty={(value: number) => setProperty('camera.colorLutIntensity', value)} />
                    {/* Сам `.cube` не говорит ни как кодирован его вход, ни в каком пространстве
                        выход. Угадывать нельзя — одна и та же сетка ждёт то линейный вход, то
                        логарифмический, — поэтому спрашиваем прямо, и только для таких таблиц. */}
                    {camera.colorLutKind === 'cube' ? <>
                        <span title={t('How the linear value is encoded before the table is looked up. A development LUT expects a log input; pick the one its author used.', lang)} style={{ display: 'contents' }}>
                            <Select
                                label={t('LUT input', lang)}
                                type='string'
                                options={[
                                    { v: 'linear', t: t('Linear (domain)', lang) },
                                    { v: 'acescct', t: 'ACEScct' },
                                    { v: 'slog3', t: 'S-Log3' },
                                    { v: 'cineon', t: 'Cineon' }
                                ]}
                                value={camera.colorLutShaper ?? 'linear'}
                                setProperty={(value: string) => setProperty('camera.colorLutShaper', value)} />
                        </span>
                        <span title={t('Display output means the table already tone-maps, so it replaces the viewer tone mapping. Linear output is fed back into it.', lang)} style={{ display: 'contents' }}>
                            <Select
                                label={t('LUT output', lang)}
                                type='string'
                                options={[
                                    { v: 'display', t: t('Display-referred', lang) },
                                    { v: 'linear', t: t('Scene-linear', lang) }
                                ]}
                                value={camera.colorLutOutput ?? 'display'}
                                setProperty={(value: string) => setProperty('camera.colorLutOutput', value)} />
                        </span>
                    </> : null}
                    <span title={t('SSAO adds soft contact shadows in creases and where surfaces meet.', lang)} style={{ display: 'contents' }}>
                        <Toggle
                            label='SSAO'
                            value={camera.ssao === true}
                            setProperty={(value: boolean) => setProperty('camera.ssao', value)} />
                    </span>
                    <Slider
                        label={t('SSAO intensity', lang)}
                        precision={2}
                        min={0}
                        max={1}
                        step={0.05}
                        enabled={camera.ssao === true}
                        value={camera.ssaoIntensity ?? 0.5}
                        setProperty={(value: number) => setProperty('camera.ssaoIntensity', value)} />
                    <Slider
                        label={t('SSAO radius', lang)}
                        precision={0}
                        min={1}
                        max={100}
                        step={1}
                        enabled={camera.ssao === true}
                        value={camera.ssaoRadius ?? 30}
                        setProperty={(value: number) => setProperty('camera.ssaoRadius', value)} />
                    <span title={t('MSAA smooths polygon edges within one frame. It is automatically disabled when TAA is enabled.', lang)} style={{ display: 'contents' }}>
                        <Toggle
                            label='MSAA'
                            value={camera.multisample}
                            enabled={camera.multisampleSupported}
                            setProperty={(value: boolean) => setProperty('camera.multisample', value)} />
                    </span>
                </>
            </Panel>
        );
    }
}

class LimitsPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>): boolean {
        const a = nextProps.observerData;
        const b = this.props.observerData;
        return a.camera?.distanceLimitsManual !== b.camera?.distanceLimitsManual ||
               a.camera?.distanceLimitsHelper !== b.camera?.distanceLimitsHelper ||
               a.camera?.distanceMin !== b.camera?.distanceMin ||
               a.camera?.distanceMax !== b.camera?.distanceMax ||
               a.runtime?.cameraDistance !== b.runtime?.cameraDistance ||
               a.ui?.language !== b.ui?.language;
    }

    render() {
        const props = this.props;
        const lang = props.observerData?.ui?.language;
        return (
            <Panel headerText={t('Camera limits', lang)} id='limits-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                <Toggle
                    label={t('Manual distance limits', lang)}
                    value={props.observerData.camera.distanceLimitsManual === true}
                    setProperty={(value: boolean) => props.setProperty('camera.distanceLimitsManual', value)}
                />
                <Toggle
                    label={t('Show limits', lang)}
                    value={props.observerData.camera.distanceLimitsHelper === true}
                    setProperty={(value: boolean) => props.setProperty('camera.distanceLimitsHelper', value)}
                />
                <Numeric
                    label={t('Min distance', lang)}
                    value={props.observerData.camera.distanceMin ?? 0}
                    min={0.001}
                    max={1e9}
                    enabled={props.observerData.camera.distanceLimitsManual === true}
                    setProperty={(value: number) => props.setProperty('camera.distanceMin', value)}
                />
                <Numeric
                    label={t('Max distance', lang)}
                    value={props.observerData.camera.distanceMax ?? 0}
                    min={0.001}
                    max={1e9}
                    enabled={props.observerData.camera.distanceLimitsManual === true}
                    setProperty={(value: number) => props.setProperty('camera.distanceMax', value)}
                />
                <Detail label={t('Current distance', lang)} value={String(props.observerData.runtime?.cameraDistance ?? 0)} />
                <Container class='distance-from-view'>
                    <span title={t('Use the current camera distance as the near limit', lang)} style={{ display: 'contents' }}>
                        <Button
                            text={t('Near from view', lang)}
                            class='distance-from-view-button'
                            onClick={() => takeDistanceFromView('camera.distanceMin')} />
                    </span>
                    <span title={t('Use the current camera distance as the far limit', lang)} style={{ display: 'contents' }}>
                        <Button
                            text={t('Far from view', lang)}
                            class='distance-from-view-button'
                            onClick={() => takeDistanceFromView('camera.distanceMax')} />
                    </span>
                </Container>
            </Panel>
        );
    }
}

class SkyboxPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>): boolean {
        return JSON.stringify(nextProps.observerData.skybox) !== JSON.stringify(this.props.observerData.skybox) ||
               nextProps.observerData?.ui?.language !== this.props.observerData?.ui?.language;
    }

    render() {
        const props = this.props;
        const skybox = props.observerData.skybox;
        const lang = props.observerData?.ui?.language;

        return (
            <Panel headerText={t('Sky', lang)} id='sky-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                <Select
                    label={t('Environment Map', lang)}
                    type='string'
                    options={parseOptions(skybox?.options)}
                    value={skybox?.value}
                    setProperty={(value: string) => props.setProperty('skybox.value', value)} />
                <Slider
                    label={t('Environment brightness (EV)', lang)}
                    value={skybox?.exposure ?? 0}
                    setProperty={(value: number) => props.setProperty('skybox.exposure', value)}
                    precision={2}
                    min={-6}
                    max={6}
                    enabled={skybox?.value !== 'None'} />
                <Slider
                    label={t('Rotation', lang)}
                    precision={0}
                    min={-180}
                    max={180}
                    value={skybox?.rotation ?? 0}
                    setProperty={(value: number) => props.setProperty('skybox.rotation', value)}
                    enabled={skybox?.value !== 'None'} />
                <Select
                    label={t('Background', lang)}
                    type='string'
                    options={['Solid Color', 'Infinite Sphere', 'Projective Dome', 'Projective Box'].map(v => ({ v, t: v }))}
                    value={skybox?.background}
                    setProperty={(value: string) => props.setProperty('skybox.background', value)}
                    enabled={skybox?.value !== 'None'} />
                <ColorPickerControl
                    label={t('Background Color', lang)}
                    value={rgbToArr(skybox?.backgroundColor ?? { r: 128 / 255, g: 128 / 255, b: 128 / 255 })}
                    setProperty={(value: number[]) => props.setProperty('skybox.backgroundColor', arrToRgb(value))}
                    enabled={skybox?.value === 'None' || skybox?.background === 'Solid Color'} />
                <Slider
                    label={t('Blur', lang)}
                    value={skybox?.blur ?? 1}
                    setProperty={(value: number) => props.setProperty('skybox.blur', value)}
                    enabled={skybox?.value !== 'None' && skybox?.background === 'Infinite Sphere'}
                    min={0}
                    max={5}
                    precision={0}
                    step={1} />
                <Numeric
                    label={t('Scale', lang)}
                    value={skybox?.domeProjection?.domeRadius ?? 20}
                    setProperty={(value: number) => props.setProperty('skybox.domeProjection.domeRadius', value)}
                    min={0}
                    max={1000}
                    enabled={skybox?.value !== 'None' && ['Projective Dome', 'Projective Box'].indexOf(skybox?.background ?? '') !== -1} />
                <Slider
                    label={t('Tripod Offset', lang)}
                    value={skybox?.domeProjection?.tripodOffset ?? 0.1}
                    setProperty={(value: number) => props.setProperty('skybox.domeProjection.tripodOffset', value)}
                    min={0}
                    max={1}
                    precision={2}
                    enabled={skybox?.value !== 'None' && ['Projective Dome', 'Projective Box'].indexOf(skybox?.background ?? '') !== -1} />
            </Panel>
        );
    }
}

class LightPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>): boolean {
        return JSON.stringify(nextProps.observerData.light) !== JSON.stringify(this.props.observerData.light) ||
               JSON.stringify(nextProps.observerData.shadowCatcher) !== JSON.stringify(this.props.observerData.shadowCatcher) ||
               nextProps.observerData?.ui?.language !== this.props.observerData?.ui?.language;
    }

    render() {
        const props = this.props;
        const light = props.observerData.light;
        const shadowCatcher = props.observerData.shadowCatcher;
        const lang = props.observerData?.ui?.language;

        return (
            <Panel headerText={t('Light', lang)} id='light-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                <Toggle
                    label={t('Enabled', lang)}
                    value={light?.enabled ?? true}
                    setProperty={(value: boolean) => props.setProperty('light.enabled', value)} />
                <Toggle
                    label={t('Follow Camera', lang)}
                    value={light?.follow ?? false}
                    setProperty={(value: boolean) => props.setProperty('light.follow', value)} />
                <ColorPickerControl
                    label={t('Color', lang)}
                    value={rgbToArr(light?.color ?? { r: 1, g: 1, b: 1 })}
                    setProperty={(value: number[]) => props.setProperty('light.color', arrToRgb(value))} />
                <Slider
                    label={t('Intensity', lang)}
                    precision={2}
                    min={0}
                    max={6}
                    value={light?.intensity ?? 1}
                    setProperty={(value: number) => props.setProperty('light.intensity', value)} />
                <Toggle
                    label={t('Cast Shadow', lang)}
                    value={light?.shadow ?? true}
                    setProperty={(value: boolean) => props.setProperty('light.shadow', value)} />
                {/* Ловушка теней — горизонтальная плоскость по низу сцены. У тайлсета свой
                    рельеф, плоскость его режет, поэтому для тайлсетов её прячем целиком. */}
                {!props.observerData?.scene?.isTileset && (
                    <>
                        <Toggle
                            label={t('Shadow Catcher', lang)}
                            value={shadowCatcher?.enabled ?? true}
                            setProperty={(value: boolean) => props.setProperty('shadowCatcher.enabled', value)} />
                        <Slider
                            label={t('Catcher Intensity', lang)}
                            precision={2}
                            min={0}
                            max={1}
                            value={shadowCatcher?.intensity ?? 0.4}
                            setProperty={(value: number) => props.setProperty('shadowCatcher.intensity', value)} />
                        <Slider
                            label={t('Catcher Height', lang)}
                            precision={2}
                            min={-10}
                            max={10}
                            value={shadowCatcher?.heightOffset ?? 0}
                            setProperty={(value: number) => props.setProperty('shadowCatcher.heightOffset', value)}
                            enabled={shadowCatcher?.enabled ?? true} />
                    </>
                )}
            </Panel>
        );
    }
}

const MATERIAL_CHANNEL_ITEMS: Array<{ label: string; value: string }> = [
    { label: 'Base Color', value: 'albedo' },
    { label: 'Metalness', value: 'metalness' },
    { label: 'Roughness', value: 'gloss' },
    { label: 'Normal Map', value: 'world_normal' },
    { label: 'Specular F0', value: 'specularity' },
    { label: 'Emissive', value: 'emission' },
    { label: 'Lighting', value: 'lighting' },
    { label: 'AO', value: 'ao' },
    { label: 'Opacity', value: 'opacity' }
];

/** Формат текстуры канала, как его отдаёт вьюер. */
type ChannelFormat = { hdr?: boolean; container: string; gpu: string; compressed: boolean; width: number; height: number };

/**
 * Разобрать карту форматов каналов из observer.
 *
 * @param raw - JSON, записанный вьюером.
 * @returns Формат по каналу; при неразборчивом значении — пустая карта.
 */
const parseFormatRecord = (raw: unknown): Record<string, ChannelFormat> => {
    try {
        const parsed = JSON.parse(String(raw ?? '{}'));
        return parsed && typeof parsed === 'object' ? parsed as Record<string, ChannelFormat> : {};
    } catch {
        return {};
    }
};

const renderModeCategories = (
    channelsWithTextures: Set<string>,
    _withTextureOnly: boolean,
    channelFilenames: Record<string, string>,
    channelFormats: Record<string, ChannelFormat>
): Array<{
    title: string;
    items: Array<{ label: string; value: string; filename?: string; format?: ChannelFormat }>;
}> => {
    const materialItems = MATERIAL_CHANNEL_ITEMS.map(item => ({
        ...item,
        filename: channelsWithTextures.has(item.value) ? (channelFilenames[item.value] || undefined) : undefined,
        format: channelsWithTextures.has(item.value) ? channelFormats[item.value] : undefined
    }));
    return [
        {
            title: 'RENDER',
            items: [
                { label: 'Final Render', value: 'default' },
                { label: 'Light Material', value: 'clay' }
            ]
        },
        { title: 'MATERIAL CHANNELS', items: materialItems },
        { title: 'UV', items: [{ label: 'UV Colored', value: 'uv0' }, { label: 'UV Checker', value: 'uv_checker' }] }
    ];
};

class SettingsPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>): boolean {
        const camera = nextProps.observerData.camera;
        const previous = this.props.observerData.camera;
        if (camera.mode !== previous.mode) return true;
        if (nextProps.observerData.measure.calibrated !== this.props.observerData.measure.calibrated) return true;
        if (camera.autoDof !== previous.autoDof || camera.dofStrength !== previous.dofStrength || camera.dofDistance !== previous.dofDistance) return true;
        return JSON.stringify(nextProps.observerData.debug) !== JSON.stringify(this.props.observerData.debug) ||
               JSON.stringify(nextProps.observerData.theme) !== JSON.stringify(this.props.observerData.theme) ||
               JSON.stringify(nextProps.observerData.xr) !== JSON.stringify(this.props.observerData.xr) ||
               nextProps.observerData.runtime?.xrVrSupported !== this.props.observerData.runtime?.xrVrSupported ||
               nextProps.observerData.runtime?.xrArSupported !== this.props.observerData.runtime?.xrArSupported ||
               nextProps.observerData.runtime?.xrStatus !== this.props.observerData.runtime?.xrStatus ||
               nextProps.observerData.runtime?.activeDeviceType !== this.props.observerData.runtime?.activeDeviceType ||
               nextProps.observerData.runtime?.requestedBackend !== this.props.observerData.runtime?.requestedBackend ||
               nextProps.observerData?.ui?.language !== this.props.observerData?.ui?.language;
    }

    render() {
        const props = this.props;
        const debugData = props.observerData.debug;
        // WebGPU support is roughly gated by the presence of navigator.gpu; disable that side otherwise.
        const webgpuAvailable = typeof navigator !== 'undefined' && 'gpu' in navigator;
        // Position the switch automatically to whatever backend is actually running. Read it live
        // from the viewer (runtime.activeDeviceType isn't reliably mirrored into React state);
        // before the device exists, fall back to the requested preference.
        const running = getViewer()?.graphicsBackend;
        const requested: GraphicsBackend = props.observerData.runtime?.requestedBackend ?? 'auto';
        const active: GraphicsBackend = running ??
            (requested === 'webgl' || !webgpuAvailable ? 'webgl' : 'webgpu');

        const lang = props.observerData?.ui?.language;

        // One switch, two positions. Switching the graphics backend restarts the device, so we
        // persist the device-local preference (never in settings JSON) and reload the viewer.
        const switchTo = (backend: GraphicsBackend) => {
            // Сверяемся с живым бэкендом в момент вызова, а не с `active` из замыкания.
            // pcui шлёт `change` и когда значение переключателя меняют программно, а меняем
            // мы его сами: до создания устройства тумблер показывает предполагаемый бэкенд, а
            // как только устройство завелось — реальный. Там, где вместо WebGPU стартует
            // WebGL 2 (Firefox и Safari без WebGPU, старый Chrome, заблокированная
            // видеокарта), значение переезжает, приходит `change`, а `active` в замыкании
            // остаётся прежним — и проверка ниже пропускала мнимое переключение: вьюер молча
            // записывал пользователю webgl и перезагружал страницу. Модель качалась дважды.
            const live = getViewer()?.graphicsBackend ?? active;
            if (backend === live) return;
            persistRequestedBackend(backend);
            props.setProperty('runtime.requestedBackend', backend);
            const url = withoutBackendOverride(new URL(window.location.href));
            if (url.href === window.location.href) window.location.reload();
            else window.location.assign(url.href);
        };

        const xrSupported = !!(props.observerData.runtime?.xrVrSupported || props.observerData.runtime?.xrArSupported);
        const xrStatus = props.observerData.runtime?.xrStatus ?? 'unsupported';
        const showXrDiagnostics = xrSupported || (typeof navigator !== 'undefined' && /Quest|Oculus|Android/i.test(navigator.userAgent));
        const xrData = props.observerData.xr;

        return (
            <Panel headerText={t('Display', lang)} id='settings-panel' flexShrink={'0'} flexGrow={'0'} collapsible={false}>
                {props.observerData.camera.mode !== '2d' && (
                    <CloseUpBlurControls camera={props.observerData.camera} calibrated={props.observerData.measure.calibrated} lang={lang} setProperty={props.setProperty} />
                )}
                <ColorPickerControl
                    label={t('Theme color', lang)}
                    value={rgbToArr(props.observerData.theme?.primaryColor ?? DEFAULT_THEME_COLOR)}
                    setProperty={(value: number[]) => props.setProperty('theme.primaryColor', arrToRgb(value))} />
                <Toggle
                    label='WebGPU / WebGL 2'
                    value={active === 'webgl'}
                    setProperty={(value: boolean) => switchTo(value ? 'webgl' : 'webgpu')} />
                {showXrDiagnostics && !xrSupported && (
                    <div className='materials-layer-inline-hint'>
                        {t(
                            xrStatus === 'iframe-blocked' ? 'WebXR is blocked by iframe permissions (allow="xr-spatial-tracking").' :
                                'WebXR is unavailable in this browser. Open in Meta Quest Browser.',
                            lang
                        )}
                    </div>
                )}
                {xrSupported && xrData && <>
                    <Toggle
                        label={t('Turn vignette (VR)', lang)}
                        value={xrData.comfortVignette !== false}
                        setProperty={(value: boolean) => props.setProperty('xr.comfortVignette', value)} />
                    {xrData.comfortVignette !== false && (
                        <Slider
                            label={t('Vignette strength', lang)}
                            precision={2}
                            min={0.2}
                            max={1}
                            step={0.05}
                            value={xrData.vignetteStrength ?? 0.75}
                            setProperty={(value: number) => props.setProperty('xr.vignetteStrength', value)} />
                    )}
                    <Select
                        label={t('VR turn mode', lang)}
                        type='string'
                        options={[
                            { v: 'smooth', t: t('Smooth turn', lang) },
                            { v: 'mixed', t: t('Mixed turn', lang) },
                            { v: 'snap', t: t('Snap turn', lang) }
                        ]}
                        value={xrData.turnMode ?? 'smooth'}
                        setProperty={(value: string) => props.setProperty('xr.turnMode', value === 'snap' ? 'snap' : (value === 'mixed' ? 'mixed' : 'smooth'))} />
                    {(xrData.turnMode === 'snap' || xrData.turnMode === 'mixed') ? (
                        <Select
                            label={t('Snap angle', lang)}
                            type='number'
                            options={[
                                { v: 30, t: '30°' },
                                { v: 45, t: '45°' },
                                { v: 60, t: '60°' },
                                { v: 90, t: '90°' }
                            ]}
                            value={xrData.snapAngle ?? 45}
                            setProperty={(value: number) => props.setProperty('xr.snapAngle', Number(value) || 45)} />
                    ) : (
                        <Slider
                            label={t('VR turn speed', lang)}
                            precision={0}
                            min={30}
                            max={180}
                            step={10}
                            value={xrData.turnSpeed ?? 90}
                            setProperty={(value: number) => props.setProperty('xr.turnSpeed', value)} />
                    )}
                    <Slider
                        label={t('VR walk speed', lang)}
                        precision={1}
                        min={0.5}
                        max={5}
                        step={0.1}
                        value={xrData.moveSpeed ?? 1.8}
                        setProperty={(value: number) => props.setProperty('xr.moveSpeed', value)} />
                </>}
                <Toggle
                    label={t('Grid', lang)}
                    value={debugData?.grid ?? false}
                    setProperty={(value: boolean) => props.setProperty('debug.grid', value)} />
                <Toggle
                    label={t('Axes', lang)}
                    value={debugData?.axes ?? false}
                    setProperty={(value: boolean) => props.setProperty('debug.axes', value)} />
                <Toggle
                    label={t('Skeleton', lang)}
                    value={debugData?.skeleton ?? false}
                    setProperty={(value: boolean) => props.setProperty('debug.skeleton', value)} />
                <Toggle
                    label={t('Bounds', lang)}
                    value={debugData?.bounds ?? false}
                    setProperty={(value: boolean) => props.setProperty('debug.bounds', value)} />
            </Panel>
        );
    }
}

class AlignmentPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty, setAlignmentMode: (value: boolean) => void }> {
    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; setAlignmentMode: (value: boolean) => void }>): boolean {
        const keys = [
            'debug', 'scene.selectedNode', 'scene.bounds', 'scene.boundsCenter', 'scene.representations',
            'measure.unit', 'measure.unitScale', 'dimensionBox', 'helpers', 'runtime.helpersCount', 'ui.language'
        ];
        return JSON.stringify(extract(nextProps.observerData, keys)) !== JSON.stringify(extract(this.props.observerData, keys));
    }

    render() {
        const props = this.props;
        const debugData = props.observerData.debug;
        const dimensionBox = props.observerData.dimensionBox;
        const lang = props.observerData?.ui?.language;

        const representationState = props.observerData.scene.representations;
        const representations = parseSceneRepresentations(representationState?.list);
        const activeRepresentation = representationState?.loading || representationState?.selected || representations[0]?.id || '';
        const recording = props.observerData.debug?.tileRecording === true;

        const target = debugData?.alignmentTarget ?? 'model';
        const gizmoMode = debugData?.alignmentGizmoMode ?? 'rotate';
        const helpersCount = Number(props.observerData.runtime?.helpersCount ?? 0);
        const showRepresentations = representations.length > 1 && !(props.observerData.ui?.embed?.enabled && props.observerData.ui.embed.models === false);

        const tileBtn = (opts: {
            icon: string;
            label: string;
            tooltip: string;
            onClick: () => void;
            active?: boolean;
            disabled?: boolean;
            extraClass?: string;
        }) => (
            <button
                key={opts.icon}
                type='button'
                disabled={opts.disabled}
                title={opts.tooltip}
                className={[
                    'alignment-tile',
                    opts.active ? 'active' : '',
                    opts.extraClass ?? ''
                ].filter(Boolean).join(' ')}
                onClick={opts.onClick}
            >
                <span className={`alignment-tile-icon ${opts.icon}`} aria-hidden='true' />
                <span className='alignment-tile-label'>{opts.label}</span>
            </button>
        );

        const tileRow = (caption: string, rowClass: string, buttons: (React.ReactElement | null)[]) => {
            const items = buttons.filter(Boolean);
            return items.length ? (
                <div className={`alignment-section ${rowClass}`}>
                    <div className='alignment-section-label'>{caption}</div>
                    <div className='alignment-tile-grid'>{items}</div>
                </div>
            ) : null;
        };

        return (
            <Container id='alignment-panel' class='tab-panel'>
                {showRepresentations ? (
                    <Select
                        label={t('Representation', lang)}
                        type='string'
                        options={representations.map(item => ({ v: item.id, t: item.label }))}
                        value={activeRepresentation}
                        enabled={!recording && !representationState?.loading}
                        setProperty={(value: string) => {
                            const viewer = getViewer();
                            const loading = viewer?.observer?.get?.('scene.representations.loading');
                            const isRecording = viewer?.observer?.get?.('debug.tileRecording') === true;
                            if (!isRecording && !loading && value) {
                                viewer?.switchRepresentation?.(value);
                            }
                        }}
                    />
                ) : null}
                <div className='alignment-toolbar'>
                    {tileRow(t('Object', lang), 'alignment-section-target', [
                        tileBtn({
                            icon: 'align-icon-model',
                            label: t('Model', lang),
                            tooltip: t('Model', lang),
                            active: target === 'model',
                            onClick: () => {
                                props.setProperty('debug.alignmentTarget', 'model');
                                if (getViewer()?.observer?.get?.('debug.alignmentGizmoMode') === 'resize') {
                                    props.setProperty('debug.alignmentGizmoMode', 'move');
                                }
                            }
                        }),
                        tileBtn({
                            icon: 'align-icon-helper',
                            label: t('Marker', lang),
                            tooltip: helpersCount === 0 ? t('No active markers in scene', lang) : t('Marker', lang),
                            active: target === 'helper',
                            disabled: helpersCount === 0 && target !== 'helper',
                            onClick: () => {
                                props.setProperty('debug.alignmentTarget', 'helper');
                                props.setProperty('debug.alignmentGizmoMode', 'move');
                            }
                        }),
                        tileBtn({
                            icon: 'align-icon-box',
                            label: t('Box', lang),
                            tooltip: t('Dimension Box', lang),
                            active: target === 'box',
                            onClick: () => {
                                if (!dimensionBox?.initialized) {
                                    getViewer()?.setDimensionBoxFromModelBounds?.();
                                } else {
                                    props.setProperty('dimensionBox.enabled', true);
                                }
                                props.setProperty('debug.alignmentTarget', 'box');
                            }
                        }),
                        tileBtn({
                            icon: 'align-icon-pivot',
                            label: t('Align: Pivot', lang),
                            tooltip: t('Object Pivot', lang),
                            active: target === 'pivot',
                            onClick: () => {
                                props.setProperty('debug.alignmentTarget', 'pivot');
                                props.setProperty('debug.alignmentGizmoMode', 'move');
                            }
                        })
                    ])}
                    {tileRow(t('Operation', lang), 'alignment-section-operation', [
                        tileBtn({
                            icon: 'align-icon-move',
                            label: t('Align: Move', lang),
                            tooltip: t('Move', lang),
                            active: gizmoMode === 'move',
                            onClick: () => props.setProperty('debug.alignmentGizmoMode', 'move')
                        }),
                        target === 'model' || target === 'box' ? tileBtn({
                            icon: 'align-icon-rotate',
                            label: t('Rotate', lang),
                            tooltip: t('Rotate', lang),
                            active: gizmoMode === 'rotate',
                            onClick: () => props.setProperty('debug.alignmentGizmoMode', 'rotate')
                        }) : null,
                        target === 'box' ? tileBtn({
                            icon: 'align-icon-scale',
                            label: t('Resize', lang),
                            tooltip: t('Resize box', lang),
                            active: gizmoMode === 'resize',
                            onClick: () => props.setProperty('debug.alignmentGizmoMode', 'resize')
                        }) : null
                    ])}
                    {tileRow(t('Actions', lang), 'alignment-section-actions', [
                        target === 'model' ? tileBtn({
                            icon: 'align-icon-object-center',
                            label: t('Object to Center', lang),
                            tooltip: t('Object to Center', lang),
                            onClick: () => getViewer()?.setObjectToCenter?.()
                        }) : null,
                        target === 'model' || target === 'pivot' ? tileBtn({
                            icon: 'align-icon-pivot-center',
                            label: t('Pivot to center', lang),
                            tooltip: t('Pivot Point: Center to Object', lang),
                            onClick: () => getViewer()?.setObjectPivotToCenter?.()
                        }) : null,
                        target === 'pivot' ? tileBtn({
                            icon: 'align-icon-pivot-reset',
                            label: t('Reset Pivot', lang),
                            tooltip: t('Reset Pivot', lang),
                            onClick: () => getViewer()?.resetObjectPivot?.()
                        }) : null,
                        target === 'box' ? tileBtn({
                            icon: 'align-icon-box-fit',
                            label: t('Fit to model', lang),
                            tooltip: t('Fit Box to Model', lang),
                            onClick: () => getViewer()?.setDimensionBoxFittedToModel?.()
                        }) : null,
                        target === 'box' ? tileBtn({
                            icon: 'align-icon-box-bounds',
                            label: t('From bounds', lang),
                            tooltip: t('Box from Model Bounds', lang),
                            onClick: () => getViewer()?.setDimensionBoxFromModelBounds?.()
                        }) : null
                    ])}
                    {tileRow(t('Camera', lang), 'alignment-section-camera', [
                        tileBtn({
                            icon: 'align-icon-fit',
                            label: t('Fit to Screen', lang),
                            tooltip: t('Fit to Screen', lang),
                            onClick: () => getViewer()?.frameScene?.()
                        }),
                        tileBtn({
                            icon: 'align-icon-reset-view',
                            label: t('Reset View', lang),
                            tooltip: t('Reset View', lang),
                            onClick: () => getViewer()?.resetCameraView?.()
                        })
                    ])}
                    {tileRow(t('Scene', lang), 'alignment-section-scene', [
                        tileBtn({
                            icon: 'align-icon-reset',
                            label: t('Reset Object', lang),
                            tooltip: t('Reset Object', lang),
                            extraClass: 'alignment-reset',
                            onClick: () => getViewer()?.resetObjectTransform?.()
                        })
                    ])}
                </div>
            </Container>
        );
    }
}

const CompactToggle = (props: { value: boolean; onChange: (value: boolean) => void; className?: string }) => {
    const input = React.useRef<BooleanInput>(null);
    const onChangeRef = React.useRef(props.onChange);
    onChangeRef.current = props.onChange;
    return (
        <BooleanInput
            ref={input}
            class={props.className}
            type='toggle'
            value={props.value}
            onChange={(value: boolean) => {
                const element = input.current?.element as unknown as { _suppressChange?: boolean };
                if (!element?._suppressChange) onChangeRef.current(value);
            }}
        />
    );
};

const isLightHexColor = (hex?: string): boolean => {
    const clean = String(hex ?? '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return false;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 165;
};

const renderLayerGeometryIcon = (kind: PoiDrawTool, size = 14) => {
    if (kind === 'polygon') {
        return (
            <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
                <polygon
                    points='3.2,12 5.2,3.8 12.8,5.2 11.2,12.4'
                    fill='currentColor'
                    fillOpacity='0.22'
                    stroke='currentColor'
                    strokeWidth='1.55'
                    strokeLinejoin='round'
                />
            </svg>
        );
    }
    if (kind === 'stroke') {
        return (
            <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
                <polyline
                    points='2.5,12.2 6.4,5.4 10.2,9.8 13.5,3.8'
                    stroke='currentColor'
                    strokeWidth='1.65'
                    strokeLinecap='round'
                    strokeLinejoin='round'
                />
                <circle cx='2.5' cy='12.2' r='1.35' fill='currentColor' />
                <circle cx='13.5' cy='3.8' r='1.35' fill='currentColor' />
            </svg>
        );
    }
    return (
        <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
            <circle cx='8' cy='8' r='3.2' fill='currentColor' />
            <circle cx='8' cy='8' r='5.8' stroke='currentColor' strokeWidth='1.3' strokeOpacity='0.55' />
        </svg>
    );
};

const renderLayerEyeIcon = (visible: boolean) => (
    visible ? (
        <svg width='14' height='14' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
            <path d='M1.5 8C2.9 5.3 5.2 4 8 4s5.1 1.3 6.5 4c-1.4 2.7-3.7 4-6.5 4S2.9 10.7 1.5 8Z' stroke='currentColor' strokeWidth='1.4' strokeLinejoin='round' />
            <circle cx='8' cy='8' r='1.9' fill='currentColor' />
        </svg>
    ) : (
        <svg width='14' height='14' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
            <path d='M2.2 2.2L13.8 13.8' stroke='currentColor' strokeWidth='1.4' strokeLinecap='round' />
            <path d='M6.4 4.25C6.9 4.08 7.45 4 8 4c2.8 0 5.1 1.3 6.5 4-.56 1.08-1.28 1.96-2.14 2.62M9.6 11.75c-.5.17-1.05.25-1.6.25-2.8 0-5.1-1.3-6.5-4 .62-1.2 1.44-2.15 2.42-2.82' stroke='currentColor' strokeWidth='1.4' strokeLinecap='round' strokeLinejoin='round' />
        </svg>
    )
);

const renderGeoJsonActionIcon = (kind: 'import' | 'export') => (
    kind === 'import' ? (
        <svg width='13' height='13' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
            <path d='M8 2.5v7.5m0 0-2.8-2.8M8 10l2.8-2.8M2.5 11.5v1.3c0 .4.3.7.7.7h9.6c.4 0 .7-.3.7-.7v-1.3' stroke='currentColor' strokeWidth='1.5' strokeLinecap='round' strokeLinejoin='round' />
        </svg>
    ) : (
        <svg width='13' height='13' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
            <path d='M8 10V2.5m0 0L5.2 5.3M8 2.5l2.8 2.8M2.5 11.5v1.3c0 .4.3.7.7.7h9.6c.4 0 .7-.3.7-.7v-1.3' stroke='currentColor' strokeWidth='1.5' strokeLinecap='round' strokeLinejoin='round' />
        </svg>
    )
);

const renderTourStarIcon = (active: boolean) => (
    <svg width='12' height='12' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
        <path
            d='M8 1.9l1.82 3.69 4.07.59-2.95 2.87.7 4.05L8 11.18 4.36 13.1l.7-4.05-2.95-2.87 4.07-.59L8 1.9Z'
            fill={active ? 'currentColor' : 'none'}
            stroke='currentColor'
            strokeWidth='1.35'
            strokeLinejoin='round'
        />
    </svg>
);

const renderTourEditIcon = () => (
    <svg width='12' height='12' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
        <path d='M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1L5.8 12.2 2.5 13.5l1.3-3.3 7.5-7.7Z' stroke='currentColor' strokeWidth='1.4' strokeLinecap='round' strokeLinejoin='round' />
    </svg>
);

const isMacPlatform = () => {
    if (typeof navigator === 'undefined') return false;
    const plat = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
        navigator.platform ||
        navigator.userAgent;
    return /mac/i.test(plat);
};

const renderKbdCombo = (keys: string[]) => (
    <span className='poi-kbd-group'>
        {keys.map((key, idx) => (
            <React.Fragment key={`${key}-${idx}`}>
                {idx > 0 && <span className='poi-kbd-sep'>+</span>}
                <kbd className='poi-kbd'>{key}</kbd>
            </React.Fragment>
        ))}
    </span>
);

const renderPlusIcon = () => (
    <svg width='12' height='12' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
        <path d='M8 3v10M3 8h10' stroke='currentColor' strokeWidth='1.7' strokeLinecap='round' />
    </svg>
);

const renderGroupChevronIcon = () => (
    <svg width='11' height='11' viewBox='0 0 12 12' fill='none' aria-hidden='true'>
        <path d='M3 4.5L6 7.5L9 4.5' stroke='currentColor' strokeWidth='1.6' strokeLinecap='round' strokeLinejoin='round' />
    </svg>
);

type LeftPanelState = {
    tab: LeftPanelTab;
    draggingPoiId: string | null;
    dragOverPoiId: string | null;
    dragX: number;
    dragY: number;
    activePoiCardId: string | null;
    exportMenuOpen: boolean;
    editingTourName: string | null;
    editingTourDraft: string;
    collapsedTours: string[];
    collapsedLayers: string[];
};

class LeftPanel extends React.Component<{ observerData: ObserverData, setProperty: SetProperty }, LeftPanelState> {
    state: LeftPanelState = {
        tab: 'scene',
        draggingPoiId: null,
        dragOverPoiId: null,
        dragX: 0,
        dragY: 0,
        activePoiCardId: null,
        exportMenuOpen: false,
        editingTourName: null,
        editingTourDraft: '',
        collapsedTours: [],
        collapsedLayers: []
    };

    private collapseHandler: (() => void) | null = null;

    private poiPointerMoveHandler: ((event: MouseEvent) => void) | null = null;

    private poiPointerUpHandler: ((event: MouseEvent) => void) | null = null;

    private exportMenuOutsideHandler: ((event: MouseEvent) => void) | null = null;

    private exportMenuKeyHandler: ((event: KeyboardEvent) => void) | null = null;

    private exportMenuRef = React.createRef<HTMLDivElement>();

    private previousAlignmentAxes = false;

    private previousAlignmentGrid = false;

    private previousAlignmentVisibilitySaved = false;

    shouldComponentUpdate(nextProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>, nextState: LeftPanelState): boolean {
        const keys = ['camera', 'debug', 'measure.unit', 'measure.calibrated', 'scene.cameras', 'scene.selectedCamera', 'scene.selectedNode', 'scene.hasGsplat', 'scene.gsplatMaxLod', 'scene.unlit', 'scene.isTileset', 'scene.image2d', 'scene.imageHd', 'scene.imageFilter', 'scene.tilesetLit', 'scene.tilesetMaxDepth', 'scene.representations', 'scene.materialChannelsWithTextures', 'scene.materialChannelFilenames', 'scene.materialChannelFormats', 'scene.selectedMaterialNames', 'scene.selectedMaterialFactors', 'scene.selectedMaterialColor', 'scene.selectedSpecularColor', 'scene.availableUvSets', 'scene.variants', 'scene.variant', 'scene.texelDensitySummary', 'scene.texelDensityReport', 'runtime', 'poi', 'skybox', 'light', 'shadowCatcher', 'ui.language', 'animation.list'];
        const a = extract(nextProps.observerData, keys);
        const b = extract(this.props.observerData, keys);
        return JSON.stringify(a) !== JSON.stringify(b) ||
            nextState.tab !== this.state.tab ||
            nextState.draggingPoiId !== this.state.draggingPoiId ||
            nextState.dragOverPoiId !== this.state.dragOverPoiId ||
            nextState.dragX !== this.state.dragX ||
            nextState.dragY !== this.state.dragY ||
            nextState.activePoiCardId !== this.state.activePoiCardId ||
            nextState.exportMenuOpen !== this.state.exportMenuOpen ||
            nextState.editingTourName !== this.state.editingTourName ||
            nextState.editingTourDraft !== this.state.editingTourDraft ||
            nextState.collapsedTours !== this.state.collapsedTours ||
            nextState.collapsedLayers !== this.state.collapsedLayers;
    }

    componentDidMount(): void {
        this.collapseHandler = () => {
            toggleCollapsed();
            const leftPanel = document.getElementById('panel-left');
            const isExpanded = leftPanel?.classList.contains('expanded') ?? false;
            if (!isExpanded && (this.props.observerData?.debug?.alignmentMode ?? false)) {
                this.setAlignmentMode(false);
            } else if (isExpanded && this.state.tab === 'alignment' && !(this.props.observerData?.debug?.alignmentMode ?? false)) {
                this.setAlignmentMode(true);
            }
            if (!isExpanded && (this.props.observerData?.poi?.enabled ?? false)) {
                this.props.setProperty('poi.enabled', false);
            } else if (isExpanded && this.state.tab === 'poi' && !(this.props.observerData?.poi?.enabled ?? false)) {
                this.props.setProperty('poi.enabled', true);
                getViewer()?.pulsePois?.();
            }
            if (!isExpanded && this.state.tab === 'materials') {
                getViewer()?.exitTileDebugMode?.();
            }
            // First time the user opens the panel — run the guided tour.
            // Сам тур тянет driver.js и лежит отдельным чанком: грузим его только когда
            // он и правда понадобится, а «уже видели» проверяем без загрузки.
            if (isExpanded && !this.props.observerData?.ui?.embed?.enabled && !hasSeenTour()) {
                const lang = this.props.observerData?.ui?.language;
                import('./tour').then(m => m.maybeAutoStartTour(lang)).catch(() => {});
            }
        };
        document.getElementById('panel-toggle')?.addEventListener('click', this.collapseHandler);
        document.getElementById('title')?.addEventListener('click', this.collapseHandler);
        this.poiPointerMoveHandler = (event: MouseEvent) => {
            if (!this.state.draggingPoiId) {
                return;
            }
            const targetId = this.getPoiDropTarget(event.clientY);
            if (targetId !== this.state.dragOverPoiId || event.clientX !== this.state.dragX || event.clientY !== this.state.dragY) {
                this.setState({ dragOverPoiId: targetId, dragX: event.clientX, dragY: event.clientY });
            }
        };
        this.poiPointerUpHandler = (event: MouseEvent) => {
            if (!this.state.draggingPoiId) {
                return;
            }
            const sourceId = this.state.draggingPoiId;
            const targetId = this.getPoiDropTarget(event.clientY);
            if (sourceId && targetId && sourceId !== targetId) {
                getViewer()?.reorderPoi?.(sourceId, targetId);
            }
            this.setState({ draggingPoiId: null, dragOverPoiId: null, dragX: 0, dragY: 0 });
        };
        this.exportMenuOutsideHandler = (event: MouseEvent) => {
            if (!this.state.exportMenuOpen) return;
            const target = event.target as Node | null;
            if (target && this.exportMenuRef.current?.contains(target)) return;
            this.setState({ exportMenuOpen: false });
        };
        this.exportMenuKeyHandler = (event: KeyboardEvent) => {
            if (this.state.exportMenuOpen && event.key === 'Escape') {
                this.setState({ exportMenuOpen: false });
            }
        };
        document.addEventListener('mousemove', this.poiPointerMoveHandler);
        document.addEventListener('mouseup', this.poiPointerUpHandler);
        document.addEventListener('mousedown', this.exportMenuOutsideHandler);
        document.addEventListener('keydown', this.exportMenuKeyHandler);
    }

    componentWillUnmount(): void {
        if (this.state.tab === 'materials') getViewer()?.exitTileDebugMode?.();
        if (this.poiPointerMoveHandler) {
            document.removeEventListener('mousemove', this.poiPointerMoveHandler);
        }
        if (this.poiPointerUpHandler) {
            document.removeEventListener('mouseup', this.poiPointerUpHandler);
        }
        if (this.exportMenuOutsideHandler) {
            document.removeEventListener('mousedown', this.exportMenuOutsideHandler);
        }
        if (this.exportMenuKeyHandler) {
            document.removeEventListener('keydown', this.exportMenuKeyHandler);
        }
        if (this.collapseHandler) {
            document.getElementById('panel-toggle')?.removeEventListener('click', this.collapseHandler);
            document.getElementById('title')?.removeEventListener('click', this.collapseHandler);
        }
    }

    componentDidUpdate(prevProps: Readonly<{ observerData: ObserverData; setProperty: SetProperty; }>, prevState: LeftPanelState) {
        if (this.props.observerData?.ui?.embed?.enabled && this.state.tab !== 'scene') {
            this.setState({ tab: 'scene' });
            return;
        }

        const nextPoiActiveId = String(this.props.observerData?.poi?.activeId ?? '');
        const prevPoiActiveId = String(prevProps.observerData?.poi?.activeId ?? '');
        if (nextPoiActiveId && nextPoiActiveId !== prevPoiActiveId && nextPoiActiveId !== this.state.activePoiCardId) {
            this.setState({ activePoiCardId: nextPoiActiveId });
        }

        if (prevState.tab === this.state.tab) {
            return;
        }

        if (this.state.exportMenuOpen) {
            this.setState({ exportMenuOpen: false });
        }

        if (prevState.tab === 'materials' && this.state.tab !== 'materials') {
            getViewer()?.exitTileDebugMode?.();
        }

        const poiEnabled = this.props.observerData?.poi?.enabled ?? false;
        if (this.state.tab === 'poi' && !poiEnabled) {
            this.props.setProperty('poi.enabled', true);
        } else if (prevState.tab === 'poi' && this.state.tab !== 'poi' && poiEnabled) {
            this.props.setProperty('poi.enabled', false);
        }

        if (this.state.tab === 'alignment' && prevState.tab !== 'alignment') {
            this.setAlignmentMode(true);
        } else if (prevState.tab === 'alignment' && this.state.tab !== 'alignment') {
            this.setAlignmentMode(false);
        }
    }

    handlePoiPointerDown = (id: string, event: React.MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        const target = isHTMLElement(event.target) ? event.target : null;
        if (target?.closest('input, button, .pcui-color-picker, .pcui-text-input, .pcui-slider, .pcui-numeric-input')) {
            return;
        }
        event.preventDefault();
        this.props.setProperty('poi.activeId', id);
        this.setState({ draggingPoiId: id, dragOverPoiId: null, dragX: event.clientX, dragY: event.clientY, activePoiCardId: id });
    };

    handlePoiCardClick = (id: string) => {
        this.props.setProperty('poi.activeId', id);
        if (this.state.activePoiCardId !== id) {
            this.setState({ activePoiCardId: id });
        }
    };

    private getPoiDropTarget(clientY: number) {
        if (!this.state.draggingPoiId) {
            return null;
        }

        const items = Array.from(document.querySelectorAll<HTMLElement>('.poi-list-item[data-poi-id]'));
        let bestId: string | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;

        items.forEach((item) => {
            const poiId = item.dataset.poiId ?? null;
            if (!poiId || poiId === this.state.draggingPoiId) {
                return;
            }

            const rect = item.getBoundingClientRect();
            const centerY = rect.top + rect.height / 2;
            const distance = Math.abs(clientY - centerY);
            if (distance < bestDistance) {
                bestDistance = distance;
                bestId = poiId;
            }
        });

        return bestId;
    }

    private setAlignmentMode = (value: boolean) => {
        const debugData = this.props.observerData.debug;

        if (value) {
            if (!this.previousAlignmentVisibilitySaved) {
                this.previousAlignmentAxes = debugData?.axes ?? false;
                this.previousAlignmentGrid = debugData?.grid ?? false;
                this.previousAlignmentVisibilitySaved = true;
            }
            this.props.setProperty('debug.alignmentMode', true);
            this.props.setProperty('debug.grid', true);
            this.props.setProperty('debug.axes', true);
            return;
        }

        this.props.setProperty('debug.alignmentMode', false);
        this.props.setProperty('debug.grid', this.previousAlignmentVisibilitySaved ? this.previousAlignmentGrid : false);
        this.props.setProperty('debug.axes', this.previousAlignmentVisibilitySaved ? this.previousAlignmentAxes : false);
        this.previousAlignmentVisibilitySaved = false;
    };

    private geoJsonInputRef = React.createRef<HTMLInputElement>();

    private handleGeoJsonImportChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        file.text().then((text) => {
            getViewer()?.importPoiGeoJson?.(text, file.name);
        }).catch(() => {});
    };

    render() {
        const { tab, draggingPoiId, dragOverPoiId, dragX, dragY } = this.state;
        const { observerData, setProperty } = this.props;
        const lang = observerData?.ui?.language;
        const animTracks: string[] = (() => {
            try {
                const l = JSON.parse(observerData?.animation?.list ?? '[]'); return Array.isArray(l) ? l.filter((s: unknown) => typeof s === 'string' && s !== 'ALL_TRACKS') : [];
            } catch {
                return [];
            }
        })();
        const embedEnabled = !!observerData?.ui?.embed?.enabled;
        const embedPreset = observerData?.ui?.embed?.preset;
        // Unlit-сцена (KHR_materials_unlit или unlit-тайлсет фотограмметрии) не затеняется
        // светом, поэтому раздел света для неё скрыт. Окружение при этом остаётся.
        const unlitScene = observerData?.scene?.unlit === true ||
            (!!observerData?.scene?.isTileset && observerData?.scene?.tilesetLit === false);
        const showMaterialsTab = !embedEnabled;
        const tabLabels: Record<LeftPanelTab, string> = {
            scene: t('Settings', lang),
            alignment: t('Object Alignment', lang),
            materials: t('Materials', lang),
            poi: t('POI', lang)
        };
        const activePoiCardId = observerData?.poi?.activeId || this.state.activePoiCardId;
        const texelDensityShortValue = (() => {
            const summary = observerData?.scene?.texelDensitySummary || 'n/a';
            return summary.split('|')[0]?.trim() || summary;
        })();
        const selectedMaterialFactors = observerData?.scene?.selectedMaterialFactors;
        const hasSelectedObject = !!observerData?.scene?.selectedNode?.path;
        const materialFactorRows = [
            { key: 'metallic', label: t('Metallic', lang), value: selectedMaterialFactors?.metallicPercent },
            { key: 'roughness', label: t('Roughness', lang), value: selectedMaterialFactors?.roughnessPercent },
            { key: 'opacity', label: t('Opacity', lang), value: selectedMaterialFactors?.opacityPercent }
        ].filter(item => item.value !== null && item.value !== undefined);
        const materialFactorByRenderMode: Record<string, { key: 'metallic' | 'roughness' | 'opacity', label: string, value: number | null | undefined }> = {
            metalness: { key: 'metallic', label: t('Metallic', lang), value: selectedMaterialFactors?.metallicPercent },
            gloss: { key: 'roughness', label: t('Roughness', lang), value: selectedMaterialFactors?.roughnessPercent },
            opacity: { key: 'opacity', label: t('Opacity', lang), value: selectedMaterialFactors?.opacityPercent }
        };
        const selectedMaterialColor = observerData?.scene?.selectedMaterialColor;
        const selectedSpecularColor = observerData?.scene?.selectedSpecularColor;
        const setSelectedMaterialFactor = (channel: 'metallic' | 'roughness' | 'opacity', value: number) => {
            getViewer()?.setSelectedMaterialFactor?.(channel, value);
        };
        const setSelectedDiffuseColor = (value: number[]) => {
            getViewer()?.setSelectedDiffuseColor?.(arrToRgb(value));
        };
        const setSelectedSpecularColor = (value: number[]) => {
            getViewer()?.setSelectedSpecularColor?.(arrToRgb(value));
        };
        const materialActionButton = (label: string, selected: boolean, onClick: () => void, classes: string[] = []) => (
            <button
                type='button'
                className={['materials-layer-item', ...classes, ...(selected ? ['selected'] : [])].join(' ')}
                onClick={onClick}
            >
                {label}
            </button>
        );
        const materialVariantNames = parseStringArray(observerData?.scene?.variants?.list);
        const selectedMaterialVariant = observerData?.scene?.variant?.selected ?? '';
        const materialVariantColors = parseVariantColorMap(observerData?.scene?.variants?.colors);
        const setMaterialVariantColor = (key: string, color?: string) => {
            const liveColors = parseVariantColorMap(getViewer()?.observer?.get?.('scene.variants.colors'));
            if (color) liveColors[key] = color;
            else delete liveColors[key];
            setProperty('scene.variants.colors', liveColors);
        };
        // Debug buttons are intentionally native: streaming tile/GSplat state can
        // update between clicks, while PCUI Button retains its mount-time callback.
        // Always read the live Observer value so a second click reliably switches
        // the mode off even during rapid streaming updates.
        const toggleObserverBoolean = (path: string, fallback: boolean) => {
            const current = getViewer()?.observer?.get?.(path);
            setProperty(path, !(typeof current === 'boolean' ? current : fallback));
        };
        const toggleObserverNumber = (path: string, fallback: number, activeValue: number) => {
            const current = getViewer()?.observer?.get?.(path);
            const value = typeof current === 'number' && Number.isFinite(current) ? current : fallback;
            setProperty(path, value > 0 ? 0 : activeValue);
        };
        const poiList = parsePoiList(observerData?.poi?.list);
        const draggedPoi = poiList.find(poi => String(poi.id) === draggingPoiId) ?? null;
        const materialRenderCategories = observerData?.scene?.hasGsplat ? [] : renderModeCategories(
            new Set(parseStringArray(observerData?.scene?.materialChannelsWithTextures)),
            observerData?.debug?.withTextureOnly ?? false,
            parseStringRecord(observerData?.scene?.materialChannelFilenames),
            parseFormatRecord(observerData?.scene?.materialChannelFormats)
        )
        // На тайлсете прячем категорию UV: её раскладки строятся из
        // статического `meshInstances`, которого у потоковых тайлов нет.
        .filter(cat => !(observerData?.scene?.isTileset && cat.title === 'UV'))
        // У «запечённого» (unlit) контента каналы материала бессмысленны.
        .filter(cat => !(observerData?.scene?.isTileset && observerData?.scene?.tilesetLit === false && cat.title === 'MATERIAL CHANNELS'))
        // Light Material is the neutral illuminated inspection view. Offer it in Lit;
        // Unlit keeps only the baked-colour Final Render view.
        .map((cat) => {
            const bakedUnlit = observerData?.scene?.unlit === true ||
                (observerData?.scene?.isTileset && observerData?.scene?.tilesetLit === false);
            if (bakedUnlit && cat.title === 'RENDER') {
                return {
                    ...cat,
                    items: cat.items.filter(item => item.value !== 'clay')
                };
            }
            return cat;
        });

        const isPoiTabActive = !embedEnabled && tab === 'poi';
        const isVectorPoiItem = (item: PoiItem) => item.layerType === 'vector' || !!item.shape;
        const tourPois = isPoiTabActive ? poiList.filter(p => !isVectorPoiItem(p)) : [];
        const vectorPois = isPoiTabActive ? poiList.filter(isVectorPoiItem) : [];
        const defaultTourName = lang === 'ru' ? 'Тур 1' : (lang === 'zh' ? '导览 1' : 'Tour 1');
        const tourGroups = new Map<string, PoiItem[]>();
        if (isPoiTabActive) {
            tourPois.forEach((item) => {
                const key = item.layer?.trim() || defaultTourName;
                const bucket = tourGroups.get(key) ?? [];
                bucket.push(item);
                tourGroups.set(key, bucket);
            });
            const extraTours = observerData?.poi?.extraTours;
            if (Array.isArray(extraTours)) {
                extraTours.forEach((name) => {
                    const key = typeof name === 'string' ? name.trim() : '';
                    if (key && !tourGroups.has(key)) {
                        tourGroups.set(key, []);
                    }
                });
            }
        }
        const explicitActiveTour = String(observerData?.poi?.activeTour ?? '').trim();
        const explicitDefaultTour = String(observerData?.poi?.defaultTour ?? '').trim();
        const firstTourKey = tourGroups.keys().next().value ?? defaultTourName;
        const defaultTourKey = (explicitDefaultTour && tourGroups.has(explicitDefaultTour)) ?
            explicitDefaultTour :
            firstTourKey;
        const activeTourName = (explicitActiveTour && tourGroups.has(explicitActiveTour)) ?
            explicitActiveTour :
            defaultTourKey;
        const activeTourItems = tourGroups.get(activeTourName) ?? [];
        const selectTourBlock = (tourName: string) => {
            if (tourName !== activeTourName) {
                setProperty('poi.playing', false);
            }
            setProperty('poi.activeTour', tourName);
            const items = tourGroups.get(tourName) ?? [];
            if (items.length > 0 && !items.some(it => String(it.id) === activePoiCardId)) {
                this.handlePoiCardClick(String(items[0].id));
            }
        };
        const toggleTourCollapsed = (tourName: string) => {
            this.setState(prev => ({
                collapsedTours: prev.collapsedTours.includes(tourName) ?
                    prev.collapsedTours.filter(name => name !== tourName) :
                    [...prev.collapsedTours, tourName]
            }));
        };
        const toggleLayerCollapsed = (layerName: string) => {
            this.setState(prev => ({
                collapsedLayers: prev.collapsedLayers.includes(layerName) ?
                    prev.collapsedLayers.filter(name => name !== layerName) :
                    [...prev.collapsedLayers, layerName]
            }));
        };
        const commitTourRename = (oldName: string) => {
            const next = this.state.editingTourDraft.trim();
            this.setState(prev => ({
                editingTourName: null as string | null,
                editingTourDraft: '',
                collapsedTours: next && next !== oldName ?
                    prev.collapsedTours.map(name => (name === oldName ? next : name)) :
                    prev.collapsedTours
            }));
            if (next && next !== oldName) {
                getViewer()?.renamePoiTour?.(oldName, next);
            }
        };
        const poiSubTab: 'tours' | 'layers' = observerData?.poi?.subTab === 'layers' ? 'layers' : 'tours';
        const switchPoiSubTab = (next: 'tours' | 'layers') => {
            setProperty('poi.subTab', next);
            setProperty('poi.drawTool', next === 'tours' ? 'pin' : 'none');
        };

        return (
            <Container id='scene-container' flex class='left-panel-tabs-container'>
                <div className='left-panel-tabs'>
                    <div className='left-panel-tab-slot' title={tabLabels.scene}>
                        <Button
                            class={['left-panel-tab', 'left-panel-tab-scene', ...(tab === 'scene' ? ['active'] : [])]}
                            text={tabLabels.scene}
                            onClick={() => this.setState({ tab: 'scene' })}
                        />
                    </div>
                    {!embedEnabled && (
                        <div className='left-panel-tab-slot' title={tabLabels.alignment}>
                            <Button
                                class={['left-panel-tab', 'left-panel-tab-alignment', ...(tab === 'alignment' ? ['active', 'tool-active'] : [])]}
                                text={tabLabels.alignment}
                                onClick={() => this.setState({ tab: 'alignment' })}
                            />
                        </div>
                    )}
                    {showMaterialsTab && (
                        <div className='left-panel-tab-slot' title={tabLabels.materials}>
                            <Button
                                class={['left-panel-tab', 'left-panel-tab-materials', ...(tab === 'materials' ? ['active'] : [])]}
                                text={tabLabels.materials}
                                onClick={() => this.setState({ tab: 'materials' })}
                            />
                        </div>
                    )}
                    {!embedEnabled && (
                        <div className='left-panel-tab-slot' title={tabLabels.poi}>
                            <Button
                                class={[
                                    'left-panel-tab',
                                    'left-panel-tab-poi',
                                    ...(tab === 'poi' ? ['active'] : []),
                                    ...(observerData?.poi?.enabled ? ['tool-active'] : [])
                                ]}
                                text={tabLabels.poi}
                                onClick={() => this.setState({ tab: 'poi' })}
                            />
                        </div>
                    )}
                </div>

                {isPoiTabActive ? (
                    <div className='left-panel-subtabs'>
                        <button
                            type='button'
                            className={`left-panel-subtab-btn${poiSubTab === 'tours' ? ' active' : ''}`}
                            onClick={() => switchPoiSubTab('tours')}
                        >
                            {`${t('Tours', lang)} (${tourPois.length})`}
                        </button>
                        <button
                            type='button'
                            className={`left-panel-subtab-btn${poiSubTab === 'layers' ? ' active' : ''}`}
                            onClick={() => switchPoiSubTab('layers')}
                        >
                            {`${t('Layers', lang)} (${vectorPois.length})`}
                        </button>
                    </div>
                ) : (
                    <Label class='left-panel-active-title' text={tabLabels[tab]} />
                )}

                <div className='left-panel-tab-content'>
                    {tab === 'scene' && (
                        <>
                            <RepresentationPanel observerData={observerData} />
                            <CameraPanel observerData={observerData} setProperty={setProperty} />
                            <LimitsPanel observerData={observerData} setProperty={setProperty} />
                            {!embedEnabled && !observerData?.scene?.hasGsplat && observerData?.camera?.mode !== '2d' && (
                                <>
                                    {/* Окружение остаётся и для unlit: модель его не учитывает,
                                        но фон и HDRI-подложка сцены им по-прежнему задаются. */}
                                    <SkyboxPanel observerData={observerData} setProperty={setProperty} />
                                    {!unlitScene && (
                                        <LightPanel observerData={observerData} setProperty={setProperty} />
                                    )}
                                </>
                            )}
                            {(!embedEnabled || embedPreset === 'full') && (
                                <SettingsPanel observerData={observerData} setProperty={setProperty} />
                            )}
                            {(!embedEnabled || embedPreset === 'full') && observerData?.camera?.mode !== '2d' && (
                                <PostProcessingPanel observerData={observerData} setProperty={setProperty} />
                            )}
                        </>
                    )}
                    {!embedEnabled && tab === 'alignment' && (
                        <AlignmentPanel observerData={observerData} setProperty={setProperty} setAlignmentMode={this.setAlignmentMode} />
                    )}
                    {showMaterialsTab && tab === 'materials' && (
                        <Container id='materials-panel' class='tab-panel'>
                            <div className='materials-layer-list'>
                                {materialVariantNames.length > 0 && (
                                    <div className='materials-layer-category materials-variant-category'>
                                        <div className='materials-layer-category-title'>
                                            {t('Texture Layers', lang)} ({materialVariantNames.length + 1})
                                        </div>
                                        {['', ...materialVariantNames].map((variant) => {
                                            const selected = selectedMaterialVariant === variant;
                                            const label = variant || t('Original material', lang);
                                            const colorKey = variant || ORIGINAL_VARIANT_COLOR_KEY;
                                            const spectral = variant ? classifySpectralMaterialVariant(variant) : null;
                                            const manualColor = materialVariantColors[colorKey];
                                            return (
                                                <div
                                                    key={variant || '__original__'}
                                                    className={`materials-layer-item materials-layer-item-variant${selected ? ' selected' : ''}`}
                                                    onClick={() => setProperty('scene.variant.selected', variant)}
                                                >
                                                    <button
                                                        type='button'
                                                        className='materials-layer-variant-select'
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            setProperty('scene.variant.selected', variant);
                                                        }}
                                                    >
                                                        <span className='materials-layer-item-label'>{label}</span>
                                                        {selected && (
                                                            <span className='materials-layer-variant-type'>
                                                                {observerData?.scene?.unlit ? 'Unlit' : 'Lit (PBR)'}
                                                            </span>
                                                        )}
                                                    </button>
                                                    {spectral ? (
                                                        <span
                                                            className='spectral-variant-color-control spectral-variant-color-fixed'
                                                            style={{ '--spectral-chip-color': spectral.color } as React.CSSProperties}
                                                            title={`${spectral.code} · ${t('Fixed', lang)}`}
                                                            aria-label={`${spectral.code} · ${t('Fixed', lang)}`}
                                                        >
                                                            <span className='spectral-variant-fixed-dot' aria-hidden='true' />
                                                        </span>
                                                    ) : (
                                                        <span
                                                            className={`spectral-variant-color-control${manualColor ? ' active' : ' inactive'}`}
                                                            title={manualColor ? t('Quick layer color', lang) : t('Add layer to quick switcher', lang)}
                                                            onClick={event => event.stopPropagation()}
                                                        >
                                                            <ColorPicker
                                                                class='spectral-variant-color-picker'
                                                                value={hexToColorArray(manualColor)}
                                                                onChange={(value: unknown) => {
                                                                    const color = colorArrayToHex(value as number[]);
                                                                    setMaterialVariantColor(colorKey, color === '#000000' ? undefined : color);
                                                                }}
                                                            />
                                                            {!manualColor && <span className='spectral-variant-color-cross' aria-hidden='true' />}
                                                        </span>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                                {observerData?.scene?.hasGsplat && (
                                    <div className='materials-layer-category'>
                                        <div className='materials-layer-category-title'>{t('Spatial LOD Debug', lang)}</div>
                                        {materialActionButton(t('Color Splats by LOD', lang), !!observerData?.debug?.gsplatLodColor, () => toggleObserverBoolean('debug.gsplatLodColor', !!observerData?.debug?.gsplatLodColor))}
                                        {materialActionButton(t('Spatial Node Bounds', lang), !!observerData?.debug?.gsplatNodeBounds, () => toggleObserverBoolean('debug.gsplatNodeBounds', !!observerData?.debug?.gsplatNodeBounds))}
                                        {observerData?.debug?.gsplatNodeBounds && (
                                            <>
                                                <div className='materials-layer-normals-row materials-layer-scheme-row'>
                                                    {materialActionButton(t('By LOD', lang), (observerData?.debug?.gsplatDebugMode ?? 'lod') !== 'state', () => setProperty('debug.gsplatDebugMode', 'lod'))}
                                                    {materialActionButton(t('By State', lang), (observerData?.debug?.gsplatDebugMode ?? 'lod') === 'state', () => setProperty('debug.gsplatDebugMode', 'state'))}
                                                </div>
                                                {materialActionButton(
                                                    t('Checker Frame', lang),
                                                    observerData?.debug?.tileLineStyle !== 'solid',
                                                    () => {
                                                        const checker = getViewer()?.observer?.get?.('debug.tileLineStyle') !== 'solid';
                                                        setProperty('debug.tileLineStyle', checker ? 'solid' : 'checker');
                                                    }
                                                )}
                                                {observerData?.debug?.tileLineStyle !== 'solid' && (
                                                    materialActionButton(t('Checker Fill', lang), !!observerData?.debug?.tileCheckerFill, () => toggleObserverBoolean('debug.tileCheckerFill', !!observerData?.debug?.tileCheckerFill))
                                                )}
                                                <Slider
                                                    label={t('Line Thickness', lang)}
                                                    precision={1}
                                                    min={0.5}
                                                    max={8}
                                                    step={0.5}
                                                    value={observerData?.debug?.tileLineThickness ?? 1}
                                                    setProperty={(value: number) => setProperty('debug.tileLineThickness', value)}
                                                />
                                                {materialActionButton(t('Pick Node', lang), !!observerData?.debug?.gsplatPick, () => toggleObserverBoolean('debug.gsplatPick', !!observerData?.debug?.gsplatPick))}
                                            </>
                                        )}
                                        {materialActionButton(t('Node labels', lang), !!(observerData?.debug?.gsplatOrderLabels || observerData?.debug?.gsplatIdLabels), () => {
                                            const debug = getViewer()?.observer;
                                            const on = !!(debug?.get?.('debug.gsplatOrderLabels') || debug?.get?.('debug.gsplatIdLabels'));
                                            setProperty('debug.gsplatOrderLabels', !on);
                                            setProperty('debug.gsplatIdLabels', false);
                                        })}
                                        {(observerData?.debug?.gsplatOrderLabels || observerData?.debug?.gsplatIdLabels) && (
                                            <>
                                                <div className='materials-layer-normals-row materials-layer-scheme-row'>
                                                    {materialActionButton(t('Load order', lang), !observerData?.debug?.gsplatIdLabels, () => {
                                                        setProperty('debug.gsplatIdLabels', false);
                                                        setProperty('debug.gsplatOrderLabels', true);
                                                    })}
                                                    {materialActionButton(t('Node ID', lang), !!observerData?.debug?.gsplatIdLabels, () => {
                                                        setProperty('debug.gsplatOrderLabels', false);
                                                        setProperty('debug.gsplatIdLabels', true);
                                                    })}
                                                </div>
                                                {!observerData?.debug?.gsplatIdLabels && (
                                                    materialActionButton(t('Number within each LOD', lang), !!observerData?.debug?.gsplatOrderPerLod, () => toggleObserverBoolean('debug.gsplatOrderPerLod', !!observerData?.debug?.gsplatOrderPerLod))
                                                )}
                                            </>
                                        )}
                                        <div className='tile-playback-toolbar'>
                                            <button
                                                type='button'
                                                className={`tile-playback-button${observerData?.debug?.gsplatRecording ? ' active' : ''}`}
                                                title={t('Start recording', lang)}
                                                aria-label={t('Start recording', lang)}
                                                aria-pressed={!!observerData?.debug?.gsplatRecording}
                                                disabled={!!observerData?.debug?.gsplatRecording}
                                                onClick={() => setProperty('debug.gsplatRecording', true)}
                                            >
                                                <span className='tile-playback-glyph-stack'>
                                                    <span className='material-symbols-outlined'>photo_camera</span>
                                                    <span className='material-symbols-outlined tile-playback-glyph-badge tile-recording-badge'>circle</span>
                                                </span>
                                            </button>
                                            {!!observerData?.debug?.gsplatRecording && (
                                                <button
                                                    type='button'
                                                    className='tile-playback-button'
                                                    title={t('Stop recording', lang)}
                                                    aria-label={t('Stop recording', lang)}
                                                    onClick={() => setProperty('debug.gsplatRecording', false)}
                                                >
                                                    <span className='material-symbols-outlined'>stop</span>
                                                </button>
                                            )}
                                            {!observerData?.debug?.gsplatRecording && !!observerData?.debug?.gsplatFreeze && (
                                                <button
                                                    type='button'
                                                    className='tile-playback-button'
                                                    title={t('Exit timeline', lang)}
                                                    aria-label={t('Exit timeline', lang)}
                                                    onClick={() => {
                                                        setProperty('debug.gsplatFreeze', false);
                                                        setProperty('debug.gsplatPaused', false);
                                                    }}
                                                >
                                                    <span className='material-symbols-outlined'>close</span>
                                                </button>
                                            )}
                                            {!observerData?.debug?.gsplatRecording && !observerData?.debug?.gsplatFreeze && (
                                                <>
                                                    <button
                                                        type='button'
                                                        className='tile-playback-button'
                                                        title={t('Freeze LOD Camera', lang)}
                                                        aria-label={t('Freeze LOD Camera', lang)}
                                                        aria-pressed={false}
                                                        onClick={() => setProperty('debug.gsplatFreeze', true)}
                                                    >
                                                        <span className='tile-playback-glyph-stack'>
                                                            <span className='material-symbols-outlined'>photo_camera</span>
                                                            <span className='material-symbols-outlined tile-playback-glyph-badge'>ac_unit</span>
                                                        </span>
                                                    </button>
                                                    <button
                                                        type='button'
                                                        className={`tile-playback-button${observerData?.debug?.gsplatPaused ? ' active' : ''}`}
                                                        title={t(observerData?.debug?.gsplatPaused ? 'Resume Loading' : 'Pause Loading', lang)}
                                                        aria-label={t(observerData?.debug?.gsplatPaused ? 'Resume Loading' : 'Pause Loading', lang)}
                                                        aria-pressed={!!observerData?.debug?.gsplatPaused}
                                                        onClick={() => toggleObserverBoolean('debug.gsplatPaused', !!observerData?.debug?.gsplatPaused)}
                                                    >
                                                        <span className='material-symbols-outlined'>
                                                            {observerData?.debug?.gsplatPaused ? 'play_arrow' : 'pause'}
                                                        </span>
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                        {(observerData?.scene?.gsplatMaxLod ?? 0) > 0 && (
                                            <span title={t('Leftmost position turns isolation off; further right shows only the chosen level.', lang)} style={{ display: 'contents' }}>
                                                <Slider
                                                    label={t('Isolate LOD', lang)}
                                                    precision={0}
                                                    min={-1}
                                                    max={Math.max(0, observerData?.scene?.gsplatMaxLod ?? 0)}
                                                    step={1}
                                                    value={observerData?.debug?.gsplatLodLock ?
                                                        Math.min(observerData?.debug?.gsplatLodLevel ?? 0, observerData?.scene?.gsplatMaxLod ?? 0) : -1}
                                                    setProperty={(value: number) => {
                                                        if (value >= 0) setProperty('debug.gsplatLodLevel', value);
                                                        setProperty('debug.gsplatLodLock', value >= 0);
                                                    }}
                                                />
                                            </span>
                                        )}
                                    </div>
                                )}
                                {materialRenderCategories.map((cat, ci) => (
                                    <div key={ci} className='materials-layer-category'>
                                        <div className='materials-layer-category-title'>
                                            {cat.title} ({cat.items.length})
                                        </div>
                                        {/* Режим «По объектам» требует кликать по объектам и читать
                                            поштучные значения материалов — на узком экране это нерабочий
                                            сценарий, поэтому переключатель там не показывается. */}
                                        {cat.title === 'MATERIAL CHANNELS' && !observerData?.scene?.isTileset && !isMobileLayout() && (
                                            <Toggle
                                                label={t('By objects', lang)}
                                                value={observerData?.debug?.withTextureOnly ?? false}
                                                setProperty={(value: boolean) => setProperty('debug.withTextureOnly', value)}
                                            />
                                        )}
                                        {cat.items.map(item => (
                                            <React.Fragment key={item.value}>
                                                <div className={item.value === 'default' ? 'materials-final-render-row' : undefined}>
                                                    <button
                                                        type='button'
                                                        className={`materials-layer-item${item.value === 'default' ? ` materials-layer-item-final-render${unlitScene ? ' is-unlit' : ''}` : ''}${item.value === 'albedo' ? ' materials-layer-item-base-color' : ''}${item.value === 'metalness' ? ' materials-layer-item-metalness' : ''}${item.value === 'gloss' ? ' materials-layer-item-roughness' : ''}${item.value === 'world_normal' ? ' materials-layer-item-normal' : ''}${item.value === 'specularity' ? ' materials-layer-item-specular' : ''}${item.value === 'emission' ? ' materials-layer-item-emissive' : ''}${item.value === 'lighting' ? ' materials-layer-item-lighting' : ''}${item.value === 'ao' ? ' materials-layer-item-ao' : ''}${item.value === 'opacity' ? ' materials-layer-item-opacity' : ''}${(item.value === 'uv0' || item.value === 'uv_checker') ? ' materials-layer-item-uv' : ''}${observerData?.debug?.renderMode === item.value ? ' selected' : ''}`}
                                                        onClick={() => setProperty('debug.renderMode', item.value)}
                                                    >
                                                        <span className='materials-layer-item-label'>
                                                            {item.label}
                                                            {observerData?.debug?.withTextureOnly && item.filename ? <span className='materials-layer-item-filename' title={item.filename}> {item.filename}</span> : null}
                                                        </span>
                                                        {item.format ? (
                                                            <span className='materials-layer-item-texinfo'>
                                                                {item.format.hdr && <span className='materials-layer-item-format' title={t('HDR source texture', lang)}>HDR</span>}
                                                                <span
                                                                    className='materials-layer-item-size'
                                                                    title={t('Texture resolution in pixels', lang)}
                                                                >
                                                                    {item.format.width === item.format.height ?
                                                                        `${item.format.width}²` :
                                                                        `${item.format.width}×${item.format.height}`}
                                                                </span>
                                                                <span
                                                                    className={`materials-layer-item-format${item.format.compressed ? ' compressed' : ''}`}
                                                                    title={`${item.format.gpu} — ${item.format.compressed ?
                                                                        t('GPU-compressed texture: the card reads it as is, no CPU unpacking', lang) :
                                                                        t('Uncompressed pixels: unpacked by the CPU and uploaded raw', lang)}`}
                                                                >
                                                                    {item.format.container}
                                                                </span>
                                                            </span>
                                                        ) : null}
                                                    </button>
                                                    {item.value === 'default' && !observerData.scene.hasGsplat && (
                                                        <select
                                                            className='final-render-lighting'
                                                            aria-label={t('Model lighting', lang)}
                                                            value={unlitScene ? 'unlit' : 'lit'}
                                                            disabled={observerData.scene.isTileset && observerData.scene.tilesetLit === null}
                                                            onChange={(event) => {
                                                                setProperty('debug.renderMode', 'default');
                                                                setProperty('camera.tilesetLighting', event.currentTarget.value);
                                                            }}
                                                        >
                                                            <option value='lit'>Lit</option>
                                                            <option value='unlit'>Unlit</option>
                                                        </select>
                                                    )}
                                                </div>
                                                {cat.title === 'MATERIAL CHANNELS' && observerData?.debug?.renderMode === item.value && materialFactorByRenderMode[item.value] && (
                                                    <>
                                                        {(observerData?.debug?.withTextureOnly ?? false) && !hasSelectedObject && (
                                                            <div className='materials-layer-inline-hint'>{t('Click an object in the viewport.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && (materialFactorByRenderMode[item.value].value === null || materialFactorByRenderMode[item.value].value === undefined) && (
                                                            <div className='materials-layer-inline-hint'>{t('No editable PBR factors.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && materialFactorByRenderMode[item.value].value !== null && materialFactorByRenderMode[item.value].value !== undefined && (
                                                            <Slider
                                                                label={`${materialFactorByRenderMode[item.value].label} (%)`}
                                                                precision={0}
                                                                min={0}
                                                                max={100}
                                                                step={1}
                                                                value={materialFactorByRenderMode[item.value].value ?? 0}
                                                                setProperty={(value: number) => setSelectedMaterialFactor(materialFactorByRenderMode[item.value].key, value)}
                                                            />
                                                        )}
                                                    </>
                                                )}
                                                {cat.title === 'MATERIAL CHANNELS' && observerData?.debug?.renderMode === item.value && item.value === 'albedo' && (
                                                    <>
                                                        {(observerData?.debug?.withTextureOnly ?? false) && !hasSelectedObject && (
                                                            <div className='materials-layer-inline-hint'>{t('Click an object in the viewport.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && !selectedMaterialColor && (
                                                            <div className='materials-layer-inline-hint'>{t('No editable PBR factors.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && selectedMaterialColor && (
                                                            <ColorPickerControl
                                                                label={t('Diffuse Color', lang)}
                                                                value={rgbToArr(selectedMaterialColor)}
                                                                setProperty={setSelectedDiffuseColor}
                                                            />
                                                        )}
                                                    </>
                                                )}
                                                {cat.title === 'MATERIAL CHANNELS' && observerData?.debug?.renderMode === item.value && item.value === 'specularity' && (
                                                    <>
                                                        {(observerData?.debug?.withTextureOnly ?? false) && !hasSelectedObject && (
                                                            <div className='materials-layer-inline-hint'>{t('Click an object in the viewport.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && !selectedSpecularColor && (
                                                            <div className='materials-layer-inline-hint'>{t('No editable PBR factors.', lang)}</div>
                                                        )}
                                                        {(observerData?.debug?.withTextureOnly ?? false) && hasSelectedObject && selectedSpecularColor && (
                                                            <ColorPickerControl
                                                                label={t('Specular Color', lang)}
                                                                value={rgbToArr(selectedSpecularColor)}
                                                                setProperty={setSelectedSpecularColor}
                                                            />
                                                        )}
                                                    </>
                                                )}
                                            </React.Fragment>
                                        ))}
                                        {cat.title === 'UV' && (
                                            <>
                                                {observerData?.debug?.renderMode === 'uv_checker' && (
                                                    <Slider
                                                        label={t('Checker Scale', lang)}
                                                        precision={0}
                                                        min={1}
                                                        max={64}
                                                        value={observerData?.debug?.uvCheckerScale ?? 16}
                                                        setProperty={(value: number) => setProperty('debug.uvCheckerScale', value)}
                                                    />
                                                )}
                                                {(observerData?.debug?.withTextureOnly ?? false) && (
                                                    <div className='materials-layer-uv-extra'>
                                                        <div className='materials-layer-item materials-layer-item-static'>
                                                            <span className='materials-layer-item-label'>
                                                                <img src='static/icons/texel-density.svg' alt='' className='materials-layer-item-inline-icon' />
                                                                <span>{t('Texel Density', lang)}</span>
                                                            </span>
                                                            {observerData?.scene?.selectedNode?.path ? (
                                                                <span className='materials-layer-item-value' title={observerData?.scene?.texelDensitySummary || 'n/a'}>
                                                                    {texelDensityShortValue}
                                                                </span>
                                                            ) : null}
                                                        </div>
                                                        {(() => {
                                                            const selectedPath = observerData?.scene?.selectedNode?.path ?? '';
                                                            if (!selectedPath) {
                                                                return <div className='materials-layer-inline-hint'>{t('Click an object in the viewport.', lang)}</div>;
                                                            }
                                                            return null;
                                                        })()}
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                ))}
                                {/* Каркас и нормали вершин строятся из статического
                                    `meshInstances` — у потоковых тайлов он пуст, поэтому для
                                    тайлсета вся геометрическая категория скрыта. */}
                                {!observerData?.scene?.isTileset && !observerData?.scene?.hasGsplat && (
                                    <div className='materials-layer-category'>
                                        <div className='materials-layer-category-title'>{t('Geometry', lang)} (2)</div>
                                        {materialActionButton(t('Wireframe', lang), !!observerData?.debug?.wireframe, () => toggleObserverBoolean('debug.wireframe', !!observerData?.debug?.wireframe), ['materials-layer-item-wireframe'])}
                                        <div className='materials-layer-normals-row'>
                                            {materialActionButton(t('Vertex Normals', lang), (observerData?.debug?.normals ?? 0) > 0, () => toggleObserverNumber('debug.normals', observerData?.debug?.normals ?? 0, 0.2), ['materials-layer-item-vertex-normals'])}
                                            {(observerData?.debug?.normals ?? 0) > 0 && (
                                                <div className='materials-layer-normals-slider'>
                                                    <Slider
                                                        label=''
                                                        precision={2}
                                                        min={0}
                                                        max={1}
                                                        value={observerData?.debug?.normals ?? 0}
                                                        setProperty={(value: number) => setProperty('debug.normals', value)} />
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}
                                {/* Отладка тайлов: OBB-контуры + HUD. Только для
                                    тайлсетов — вешаем в слот, где для них скрыты UV/Geometry. */}
                                {observerData?.scene?.isTileset && (
                                    <div className='materials-layer-category'>
                                        <div className='materials-layer-category-title'>{t('Tiles Debug', lang)} (1)</div>
                                        {/* Три опции в один уровень: раскраска, границы, подписи. Каждая —
                                            обычная кнопка, а свои настройки показывает включённой. Сворачивания
                                            нет намеренно: в отладке эти переключатели дёргают постоянно, и лишнее
                                            раскрытие стоило бы клика на каждом заходе. */}
                                        {materialActionButton(t('Color the model', lang), !!observerData?.debug?.tileLodColor, () => toggleObserverBoolean('debug.tileLodColor', !!observerData?.debug?.tileLodColor))}
                                        {(observerData?.debug?.tileLodColor || observerData?.debug?.tileDebug) && (
                                            <div className='materials-layer-normals-row materials-layer-scheme-row'>
                                                {materialActionButton(t('By LOD', lang), (observerData?.debug?.tileDebugMode ?? 'lod') === 'lod', () => setProperty('debug.tileDebugMode', 'lod'))}
                                                <span title={t('Colours tiles by how far their screen-space error is from the target: red is coarser than asked for, white is on target, blue is finer than needed.', lang)} style={{ display: 'contents' }}>
                                                    {materialActionButton(t('By Resolution', lang), observerData?.debug?.tileDebugMode === 'resolution', () => setProperty('debug.tileDebugMode', 'resolution'))}
                                                </span>
                                                <span title={t('Blue marks coarse LODs, green intermediate LODs and red the finest LOD.', lang)} style={{ display: 'contents' }}>
                                                    {materialActionButton(t('Tile quality', lang), observerData?.debug?.tileDebugMode === 'quality', () => setProperty('debug.tileDebugMode', 'quality'))}
                                                </span>
                                            </div>
                                        )}

                                        {materialActionButton(t('Tile Bounds (OBB)', lang), !!observerData?.debug?.tileDebug, () => toggleObserverBoolean('debug.tileDebug', !!observerData?.debug?.tileDebug))}
                                        {observerData?.debug?.tileDebug && (
                                            <>
                                                {materialActionButton(
                                                    // Подпись постоянная, подсветка означает «включено» — как у прочих
                                                    // кнопок панели. Прежде менялись обе, и ровный каркас читался как
                                                    // выключённый режим, хотя он и есть умолчание.
                                                    t('Checker Frame', lang),
                                                    observerData?.debug?.tileLineStyle !== 'solid',
                                                    () => {
                                                        // Каркас либо ровный, либо шахматный: одной кнопки с двумя состояниями хватает.
                                                        const checker = getViewer()?.observer?.get?.('debug.tileLineStyle') !== 'solid';
                                                        setProperty('debug.tileLineStyle', checker ? 'solid' : 'checker');
                                                    }
                                                )}
                                                {observerData?.debug?.tileLineStyle !== 'solid' && (
                                                    materialActionButton(t('Checker Fill', lang), !!observerData?.debug?.tileCheckerFill, () => toggleObserverBoolean('debug.tileCheckerFill', !!observerData?.debug?.tileCheckerFill))
                                                )}
                                                <Slider
                                                    label={t('Line Thickness', lang)}
                                                    precision={1}
                                                    min={0.5}
                                                    max={8}
                                                    step={0.5}
                                                    value={observerData?.debug?.tileLineThickness ?? 2}
                                                    setProperty={(value: number) => setProperty('debug.tileLineThickness', value)}
                                                />
                                                {materialActionButton(t('Pick Tile', lang), !!observerData?.debug?.tilePick, () => toggleObserverBoolean('debug.tilePick', !!observerData?.debug?.tilePick))}
                                                {observerData?.debug?.tilePick && (
                                                    materialActionButton(t('Isolate Picked Tile', lang), !!observerData?.debug?.tileIsolatePick, () => toggleObserverBoolean('debug.tileIsolatePick', !!observerData?.debug?.tileIsolatePick))
                                                )}
                                            </>
                                        )}

                                        {/* Подписи — одна кнопка и список того, что писать: два числа в одном
                                            кружке не показать, и прежние отдельные переключатели приходилось
                                            гасить друг о друга вручную. */}
                                        {materialActionButton(t('Tile labels', lang), !!(observerData?.debug?.tileOrderLabels || observerData?.debug?.tileIdLabels), () => {
                                            const debug = getViewer()?.observer;
                                            const on = !!(debug?.get?.('debug.tileOrderLabels') || debug?.get?.('debug.tileIdLabels'));
                                            setProperty('debug.tileOrderLabels', !on);
                                            setProperty('debug.tileIdLabels', false);
                                        })}
                                        {(observerData?.debug?.tileOrderLabels || observerData?.debug?.tileIdLabels) && (
                                            <>
                                                {/* Парой кнопок, как и схема раскраски: выбранное видно без раскрытия.
                                                    Подписи короткие — «порядок» и «номер» помещаются в половину строки. */}
                                                <div className='materials-layer-normals-row materials-layer-scheme-row'>
                                                    {materialActionButton(t('Load order', lang), !observerData?.debug?.tileIdLabels, () => {
                                                        setProperty('debug.tileIdLabels', false);
                                                        setProperty('debug.tileOrderLabels', true);
                                                    })}
                                                    {materialActionButton(t('Tile ID', lang), !!observerData?.debug?.tileIdLabels, () => {
                                                        // Два числа в одном кружке не показать: режимы исключают друг друга.
                                                        setProperty('debug.tileOrderLabels', false);
                                                        setProperty('debug.tileIdLabels', true);
                                                    })}
                                                </div>
                                                {!observerData?.debug?.tileIdLabels && (
                                                    materialActionButton(t('Number within each LOD', lang), !!observerData?.debug?.tileOrderPerLod, () => toggleObserverBoolean('debug.tileOrderPerLod', !!observerData?.debug?.tileOrderPerLod))
                                                )}
                                            </>
                                        )}

                                        {/* Последовательный цикл: в обычном режиме видна только запись;
                                            во время записи рядом появляется Stop; после Stop он сменяется
                                            выходом из редактора таймлайна. Заморозка остаётся внутренней
                                            деталью режима просмотра. */}
                                        <div className='tile-playback-toolbar'>
                                            <button
                                                type='button'
                                                className={`tile-playback-button${observerData?.debug?.tileRecording ? ' active' : ''}`}
                                                title={t('Start recording', lang)}
                                                aria-label={t('Start recording', lang)}
                                                aria-pressed={!!observerData?.debug?.tileRecording}
                                                disabled={!!observerData?.debug?.tileRecording}
                                                onClick={() => setProperty('debug.tileRecording', true)}
                                            >
                                                {/* Камера с красной точкой: записываются её путь и история тайлов. */}
                                                <span className='tile-playback-glyph-stack'>
                                                    <span className='material-symbols-outlined'>photo_camera</span>
                                                    <span className='material-symbols-outlined tile-playback-glyph-badge tile-recording-badge'>circle</span>
                                                </span>
                                            </button>
                                            {!!observerData?.debug?.tileRecording && (
                                                <button
                                                    type='button'
                                                    className='tile-playback-button'
                                                    title={t('Stop recording', lang)}
                                                    aria-label={t('Stop recording', lang)}
                                                    onClick={() => setProperty('debug.tileRecording', false)}
                                                >
                                                    <span className='material-symbols-outlined'>stop</span>
                                                </button>
                                            )}
                                            {!observerData?.debug?.tileRecording && !!observerData?.debug?.tileFreeze && (
                                                <button
                                                    type='button'
                                                    className='tile-playback-button'
                                                    title={t('Exit timeline', lang)}
                                                    aria-label={t('Exit timeline', lang)}
                                                    onClick={() => {
                                                        // Выход возвращает живую камеру и сразу продолжает стриминг:
                                                        // оставленная Stop-пауза вне редактора была бы невидимой ловушкой.
                                                        setProperty('debug.tileFreeze', false);
                                                        setProperty('debug.tilePaused', false);
                                                    }}
                                                >
                                                    <span className='material-symbols-outlined'>close</span>
                                                </button>
                                            )}
                                        </div>
                                        {/* Изоляция уровня — один ползунок вместо пары «переключатель плюс
                                            появляющийся ползунок». Крайнее левое положение (-1) выключает её:
                                            отдельному тумблеру тут делать нечего, состояний всё равно одно. */}
                                        <span title={t('Leftmost position turns isolation off; further right shows only the chosen level.', lang)} style={{ display: 'contents' }}>
                                            <Slider
                                                label={t('Isolate LOD', lang)}
                                                precision={0}
                                                min={-1}
                                                max={Math.max(0, observerData?.scene?.tilesetMaxDepth ?? 0)}
                                                step={1}
                                                value={observerData?.debug?.tileLodLock ?
                                                    Math.min(observerData?.debug?.tileLodLevel ?? 0, observerData?.scene?.tilesetMaxDepth ?? 0) : -1}
                                                setProperty={(value: number) => {
                                                    // Уровень и признак изоляции ходят парой: сначала уровень,
                                                    // иначе включённая изоляция успела бы показать прежний.
                                                    if (value >= 0) setProperty('debug.tileLodLevel', value);
                                                    setProperty('debug.tileLodLock', value >= 0);
                                                }}
                                            />
                                        </span>
                                    </div>
                                )}
                            </div>
                            {!observerData?.scene?.isTileset && !observerData?.scene?.hasGsplat && observerData?.debug?.wireframe && (
                                <ColorPickerControl
                                    label={t('Wireframe Color', lang)}
                                    value={rgbToArr(observerData?.debug?.wireframeColor ?? { r: 0, g: 0, b: 0 })}
                                    setProperty={(value: number[]) => setProperty('debug.wireframeColor', arrToRgb(value))} />
                            )}
                        </Container>
                    )}
                    {isPoiTabActive && (() => {
                        const subTab = poiSubTab;

                        const drawTool: PoiDrawTool = subTab === 'tours' ?
                            'pin' :
                            (observerData?.poi?.drawTool === 'pin' ||
                             observerData?.poi?.drawTool === 'stroke' ||
                             observerData?.poi?.drawTool === 'polygon' ?
                                observerData.poi.drawTool :
                                'none');
                        const curveMode: 'linear' | 'bezier' = observerData?.poi?.curveMode === 'linear' ? 'linear' : 'bezier';
                        const draftCount = Number(observerData?.poi?.draftCount ?? 0);
                        const toolHint = subTab === 'tours' ?
                            t('Click on the model surface to place a POI.', lang) :
                            (drawTool === 'stroke' ?
                                t('Click points to draw a line. Double-click or press Enter to finish.', lang) :
                                (drawTool === 'polygon' ?
                                    t('Click points to outline an area. Double-click or press Enter to close.', lang) :
                                    (drawTool === 'pin' ?
                                        t('Click on the model surface to place a layer point.', lang) :
                                        t('Select a tool above or click a shape to edit nodes.', lang))));
                        const defaultLayerName = lang === 'ru' ? 'Слой 1' : (lang === 'zh' ? '图层 1' : 'Layer 1');
                        const vectorGroups = new Map<string, PoiItem[]>();
                        vectorPois.forEach((item) => {
                            const key = item.layer || defaultLayerName;
                            const bucket = vectorGroups.get(key) ?? [];
                            bucket.push(item);
                            vectorGroups.set(key, bucket);
                        });
                        const expandedVectorId = (activePoiCardId && vectorPois.some(p => String(p.id) === activePoiCardId)) ?
                            activePoiCardId :
                            (vectorPois[0] ? String(vectorPois[0].id) : null);

                        return (
                            <Container id='poi-panel' class='tab-panel'>
                                {subTab === 'tours' && (
                                    <div className='poi-tours-toolbar'>
                                        <button
                                            type='button'
                                            className='poi-new-tour-btn'
                                            onClick={() => getViewer()?.createPoiTour?.()}
                                        >
                                            {renderPlusIcon()}
                                            <span>{t('New tour', lang)}</span>
                                        </button>
                                    </div>
                                )}
                                {subTab === 'layers' && (
                                    <div className='poi-markup-toolbar'>
                                        <div className='poi-markup-tools'>
                                            {([
                                                { id: 'pin' as PoiDrawTool, label: t('Point', lang) },
                                                { id: 'stroke' as PoiDrawTool, label: t('Line', lang) },
                                                { id: 'polygon' as PoiDrawTool, label: t('Area', lang) }
                                            ]).map(item => (
                                                <button
                                                    key={item.id}
                                                    type='button'
                                                    className={`poi-markup-tool-btn${drawTool === item.id ? ' active' : ''}`}
                                                    onClick={() => setProperty('poi.drawTool', drawTool === item.id ? 'none' : item.id)}
                                                >
                                                    <span className='poi-markup-tool-icon'>{renderLayerGeometryIcon(item.id, 14)}</span>
                                                    <span>{item.label}</span>
                                                </button>
                                            ))}
                                        </div>
                                        {(drawTool === 'stroke' || drawTool === 'polygon') && (
                                            <div className='poi-curve-mode-row'>
                                                <button
                                                    type='button'
                                                    className={`poi-curve-mode-btn${curveMode === 'linear' ? ' active' : ''}`}
                                                    onClick={() => setProperty('poi.curveMode', 'linear')}
                                                >
                                                    <svg width='13' height='13' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
                                                        <path d='M2.5 12.5L6.5 4.5L10.5 10.5L13.5 3.5' stroke='currentColor' strokeWidth='1.6' strokeLinecap='round' strokeLinejoin='round' />
                                                        <circle cx='2.5' cy='12.5' r='1.5' fill='currentColor' />
                                                        <circle cx='6.5' cy='4.5' r='1.5' fill='currentColor' />
                                                        <circle cx='13.5' cy='3.5' r='1.5' fill='currentColor' />
                                                    </svg>
                                                    <span>{t('Straight', lang)}</span>
                                                </button>
                                                <button
                                                    type='button'
                                                    className={`poi-curve-mode-btn${curveMode === 'bezier' ? ' active' : ''}`}
                                                    onClick={() => setProperty('poi.curveMode', 'bezier')}
                                                >
                                                    <svg width='13' height='13' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
                                                        <path d='M2.5 12.5C2.5 5 13.5 11 13.5 3.5' stroke='currentColor' strokeWidth='1.6' strokeLinecap='round' />
                                                        <circle cx='2.5' cy='12.5' r='1.5' fill='currentColor' />
                                                        <circle cx='13.5' cy='3.5' r='1.5' fill='currentColor' />
                                                    </svg>
                                                    <span>{t('Bezier', lang)}</span>
                                                </button>
                                            </div>
                                        )}
                                        {(drawTool === 'polygon' || drawTool === 'stroke') && draftCount > 0 && (
                                            <div className='poi-markup-draft-actions'>
                                                {((drawTool === 'polygon' && draftCount >= 3) || (drawTool === 'stroke' && draftCount >= 2)) && (
                                                    <button
                                                        type='button'
                                                        className='poi-markup-action-btn primary'
                                                        onClick={() => getViewer()?.finishPoiShape?.()}
                                                    >
                                                        {drawTool === 'polygon' ? t('Close Area', lang) : t('Finish Line', lang)} ({draftCount})
                                                    </button>
                                                )}
                                                <button
                                                    type='button'
                                                    className='poi-markup-action-btn'
                                                    onClick={() => getViewer()?.cancelPoiShape?.()}
                                                >
                                                    {t('Cancel', lang)}
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                )}
                                {subTab === 'tours' ? (
                                    <div className='materials-layer-inline-hint'>{toolHint}</div>
                                ) : (() => {
                                    const mac = isMacPlatform();
                                    const shiftKey = mac ? '⇧' : 'Shift';
                                    const modKey = mac ? '⌘' : 'Ctrl';
                                    const altKey = mac ? '⌥' : 'Alt';
                                    const enterKey = mac ? '↵' : 'Enter';
                                    const delKey = mac ? '⌫' : 'Del';
                                    const rmbKey = lang === 'ru' ? 'ПКМ' : (lang === 'zh' ? '右键' : 'RMB');
                                    const lmbKey = lang === 'ru' ? 'ЛКМ' : (lang === 'zh' ? '左键' : 'LMB');
                                    const clickWord = lang === 'ru' ? 'клик' : (lang === 'zh' ? '点击' : 'click');
                                    const dragWord = lang === 'ru' ? 'тянуть' : (lang === 'zh' ? '拖动' : 'drag');
                                    const undoKeys = [modKey, 'Z'];
                                    const redoKeys = mac ? ['⇧', '⌘', 'Z'] : ['Ctrl', 'Y'];

                                    if (drawTool === 'stroke' || drawTool === 'polygon') {
                                        return (
                                            <div className='poi-hotkey-card'>
                                                <div className='poi-hotkey-row'>
                                                    <span className='poi-hotkey-label'>{t('Snap 0° / 90° / 15°', lang)}</span>
                                                    {renderKbdCombo([shiftKey])}
                                                </div>
                                                <div className='poi-hotkey-row'>
                                                    <span className='poi-hotkey-label'>
                                                        {drawTool === 'polygon' ? t('Close Area', lang) : t('Finish Line', lang)}
                                                    </span>
                                                    <span className='poi-kbd-alt-pair'>
                                                        {renderKbdCombo([rmbKey])}
                                                        <span className='poi-kbd-or'>/</span>
                                                        {renderKbdCombo([enterKey])}
                                                    </span>
                                                </div>
                                                <div className='poi-hotkey-actions'>
                                                    <button
                                                        type='button'
                                                        className='poi-hotkey-action'
                                                        onClick={() => getViewer()?.undoPoiEdit?.()}
                                                    >
                                                        <span>{t('Undo', lang)}</span>
                                                        {renderKbdCombo(undoKeys)}
                                                    </button>
                                                    <button
                                                        type='button'
                                                        className='poi-hotkey-action'
                                                        onClick={() => {
                                                            if (draftCount > 0) getViewer()?.cancelPoiShape?.();
                                                            else setProperty('poi.drawTool', 'none');
                                                        }}
                                                    >
                                                        <span>{t('Cancel', lang)}</span>
                                                        {renderKbdCombo(['Esc'])}
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    }

                                    if (drawTool === 'pin') {
                                        return (
                                            <div className='poi-hotkey-card'>
                                                <div className='poi-hotkey-row'>
                                                    <span className='poi-hotkey-label'>{t('Place point', lang)}</span>
                                                    {renderKbdCombo([lmbKey])}
                                                </div>
                                                <div className='poi-hotkey-actions'>
                                                    <button
                                                        type='button'
                                                        className='poi-hotkey-action'
                                                        onClick={() => setProperty('poi.drawTool', 'none')}
                                                    >
                                                        <span>{t('Exit tool', lang)}</span>
                                                        {renderKbdCombo(['Esc'])}
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    }

                                    return (
                                        <div className='poi-hotkey-card'>
                                            <div className='poi-hotkey-row'>
                                                <span className='poi-hotkey-label'>{t('Corner / Bézier', lang)}</span>
                                                {renderKbdCombo([shiftKey, clickWord])}
                                            </div>
                                            <div className='poi-hotkey-row'>
                                                <span className='poi-hotkey-label'>{t('Break handles', lang)}</span>
                                                {renderKbdCombo([altKey, dragWord])}
                                            </div>
                                            <div className='poi-hotkey-row'>
                                                <span className='poi-hotkey-label'>{t('Delete node', lang)}</span>
                                                {renderKbdCombo([delKey])}
                                            </div>
                                            <div className='poi-hotkey-actions'>
                                                <button
                                                    type='button'
                                                    className='poi-hotkey-action'
                                                    onClick={() => getViewer()?.undoPoiEdit?.()}
                                                >
                                                    <span>{t('Undo', lang)}</span>
                                                    {renderKbdCombo(undoKeys)}
                                                </button>
                                                <button
                                                    type='button'
                                                    className='poi-hotkey-action'
                                                    onClick={() => getViewer()?.redoPoiEdit?.()}
                                                >
                                                    <span>{t('Redo', lang)}</span>
                                                    {renderKbdCombo(redoKeys)}
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })()}
                                {subTab === 'layers' ? (
                                    <div className='poi-list'>
                                        {vectorPois.length === 0 && (
                                            <div className='materials-layer-inline-hint'>{t('No vector layers yet.', lang)}</div>
                                        )}
                                        {[...vectorGroups.entries()].map(([layerName, items]) => {
                                            const anyVisible = items.some(it => it.visible !== false);
                                            const isCollapsed = this.state.collapsedLayers.includes(layerName);
                                            const visibleItems = draggingPoiId ? items.filter(it => String(it.id) !== draggingPoiId) : items;
                                            const draggedBelongsHere = !!draggingPoiId && items.some(it => String(it.id) === draggingPoiId);
                                            return (
                                                <div key={layerName} className='poi-vector-layer-group'>
                                                    <div
                                                        className='poi-vector-layer-header poi-layer-group-header'
                                                        onDoubleClick={() => toggleLayerCollapsed(layerName)}
                                                    >
                                                        <div className='poi-tour-header-main'>
                                                            <button
                                                                type='button'
                                                                className={`poi-group-chevron${isCollapsed ? ' collapsed' : ''}`}
                                                                aria-expanded={!isCollapsed}
                                                                onClick={(event) => {
                                                                    event.stopPropagation();
                                                                    toggleLayerCollapsed(layerName);
                                                                }}
                                                                onDoubleClick={event => event.stopPropagation()}
                                                            >
                                                                {renderGroupChevronIcon()}
                                                            </button>
                                                            <span className='poi-vector-layer-name' title={layerName}>
                                                                {`${layerName} (${items.length})`}
                                                            </span>
                                                        </div>
                                                        <div className='poi-vector-layer-controls' onDoubleClick={event => event.stopPropagation()}>
                                                            <button
                                                                type='button'
                                                                className={`poi-vector-layer-icon-btn${anyVisible ? '' : ' muted'}`}
                                                                title={anyVisible ? t('Hide layer', lang) : t('Show layer', lang)}
                                                                aria-label={anyVisible ? t('Hide layer', lang) : t('Show layer', lang)}
                                                                onClick={(event) => {
                                                                    event.stopPropagation();
                                                                    getViewer()?.setPoiLayerVisibility?.(layerName, !anyVisible);
                                                                }}
                                                            >
                                                                {renderLayerEyeIcon(anyVisible)}
                                                            </button>
                                                            <button
                                                                type='button'
                                                                className='poi-vector-layer-icon-btn poi-vector-layer-delete'
                                                                title={t('Delete', lang)}
                                                                aria-label={t('Delete', lang)}
                                                                onClick={(event) => {
                                                                    event.stopPropagation();
                                                                    getViewer()?.removePoiLayer?.(layerName);
                                                                }}
                                                            />
                                                        </div>
                                                    </div>
                                                    {!isCollapsed && visibleItems.map((poi) => {
                                                        const poiId = String(poi.id);
                                                        const isExpanded = expandedVectorId === poiId;
                                                        const geomKind: 'pin' | 'stroke' | 'polygon' = poi.shape?.kind === 'polygon' ?
                                                            'polygon' :
                                                            (poi.shape?.kind === 'stroke' ? 'stroke' : 'pin');
                                                        const badgeColor = poi.color || DEFAULT_MARKUP_COLOR;
                                                        const metricSummary = poi.shape ? formatShapeSummary(poi.shape, String(lang ?? 'en')) : '';
                                                        const defaultTitle = geomKind === 'polygon' ?
                                                            `${t('Area', lang)} ${poi.number}` :
                                                            (geomKind === 'stroke' ?
                                                                `${t('Line', lang)} ${poi.number}` :
                                                                `${t('Point', lang)} ${poi.number}`);
                                                        const displayTitle = String(poi.title || defaultTitle);
                                                        return (
                                                            <React.Fragment key={poiId}>
                                                                {draggingPoiId && dragOverPoiId === poiId && <div className='poi-list-placeholder' />}
                                                                <div
                                                                    className={`poi-list-item${dragOverPoiId === poiId ? ' poi-list-item-drop-target' : ''}${isExpanded ? ' poi-list-item-active' : ' poi-list-item-collapsed'}`}
                                                                    data-poi-id={poiId}
                                                                    onClick={() => this.handlePoiCardClick(poiId)}
                                                                >
                                                                    <div className='poi-list-row'>
                                                                        <div
                                                                            className='poi-list-drag-handle'
                                                                            onMouseDown={event => this.handlePoiPointerDown(poiId, event)}
                                                                        />
                                                                        <div
                                                                            className='poi-list-badge poi-layer-badge'
                                                                            style={{
                                                                                backgroundColor: badgeColor,
                                                                                color: isLightHexColor(badgeColor) ? '#141414' : '#ffffff'
                                                                            }}
                                                                        >
                                                                            {renderLayerGeometryIcon(geomKind, 13)}
                                                                        </div>
                                                                        {isExpanded ? (
                                                                            <TextInput
                                                                                class='poi-list-input'
                                                                                value={displayTitle}
                                                                                onChange={(value: string) => getViewer()?.updatePoiTitle?.(poiId, value)}
                                                                            />
                                                                        ) : (
                                                                            <>
                                                                                <div className='poi-list-title-text'>{displayTitle}</div>
                                                                                {metricSummary ? (
                                                                                    <span className='poi-layer-inline-metric'>{metricSummary}</span>
                                                                                ) : null}
                                                                            </>
                                                                        )}
                                                                        <button
                                                                            type='button'
                                                                            className='poi-list-delete'
                                                                            title={t('Delete', lang)}
                                                                            aria-label={t('Delete', lang)}
                                                                            onClick={(event) => {
                                                                                event.stopPropagation();
                                                                                getViewer()?.removePoi?.(poiId);
                                                                            }}
                                                                        />
                                                                    </div>
                                                                    {isExpanded && (
                                                                        <div className='poi-card-body'>
                                                                            <div className='poi-meta-row'>
                                                                                <div className='poi-meta-field'>
                                                                                    <span className='poi-meta-label'>{t('Color', lang)}</span>
                                                                                    <ColorPicker
                                                                                        class='poi-color-swatch'
                                                                                        value={hexToArr(badgeColor)}
                                                                                        onChange={(value: unknown) => {
                                                                                            const hex = arrToHex(value as number[]);
                                                                                            getViewer()?.updatePoiColor?.(poiId, hex);
                                                                                            setProperty('poi.drawColor', hex);
                                                                                        }}
                                                                                    />
                                                                                </div>
                                                                                <span className='poi-layer-meta-summary'>
                                                                                    {metricSummary || t('Point', lang)}
                                                                                </span>
                                                                            </div>
                                                                            <details className='poi-description-field' onClick={event => event.stopPropagation()}>
                                                                                <summary>{t('Description', lang)}</summary>
                                                                                <TextAreaInput
                                                                                    class='poi-list-description'
                                                                                    value={String(poi.description ?? '')}
                                                                                    placeholder={t('Description', lang)}
                                                                                    resizable='vertical'
                                                                                    onChange={(value: unknown) => getViewer()?.updatePoiDescription?.(poiId, String(value ?? '').slice(0, 636))}
                                                                                />
                                                                            </details>
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            </React.Fragment>
                                                        );
                                                    })}
                                                    {!isCollapsed && draggedBelongsHere && !dragOverPoiId && <div className='poi-list-placeholder' />}
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <div className='poi-list'>
                                        {tourGroups.size === 0 && (
                                            <div className='materials-layer-inline-hint'>{t('No POIs yet.', lang)}</div>
                                        )}
                                        {(() => {
                                            const expandedId = (activePoiCardId && tourPois.some(p => String(p.id) === activePoiCardId)) ?
                                                activePoiCardId :
                                                (activeTourItems[0] ? String(activeTourItems[0].id) : (tourPois[0] ? String(tourPois[0].id) : null));
                                            return [...tourGroups.entries()].map(([tourName, items]) => {
                                                const isActiveTour = tourName === activeTourName;
                                                const isCollapsed = this.state.collapsedTours.includes(tourName);
                                                const anyVisible = items.length === 0 || items.some(it => it.visible !== false);
                                                const visibleItems = draggingPoiId ? items.filter(it => String(it.id) !== draggingPoiId) : items;
                                                const draggedBelongsHere = !!draggingPoiId && items.some(it => String(it.id) === draggingPoiId);
                                                const isRenaming = this.state.editingTourName === tourName;
                                                return (
                                                    <div key={tourName} className={`poi-vector-layer-group poi-tour-group${isActiveTour ? ' is-active-tour' : ''}`}>
                                                        <div
                                                            className={`poi-vector-layer-header poi-tour-group-header${isActiveTour ? ' active' : ''}`}
                                                            onClick={() => selectTourBlock(tourName)}
                                                            onDoubleClick={(event) => {
                                                                if (isRenaming) return;
                                                                event.preventDefault();
                                                                toggleTourCollapsed(tourName);
                                                            }}
                                                        >
                                                            <div className='poi-tour-header-main'>
                                                                <button
                                                                    type='button'
                                                                    className={`poi-group-chevron${isCollapsed ? ' collapsed' : ''}`}
                                                                    aria-expanded={!isCollapsed}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        toggleTourCollapsed(tourName);
                                                                    }}
                                                                    onDoubleClick={event => event.stopPropagation()}
                                                                >
                                                                    {renderGroupChevronIcon()}
                                                                </button>
                                                                <span className={`poi-tour-active-dot${isActiveTour ? ' active' : ''}`} aria-hidden='true' />
                                                                {isRenaming ? (
                                                                    <input
                                                                        type='text'
                                                                        className='poi-tour-rename-input'
                                                                        value={this.state.editingTourDraft}
                                                                        autoFocus
                                                                        onClick={event => event.stopPropagation()}
                                                                        onDoubleClick={event => event.stopPropagation()}
                                                                        onChange={event => this.setState({ editingTourDraft: event.target.value })}
                                                                        onBlur={() => commitTourRename(tourName)}
                                                                        onKeyDown={(event) => {
                                                                            if (event.key === 'Enter') {
                                                                                event.preventDefault();
                                                                                commitTourRename(tourName);
                                                                            } else if (event.key === 'Escape') {
                                                                                event.preventDefault();
                                                                                this.setState({ editingTourName: null, editingTourDraft: '' });
                                                                            }
                                                                        }}
                                                                    />
                                                                ) : (
                                                                    <span
                                                                        className='poi-vector-layer-name'
                                                                        title={tourName}
                                                                    >
                                                                        {`${tourName} (${items.length})`}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className='poi-vector-layer-controls' onDoubleClick={event => event.stopPropagation()}>
                                                                {tourGroups.size > 1 && (
                                                                    <button
                                                                        type='button'
                                                                        className={`poi-vector-layer-icon-btn poi-tour-default-btn${tourName === defaultTourKey ? ' is-default' : ''}`}
                                                                        title={t(tourName === defaultTourKey ? 'Default tour' : 'Set as default tour', lang)}
                                                                        aria-label={t(tourName === defaultTourKey ? 'Default tour' : 'Set as default tour', lang)}
                                                                        aria-pressed={tourName === defaultTourKey}
                                                                        onClick={(event) => {
                                                                            event.stopPropagation();
                                                                            setProperty('poi.defaultTour', tourName);
                                                                        }}
                                                                    >
                                                                        {renderTourStarIcon(tourName === defaultTourKey)}
                                                                    </button>
                                                                )}
                                                                <button
                                                                    type='button'
                                                                    className='poi-vector-layer-icon-btn'
                                                                    title={t('Rename tour', lang)}
                                                                    aria-label={t('Rename tour', lang)}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        this.setState({ editingTourName: tourName, editingTourDraft: tourName });
                                                                    }}
                                                                >
                                                                    {renderTourEditIcon()}
                                                                </button>
                                                                <button
                                                                    type='button'
                                                                    className={`poi-vector-layer-icon-btn${anyVisible ? '' : ' muted'}`}
                                                                    title={anyVisible ? t('Hide tour', lang) : t('Show tour', lang)}
                                                                    aria-label={anyVisible ? t('Hide tour', lang) : t('Show tour', lang)}
                                                                    disabled={items.length === 0}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        getViewer()?.setPoiTourVisibility?.(tourName, !anyVisible);
                                                                    }}
                                                                >
                                                                    {renderLayerEyeIcon(anyVisible)}
                                                                </button>
                                                                <button
                                                                    type='button'
                                                                    className='poi-vector-layer-icon-btn poi-vector-layer-delete'
                                                                    title={t('Delete', lang)}
                                                                    aria-label={t('Delete', lang)}
                                                                    onClick={(event) => {
                                                                        event.stopPropagation();
                                                                        getViewer()?.removePoiTour?.(tourName);
                                                                    }}
                                                                />
                                                            </div>
                                                        </div>
                                                        {!isCollapsed && items.length === 0 && (
                                                            <div className='poi-tour-empty-hint'>
                                                                {t('Click on the model surface to add a point to this tour.', lang)}
                                                            </div>
                                                        )}
                                                        {!isCollapsed && visibleItems.map((poi) => {
                                                            const poiId = String(poi.id);
                                                            const isExpanded = expandedId === poiId;
                                                            return (
                                                                <React.Fragment key={poiId}>
                                                                    {draggingPoiId && dragOverPoiId === poiId && <div className='poi-list-placeholder' />}
                                                                    <div
                                                                        className={`poi-list-item${dragOverPoiId === poiId ? ' poi-list-item-drop-target' : ''}${isExpanded ? ' poi-list-item-active' : ' poi-list-item-collapsed'}`}
                                                                        data-poi-id={poiId}
                                                                        onClick={() => {
                                                                            if (tourName !== activeTourName) {
                                                                                setProperty('poi.playing', false);
                                                                                setProperty('poi.activeTour', tourName);
                                                                            }
                                                                            this.handlePoiCardClick(poiId);
                                                                        }}
                                                                    >
                                                                        <div className='poi-list-row'>
                                                                            <div
                                                                                className='poi-list-drag-handle'
                                                                                onMouseDown={event => this.handlePoiPointerDown(poiId, event)}
                                                                            />
                                                                            <div
                                                                                className='poi-list-badge'
                                                                                style={{
                                                                                    backgroundColor: poi.color || '#111111'
                                                                                }}
                                                                            >
                                                                                {poi.trigger ? (poi.systemName || '♪') : poi.number}
                                                                            </div>
                                                                            {isExpanded ? (
                                                                                <TextInput
                                                                                    class='poi-list-input'
                                                                                    value={String(poi.title ?? `POI ${poi.number}`)}
                                                                                    onChange={(value: string) => getViewer()?.updatePoiTitle?.(poiId, value)}
                                                                                />
                                                                            ) : (
                                                                                <>
                                                                                    <div className='poi-list-title-text'>
                                                                                        {String(poi.title ?? `POI ${poi.number}`)}
                                                                                    </div>
                                                                                    {poi.camera && !poi.trigger ? (
                                                                                        <span
                                                                                            className='poi-list-cam-indicator'
                                                                                            title={t('Retake View', lang)}
                                                                                            aria-hidden='true'
                                                                                        />
                                                                                    ) : null}
                                                                                </>
                                                                            )}
                                                                            <button
                                                                                type='button'
                                                                                className='poi-list-delete'
                                                                                title={t('Delete', lang)}
                                                                                aria-label={t('Delete', lang)}
                                                                                onClick={(event) => {
                                                                                    event.stopPropagation();
                                                                                    getViewer()?.removePoi?.(poiId);
                                                                                }}
                                                                            />
                                                                        </div>
                                                                        {poi.shape && (
                                                                            <div className='poi-shape-badge'>
                                                                                <span className='poi-shape-badge-kind'>
                                                                                    {poi.shape.kind === 'polygon' ? t('Area', lang) : t('Draw', lang)}
                                                                                </span>
                                                                                <span className='poi-shape-badge-metrics'>
                                                                                    {formatShapeSummary(poi.shape, String(lang ?? 'en'))}
                                                                                </span>
                                                                            </div>
                                                                        )}
                                                                        {isExpanded && (
                                                                            <div className='poi-card-body'>
                                                                                <div className='poi-meta-row'>
                                                                                    <div className='poi-meta-field'>
                                                                                        <span className='poi-meta-label'>{t('Color', lang)}</span>
                                                                                        <ColorPicker
                                                                                            class='poi-color-swatch'
                                                                                            value={hexToArr(poi.color)}
                                                                                            onChange={(value: unknown) => getViewer()?.updatePoiColor?.(poiId, arrToHex(value as number[]))}
                                                                                        />
                                                                                    </div>
                                                                                    <div className='poi-meta-field'>
                                                                                        <span className='poi-meta-label'>{t('Trigger', lang)}</span>
                                                                                        <CompactToggle
                                                                                            className='poi-trigger-toggle'
                                                                                            value={!!poi.trigger}
                                                                                            onChange={(value: boolean) => getViewer()?.updatePoiTrigger?.(poiId, value)}
                                                                                        />
                                                                                    </div>
                                                                                </div>
                                                                                {poi.trigger ? (
                                                                                    <div className='poi-trigger-fields'>
                                                                                        <TextInput
                                                                                            class='poi-list-input'
                                                                                            placeholder={t('Short name', lang)}
                                                                                            value={String(poi.systemName ?? '')}
                                                                                            onChange={(value: string) => getViewer()?.updatePoiSystemName?.(poiId, value)}
                                                                                        />
                                                                                        {animTracks.length > 0 ? (
                                                                                            <SelectInput
                                                                                                class='poi-list-animation-select'
                                                                                                type='string'
                                                                                                options={[
                                                                                                    { v: '', t: `— ${t('Anim clip', lang)} —` },
                                                                                                    ...animTracks.map((clip: string) => ({ v: clip, t: clip }))
                                                                                                ]}
                                                                                                value={poi.animClip ?? ''}
                                                                                                onChange={(value: unknown) => getViewer()?.updatePoiAnimClip?.(poiId, String(value ?? ''))}
                                                                                            />
                                                                                        ) : (
                                                                                            <TextInput
                                                                                                class='poi-list-input'
                                                                                                placeholder={t('Anim clip', lang)}
                                                                                                value={String(poi.animClip ?? '')}
                                                                                                onChange={(value: string) => getViewer()?.updatePoiAnimClip?.(poiId, value)}
                                                                                            />
                                                                                        )}
                                                                                        <div className='poi-trigger-frames'>
                                                                                            <NumericInput
                                                                                                class='poi-list-animation-number'
                                                                                                placeholder={t('From', lang)}
                                                                                                value={poi.animFrom ?? null}
                                                                                                min={0}
                                                                                                step={1}
                                                                                                precision={0}
                                                                                                allowNull
                                                                                                hideSlider
                                                                                                width={60}
                                                                                                onChange={(value: unknown) => {
                                                                                                    const v = value === null || value === '' ? null : Number(value);
                                                                                                    getViewer()?.updatePoiAnimFrom?.(poiId, v);
                                                                                                }}
                                                                                            />
                                                                                            <span className='poi-trigger-sep'>–</span>
                                                                                            <NumericInput
                                                                                                class='poi-list-animation-number'
                                                                                                placeholder={t('To', lang)}
                                                                                                value={poi.animTo ?? null}
                                                                                                min={0}
                                                                                                step={1}
                                                                                                precision={0}
                                                                                                allowNull
                                                                                                hideSlider
                                                                                                width={60}
                                                                                                onChange={(value: unknown) => {
                                                                                                    const v = value === null || value === '' ? null : Number(value);
                                                                                                    getViewer()?.updatePoiAnimTo?.(poiId, v);
                                                                                                }}
                                                                                            />
                                                                                            <span className='poi-trigger-sep'>fps</span>
                                                                                            <NumericInput
                                                                                                class='poi-list-animation-number'
                                                                                                placeholder='24'
                                                                                                value={poi.animFps ?? null}
                                                                                                min={1}
                                                                                                step={1}
                                                                                                precision={0}
                                                                                                allowNull
                                                                                                hideSlider
                                                                                                width={44}
                                                                                                onChange={(value: unknown) => {
                                                                                                    const v = value === null || value === '' ? null : Number(value);
                                                                                                    getViewer()?.updatePoiAnimFps?.(poiId, v);
                                                                                                }}
                                                                                            />
                                                                                        </div>
                                                                                    </div>
                                                                                ) : (
                                                                                    <>
                                                                                        <details className='poi-description-field' onClick={event => event.stopPropagation()}>
                                                                                            <summary>{t('Description', lang)}</summary>
                                                                                            <TextAreaInput
                                                                                                class='poi-list-description'
                                                                                                value={String(poi.description ?? '')}
                                                                                                placeholder={t('Description', lang)}
                                                                                                resizable='vertical'
                                                                                                onChange={(value: unknown) => getViewer()?.updatePoiDescription?.(poiId, String(value ?? '').slice(0, 636))}
                                                                                            />
                                                                                        </details>
                                                                                        <div className='poi-camera-row'>
                                                                                            <button
                                                                                                type='button'
                                                                                                className={`poi-cam-btn${poi.camera ? ' is-saved' : ''}`}
                                                                                                title={t(poi.camera ? 'Retake View' : 'Capture View', lang)}
                                                                                                onClick={(event) => {
                                                                                                    event.stopPropagation();
                                                                                                    getViewer()?.capturePoiCameraView?.(poiId);
                                                                                                }}
                                                                                            >
                                                                                                <span className='poi-cam-btn-icon' aria-hidden='true' />
                                                                                                <span>{t(poi.camera ? 'Retake View' : 'Capture View', lang)}</span>
                                                                                            </button>
                                                                                            {poi.camera ? (
                                                                                                <button
                                                                                                    type='button'
                                                                                                    className='poi-cam-clear'
                                                                                                    title={t('Delete View', lang)}
                                                                                                    aria-label={t('Delete View', lang)}
                                                                                                    onClick={(event) => {
                                                                                                        event.stopPropagation();
                                                                                                        getViewer()?.clearPoiCameraView?.(poiId);
                                                                                                    }}
                                                                                                />
                                                                                            ) : null}
                                                                                        </div>
                                                                                        <div className='poi-timing-list'>
                                                                                            <div className='poi-timing-row'>
                                                                                                <span className='poi-timing-label' title={t('Transition', lang)}>{t('Transition', lang)}</span>
                                                                                                <div className='poi-timing-slider-wrap'>
                                                                                                    <div id={`poi-progress-transition-${poiId}`} className='poi-progress-transition' />
                                                                                                    <NakedSlider
                                                                                                        class='poi-list-duration-slider'
                                                                                                        precision={1}
                                                                                                        min={0}
                                                                                                        max={10}
                                                                                                        value={Number.isFinite(Number(poi.duration)) ? Number(poi.duration) : DEFAULT_POI_DURATION_SECONDS}
                                                                                                        setProperty={(value: number) => getViewer()?.updatePoiDuration?.(poiId, value)}
                                                                                                    />
                                                                                                </div>
                                                                                            </div>
                                                                                            <div className='poi-timing-row'>
                                                                                                <span className='poi-timing-label' title={t('Hold time', lang)}>{t('Hold', lang)}</span>
                                                                                                <div className='poi-timing-slider-wrap'>
                                                                                                    <div id={`poi-progress-hold-${poiId}`} className='poi-progress-hold' />
                                                                                                    <NakedSlider
                                                                                                        class='poi-list-duration-slider'
                                                                                                        precision={1}
                                                                                                        min={0}
                                                                                                        max={60}
                                                                                                        value={Number.isFinite(Number(poi.holdTime)) ? Number(poi.holdTime) : DEFAULT_POI_HOLD_TIME_SECONDS}
                                                                                                        setProperty={(value: number) => getViewer()?.updatePoiHoldTime?.(poiId, value)}
                                                                                                    />
                                                                                                </div>
                                                                                            </div>
                                                                                        </div>
                                                                                    </>
                                                                                )}
                                                                            </div>
                                                                        )}
                                                                    </div>
                                                                </React.Fragment>
                                                            );
                                                        })}
                                                        {!isCollapsed && draggedBelongsHere && !dragOverPoiId && <div className='poi-list-placeholder' />}
                                                    </div>
                                                );
                                            });
                                        })()}
                                    </div>
                                )}
                                {draggedPoi && (() => {
                                    const draggedIsVector = isVectorPoiItem(draggedPoi);
                                    const draggedGeomKind: PoiDrawTool = draggedPoi.shape?.kind === 'polygon' ?
                                        'polygon' :
                                        (draggedPoi.shape?.kind === 'stroke' ? 'stroke' : 'pin');
                                    const draggedColor = draggedPoi.color || (draggedIsVector ? DEFAULT_MARKUP_COLOR : '#111111');
                                    const draggedTitle = draggedPoi.title || (draggedIsVector ?
                                        (draggedGeomKind === 'polygon' ? `${t('Area', lang)} ${draggedPoi.number}` :
                                            (draggedGeomKind === 'stroke' ? `${t('Line', lang)} ${draggedPoi.number}` : `${t('Point', lang)} ${draggedPoi.number}`)) :
                                        `POI ${draggedPoi.number}`);
                                    return (
                                        <div
                                            className='poi-drag-ghost'
                                            style={{ transform: `translate(${dragX + 14}px, ${dragY + 14}px)` }}
                                        >
                                            <div className='poi-list-row'>
                                                <div className='poi-list-drag-handle' />
                                                <div
                                                    className={`poi-list-badge${draggedIsVector ? ' poi-layer-badge' : ''}`}
                                                    style={{
                                                        backgroundColor: draggedColor,
                                                        ...(draggedIsVector ? { color: isLightHexColor(draggedColor) ? '#141414' : '#ffffff' } : {})
                                                    }}
                                                >
                                                    {draggedIsVector ?
                                                        renderLayerGeometryIcon(draggedGeomKind, 13) :
                                                        (draggedPoi.trigger ? (draggedPoi.systemName || '♪') : draggedPoi.number)}
                                                </div>
                                                <div className='poi-drag-ghost-title'>{String(draggedTitle)}</div>
                                            </div>
                                        </div>
                                    );
                                })()}
                            </Container>
                        );
                    })()}
                </div>

                {!embedEnabled && tab === 'scene' && (
                    <div id='export-settings-row' className='scene-footer-actions'>
                        <button
                            type='button'
                            className='poi-footer-btn export-settings-footer-btn'
                            onClick={() => exportViewerSettings()}
                        >
                            <span className='export-settings-footer-icon' aria-hidden='true' />
                            <span>{t('Export viewer settings', lang)}</span>
                        </button>
                    </div>
                )}

                {isPoiTabActive && (
                    <div id='poi-save-row' className='poi-footer-actions' ref={this.exportMenuRef}>
                        <input
                            ref={this.geoJsonInputRef}
                            type='file'
                            accept='.geojson,.json,application/geo+json,application/json'
                            style={{ display: 'none' }}
                            onChange={this.handleGeoJsonImportChange}
                        />
                        <button
                            type='button'
                            className='poi-footer-btn'
                            title={t('Import GeoJSON', lang)}
                            onClick={() => {
                                this.setState({ exportMenuOpen: false });
                                this.geoJsonInputRef.current?.click();
                            }}
                        >
                            {renderGeoJsonActionIcon('import')}
                            <span>{t('Import GeoJSON', lang)}</span>
                        </button>
                        <div className='poi-export-dropdown'>
                            <button
                                type='button'
                                className={`poi-footer-btn poi-export-trigger${this.state.exportMenuOpen ? ' open' : ''}`}
                                title={t('Export GeoJSON', lang)}
                                aria-haspopup='menu'
                                aria-expanded={this.state.exportMenuOpen}
                                disabled={(tourPois.length + vectorPois.length) === 0}
                                onClick={() => this.setState(prev => ({ exportMenuOpen: !prev.exportMenuOpen }))}
                            >
                                {renderGeoJsonActionIcon('export')}
                                <span>{t('Export GeoJSON', lang)}</span>
                                <span className='poi-export-caret' aria-hidden='true' />
                            </button>
                            {this.state.exportMenuOpen && (
                                <div className='poi-export-menu' role='menu'>
                                    <button
                                        type='button'
                                        role='menuitem'
                                        className='poi-export-menu-item'
                                        disabled={(tourGroups.size > 1 ? activeTourItems.length : tourPois.length) === 0}
                                        onClick={() => {
                                            this.setState({ exportMenuOpen: false });
                                            getViewer()?.exportPoiGeoJson?.('tour', tourGroups.size > 1 ? activeTourName : undefined);
                                        }}
                                    >
                                        <span className='poi-export-menu-label'>
                                            {tourGroups.size > 1 ? activeTourName : t('Tour', lang)}
                                        </span>
                                        <span className='poi-export-menu-count'>
                                            {tourGroups.size > 1 ? activeTourItems.length : tourPois.length}
                                        </span>
                                    </button>
                                    <button
                                        type='button'
                                        role='menuitem'
                                        className='poi-export-menu-item'
                                        disabled={vectorPois.length === 0}
                                        onClick={() => {
                                            this.setState({ exportMenuOpen: false });
                                            getViewer()?.exportPoiGeoJson?.('vector');
                                        }}
                                    >
                                        <span>{t('Vector layers', lang)}</span>
                                        <span className='poi-export-menu-count'>{vectorPois.length}</span>
                                    </button>
                                    <div className='poi-export-menu-divider' />
                                    <button
                                        type='button'
                                        role='menuitem'
                                        className='poi-export-menu-item'
                                        disabled={(tourPois.length + vectorPois.length) === 0}
                                        onClick={() => {
                                            this.setState({ exportMenuOpen: false });
                                            getViewer()?.exportPoiGeoJson?.('all');
                                        }}
                                    >
                                        <span>{t('Full project', lang)}</span>
                                        <span className='poi-export-menu-count'>{tourPois.length + vectorPois.length}</span>
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                )}

                <div id='scene-scrolly-bits' />
            </Container>
        );
    }
}

export default LeftPanel;
