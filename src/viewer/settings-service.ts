import { Observer } from '@playcanvas/observer';
import { Vec3 } from 'playcanvas';

import { isMobileLayout, SD_PIXEL_SCALE, SPLAT_PIXEL_SCALE } from '../helpers';
import { t } from '../i18n/translations';
import { readJsonBounded, ResourceSizeError } from '../loaders/bounded-response';
import { parseVariantColorMap } from '../spectral-material-variants';
import { DEFAULT_THEME_COLOR } from '../theme';
import { fetchModelResource } from '../url-policy';

type Rgb = { r: number; g: number; b: number };

type ModelFile = { url: string; filename?: string; sizeBytes?: number };

type CameraControlsLike = {
    mode: 'orbit' | 'fly' | 'walk' | '2d';
    getPosition: () => Vec3;
    getFocus: () => Vec3;
};

type SettingsServiceArgs = {
    observer: Observer;
    skyboxUrls: Map<string, string>;
    cameraControls: CameraControlsLike;
    isModelFilename: (filename: string) => boolean;
    isGSplatFilename: (filename: string) => boolean;
    setBackgroundColor: (color: Rgb) => void;
    setSkyboxBackground: (value: string) => void;
    setLightColor: (color: Rgb) => void;
    onMeasurementReset: () => void;
    getMaterialOverrides: () => Record<string, unknown>;
    applyMaterialOverrides: (overrides: Record<string, unknown>) => void;
    resetMaterialOverrides: () => void;
    getSceneTransform: () => Record<string, unknown>;
    applySceneTransform: (transform: Record<string, unknown>) => void;
    resetSceneTransform: () => void;
};

type SettingsLookupResult = { data: Record<string, unknown>; version: number } | null;

class SettingsService {
    /**
     * Сплатовая ли сейчас сцена. Ставится перед сбросом умолчаний, по имени загружаемого файла.
     *
     * Учитывать это должен сам сброс, а не вызывающий: когда у модели нет файла настроек,
     * поиск заканчивается ещё одним сбросом — уже после старта загрузки. Значение, выставленное
     * снаружи, он затирал.
     */
    splatScene = false;

    private static readonly SETTINGS_APPLY_KEYS = ['camera', 'skybox', 'light', 'theme', 'debug', 'shadowCatcher', 'measure', 'dimensionBox', 'poi'];

    private static readonly SETTINGS_FILTER_PATHS = [
        'skybox.options',
        'debug.renderMode',
        'debug.withTextureOnly',
        // Per-user navigation preferences come from the compact cookie and must not change when
        // a model-specific settings sidecar is applied.
        'camera.surfacePivot',
        'camera.mouseButtonsInverted',
        'camera.pointerDevice',
        'camera.autoDof',
        'camera.dofStrength',
        'camera.dofDistance',
        // A local LUT file cannot be reconstructed from a settings sidecar by filename alone.
        'camera.colorLutName'
    ];

    private static readonly SETTINGS_CANDIDATE_VERSIONS = 20;

    private static readonly SETTINGS_FETCH_TIMEOUT_MS = 30000;

    private static readonly SETTINGS_LOADING_BACKGROUND_TIMEOUT_MS = 2500;

    private static readonly SETTINGS_FILE_SIZE_LIMIT_BYTES = 10 * 1024 * 1024;

    private static readonly SETTINGS_MISS_CACHE_TTL_MS = 60 * 1000;

    private observer: Observer;

    private skyboxUrls: Map<string, string>;

    private cameraControls: CameraControlsLike;

    private isModelFilename: (filename: string) => boolean;

    private isGSplatFilename: (filename: string) => boolean;

    private setBackgroundColor: (color: Rgb) => void;

    private setSkyboxBackground: (value: string) => void;

    private setLightColor: (color: Rgb) => void;

    private onMeasurementReset: () => void;

    private getMaterialOverrides: () => Record<string, unknown>;

    private applyMaterialOverrides: (overrides: Record<string, unknown>) => void;

    private resetMaterialOverrides: () => void;

    private getSceneTransform: () => Record<string, unknown>;

    private applySceneTransform: (transform: Record<string, unknown>) => void;

    private resetSceneTransform: () => void;

    private remoteSettingsMissCache = new Map<string, number>();

    // Один поиск настроек на загрузку модели. Подложка загрузки и применение настроек
    // спрашивают у сервера одно и то же, но приходят в разное время: подложка нужна
    // как можно раньше, настройки — когда модель уже разобрана. Держим начатый поиск
    // здесь, чтобы второй спрашивающий получил тот же ответ, а не повторил запросы.
    private remoteSettingsLookup: { key: string; promise: Promise<SettingsLookupResult>; controller: AbortController } | null = null;

    private suppliedSettingsLookup: { key: string; promise: Promise<SettingsLookupResult>; controller: AbortController } | null = null;

    private settingsGeneration = 0;

    cancelPendingSettings() {
        this.settingsGeneration++;
        this.remoteSettingsLookup?.controller.abort();
        this.remoteSettingsLookup = null;
        this.suppliedSettingsLookup?.controller.abort();
        this.suppliedSettingsLookup = null;
    }

    constructor(args: SettingsServiceArgs) {
        this.observer = args.observer;
        this.skyboxUrls = args.skyboxUrls;
        this.cameraControls = args.cameraControls;
        this.isModelFilename = args.isModelFilename;
        this.isGSplatFilename = args.isGSplatFilename;
        this.setBackgroundColor = args.setBackgroundColor;
        this.setSkyboxBackground = args.setSkyboxBackground;
        this.setLightColor = args.setLightColor;
        this.onMeasurementReset = args.onMeasurementReset;
        this.getMaterialOverrides = args.getMaterialOverrides;
        this.applyMaterialOverrides = args.applyMaterialOverrides;
        this.resetMaterialOverrides = args.resetMaterialOverrides;
        this.getSceneTransform = args.getSceneTransform;
        this.applySceneTransform = args.applySceneTransform;
        this.resetSceneTransform = args.resetSceneTransform;
    }

    private static rgbToHex(r: number, g: number, b: number): string {
        const toByte = (x: number) => Math.round(Math.max(0, Math.min(1, Number(x))) * 255);
        return `#${[toByte(r), toByte(g), toByte(b)].map(n => n.toString(16).padStart(2, '0')).join('')}`;
    }

    private static hexToRgb(hex: string): Rgb | null {
        const m = /^#([0-9a-f]{6})$/i.exec(hex);
        if (!m) return null;
        const n = parseInt(m[1], 16);
        return { r: ((n >> 16) & 0xff) / 255, g: ((n >> 8) & 0xff) / 255, b: (n & 0xff) / 255 };
    }

    private formatBytes(bytes: number): string {
        const mb = bytes / (1024 * 1024);
        if (mb < 1024) return `${mb.toFixed(1)} MB`;
        return `${(mb / 1024).toFixed(2)} GB`;
    }

    private formatSettingsLimitMessage(filename: string, sizeBytes: number): string {
        const lang = this.observer.get('ui.language') as string | undefined;
        return t('File "{filename}" ({size}) exceeds settings limit of 10 MB.', lang)
        .replace('{filename}', filename)
        .replace('{size}', this.formatBytes(sizeBytes));
    }

    private async fetchJsonWithSizeLimit(url: string, signal: AbortSignal, file?: ModelFile): Promise<Record<string, unknown> | null> {
        const limit = SettingsService.SETTINGS_FILE_SIZE_LIMIT_BYTES;
        try {
            if (file?.sizeBytes > limit) throw new ResourceSizeError(file.sizeBytes, limit);
            const response = await fetchModelResource(url, { signal, cache: 'no-store' }, !!file);
            if (!response.ok) {
                await response.body?.cancel();
                return null;
            }
            const data = await readJsonBounded(response, limit);
            return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
        } catch (error) {
            if (file && !signal.aborted && error instanceof ResourceSizeError) {
                const message = this.formatSettingsLimitMessage(file.filename ?? url, error.bytes);
                this.observer.set('ui.warnings', [...(this.observer.get('ui.warnings') ?? []), message]);
            }
            return null;
        }
    }

    async applySettingsFile(file: ModelFile) {
        this.cancelPendingSettings();
        const generation = this.settingsGeneration;
        const result = await this.suppliedFile(file, 0);
        if (result && generation === this.settingsGeneration) {
            this.applyViewerSettings(result.data);
            this.syncSkyboxAndLightFromObserver();
        }
    }

    // The loading background and the scene use the same explicit settings file.
    // Inspect the actual response once, even if its URL came from a multi-file embed.
    private suppliedSettingsFor(files?: ModelFile[]): Promise<SettingsLookupResult> {
        const model = files?.find(f => f.filename && (this.isModelFilename(f.filename) || this.isGSplatFilename(f.filename)));
        const base = model?.filename?.split('/').pop()?.replace(/\.[^/.]+$/, '');
        if (!base) return Promise.resolve(null);
        let best: ModelFile | undefined;
        let version = -1;
        for (const file of files) {
            const candidate = SettingsService.settingsVersionFromFilename(file.filename ?? '', base);
            if (candidate > version) {
                best = file;
                version = candidate;
            }
        }
        return best ? this.suppliedFile(best, version) : Promise.resolve(null);
    }

    private suppliedFile(file: ModelFile, version: number): Promise<SettingsLookupResult> {
        const key = file.url;
        if (this.suppliedSettingsLookup?.key === key) return this.suppliedSettingsLookup.promise;
        this.suppliedSettingsLookup?.controller.abort();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), SettingsService.SETTINGS_FETCH_TIMEOUT_MS);
        const promise = this.fetchJsonWithSizeLimit(key, controller.signal, file)
        .then(data => (data ? { data, version } : null))
        .finally(() => clearTimeout(timeout));
        this.suppliedSettingsLookup = { key, promise, controller };
        return promise;
    }

    private static getSolidBackgroundFromSettings(data: Record<string, unknown>): { background: string; backgroundColor: Rgb } | null {
        const skybox = data.skybox;
        if (!skybox || typeof skybox !== 'object' || Array.isArray(skybox)) return null;

        const skyboxData = skybox as Record<string, unknown>;
        if (skyboxData.background !== 'Solid Color') return null;

        const color = skyboxData.backgroundColor;
        if (typeof color === 'string') {
            const rgb = SettingsService.hexToRgb(color);
            return rgb ? { background: 'Solid Color', backgroundColor: rgb } : null;
        }

        if (color && typeof color === 'object' && !Array.isArray(color)) {
            const c = color as { r?: unknown; g?: unknown; b?: unknown };
            const r = Number(c.r);
            const g = Number(c.g);
            const b = Number(c.b);
            if ([r, g, b].every(Number.isFinite)) {
                return { background: 'Solid Color', backgroundColor: { r, g, b } };
            }
        }

        return null;
    }

    // Собирает объект настроек (без скачивания) — для экспорта на хост через postMessage.
    getSettingsData(): Record<string, unknown> {
        const options = this.observer.json() as Record<string, unknown>;
        const skybox = (options.skybox && typeof options.skybox === 'object') ? { ...(options.skybox as Record<string, unknown>) } : {};
        const light = (options.light && typeof options.light === 'object') ? { ...(options.light as Record<string, unknown>) } : {};
        const theme = (options.theme && typeof options.theme === 'object') ? { ...(options.theme as Record<string, unknown>) } : {};
        if (skybox.backgroundColor && typeof skybox.backgroundColor === 'object' && !Array.isArray(skybox.backgroundColor)) {
            const c = skybox.backgroundColor as { r?: number; g?: number; b?: number };
            skybox.backgroundColor = SettingsService.rgbToHex(Number(c.r ?? 0), Number(c.g ?? 0), Number(c.b ?? 0));
        }
        if (light.color && typeof light.color === 'object' && !Array.isArray(light.color)) {
            const c = light.color as { r?: number; g?: number; b?: number };
            light.color = SettingsService.rgbToHex(Number(c.r ?? 0), Number(c.g ?? 0), Number(c.b ?? 0));
        }
        if (theme.primaryColor && typeof theme.primaryColor === 'object' && !Array.isArray(theme.primaryColor)) {
            const c = theme.primaryColor as { r?: number; g?: number; b?: number };
            theme.primaryColor = SettingsService.rgbToHex(Number(c.r ?? 0), Number(c.g ?? 0), Number(c.b ?? 0));
        }
        // Проекция и видимость куба — сеансовое состояние режима выравнивания, а не
        // настройка сцены: в settings JSON они создали бы рассинхрон между подписью кнопки
        // и реальной камерой (обработчика, включающего ортографию по этому полю, нет).
        const camera = (options.camera && typeof options.camera === 'object') ?
            { ...(options.camera as Record<string, unknown>) } :
            options.camera;
        if (camera && typeof camera === 'object') {
            delete (camera as Record<string, unknown>).ortho;
            delete (camera as Record<string, unknown>).viewCube;
            delete (camera as Record<string, unknown>).colorLutName;
            delete (camera as Record<string, unknown>).autoDof;
            delete (camera as Record<string, unknown>).dofStrength;
            delete (camera as Record<string, unknown>).dofDistance;
            delete (camera as Record<string, unknown>).distanceLimitsHelper;
        }
        const data: Record<string, unknown> = {
            modelViewerSettingsVersion: 1,
            camera,
            skybox,
            light,
            theme,
            // Из отладки сохраняем только выравнивание: оно описывает положение модели в сцене.
            // Всё прочее — каркас, скелет, нормали, оси, статистика, отладка тайлов — состояние
            // инструментов разработчика; в файле модели оно потом перебивало умолчания вьюера.
            debug: (() => {
                const dbg = options.debug;
                if (!dbg || typeof dbg !== 'object' || Array.isArray(dbg)) return dbg;
                const kept: Record<string, unknown> = {};
                Object.entries(dbg as Record<string, unknown>)
                .filter(([key]) => key.startsWith('alignment'))
                .forEach(([key, value]) => {
                    kept[key] = value;
                });
                return kept;
            })(),
            shadowCatcher: options.shadowCatcher,
            measure: (() => {
                const m = options.measure;
                if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
                // Сохраняем только калибровку: единицу, масштаб и известное расстояние. Она
                // привязана к объекту, без неё измерения соврут. Вместе с ней — полосу
                // масштаба: это способ показа самой модели, и куратор включает её один раз, а
                // не каждый зритель. Всё прочее — режим, число точек, последние расстояние,
                // угол и площадь — результаты чужого сеанса; они уезжали вместе с моделью и
                // всплывали у следующего зрителя.
                const src = m as Record<string, unknown>;
                const kept: Record<string, unknown> = { enabled: false };
                (['unit', 'unitScale', 'calibrated', 'knownDistance', 'scaleBar'] as const).forEach((key) => {
                    if (src[key] !== undefined) kept[key] = src[key];
                });
                return kept;
            })(),
            dimensionBox: (() => {
                const d = options.dimensionBox;
                // Размеры/центр сохраняем, но включённость — нет (сессионный инструмент).
                return d && typeof d === 'object' && !Array.isArray(d) ?
                    { ...(d as Record<string, unknown>), enabled: false } :
                    d;
            })(),
            poi: {
                list: (() => {
                    try {
                        const parsed = JSON.parse(String((options.poi as Record<string, unknown> | undefined)?.list ?? '[]'));
                        return Array.isArray(parsed) ? parsed : [];
                    } catch {
                        return [];
                    }
                })(),
                ...(() => {
                    const defaultTour = String((options.poi as Record<string, unknown> | undefined)?.defaultTour ?? '').trim();
                    return defaultTour ? { defaultTour } : {};
                })(),
                // FPS belongs to the authored POI timeline: unlike the selected display unit,
                // it defines how seconds are read as project frames and therefore travels with
                // the model. Old settings without this branch keep the observer default (30).
                timeline: {
                    fps: (() => {
                        const poi = options.poi as Record<string, unknown> | undefined;
                        const timeline = poi?.timeline as Record<string, unknown> | undefined;
                        const value = Number(timeline?.fps);
                        return Number.isFinite(value) ? Math.max(1, Math.min(240, Math.round(value))) : 30;
                    })()
                }
            }
        };
        const materialOverrides = this.getMaterialOverrides();
        if (Object.keys(materialOverrides).length > 0) {
            data.materialOverrides = materialOverrides;
        }
        const scene = options.scene;
        if (scene && typeof scene === 'object' && !Array.isArray(scene)) {
            const variants = (scene as Record<string, unknown>).variants;
            if (variants && typeof variants === 'object' && !Array.isArray(variants)) {
                const colors = parseVariantColorMap((variants as Record<string, unknown>).colors);
                if (Object.keys(colors).length > 0) data.materialVariantColors = colors;
            }
        }
        data.sceneTransform = this.getSceneTransform();
        const catalog = this.observer.get('scene.representations');
        if (catalog?.manifestUrl) {
            const entries = JSON.parse(catalog.list ?? '[]');
            data.representations = entries.map((entry: { id: string; sceneTransform?: unknown }) => ({
                ...entry, sceneTransform: entry.id === catalog.selected ? data.sceneTransform : entry.sceneTransform
            }));
        }
        if (this.cameraControls.mode === 'orbit') {
            const p = this.cameraControls.getPosition();
            const f = this.cameraControls.getFocus();
            (data.camera as Record<string, unknown>).position = [p.x, p.y, p.z];
            (data.camera as Record<string, unknown>).focus = [f.x, f.y, f.z];
        }
        return data;
    }

    exportViewerSettings() {
        const data = this.getSettingsData();
        const json = JSON.stringify(data, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const filenames = this.observer.get('scene.filenames') as string[] | undefined;
        const baseName = (filenames && filenames.length > 0 && filenames[0]) ?
            filenames[0].replace(/\.[^/.]+$/, '') || 'model-viewer' :
            'model-viewer';
        a.download = `${baseName}.model-viewer-settings.json`;
        a.click();
        URL.revokeObjectURL(url);
    }

    resetViewerSettingsToDefaults() {
        const o = this.observer;
        o.set('camera.fov', 40);
        o.set('camera.tonemapping', 'Linear');
        o.set('camera.hdrExposure', 0);
        // Все три величины задаём явно, а не через обработчик `camera.hq`. Наблюдатель не
        // рассылает событие на присвоение прежнего значения, а на телефоне `hq` и так уже
        // `false` — обработчик не срабатывал, и сброс оставлял устройству полное разрешение.
        // Пределы расстояния возвращаются к автоматическим: следующая модель другого размера,
        // и ручные значения от предыдущей держали бы камеру не там. Из файла настроек модели
        // они приедут снова, если для этой сцены заданы.
        o.set('camera.distanceLimitsManual', false);
        o.set('camera.distanceLimitsHelper', false);
        o.set('scene.variants.colors', {});

        const hq = !isMobileLayout();
        // Сплаты открываются чуть мягче полного разрешения: ступень в полтора пиксела новые
        // фильтры вывода сглаживают хорошо, а выигрыш в плавности на сплатах ощутим. На узком
        // экране не вмешиваемся — там уже SD, и он грубее.
        o.set('camera.pixelScale', hq ? (this.splatScene ? SPLAT_PIXEL_SCALE : 1) : SD_PIXEL_SCALE);
        o.set('camera.multisample', hq);
        o.set('camera.taa', false);
        o.set('camera.ssao', false);
        o.set('camera.ssaoIntensity', 0.5);
        o.set('camera.ssaoRadius', 30);
        o.set('camera.haze', false);
        o.set('camera.hazeDensity', 0.35);
        o.set('camera.hazeColor', { r: 0.73, g: 0.77, b: 0.82 });
        o.set('camera.splatBudget', hq ? 3 : 1.25);
        o.set('camera.colorLutName', '');
        o.set('camera.colorLutIntensity', 1);
        o.set('camera.hq', hq);
        o.set('camera.mode', 'orbit');
        o.set('camera.flySpeed', 1);
        o.set('camera.walkLookSpeed', 1);
        o.set('camera.interiorRadius', 8);
        o.set('camera.tilesetLighting', 'auto');
        o.set('camera.walkHeight', 'average');
        // Surface pivot and mouse-button mapping are user navigation preferences, not model
        // settings. Keep the cookie-restored values while loading or resetting scene settings.
        o.set('theme.primaryColor', { ...DEFAULT_THEME_COLOR });
        o.set('skybox.value', this.skyboxUrls.has('Neutral Studio') ? 'Neutral Studio' : 'None');
        o.set('skybox.exposure', 0);
        o.set('skybox.rotation', 0);
        o.set('skybox.background', 'Solid Color');
        o.set('skybox.backgroundColor', { r: 128 / 255, g: 128 / 255, b: 128 / 255 });
        o.set('skybox.blur', 1);
        o.set('skybox.domeProjection.domeRadius', 20);
        o.set('skybox.domeProjection.tripodOffset', 0.1);
        o.set('light.enabled', true);
        o.set('light.color', { r: 1, g: 1, b: 1 });
        o.set('light.intensity', 1);
        o.set('light.follow', false);
        o.set('light.shadow', true);
        o.set('shadowCatcher.enabled', true);
        o.set('shadowCatcher.intensity', 0.4);
        o.set('shadowCatcher.heightOffset', 0);
        o.set('debug.renderMode', 'default');
        o.set('debug.stats', false);
        o.set('debug.wireframe', false);
        o.set('debug.wireframeColor', { r: 0, g: 0, b: 0 });
        o.set('debug.bounds', false);
        o.set('debug.skeleton', false);
        o.set('debug.axes', false);
        o.set('debug.grid', false);
        o.set('debug.normals', 0);
        o.set('debug.selectedUvSet', 0);
        o.set('debug.texelDensityHeatmap', false);
        // Tiles Debug — сессионный инструмент разработчика. Никогда не переносим его
        // активное состояние на следующую модель или в публичный просмотр.
        o.set('debug.tileDebug', false);
        // Раскраска по уровню детализации и ровный каркас: понять, какой LOD на экране, хочется
        // почти всегда, а шахматный каркас нужен, только когда рамки накладываются. Значения
        // держим здесь же — сброс выполняется при каждой загрузке модели и перебил бы умолчания
        // наблюдателя, задай мы их только там.
        o.set('debug.tileDebugMode', 'lod');
        o.set('debug.tileReplay', -1);
        o.set('debug.tileLineThickness', 1);
        o.set('debug.tileLineStyle', 'solid');
        o.set('debug.tileCheckerFill', false);
        o.set('debug.tileOrderLabels', false);
        o.set('debug.tileOrderPerLod', false);
        o.set('debug.tileIdLabels', false);
        o.set('debug.tilePick', false);
        o.set('debug.tileIsolatePick', false);
        o.set('debug.tileFreeze', false);
        o.set('debug.tileRecording', false);
        o.set('debug.tilePaused', false);
        o.set('debug.tileLodLock', false);
        o.set('debug.tileLodLevel', 0);
        o.set('debug.tileLodColor', false);
        o.set('debug.gsplatLodColor', false);
        o.set('debug.gsplatNodeBounds', false);
        o.set('debug.gsplatDebugMode', 'lod');
        o.set('debug.gsplatFreeze', false);
        o.set('debug.gsplatPaused', false);
        o.set('debug.gsplatRecording', false);
        o.set('debug.gsplatOrderLabels', false);
        o.set('debug.gsplatOrderPerLod', false);
        o.set('debug.gsplatIdLabels', false);
        o.set('debug.gsplatPick', false);
        o.set('debug.gsplatLodLock', false);
        o.set('debug.gsplatLodLevel', 0);
        o.set('measure.enabled', false);
        o.set('measure.unit', 'm');
        o.set('measure.scaleBar', false);
        o.set('measure.unitScale', 1);
        o.set('measure.calibrated', false);
        o.set('measure.mode', 'distance');
        o.set('measure.lastDistance', null);
        o.set('measure.lastAngle', null);
        o.set('measure.lastArea', null);
        o.set('measure.areaPlanarity', null);
        o.set('measure.pointCount', 0);
        o.set('measure.knownDistance', 0);
        o.set('measure.knownDistanceWarning', false);
        // Fragment clipping is a temporary viewing state, never a model setting.
        o.set('fragment.enabled', false);
        o.set('fragment.selecting', false);
        o.set('fragment.invert', false);
        o.set('fragment.editMode', 'move');
        o.set('fragment.center', [0, 0, 0]);
        o.set('fragment.size', [1, 1, 1]);
        o.set('fragment.rotation', [0, 0, 0]);
        o.set('fragment.initialized', false);
        o.set('dimensionBox.enabled', false);
        o.set('dimensionBox.initialized', false);
        o.set('dimensionBox.size', [1, 1, 1]);
        o.set('dimensionBox.center', [0, 0, 0]);
        o.set('dimensionBox.rotation', [0, 0, 0]);
        o.set('poi.enabled', false);
        o.set('poi.drawTool', 'pin');
        o.set('poi.draftCount', 0);
        o.set('poi.activeTour', '');
        o.set('poi.defaultTour', '');
        o.set('poi.extraTours', []);
        o.set('poi.list', '[]');
        this.onMeasurementReset();
        this.resetMaterialOverrides();
        this.resetSceneTransform();
        this.syncSkyboxAndLightFromObserver();
    }

    applyViewerSettings(data: Record<string, unknown>) {
        // На узком экране режим качества — не свойство модели, а свойство устройства: файл
        // настроек, сохранённый с десктопа, иначе включил бы телефону HD и полное разрешение
        // при каждой загрузке. Переключить руками это не мешает, сбрасывается только импорт.
        // Там же и режим измерений: кнопки для него на телефоне нет, и включённым из файла
        // он оставил бы пользователя в режиме, из которого нечем выйти.
        const filter = isMobileLayout() ?
            [...SettingsService.SETTINGS_FILTER_PATHS, 'camera.hq', 'camera.pixelScale', 'camera.multisample', 'measure.enabled'] :
            SettingsService.SETTINGS_FILTER_PATHS;
        const blockedKeys = new Set(['__proto__', 'constructor', 'prototype']);
        const colorPaths = ['skybox.backgroundColor', 'light.color', 'theme.primaryColor', 'debug.wireframeColor', 'camera.hazeColor'];
        const numericPaths = new Set(['measure.unitScale', 'measure.knownDistance', 'camera.fov', 'camera.flySpeed', 'camera.walkLookSpeed', 'camera.interiorRadius', 'skybox.exposure', 'camera.hdrExposure', 'debug.selectedUvSet']);
        const clampFinite = (value: unknown, min: number, max: number): number | null => {
            const n = Number(value);
            if (!Number.isFinite(n)) return null;
            return Math.max(min, Math.min(max, n));
        };
        const sanitizeLeaf = (path: string, value: unknown): unknown => {
            switch (path) {
                case 'measure.unitScale':
                    return clampFinite(value, 0.000001, 1000000);
                case 'measure.knownDistance':
                    return clampFinite(value, 0, 1000000000);
                case 'camera.fov':
                    return clampFinite(value, 35, 150);
                case 'camera.flySpeed':
                    return clampFinite(value, 0.1, 5);
                case 'camera.walkLookSpeed':
                    return clampFinite(value, 0.01, 3);
                case 'camera.interiorRadius':
                    return clampFinite(value, 2, 40);
                case 'camera.tilesetLighting':
                    return value === 'source' || value === 'unlit' || value === 'lit' ? value : 'auto';
                case 'camera.walkHeight':
                    return value === 'short' || value === 'tall' ? value : 'average';
                case 'camera.hdrExposure':
                    return clampFinite(value, -16, 16);
                case 'skybox.exposure':
                    return clampFinite(value, -6, 6);
                case 'debug.selectedUvSet':
                    return clampFinite(value, 0, 7);
                case 'poi.list':
                    return Array.isArray(value) ? JSON.stringify(value) : '[]';
                case 'poi.defaultTour':
                    return typeof value === 'string' ? value.trim().slice(0, 80) : '';
                case 'dimensionBox.size':
                case 'dimensionBox.center':
                case 'dimensionBox.rotation': {
                    if (!Array.isArray(value) || value.length < 3) return null;
                    const tuple = value.slice(0, 3).map(entry => Number(entry));
                    return tuple.every(entry => Number.isFinite(entry)) ? tuple : null;
                }
                default:
                    return value;
            }
        };
        const toRgb = (v: unknown): Rgb | null => {
            if (typeof v === 'string') return SettingsService.hexToRgb(v);
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                const o = v as Record<string, unknown>;
                const r = Number(o.r);
                const g = Number(o.g);
                const b = Number(o.b);
                if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return { r, g, b };
            }
            return null;
        };
        const loadRec = (path: string, value: unknown): void => {
            // Из файла настроек модели берём только то, что описывает саму сцену: разделы
            // «Настройки», выравнивание и точки интереса. Отладка — каркас, скелет, нормали,
            // оси, статистика, вся отладка тайлов — это состояние инструментов разработчика, а
            // не свойство модели. В наборах такие ключи уже лежат: `tileDebugMode: state` и
            // `tileLineStyle: checker` применялись после сброса и перебивали умолчания, из-за
            // чего раскраска по LOD и ровный каркас не появлялись ни при какой правке
            // остальных трёх источников.
            //
            // Выравнивание — исключение: оно живёт под тем же `debug.`, но описывает положение
            // модели в сцене, то есть именно её свойство.
            const debugPath = path.startsWith('debug.');
            const alignment = path.startsWith('debug.alignment');
            // Из измерений принимаем только калибровку и полосу масштаба — по той же причине,
            // по какой их только и сохраняем. Старые файлы иначе продолжали бы приносить чужие
            // результаты.
            const measurePath = path.startsWith('measure.');
            const measureKept = path === 'measure.unit' || path === 'measure.unitScale' ||
                path === 'measure.knownDistance' || path === 'measure.scaleBar';
            if (filter.indexOf(path) !== -1 || (debugPath && !alignment) ||
                (measurePath && !measureKept)) return;
            // Бокс размеров — сессионный инструмент: НЕ восстанавливаем его включённым
            // из сохранённых настроек, иначе он «висит» поверх модели после загрузки.
            if (path === 'dimensionBox.enabled') {
                this.observer.set(path, false);
                return;
            }
            // Режим измерения — тоже сессионный инструмент: всегда выключен по
            // умолчанию, не восстанавливаем активность из настроек (иначе утекает
            // из админки в публичный плеер).
            if (path === 'measure.enabled') {
                this.observer.set(path, false);
                return;
            }
            // Сохранённый проект не должен включать инструменты разработчика в публичном
            // плеере. Визуальные предпочтения можно восстановить, активные режимы — нет.
            if (['debug.tileDebug', 'debug.tileCheckerFill', 'debug.tilePick', 'debug.tileIsolatePick',
                'debug.gsplatLodColor', 'debug.gsplatNodeBounds', 'debug.gsplatFreeze', 'debug.gsplatPaused',
                'debug.gsplatRecording', 'debug.gsplatOrderLabels', 'debug.gsplatOrderPerLod',
                'debug.gsplatIdLabels', 'debug.gsplatPick', 'debug.gsplatLodLock',
                'debug.tileFreeze', 'debug.tileRecording', 'debug.tilePaused', 'debug.tileLodLock',
                'debug.tileLodColor'].indexOf(path) !== -1) {
                this.observer.set(path, false);
                return;
            }
            if (colorPaths.indexOf(path) !== -1) {
                const rgb = toRgb(value);
                if (rgb) {
                    this.observer.set(path, rgb);
                }
                // Нераспарсенный цвет (null/битый hex) ПРОПУСКАЕМ, не проваливаясь
                // ниже: иначе сырое значение попадало в observer, консервировалось
                // saveOptions в localStorage и роняло вьюер на каждом старте.
                return;
            }
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                const obj = value as Record<string, unknown>;
                const keys = path === '' ? SettingsService.SETTINGS_APPLY_KEYS.filter(k => obj[k] !== undefined) : Object.keys(obj);
                keys.forEach((k) => {
                    if (blockedKeys.has(k)) return;
                    loadRec(path ? `${path}.${k}` : k, obj[k]);
                });
            } else {
                const safeValue = sanitizeLeaf(path, value);
                if ((numericPaths.has(path) || path === 'dimensionBox.size' || path === 'dimensionBox.center' || path === 'dimensionBox.rotation') && safeValue == null) return;
                if (path !== 'skybox.value' || safeValue === 'None' || this.skyboxUrls.has(safeValue as string)) {
                    this.observer.set(path, safeValue);
                }
            }
        };
        try {
            loadRec('', data);
            const loadedDefaultTour = String(this.observer.get('poi.defaultTour') ?? '').trim();
            if (loadedDefaultTour) {
                this.observer.set('poi.activeTour', loadedDefaultTour);
            }
            const measure = data.measure as Record<string, unknown> | undefined;
            if (measure?.unitScale !== undefined) {
                // Legacy exports wrote unitScale=1 even for uncalibrated scenes.
                // A non-default conversion or a recorded reference length distinguishes older calibrations.
                const scale = Number(measure.unitScale);
                const calibrated = typeof measure.calibrated === 'boolean' ? measure.calibrated :
                    scale !== 1 || Number(measure.knownDistance) > 0;
                this.observer.set('measure.calibrated', Number.isFinite(scale) && scale > 0 && calibrated);
            }
            const materialOverrides = data.materialOverrides;
            if (materialOverrides && typeof materialOverrides === 'object' && !Array.isArray(materialOverrides)) {
                this.applyMaterialOverrides(materialOverrides as Record<string, unknown>);
            }
            this.observer.set('scene.variants.colors', parseVariantColorMap(data.materialVariantColors));
            const sceneTransform = data.sceneTransform;
            if (sceneTransform && typeof sceneTransform === 'object' && !Array.isArray(sceneTransform)) {
                this.applySceneTransform(sceneTransform as Record<string, unknown>);
            }
        } catch (_) { /* ignore */ }
    }

    private static settingsUrlCandidatesForModelUrl(modelUrl: string): { url: string; version: number }[] {
        const out: { url: string; version: number }[] = [];
        try {
            const absoluteUrl =
                modelUrl.startsWith('http://') || modelUrl.startsWith('https://') ?
                    modelUrl :
                    new URL(modelUrl, typeof window !== 'undefined' ? window.location.href : 'http://localhost').href;
            const u = new URL(absoluteUrl);
            if (!u.protocol.startsWith('http')) return out;
            const pathParts = u.pathname.split('/').filter(Boolean);
            if (pathParts.length === 0) return out;
            const baseName = pathParts[pathParts.length - 1].replace(/\.[^/.]+$/, '') || pathParts[pathParts.length - 1];
            const dir = pathParts.slice(0, -1);
            out.push({ url: `${u.origin}/${dir.concat(`${baseName}.model-viewer-settings.json`).join('/')}`, version: 0 });
            for (let n = 1; n <= SettingsService.SETTINGS_CANDIDATE_VERSIONS; n++) {
                out.push({ url: `${u.origin}/${dir.concat(`${baseName}.model-viewer-settings(${n}).json`).join('/')}`, version: n });
            }
            return out;
        } catch {
            return out;
        }
    }

    /**
     * Ищет настройки рядом с моделью, поднимаясь по нумерованным копиям, и отдаёт самую свежую.
     *
     * Раньше отсюда уходил веер из 21 запроса разом — базовый файл и `(1)..(20)`. У модели без
     * настроек ровно столько же ответов было 404: два десятка красных строк в консоли на каждой
     * загрузке и столько же холостых обращений к хранилищу. Нумерованные копии заводит сам
     * браузер, когда файл скачивают повторно: они идут подряд и никогда не появляются раньше
     * базового. Поэтому идём лесенкой и останавливаемся на первом промахе — нет базового,
     * значит искать нечего. Платим ровно одним промахом в конце цепочки.
     *
     * У файлов, брошенных в окно, порядок другой: там весь список известен заранее и версия
     * выбирается по именам, без сети (см. `settingsVersionFromFilename`).
     *
     * @param firstModelUrl - URL модели, рядом с которой ищем файл настроек.
     * @param signal - сигнал отмены поиска.
     * @returns Самая старшая найденная версия настроек или `null`, если рядом ничего нет.
     */
    private async fetchBestRemoteSettings(firstModelUrl: string, signal: AbortSignal): Promise<SettingsLookupResult> {
        const candidates = SettingsService.settingsUrlCandidatesForModelUrl(firstModelUrl);
        let best: SettingsLookupResult = null;
        for (const candidate of candidates) {
            // Ступени лесенки зависят одна от другой: следующий номер имеет смысл спрашивать,
            // только если предыдущий нашёлся, поэтому запросы идут по очереди, а не веером.
            // eslint-disable-next-line no-await-in-loop
            const data = await this.fetchJsonWithSizeLimit(candidate.url, signal);
            if (!data) break;
            best = { data, version: candidate.version };
        }
        return best;
    }

    /**
     * Отдаёт поиск настроек, общий для подложки загрузки и применения настроек.
     *
     * Оба спрашивают у сервера одно и то же, просто в разные моменты, и раньше каждый ходил
     * в сеть сам — запросы удваивались. Начатый поиск живёт до конца загрузки: его забирает
     * `tryFetchAndApplySettings`, после чего следующая загрузка спросит заново.
     *
     * @param firstModelUrl - URL модели, рядом с которой ищем файл настроек.
     * @param restart - начать поиск заново, не оглядываясь на прошлый ответ.
     * @returns Настройки рядом с моделью или `null`, если их нет.
     */
    private remoteSettingsFor(firstModelUrl: string, restart = false): Promise<SettingsLookupResult> {
        const key = this.resolveAbsoluteHttpUrl(firstModelUrl) ?? firstModelUrl;
        const started = this.remoteSettingsLookup;
        // Границу проводит начало загрузки, а не таймер: между подложкой и применением
        // настроек лежит скачивание модели, а оно бывает и минутным. Ограничь мы переиспользование
        // по времени — на тяжёлой модели применение снова пошло бы в сеть уже после первого кадра,
        // ровно там, где настройки и заметны рывком.
        if (!restart && started?.key === key) return started.promise;

        // Свежая отметка «рядом ничего нет» экономит поход в сеть обоим спрашивающим.
        const cacheKey = this.resolveAbsoluteHttpUrl(firstModelUrl);
        if (cacheKey && !this.shouldBypassSettingsMissCache(cacheKey) && this.hasFreshSettingsMissCache(cacheKey)) {
            return Promise.resolve(null);
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), SettingsService.SETTINGS_FETCH_TIMEOUT_MS);
        const promise = this.fetchBestRemoteSettings(firstModelUrl, controller.signal)
        .catch((): SettingsLookupResult => null)
        .finally(() => clearTimeout(timeoutId));
        this.remoteSettingsLookup = { key, promise, controller };
        return promise;
    }

    private static settingsVersionFromFilename(filename: string, baseName: string): number {
        const name = filename.split('/').pop() || '';
        if (name === `${baseName}.model-viewer-settings.json`) return 0;
        const m = name.match(new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.model-viewer-settings\\((\\d+)\\)\\.json$`, 'i'));
        return m ? parseInt(m[1], 10) : -1;
    }

    private resolveAbsoluteHttpUrl(url: string): string | null {
        try {
            const absoluteUrl =
                url.startsWith('http://') || url.startsWith('https://') ?
                    url :
                    new URL(url, typeof window !== 'undefined' ? window.location.href : 'http://localhost').href;
            const parsed = new URL(absoluteUrl);
            if (!parsed.protocol.startsWith('http')) return null;
            return parsed.href;
        } catch {
            return null;
        }
    }

    private shouldBypassSettingsMissCache(absoluteModelUrl: string): boolean {
        try {
            const parsed = new URL(absoluteModelUrl);
            for (const [key] of parsed.searchParams.entries()) {
                const normalized = key.toLowerCase();
                if (['v', 'ver', 'version', 't', 'ts', 'timestamp', 'cachebust', 'cb'].includes(normalized)) {
                    return true;
                }
            }
            return false;
        } catch {
            return true;
        }
    }

    private hasFreshSettingsMissCache(cacheKey: string): boolean {
        const expiresAt = this.remoteSettingsMissCache.get(cacheKey);
        if (!expiresAt) return false;
        if (Date.now() >= expiresAt) {
            this.remoteSettingsMissCache.delete(cacheKey);
            return false;
        }
        return true;
    }

    private markSettingsMissCache(cacheKey: string) {
        this.remoteSettingsMissCache.set(cacheKey, Date.now() + SettingsService.SETTINGS_MISS_CACHE_TTL_MS);
    }

    private clearSettingsMissCache(cacheKey: string) {
        this.remoteSettingsMissCache.delete(cacheKey);
    }

    preloadLoadingBackgroundFromSettings(firstModelUrl: string, allFiles?: ModelFile[]): Promise<void> {
        const generation = this.settingsGeneration;
        // Поиск в сети общий с `tryFetchAndApplySettings`, поэтому здесь его не обрываем:
        // подложка ждёт ответ не дольше своего таймаута, а сам запрос доживает до применения
        // настроек. Раньше эта отмена вместе с собственным веером запросов означала, что одну
        // и ту же пачку файлов страница спрашивала дважды за загрузку.
        const sources: Promise<Record<string, unknown> | null>[] = [
            this.suppliedSettingsFor(allFiles).then(result => result?.data ?? null),
            // Загрузка началась — поиск заводим заново, чтобы применение настроек ниже по
            // течению получило ответ про эту загрузку, а не про предыдущую.
            this.remoteSettingsFor(firstModelUrl, true).then(result => result?.data ?? null)
        ];

        return new Promise<void>((resolve) => {
            let pending = sources.length;
            let resolved = false;
            const finish = () => {
                if (resolved) return;
                resolved = true;
                resolve();
            };
            setTimeout(finish, SettingsService.SETTINGS_LOADING_BACKGROUND_TIMEOUT_MS);

            sources.forEach((source) => {
                source
                .then((result) => {
                    if (generation !== this.settingsGeneration || resolved || !result) return;
                    const background = SettingsService.getSolidBackgroundFromSettings(result);
                    if (!background) return;

                    this.observer.set('skybox.background', background.background);
                    this.observer.set('skybox.backgroundColor', background.backgroundColor);
                    this.observer.set('ui.loadingBackgroundReady', true);
                    this.setBackgroundColor(background.backgroundColor);
                    finish();
                })
                .catch(() => {})
                .finally(() => {
                    pending--;
                    if (pending <= 0) finish();
                });
            });
        });
    }

    /**
     * Apply only explicitly supplied settings files (e.g. `?load=<geoscan>&load=<settings.json>`)
     * without probing remote sidecar paths or resetting viewer defaults when none were provided.
     *
     * @param allFiles - Candidate files passed alongside the primary model.
     * @returns True when a supplied settings file was applied.
     */
    tryApplySuppliedSettings(allFiles?: ModelFile[]): Promise<boolean> {
        const generation = this.settingsGeneration;
        return this.suppliedSettingsFor(allFiles).then((result) => {
            if (generation !== this.settingsGeneration || !result) return false;
            this.applyViewerSettings(result.data);
            this.syncSkyboxAndLightFromObserver();
            return true;
        }).catch(() => false);
    }

    tryFetchAndApplySettings(firstModelUrl: string, allFiles?: ModelFile[]): Promise<boolean> {
        const generation = this.settingsGeneration;
        const cacheKey = this.resolveAbsoluteHttpUrl(firstModelUrl);
        const canUseMissCache = !!cacheKey && !this.shouldBypassSettingsMissCache(cacheKey);
        const skipRemoteLookup = !!cacheKey && canUseMissCache && this.hasFreshSettingsMissCache(cacheKey);

        const supplied = this.suppliedSettingsFor(allFiles);
        const candidates = SettingsService.settingsUrlCandidatesForModelUrl(firstModelUrl);
        if (candidates.length === 0 || skipRemoteLookup) {
            return supplied.then((r) => {
                if (generation !== this.settingsGeneration) return false;
                if (r) {
                    this.applyViewerSettings(r.data);
                    this.syncSkyboxAndLightFromObserver();
                    return true;
                }
                this.observer.set('camera.position', null);
                this.observer.set('camera.focus', null);
                this.resetViewerSettingsToDefaults();
                return false;
            });
        }

        return Promise.all([this.remoteSettingsFor(firstModelUrl), supplied])
        .then((results) => {
            if (generation !== this.settingsGeneration) return false;
            const ok = results.filter((r): r is { data: Record<string, unknown>; version: number } => {
                if (!r || typeof r !== 'object') return false;
                const record = r as { data?: unknown; version?: unknown };
                return !!record.data && typeof record.data === 'object' && typeof record.version === 'number';
            });
            if (ok.length === 0) {
                if (cacheKey && canUseMissCache) {
                    this.markSettingsMissCache(cacheKey);
                }
                if (typeof console !== 'undefined' && console.warn) {
                    console.warn('[model-viewer] Settings file not found. Tried:', candidates[0].url);
                }
                this.observer.set('camera.position', null);
                this.observer.set('camera.focus', null);
                this.resetViewerSettingsToDefaults();
                return false;
            }
            const best = ok.reduce((a, b) => (a.version >= b.version ? a : b));
            if (cacheKey && canUseMissCache) {
                this.clearSettingsMissCache(cacheKey);
            }
            this.applyViewerSettings(best.data);
            this.syncSkyboxAndLightFromObserver();
            if (typeof console !== 'undefined' && console.debug) {
                console.debug('[model-viewer] Applied settings from file (version', best.version, ')');
            }
            return true;
        })
        .catch((err) => {
            if (generation !== this.settingsGeneration) return false;
            if (typeof console !== 'undefined' && console.warn) {
                console.warn('[model-viewer] Settings fetch failed:', err);
            }
            this.observer.set('camera.position', null);
            this.observer.set('camera.focus', null);
            this.resetViewerSettingsToDefaults();
            return false;
        });
    }

    syncSkyboxAndLightFromObserver() {
        const bgColor = this.observer.get('skybox.backgroundColor') as { r?: number; g?: number; b?: number } | undefined;
        if (bgColor && typeof bgColor === 'object' && [bgColor.r, bgColor.g, bgColor.b].every(x => typeof x === 'number')) {
            this.setBackgroundColor({ r: Number(bgColor.r), g: Number(bgColor.g), b: Number(bgColor.b) });
        }
        const background = this.observer.get('skybox.background');
        if (typeof background === 'string') this.setSkyboxBackground(background);
        const lc = this.observer.get('light.color') as { r?: number; g?: number; b?: number } | undefined;
        if (lc && typeof lc === 'object' && [lc.r, lc.g, lc.b].every(x => typeof x === 'number')) {
            this.setLightColor({ r: Number(lc.r), g: Number(lc.g), b: Number(lc.b) });
        }
    }
}

export { SettingsService };
