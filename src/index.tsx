import { Observer } from '@playcanvas/observer';
import { version as pcuiVersion, revision as pcuiRevision } from '@playcanvas/pcui/react';
import {
    basisInitialize,
    createGraphicsDevice,
    DEVICETYPE_WEBGL2,
    DEVICETYPE_WEBGPU,
    Vec3,
    WasmModule,
    version as engineVersion,
    revision as engineRevision
} from 'playcanvas';

import { DummyWebGPU } from './dummy-webgpu';
import { isHelpersMessagingAllowed, isTrustedViewerMessage, postToViewerParent } from './embed-messaging';
import { parseEmbedSceneView } from './embed-scene-view';
import { resolveRequestedBackend, resolveEffectiveBackend, persistRequestedBackend, withoutBackendOverride } from './graphics-backend';
import { isMobileLayout, SD_PIXEL_SCALE } from './helpers';
import { initMaterials } from './material';
import { warmPanelIcons } from './panel-icons';
import { applyThemeColor, DEFAULT_THEME_COLOR } from './theme';
import { ObserverData, File as ViewerFile } from './types';
import initializeUI from './ui';
import { isBlockedPropertyKey, parseAllowedModelUrl, parseSafeHttpUrl, safeDecodeURIComponent } from './url-policy';
import Viewer from './viewer';
import { version as modelViewerVersion } from '../package.json';
import { focusDistanceLimit, MAX_FOCUS_DISTANCE } from './viewer/surface-focus';
import './style.scss';

declare const __IS_RELEASE_BUILD__: boolean;

// Permit some additional properties to be set on the window
declare global {
    interface LaunchParams {
        readonly files: FileSystemFileHandle[];
    }
    interface Window {
        launchQueue: {
            setConsumer: (callback: (launchParams: LaunchParams) => void) => void;
        };
        pc: unknown;
        viewer: Viewer;
        startEmbedPlayback?: () => void;
        webkit?: {
            messageHandlers?: unknown;
        };
    }
}

const loadImage = (src: string) => {
    return new Promise<string>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(src);
        image.onerror = () => reject(new Error(`Failed to load image: ${src}`));
        image.src = src;
    });
};

const getEmbedPlaceholderCandidates = (file: { url: string, filename?: string }) => {
    const extensions = ['jpg', 'jpeg', 'png', 'webp'];
    const candidates = new Set<string>();
    const addCandidatesForUrl = (value?: string) => {
        if (!value) return;
        try {
            const parsed = new URL(value, window.location.href);
            const pathname = parsed.pathname;
            const dotIndex = pathname.lastIndexOf('.');
            if (dotIndex === -1) return;
            const basePath = pathname.slice(0, dotIndex);
            extensions.forEach((ext) => {
                const candidate = new URL(parsed.href);
                candidate.pathname = `${basePath}.${ext}`;
                candidate.search = '';
                candidate.hash = '';
                candidates.add(candidate.href);
            });
        } catch {
            // ignore invalid urls
        }
    };

    addCandidatesForUrl(file.url);
    addCandidatesForUrl(file.filename);

    return Array.from(candidates);
};

// Кандидаты проверяются разом, а ответ берётся по приоритету списка. Раньше здесь была
// лесенка: следующий `Image` создавался только после ошибки предыдущего, и на медленном
// хосте перебор восьми кандидатов (их строят и от `url`, и от `filename`) растягивался на
// секунды — а модель всё это время не начинала качаться. Порядок расширений сохранён:
// цепочка ниже отдаёт первого удачного кандидата и не ждёт тех, кто ниже по списку.
const findEmbedPlaceholder = (files: Array<{ url: string, filename?: string }>): Promise<string | null> => {
    const firstModel = files[0];
    if (!firstModel) return Promise.resolve(null);

    const attempts = getEmbedPlaceholderCandidates(firstModel)
    .map((candidate): Promise<string | null> => loadImage(candidate)
    .then((): string | null => candidate)
    .catch((): string | null => null));

    return attempts.reduce(
        (found, attempt) => found.then(url => url ?? attempt),
        Promise.resolve<string | null>(null)
    );
};

const skyboxes = [
    // Neutral horizon & pure sky (zero distracting scenery — ideal for VR & architecture)
    { label: 'Neutral Clear', url: './skybox/neutral_horizon_clear_1k.hdr' },
    { label: 'Neutral Overcast', url: './skybox/neutral_horizon_overcast_1k.hdr' },
    { label: 'Pure Sky Day', url: './skybox/pure_sky_day_2k.hdr' },
    { label: 'Pure Sky Sunset', url: './skybox/pure_sky_sunset_2k.hdr' },
    // Studio lighting (Poly Haven, CC0)
    { label: 'Neutral Studio', url: './skybox/studio_small_08_1k.hdr' },
    { label: 'Soft Directional', url: './skybox/studio_small_09_1k.hdr' },
    { label: 'High Contrast', url: './skybox/studio_small_04_1k.hdr' },
    { label: 'Hard Studio', url: './skybox/studio_small_01_1k.hdr' },
    // Interior lighting (Poly Haven, CC0)
    { label: 'Warm Interior', url: './skybox/brown_photostudio_07_1k.hdr' },
    { label: 'Cool Interior', url: './skybox/blocky_photo_studio_1k.hdr' },
    { label: 'Natural Interior', url: './skybox/poly_haven_studio_1k.hdr' },
    // Outdoor lighting (Poly Haven, CC0)
    { label: 'European Plain', url: './skybox/european_plain_2k.hdr' },
    { label: 'Sunny Day', url: './skybox/delta_2_2k.hdr' },
    { label: 'Overcast', url: './skybox/kloofendal_overcast_2k.hdr' },
    { label: 'Outdoor Shade', url: './skybox/monks_forest_2k.hdr' },
    // HERITAGE3D custom environments
    { label: 'Palmyra Desert', url: './skybox/palmyra_desert_1k.hdr' },
    { label: 'Museum Gallery', url: './skybox/museum_gallery_1k.hdr' }
];

const observerData: ObserverData = {
    theme: {
        primaryColor: { ...DEFAULT_THEME_COLOR }
    },
    ui: {
        fullscreen: false,
        active: null,
        walkPlacement: false,
        poiMarkersVisible: true,
        spinner: false,
        loadProgress: 0,
        error: null,
        language: 'en',
        // Экран «перетащите модель». Нужен только пустому плееру: если модель уже
        // названа в адресе, показывать его нечего — см. ниже, где флаг снимают.
        cta: true,
        embed: {
            enabled: false,
            preset: 'full',
            autoplay: true,
            animAutoplay: true,
            animControls: true,
            waiting: false,
            placeholderUrl: null,
            panel: true,
            poi: true,
            tour: true,
            measure: true,
            info: true,
            fragment: true,
            controls: true,
            hd: true,
            share: true,
            cameraMode: true,
            fullscreen: true,
            fit: true,
            reset: true,
            models: true
        }
    },
    camera: {
        hdrExposure: 0,
        fov: 40,
        tonemapping: 'Linear',
        // Узкий экран стартует в SD: половинное разрешение и без накопления. Это единственная
        // настройка, которая на телефоне заметно влияет на плавность вращения.
        pixelScale: isMobileLayout() ? SD_PIXEL_SCALE : 1,
        multisampleSupported: true,
        multisample: true,
        // Сила резкости RCAS: 0 выключает фильтр, 1 — полная сила алгоритма. Полная и стоит
        // по умолчанию: RCAS сам ограничивает лобу пределом 0.1875, за который не выходит,
        // поэтому «единица» здесь означает не перебор, а штатную работу фильтра.
        sharpness: 1,
        // Растяжка кадра через EASU. Выключение возвращает билинейную выборку — так можно
        // сравнить оба способа на одной сцене, пока замера качества нет.
        easu: true,
        // Штатные постэффекты CameraFrame создаются лениво. Все выключены, чтобы базовый
        // путь рендера и его стоимость оставались прежними.
        taa: false,
        ssao: false,
        ssaoIntensity: 0.5,
        ssaoRadius: 30,
        haze: false,
        hazeDensity: 0.35,
        hazeColor: { r: 0.73, g: 0.77, b: 0.82 },
        splatBudget: isMobileLayout() ? 1.25 : 3,
        // Close-up blur is opt-in: it changes the visual treatment of the scene and can
        // obscure geometry on the initial view. Existing saved choices are still restored.
        autoDof: false,
        dofStrength: 0.7,
        dofDistance: MAX_FOCUS_DISTANCE,
        colorLutName: '',
        colorLutIntensity: 1,
        colorLutKind: 'strip',
        colorLutShaper: 'linear',
        colorLutOutput: 'display',
        // Выключено по умолчанию: при смене разрешения кадр вспыхивает — вместе с разрешением
        // меняется и способ вывода, и убрать это без переделки финального прохода не вышло.
        // Выигрыш на сплатах при этом настоящий, поэтому функция оставлена как экспериментальная.
        dynamicScale: false,
        // Порядок загрузки тайлов: 'default' — сначала самые грубые, 'foveated' — центр кадра,
        // 'cursor' — под курсором, 'surface' — вокруг опорной точки, 'walk' — просмотр интерьеров.
        tilePriority: 'default',
        interiorRadius: 8,
        distanceLimitsManual: false,
        distanceLimitsHelper: false,
        distanceMin: 0.01,
        distanceMax: 0,
        hq: !isMobileLayout(),
        mode: 'orbit',
        flySpeed: 1,
        walkLookSpeed: 1,
        tilesetLighting: 'auto',
        walkHeight: 'average',
        surfacePivot: true,
        mouseButtonsInverted: false,
        // По умолчанию мышь: автоопределение путает колесо со свайпом на части мышей, и
        // зум неожиданно превращался в поворот. Трекпадный режим включается явно.
        pointerDevice: 'mouse',
        position: null,
        focus: null,
        ortho: false,
        viewCube: false
    },
    skybox: {
        value: 'Neutral Studio',
        options: JSON.stringify(['None'].concat(skyboxes.map(s => s.label)).map(l => ({ v: l, t: l }))),
        exposure: 0,
        rotation: 0,
        background: 'Solid Color',
        backgroundColor: { r: 128 / 255, g: 128 / 255, b: 128 / 255 },
        blur: 1,
        domeProjection: {
            domeRadius: 20,
            tripodOffset: 0.1
        }
    },
    light: {
        enabled: true,
        color: { r: 1, g: 1, b: 1 },
        intensity: 1,
        follow: false,
        shadow: true
    },
    shadowCatcher: {
        enabled: true,
        intensity: 0.4,
        heightOffset: 0
    },
    debug: {
        renderMode: 'default',
        stats: false,
        wireframe: false,
        wireframeColor: { r: 0, g: 0, b: 0 },
        bounds: false,
        skeleton: false,
        axes: false,
        grid: false,
        alignmentMode: false,
        alignmentGizmoMode: 'rotate',
        alignmentTarget: 'model',
        normals: 0,
        uvCheckerScale: 16,
        selectedUvSet: 0,
        withTextureOnly: false,
        texelDensityHeatmap: false,
        tileDebug: false,
        // По уровню детализации: раскраска по состоянию загрузки нужна реже, а понять, какой
        // LOD сейчас на экране, хочется почти всегда.
        tileDebugMode: 'lod',
        tileReplay: -1,
        tileLineThickness: 1,
        // Ровный каркас: шахматный полезен, когда рамки накладываются друг на друга, но при
        // первом взгляде он читается хуже.
        tileLineStyle: 'solid',
        tileCheckerFill: false,
        tilePick: false,
        tileOrderLabels: false,
        tileOrderPerLod: false,
        tileIdLabels: false,
        tileIsolatePick: false,
        tileFreeze: false,
        tileRecording: false,
        tilePaused: false,
        tileLodLock: false,
        tileLodLevel: 0,
        tileLodColor: false,
        gsplatLodColor: false,
        gsplatNodeBounds: false,
        gsplatDebugMode: 'lod',
        gsplatFreeze: false,
        gsplatPaused: false,
        gsplatRecording: false,
        gsplatOrderLabels: false,
        gsplatOrderPerLod: false,
        gsplatIdLabels: false,
        gsplatPick: false,
        gsplatLodLock: false,
        gsplatLodLevel: 0
    },
    animation: {
        playing: false,
        speed: 1.0,
        transition: 0.1,
        loops: 1,
        list: '[]',
        progress: 0,
        selectedTrack: 'ALL_TRACKS'
    },
    scene: {
        urls: [],
        filenames: [],
        projectName: '',
        twinId: null,
        nodes: '[]',
        selectedNode: {
            path: '',
            name: null,
            position: {
                0: 0,
                1: 0,
                2: 0
            },
            rotation: {
                0: 0,
                1: 0,
                2: 0,
                3: 0
            },
            scale: {
                0: 0,
                1: 0,
                2: 0
            }
        },
        meshCount: null,
        materialCount: null,
        textureCount: null,
        vertexCount: null,
        primitiveCount: null,
        textureVRAM: null,
        meshVRAM: null,
        bounds: null,
        boundsCenter: null,
        materialChannelsWithTextures: '[]',
        materialChannelFilenames: '{}',
        selectedMaterialNames: '[]',
        selectedMaterialFactors: {
            metallicPercent: null,
            roughnessPercent: null,
            opacityPercent: null
        },
        selectedMaterialColor: null,
        selectedSpecularColor: null,
        availableUvSets: '[]',
        texelDensitySummary: '',
        texelDensityReport: '[]',
        variant: {
            selected: ''
        },
        variants: {
            list: '[]',
            loading: '',
            colors: {}
        },
        loadTime: null,
        cameras: '[]',
        selectedCamera: '',
        hasGsplat: false,
        gsplatMaxLod: 0,
        unlit: false,
        isTileset: false,
        image2d: false,
        imageHd: true,
        imageFilter: 'auto',
        imageView: '',
        imagePreview: '',
        imageDetails: '',
        tilesetLit: null,
        tilesetMaxDepth: 0,
        tilesetLoadCount: 0,
        tilesetStats: '{"loading":0,"queued":0,"failed":0,"depthCounts":[]}',
        representations: { list: '[]', selected: '', loading: '', error: '', manifestUrl: '', geoscanSource: '' }
    },
    runtime: {
        activeDeviceType: '',
        requestedBackend: 'auto',
        gsplatRenderer: '',
        viewportWidth: 0,
        viewportHeight: 0,
        cameraDistance: 0,
        modelPosition: [0, 0, 0],
        modelRotation: [0, 0, 0],
        helpersCount: 0,
        xrVrSupported: false,
        xrArSupported: false,
        xrActive: false,
        xrMode: null,
        xrNeedsWebGLReload: false,
        xrStatus: 'unsupported'
    },
    xr: {
        comfortVignette: true,
        vignetteStrength: 0.75,
        turnMode: 'smooth',
        snapAngle: 45,
        moveSpeed: 1.8,
        turnSpeed: 90,
        handGestures: true,
        texelDensityCap: false
    },
    poi: {
        enabled: false,
        activeId: '',
        list: '[]',
        drawTool: 'pin',
        drawColor: '#ef4444',
        draftCount: 0,
        subTab: 'tours',
        activeTour: '',
        defaultTour: '',
        extraTours: [],
        timeline: {
            fps: 30
        }
    },
    measure: {
        enabled: false,
        unit: 'm',
        scaleBar: false,
        unitScale: 1,
        calibrated: false,
        mode: 'distance',
        lastDistance: null,
        lastAngle: null,
        lastArea: null,
        areaPlanarity: null,
        pointCount: 0,
        completedCount: 0,
        knownDistance: 0,
        knownDistanceWarning: false
    },
    fragment: {
        enabled: false,
        selecting: false,
        invert: false,
        outline: false,
        outlineWidth: 2,
        editMode: 'move',
        center: [0, 0, 0],
        size: [1, 1, 1],
        rotation: [0, 0, 0],
        initialized: false
    },
    dimensionBox: {
        enabled: false,
        initialized: false,
        size: [1, 1, 1],
        center: [0, 0, 0],
        rotation: [0, 0, 0]
    },
    helpers: {
        visible: false,
        editable: false,
        group: 'all',
        activeId: ''
    },
    morphs: null,
    graphicsBackend: 'auto',
    centerScene: false,
    // Метаданные убраны из плеера (источник правды — портал). Остаётся только
    // невидимый идентификатор для связи файла с записью инструмента.
    metadata: {
        identifier: ''
    }
};

// Version the cookie when the shipped defaults change so an automatically persisted value from
// the previous rollout does not silently override the new layout.
const NAVIGATION_COOKIE = 'model-viewer-camera-navigation-v5';

// Версия поднята из-за устройства ввода. Первая сборка с этой настройкой умолчанием ставила
// «определять автоматически» и успела записать `auto` в куки всем, кто её открывал. Умолчанием
// стала мышь, но сохранённое значение перебивало бы её при каждой загрузке — а отличить
// «пользователь выбрал авто» от «так записалось само» в старой куке нечем.
//
// Из старой куки переносим только точку вращения и инверсию кнопок: их выбирали руками, терять
// их незачем. Устройство ввода из неё игнорируется и берётся из умолчаний.
const NAVIGATION_COOKIE_PREVIOUS = 'model-viewer-camera-navigation-v4';
const NAVIGATION_COOKIE_LEGACY = 'model-viewer-camera-navigation-v3';
const NAVIGATION_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
let lastNavigationCookieValue: string | null = null;
const PERSISTED_TILE_PRIORITIES = ['default', 'foveated', 'cursor', 'surface', 'auto'];
let lastPersistentTilePriority = 'default';

const saveNavigationCookie = (observer: Observer) => {
    try {
        const surfacePivot = observer.get('camera.surfacePivot') !== false ? '1' : '0';
        const mouseButtonsInverted = observer.get('camera.mouseButtonsInverted') === true ? '1' : '0';
        // Третий сегмент добавлен позже: куки из двух сегментов читаются как «auto».
        const pointerDevice = String(observer.get('camera.pointerDevice') ?? 'auto');
        const requestedTilePriority = String(observer.get('camera.tilePriority') ?? 'default');
        // Interior viewing (`walk`) is a special session mode: retain the ordinary scheme in the cookie.
        if (PERSISTED_TILE_PRIORITIES.includes(requestedTilePriority)) lastPersistentTilePriority = requestedTilePriority;
        const tilePriority = lastPersistentTilePriority;
        const value = `${surfacePivot}.${mouseButtonsInverted}.${pointerDevice}.${tilePriority}`;
        // The global observer listener also receives render/runtime changes. Avoid rewriting the
        // same cookie on each of them; navigation preferences change only from explicit UI input.
        if (value === lastNavigationCookieValue) return;
        const secureSuffix = window.location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = `${NAVIGATION_COOKIE}=${value}; Max-Age=${NAVIGATION_COOKIE_MAX_AGE}; Path=/; SameSite=Lax${secureSuffix}`;
        lastNavigationCookieValue = value;
    } catch { /* cookies unavailable */ }
};

const loadNavigationCookie = (observer: Observer) => {
    try {
        const read = (name: string) => {
            const prefix = `${name}=`;
            return document.cookie.split(';').map(part => part.trim())
            .find(part => part.startsWith(prefix))?.slice(prefix.length);
        };
        const current = read(NAVIGATION_COOKIE);
        // v4 содержит три навигационных поля; в v5 к ним добавлен выбор
        // порядка загрузки тайлов. Из v3 по-прежнему берём только два поля.
        const value = current ?? read(NAVIGATION_COOKIE_PREVIOUS) ??
            read(NAVIGATION_COOKIE_LEGACY)?.split('.').slice(0, 2).join('.');
        if (!value) return;
        if (current) lastNavigationCookieValue = value;
        const [surfacePivot, mouseButtonsInverted, pointerDevice, tilePriority] = value.split('.');
        if (surfacePivot === '0' || surfacePivot === '1') observer.set('camera.surfacePivot', surfacePivot === '1');
        if (mouseButtonsInverted === '0' || mouseButtonsInverted === '1') {
            observer.set('camera.mouseButtonsInverted', mouseButtonsInverted === '1');
        }
        if (pointerDevice === 'auto' || pointerDevice === 'mouse' || pointerDevice === 'trackpad') {
            observer.set('camera.pointerDevice', pointerDevice);
        }
        if (PERSISTED_TILE_PRIORITIES.includes(tilePriority)) {
            lastPersistentTilePriority = tilePriority;
            observer.set('camera.tilePriority', tilePriority);
        } else if (tilePriority === 'walk' || tilePriority === '2d') {
            // Walk priority is temporary while walk mode is active; '2d' is legacy. Clear stale cookie values.
            lastPersistentTilePriority = 'default';
            observer.set('camera.tilePriority', 'default');
            saveNavigationCookie(observer);
        }
    } catch { /* cookies unavailable */ }
};

const UI_STATE_VERSION = 2;

let lastSavedOptions: string | undefined;
const saveOptions = (observer: Observer, name: string) => {
    const options = observer.json() as Partial<ObserverData>;
    const debug = options.debug ? {
        ...options.debug,
        alignmentMode: false,
        withTextureOnly: false
    } : options.debug;
    // Отладка тайлов целиком не переживает сеанс. Она сеансовый инструмент разработчика: её
    // включают посмотреть и забывают, а сохранённое значение потом перебивает умолчание — и
    // сброс при загрузке модели тут не спасает, потому что на части путей он не выполняется.
    // Мы ловили это пять раз подряд: раскраска по состоянию, шахматный каркас и толщина линий
    // возвращались из хранилища, хотя в коде стояли другие умолчания.
    if (debug) {
        Object.keys(debug)
        .filter(key => key.startsWith('tile'))
        .forEach(key => delete (debug as Record<string, unknown>)[key]);
    }
    // `ortho` и `viewCube` — состояние текущего сеанса, а не настройка: проекцию включает
    // сам пользователь в режиме выравнивания, а куб виден только в нём. Сохранять их нельзя —
    // при следующей загрузке подпись кнопки говорила бы «Орто» при перспективной камере.
    const camera = options.camera ? { ...options.camera } : options.camera;
    if (camera) {
        // A scene pose has no meaning in another model's coordinate frame. Keep it in
        // scene settings/embed parameters, never in browser-wide UI preferences.
        delete camera.position;
        delete camera.focus;
        delete camera.ortho;
        if (camera.mode === '2d') delete camera.mode;
        delete camera.viewCube;
        // Navigation preferences have their own versioned, model-independent cookie.
        // Keeping another copy here would let stale defaults override a later rollout.
        delete camera.surfacePivot;
        delete camera.mouseButtonsInverted;
        // Порядок загрузки — общая пользовательская настройка. Она хранится в той же
        // версионной cookie, что и навигация, а не в настройках отдельной модели.
        delete camera.tilePriority;
        // Пределы расстояния — свойство конкретной сцены, а не пользователя: расстояние в
        // единицах одной модели для другой бессмысленно. Их место — в файле настроек модели,
        // откуда они и приезжают; общее хранилище переносило бы их между всеми моделями.
        delete camera.distanceLimitsManual;
        delete camera.distanceLimitsHelper;
        delete camera.distanceMin;
        delete camera.distanceMax;
        // Image exposure belongs to a model, not the browser-wide preferences.
        delete camera.hdrExposure;
        // The texture is not serializable. Built-in profiles are reselectable from the manifest,
        // while a persisted filename would only make the UI look active after a reload.
        delete camera.colorLutName;
    }
    const serialized = JSON.stringify({
        version: UI_STATE_VERSION,
        camera,
        skybox: options.skybox,
        light: options.light,
        debug,
        shadowCatcher: options.shadowCatcher,
        measure: options.measure ? { ...options.measure, calibrated: undefined } : undefined,
        dimensionBox: options.dimensionBox,
        theme: options.theme,
        metadata: options.metadata ?? {},
        ui: { language: options.ui?.language }
    });
    if (serialized !== lastSavedOptions) {
        try {
            window.localStorage.setItem(`model-viewer-${name}`, serialized);
            lastSavedOptions = serialized;
        } catch { /* Private or full storage must not interrupt the viewer. */ }
    }
};

const loadOptions = (observer: Observer, name: string, skyboxUrls: Map<string, string>) => {
    // The backend is a runtime capability, not a scene/user preference. Ignore both the old and
    // current persisted keys so stale storage can never override automatic device selection.
    const filter = ['skybox.options', 'debug.renderMode', 'debug.alignmentMode', 'debug.withTextureOnly', 'enableWebGPU', 'graphicsBackend',
        // Ignore legacy model-local navigation values; the versioned cookie below is authoritative.
        'camera.surfacePivot', 'camera.mouseButtonsInverted',
        // Ignore legacy poses saved by another model on the same viewer origin.
        'camera.position', 'camera.focus',
        // Сеансовое состояние проекции и навигационного куба: в старом localStorage оно
        // могло сохраниться, поэтому отбрасываем и на загрузке.
        'camera.ortho', 'camera.viewCube',
        'measure.calibrated',
        'camera.tilePriority',
        'camera.interiorRadius',
        'camera.hdrExposure',
        // Neither a local LUT nor a built-in preset texture is reconstructed from this generic
        // preferences object. Ignore legacy filenames that would otherwise show a false selection.
        'camera.colorLutName',
        // Пределы расстояния привязаны к габаритам конкретной сцены. Сохранённые от прошлой
        // модели значения удерживали бы камеру там, где для новой модели нет никакого смысла.
        'camera.distanceLimitsManual', 'camera.distanceLimitsHelper', 'camera.distanceMin', 'camera.distanceMax',
        // Режим качества на узком экране — свойство устройства, а не сохранённый выбор.
        // Телефон, заходивший до появления мобильного умолчания, иначе навсегда остаётся в
        // HD: в localStorage лежит `hq: true`, и он побеждает дефолт при каждой загрузке.
        ...(isMobileLayout() ? ['camera.hq', 'camera.pixelScale', 'camera.multisample'] : [])];

    const loadRec = (path: string, value: unknown) => {
        if (path.split('.').some(isBlockedPropertyKey)) {
            return;
        }
        // Отладка тайлов не восстанавливается: значения, записанные прежними версиями, иначе
        // продолжали бы перебивать умолчания даже после того, как их перестали сохранять.
        if (filter.indexOf(path) !== -1 || path.startsWith('debug.tile') ||
            path.startsWith('debug.gsplat')) {
            return;
        }

        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            Object.keys(value as Record<string, unknown>).forEach((k) => {
                if (isBlockedPropertyKey(k)) return;
                loadRec(path ? `${path}.${k}` : k, (value as Record<string, unknown>)[k]);
            });
        } else {
            // null/undefined из сохранённого состояния не переносим: испорченное
            // значение (напр. skybox.backgroundColor=null) роняло вьюер на старте,
            // и localStorage «отравлял» все последующие загрузки. Дефолт надёжнее.
            if (value === null || value === undefined) {
                return;
            }
            if (path !== 'skybox.value' || value === 'None' || (typeof value === 'string' && skyboxUrls.has(value))) {
                observer.set(path, path === 'camera.dofDistance' ? focusDistanceLimit(Number(value)) : value);
            }
        }
    };

    const options = window.localStorage.getItem(`model-viewer-${name}`);
    if (options) {
        try {
            const saved = JSON.parse(options);
            delete saved.version;
            loadRec('', saved);
        } catch { }
    }
    // Navigation preferences are deliberately duplicated in a compact cookie so they survive
    // localStorage cleanup and are shared by every model URL on this viewer origin.
    loadNavigationCookie(observer);
};

// print out versions of dependent packages
console.log(`HERITAGE3D Viewer v${modelViewerVersion} | PCUI v${pcuiVersion} (${pcuiRevision}) | PlayCanvas Engine v${engineVersion} (${engineRevision})`);

/** Промежуток между кадрами, ниже которого считаем, что нас рисуют по-настоящему. */
const PAINT_CADENCE_MS = 120;

/** Сколько ждать кадров, прежде чем грузить всё равно. */
const PAINT_WAIT_TIMEOUT_MS = 120000;

/**
 * Отложить работу до момента, когда браузер действительно нас рисует.
 *
 * Зачем. Сторонняя встройка ниже сгиба не получает от браузера ни кадров, ни сети:
 * замерено на живой странице каталога — 24 секунды полной тишины, а в части прогонов и
 * за минуту ничего. Загрузка модели идёт с тика приложения, а тик — с
 * `requestAnimationFrame`, поэтому без кадров вьюер не делает ровно ничего. Полоса же
 * ползёт по обычному таймеру, доходит до своего потолка 96 и там стоит — снаружи это
 * выглядит намертво зависшим плеером. Отложив саму загрузку, мы вместо лживой полосы
 * оставляем заставку, а работу начинаем тогда, когда её кто-то увидит.
 *
 * Почему не `IntersectionObserver`. Внутри стороннего iframe он меряет пересечение с
 * СОБСТВЕННЫМ окном встройки, а не с окном страницы-хозяина, и для встройки за пределами
 * экрана честно отвечает «видно». Для этой задачи он бесполезен.
 *
 * Почему два кадра, а не один. Придушенной встройке может достаться редкий одиночный
 * тик; начав по нему, мы вернулись бы к ползущей полосе при стоящей работе. Два кадра
 * подряд с промежутком меньше `PAINT_CADENCE_MS` — это уже настоящая отрисовка.
 *
 * @param run - Что запустить, когда нас начнут рисовать.
 */
const whenPainted = (run: () => void) => {
    if (typeof requestAnimationFrame !== 'function') {
        run();
        return;
    }
    let done = false;
    let previous = 0;
    // Страховка: если кадров так и не случилось, грузим всё равно. Долгая загрузка
    // всё-таки лучше, чем плеер, который не начнёт работу никогда.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const fire = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        run();
    };
    timer = setTimeout(fire, PAINT_WAIT_TIMEOUT_MS);
    const tick = (now: number) => {
        if (done) return;
        if (previous && now - previous < PAINT_CADENCE_MS) {
            fire();
            return;
        }
        previous = now;
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
};

const main = () => {
    // initialize the apps state
    const observer: Observer = new Observer(observerData);

    // global url
    const url = new URL(window.location.href);

    // Экран приглашения раньше прятался императивно (`clearCta`), и только когда загрузка
    // уже началась: до этого React успевал его показать, и на доли секунды мигал пустой
    // «перетащите модель» поверх открывающейся сцены. Модель, названная в адресе, известна
    // здесь — задолго до первого рендера, так что просто не показываем его вовсе.
    if (url.searchParams.has('load') || url.searchParams.has('assetUrl') || url.searchParams.has('manifest')) {
        observer.set('ui.cta', false);
    }
    const perfParam = url.searchParams.get('perf');
    const perfEnabled = perfParam !== null && perfParam.toLowerCase() !== '0' && perfParam.toLowerCase() !== 'false';

    const parseBool = (key: string, defaultValue: boolean) => {
        const value = url.searchParams.get(key);
        if (value === null) return defaultValue;
        return !['0', 'false', 'off', 'no'].includes(value.toLowerCase());
    };

    const embedEnabled = parseBool('embed', false);
    const embedPresetParam = url.searchParams.get('ui');
    const embedPreset = embedPresetParam === 'compact' || embedPresetParam === 'minimal' || embedPresetParam === 'full' || embedPresetParam === 'none' ?
        embedPresetParam :
        'full';
    const embedDefaults = {
        full: { panel: true, poi: true, tour: true, measure: true, info: true, fragment: true, controls: true, hd: true, hdr: true, minimap: true, share: true, cameraMode: true, fullscreen: true, vr: true, fit: true, reset: true, animAutoplay: true, animControls: true },
        compact: { panel: false, poi: true, tour: true, measure: false, info: true, fragment: false, controls: true, hd: false, hdr: true, minimap: true, share: false, cameraMode: false, fullscreen: true, vr: true, fit: true, reset: true, animAutoplay: true, animControls: true },
        minimal: { panel: false, poi: true, tour: true, measure: false, info: false, fragment: false, controls: false, hd: false, hdr: false, minimap: false, share: false, cameraMode: false, fullscreen: true, vr: true, fit: false, reset: true, animAutoplay: true, animControls: false },
        none: { panel: false, poi: false, tour: false, measure: false, info: false, fragment: false, controls: false, hd: false, hdr: false, minimap: false, share: false, cameraMode: false, fullscreen: false, vr: false, fit: false, reset: false, animAutoplay: true, animControls: false }
    } as const;
    const embedConfig: NonNullable<ObserverData['ui']['embed']> = {
        enabled: embedEnabled,
        preset: embedPreset,
        autoplay: parseBool('autoplay', true),
        // Автозапуск анимации при загрузке и показ контроллера анимации — отдельные
        // флаги встройки (по умолчанию включены, чтобы не менять текущее поведение).
        animAutoplay: parseBool('animAutoplay', embedDefaults[embedPreset].animAutoplay),
        animControls: parseBool('animControls', embedDefaults[embedPreset].animControls),
        waiting: false,
        placeholderUrl: null,
        parentOrigin: url.searchParams.get('parentOrigin'),
        panel: parseBool('panel', embedDefaults[embedPreset].panel),
        poi: parseBool('poi', embedDefaults[embedPreset].poi),
        tour: parseBool('tour', embedDefaults[embedPreset].tour),
        measure: parseBool('measure', embedDefaults[embedPreset].measure),
        scaleBar: parseBool('scaleBar', false),
        info: parseBool('info', embedDefaults[embedPreset].info),
        fragment: parseBool('fragment', embedDefaults[embedPreset].fragment),
        controls: parseBool('controls', embedDefaults[embedPreset].controls),
        hd: parseBool('hd', embedDefaults[embedPreset].hd),
        hdr: parseBool('hdr', embedDefaults[embedPreset].hdr),
        minimap: parseBool('minimap', embedDefaults[embedPreset].minimap),
        share: parseBool('share', embedDefaults[embedPreset].share),
        cameraMode: parseBool('cameraMode', embedDefaults[embedPreset].cameraMode),
        fullscreen: parseBool('fullscreen', embedDefaults[embedPreset].fullscreen),
        vr: parseBool('vr', embedDefaults[embedPreset].vr),
        fit: parseBool('fit', embedDefaults[embedPreset].fit),
        reset: parseBool('reset', embedDefaults[embedPreset].reset),
        models: parseBool('models', embedPreset !== 'none')
    };
    const reservedQueryParams = new Set([
        'surface',
        'embed',
        'ui',
        'panel',
        'autoplay',
        'animAutoplay',
        'animControls',
        'poi',
        'tour',
        'measure',
        'scaleBar',
        'info',
        'modelInfo',
        'fragment',
        'controls',
        'hd',
        'hdr',
        'minimap',
        'share',
        'cameraMode',
        'fullscreen',
        'vr',
        'xrPrompt',
        'fit',
        'reset',
        'lang',
        'perf',
        'poster',
        'eager',
        'parentOrigin',
        'sceneView',
        'manifest',
        'representation',
        'models',
        'helpers'
    ]);

    const allowedQueryObserverKeys = new Set([
        'ui.active',
        'ui.cta',
        'ui.language',
        'camera.fov',
        'camera.tonemapping',
        'camera.pixelScale',
        'camera.multisample',
        'camera.sharpness',
        'camera.easu',
        'camera.taa',
        'camera.ssao',
        'camera.ssaoIntensity',
        'camera.ssaoRadius',
        'camera.haze',
        'camera.hazeDensity',
        'camera.splatBudget',
        'camera.autoDof',
        'camera.dofStrength',
        'camera.dofDistance',
        'camera.hq',
        'camera.mode',
        'camera.flySpeed',
        'camera.walkLookSpeed',
        'camera.tilesetLighting',
        'camera.walkHeight',
        'camera.surfacePivot',
        'camera.mouseButtonsInverted',
        'camera.pointerDevice',
        'camera.ortho',
        'camera.viewCube',
        'camera.hdrExposure',
        'camera.tilePriority',
        'camera.interiorRadius',
        'skybox.value',
        'skybox.exposure',
        'skybox.rotation',
        'skybox.background',
        'skybox.blur',
        'light.enabled',
        'light.intensity',
        'light.follow',
        'light.shadow',
        'shadowCatcher.enabled',
        'shadowCatcher.intensity',
        'shadowCatcher.heightOffset',
        'render.hq',
        'debug.stats',
        'debug.wireframe',
        'debug.bounds',
        'debug.axes',
        'debug.grid',
        'animation.playing',
        'animation.speed',
        'animation.loops',
        'animation.selectedTrack',
        'centerScene',
        'measure.unit',
        'measure.scaleBar'
    ]);

    initMaterials();

    basisInitialize({
        glueUrl: 'static/lib/basis/basis.wasm.js',
        wasmUrl: 'static/lib/basis/basis.wasm.wasm',
        fallbackUrl: 'static/lib/basis/basis.js',
        lazyInit: true
    });

    WasmModule.setConfig('DracoDecoderModule', {
        glueUrl: 'static/lib/draco/draco.wasm.js',
        wasmUrl: 'static/lib/draco/draco.wasm.wasm',
        fallbackUrl: 'static/lib/draco/draco.js'
    });

    const skyboxUrls = new Map(skyboxes.map(s => [s.label, `static/${s.url}`]));

    if (!url.searchParams.has('default')) {
        // handle options
        loadOptions(observer, 'uistate', skyboxUrls);

        let scheduled = false;
        const flushPreferences = () => {
            if (!scheduled) return;
            scheduled = false;
            saveOptions(observer, 'uistate');
        };
        observer.on('*:set', (key: string) => {
            if (/^camera\.(?:surfacePivot|mouseButtonsInverted|pointerDevice|tilePriority)$/.test(key)) saveNavigationCookie(observer);
            if (key.startsWith('theme.')) {
                scheduled = false;
                saveOptions(observer, 'uistate');
                return;
            }
            if (scheduled || !/^(?:camera|skybox|light|debug|shadowCatcher|measure|dimensionBox|theme|metadata|ui\.language)(?:\.|$)/.test(key)) return;
            if (/^(?:debug\.tile|camera\.(?:position|focus)(?:\.|$))/.test(key)) return;
            scheduled = true;
            queueMicrotask(flushPreferences);
        });
        window.addEventListener('pagehide', flushPreferences);
    }

    // One-time migration for browsers that persisted an earlier default.
    // Deliberately chosen custom colors remain untouched.
    try {
        const migrationKey = 'mv:theme-default-ff3300-v1';
        if (!window.localStorage.getItem(migrationKey)) {
            const color = observer.get('theme.primaryColor') as { r?: number; g?: number; b?: number } | undefined;
            const legacy = [136 / 255, 188 / 255, 232 / 255];
            const previousDefault = [200 / 255, 200 / 255, 200 / 255];
            const orangeDefault = [221 / 255, 111 / 255, 0];
            const heritageOrangeDefault = [238 / 255, 75 / 255, 24 / 255];
            const channels = [Number(color?.r), Number(color?.g), Number(color?.b)];
            if ([legacy, previousDefault, orangeDefault, heritageOrangeDefault].some(candidate => channels.every((channel, index) => Math.abs(channel - candidate[index]) < 1e-6))) {
                observer.set('theme.primaryColor', { ...DEFAULT_THEME_COLOR });
            }
            window.localStorage.setItem(migrationKey, '1');
        }
    } catch { /* storage unavailable */ }

    applyThemeColor(observer.get('theme.primaryColor'));
    observer.on('theme.primaryColor:set', (color: unknown) => applyThemeColor(color));

    observer.set('ui.embed', embedConfig);

    // Подогреваем иконки панели только там, где панель показывают. Условие то же, по
    // которому её рендерит интерфейс (см. `showLeftPanel` в src/ui/index.tsx).
    if (!(embedConfig.enabled && !embedConfig.panel)) {
        warmPanelIcons();
    }
    if (embedConfig.enabled) {
        observer.set('ui.active', null);
        if (!embedConfig.measure) {
            observer.set('measure.enabled', false);
        }
        if (!embedConfig.poi) {
            observer.set('poi.enabled', false);
        }
    }

    const forcedLang = url.searchParams.get('lang');
    if (forcedLang === 'en' || forcedLang === 'ru' || forcedLang === 'zh') {
        observer.set('ui.language', forcedLang);
    }

    // Graphics backend selection. The requested backend is a device-local preference
    // (URL param > localStorage > 'auto'), never read from the model settings JSON.
    // Set it BEFORE initializeUI so the React state's initial snapshot reflects the real
    // preference (the UI's '*:set' bridge would otherwise miss a set fired mid-mount).
    // `createGraphicsDevice` appends its own WebGL2/null fallbacks to whatever we request,
    // so an unsupported or failing WebGPU device degrades to WebGL2 instead of rejecting.
    //
    // - 'auto' / 'webgpu' → request WebGPU first (WebGL2 fallback is automatic).
    // - 'webgl'           → force WebGL 2 (diagnostics / driver workarounds / render comparison).
    const requestedBackend = resolveRequestedBackend(url);
    observer.set('runtime.requestedBackend', requestedBackend);

    // create react ui
    initializeUI(observer);

    document.addEventListener('fullscreenchange', () => {
        observer.set('ui.fullscreen', !!document.fullscreenElement);
    });

    // create the canvas
    const canvas = document.getElementById('application-canvas') as HTMLCanvasElement;

    // В `runtime.requestedBackend` остаётся ВЫБОР пользователя — его показывает
    // переключатель. Здесь же решается, что просить у браузера на самом деле: в Firefox
    // «авто» означает WebGL 2, кроме сцен со сплатами (см. `resolveEffectiveBackend`).
    // Что в итоге стартовало, видно в `runtime.activeDeviceType`.
    const effectiveBackend = resolveEffectiveBackend(url, requestedBackend);
    const forceWebGL = effectiveBackend === 'webgl';

    // Official PlayCanvas 2.21 WebXR MSAA pipeline: PlayCanvas keeps XRWebGLLayer single-sampled
    // and resolves its own 4x MSAA backBuffer (with 32-bit float depth) into the XR framebuffer
    // when BOTH `antialias: true` and `depth: true` are enabled on the device. Desktop keeps
    // `false/false` because desktop renders into its own multisampled `viewer-rt`.
    const isXrHeadset = /OculusBrowser|Quest|MetaQuest|PicoBrowser|Wolvic/i.test(navigator.userAgent);

    // create the graphics device
    createGraphicsDevice(canvas, {
        deviceTypes: forceWebGL ? [DEVICETYPE_WEBGL2] : [DEVICETYPE_WEBGPU],
        antialias: isXrHeadset,
        depth: isXrHeadset,
        stencil: false,
        powerPreference: 'high-performance'
    }).then((device) => {
        observer.set('runtime.activeDeviceType', device.deviceType);
        // Device started fine — clear any prior fallback-recovery guard.
        try {
            window.sessionStorage?.removeItem('mv:backend-recovered');
        } catch { /* ignore */ }

        // create viewer instance
        const viewer = new Viewer(canvas, device, observer, skyboxUrls);

        // make available globally
        window.viewer = viewer;
        viewer.setPerfEnabled(perfEnabled);

        // one-time backend report (alongside the version banner above; never per frame)
        console.log(`Graphics backend: ${viewer.graphicsBackend === 'webgpu' ? 'WebGPU' : 'WebGL 2'}`);

        window.addEventListener('beforeunload', () => {
            viewer?.destroy?.();
        });

        // Если хост прислал `focus-poi`/`open-poi` до того, как асинхронно догрузился
        // тур Геоскана или внешний settings.json, буферизуем запрос и выполняем его
        // сразу при наполнении `poi.list`.
        let pendingPoiFocus: { id: string; number: number | null } | null = null;
        let helpersVisibilityExplicit = false;

        const tryResolveAndFocusPoi = (id: string, number: number | null): boolean => {
            let list: Array<{ id?: string; number?: number; trigger?: boolean; layerType?: string; shape?: unknown }> = [];
            try {
                const parsed = JSON.parse(String(observer.get('poi.list') ?? '[]'));
                if (Array.isArray(parsed)) list = parsed;
            } catch { /* ignore */ }

            // Приоритет — навигация по НОМЕРУ тура (хост знает номер, но не
            // внутренний id модели). Ищем среди обычных точек тура (триггеры и
            // векторные слои Геоскана в тур не входят). id — фолбэк.
            if (number !== null) {
                const entry = list.find(p => !p.trigger && p.layerType !== 'vector' && !p.shape && p.number === number);
                if (entry?.id) {
                    viewer.focusPoi(entry.id);
                    return true;
                }
            }
            if (id) {
                const entry = list.find(p => p.id === id);
                if (entry?.id) {
                    viewer.focusPoi(entry.id);
                    return true;
                }
            }
            return false;
        };

        observer.on('poi.list:set', () => {
            if (!pendingPoiFocus) return;
            const { id, number } = pendingPoiFocus;
            if (tryResolveAndFocusPoi(id, number)) {
                pendingPoiFocus = null;
            }
        });

        window.addEventListener('message', (event: MessageEvent) => {
            if (!isTrustedViewerMessage(event)) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;

            function resolveTime(data: { time?: number; frame?: number; fps?: number }): number | null {
                if (typeof data.time === 'number') return data.time;
                if (typeof data.frame === 'number') {
                    const fps = typeof data.fps === 'number' && data.fps > 0 ? data.fps : 24;
                    return data.frame / fps;
                }
                return null;
            }

            const getActiveAnimationDuration = () => {
                let duration = 0;
                viewer.entities.forEach((e) => {
                    const d = e.anim?.baseLayer?.activeStateDuration;
                    if (d) duration = d;
                });
                return duration;
            };

            const setAnimationClip = (clip: unknown) => {
                if (typeof clip === 'string') {
                    observer.set('animation.selectedTrack', clip);
                }
            };

            const seekAnimationToTime = (time: number) => {
                const duration = getActiveAnimationDuration();
                if (duration > 0) {
                    viewer.setAnimationProgress(time / duration);
                    return true;
                }
                return false;
            };

            const parseHelper = (raw: unknown) => {
                if (!raw || typeof raw !== 'object') return null;
                const helper = raw as {
                    id?: unknown;
                    name?: unknown;
                    type?: unknown;
                    group?: unknown;
                    color?: unknown;
                    icon?: unknown;
                    editable?: unknown;
                    value?: unknown;
                    status?: unknown;
                    smoothingMs?: unknown;
                    trailLength?: unknown;
                    meta?: unknown;
                    position?: { x?: unknown; y?: unknown; z?: unknown } | unknown;
                    geo?: { lat?: unknown; lon?: unknown; alt?: unknown } | unknown;
                };
                const id = typeof helper.id === 'string' ? helper.id : '';
                if (!id) return null;

                let position: [number, number, number] = [Number.NaN, Number.NaN, Number.NaN];
                let hasValidPosition = false;
                if (helper.position && typeof helper.position === 'object') {
                    const p = helper.position as { x?: unknown; y?: unknown; z?: unknown };
                    const x = Number(p.x);
                    const y = Number(p.y);
                    const z = Number(p.z);
                    if ([x, y, z].every(Number.isFinite)) {
                        position = [x, y, z];
                        hasValidPosition = true;
                    }
                }

                let geo: { lat: number; lon: number; alt?: number } | undefined;
                if (helper.geo && typeof helper.geo === 'object') {
                    const g = helper.geo as { lat?: unknown; lon?: unknown; alt?: unknown };
                    const lat = Number(g.lat);
                    const lon = Number(g.lon);
                    const alt = g.alt !== undefined && g.alt !== null ? Number(g.alt) : undefined;
                    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                        geo = { lat, lon, ...(alt !== undefined && Number.isFinite(alt) ? { alt } : {}) };
                    }
                }

                if (!hasValidPosition && !geo) return null;

                const rawValue = helper.value;
                const value = (typeof rawValue === 'string' || typeof rawValue === 'number') ?
                    String(rawValue).trim().slice(0, 64) :
                    undefined;
                const status: 'normal' | 'ok' | 'warn' | 'alarm' | undefined =
                    helper.status === 'ok' || helper.status === 'warn' || helper.status === 'alarm' ?
                        helper.status :
                        (helper.status === 'normal' ? 'normal' : undefined);
                const smoothingMs = typeof helper.smoothingMs === 'number' && Number.isFinite(helper.smoothingMs) ?
                    helper.smoothingMs :
                    undefined;
                const trailLength = typeof helper.trailLength === 'number' && Number.isFinite(helper.trailLength) ?
                    helper.trailLength :
                    undefined;
                const meta = helper.meta && typeof helper.meta === 'object' && !Array.isArray(helper.meta) ?
                    helper.meta as Record<string, unknown> :
                    undefined;

                return {
                    id,
                    name: typeof helper.name === 'string' ? helper.name : id,
                    type: typeof helper.type === 'string' ? helper.type : undefined,
                    group: typeof helper.group === 'string' ? helper.group : undefined,
                    color: typeof helper.color === 'string' ? helper.color : undefined,
                    icon: typeof helper.icon === 'string' ? helper.icon : undefined,
                    editable: typeof helper.editable === 'boolean' ? helper.editable : undefined,
                    value,
                    status,
                    smoothingMs,
                    trailLength,
                    meta,
                    geo,
                    position
                };
            };

            switch (data.type) {
                case 'focus-poi':
                case 'open-poi': {
                    const id = typeof data.id === 'string' ? data.id : '';
                    const number = typeof data.number === 'number' ? data.number : null;
                    pendingPoiFocus = null;
                    if (!tryResolveAndFocusPoi(id, number) && (number !== null || id)) {
                        pendingPoiFocus = { id, number };
                    }
                    break;
                }
                case 'clear-poi': {
                    pendingPoiFocus = null;
                    viewer.clearFocusedPoi();
                    break;
                }
                case 'focus-system': {
                    // Реакция зоны-триггера на ноту: ПУЛЬС маркера по системному имени
                    // (напр. «C#4»), без перелёта камеры — чтобы зона «мигала» в такт игре.
                    const name = typeof data.systemName === 'string' ? data.systemName : '';
                    if (name) {
                        try {
                            const list = JSON.parse(String(observer.get('poi.list') ?? '[]'));
                            const entry = Array.isArray(list) ?
                                list.find((p: { systemName?: string }) => p.systemName === name) :
                                null;
                            if (entry?.id) viewer.pulsePoi(entry.id);
                        } catch { /* ignore */ }
                    }
                    break;
                }
                case 'set-trigger-note': {
                    // Хост (наша клавиатура/MIDI) прислал ноту → присваиваем её
                    // ВЫДЕЛЕННОЙ точке (poi.activeId) и делаем её триггером.
                    const note = typeof data.note === 'string' ? data.note.trim() : '';
                    const activeId = String(observer.get('poi.activeId') ?? '');
                    if (note && activeId) {
                        viewer.updatePoiSystemName(activeId, note);
                        viewer.updatePoiTrigger(activeId, true);
                        // Сообщаем хосту результат (для подсветки/подтверждения).
                        postToViewerParent({ type: 'trigger-note-set', id: activeId, note });
                    }
                    break;
                }
                case 'next-poi': {
                    viewer.focusNextPoi();
                    break;
                }
                case 'prev-poi': {
                    viewer.focusPrevPoi();
                    break;
                }
                case 'seek-animation': {
                    setAnimationClip(data.clip);
                    const time = resolveTime(data);
                    if (time === null) break;
                    const wasPlaying = !!observer.get('animation.playing');
                    if (seekAnimationToTime(time) && wasPlaying) {
                        viewer.play();
                    }
                    break;
                }
                case 'play-animation': {
                    setAnimationClip(data.clip);
                    const duration = getActiveAnimationDuration();
                    const time = resolveTime(data);
                    if (time !== null) {
                        seekAnimationToTime(time);
                    }
                    // Автостоп по кадру 'to' (в секунды через fps, по умолчанию 24).
                    // Зажимаем по длительности клипа: кадр за пределами клипа → стоп в конце.
                    let stopTime: number | null = null;
                    if (typeof data.to === 'number') {
                        const fps = typeof data.fps === 'number' && data.fps > 0 ? data.fps : 24;
                        stopTime = data.to / fps;
                        if (duration > 0) stopTime = Math.min(stopTime, duration);
                    }
                    viewer.play();
                    // Ставим ПОСЛЕ play()/seek: seek снимает автостоп, play() его не трогает.
                    viewer.setAnimationStopTime(stopTime);
                    break;
                }
                case 'pause-animation': {
                    viewer.stop();
                    break;
                }
                case 'freeze-animation': {
                    setAnimationClip(data.clip);
                    const time = resolveTime(data);
                    if (time === null) break;
                    seekAnimationToTime(time);
                    break;
                }
                case 'microphone:move': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    observer.set('helpers.visible', true);
                    observer.set('helpers.group', 'mic');
                    const id = typeof data.id === 'string' ? data.id : '';
                    const name = typeof data.name === 'string' ? data.name : '';
                    const position = data.position && typeof data.position === 'object' ?
                        { x: Number(data.position.x), y: Number(data.position.y), z: Number(data.position.z) } :
                        null;
                    if (id && position && Number.isFinite(position.x) && Number.isFinite(position.y) && Number.isFinite(position.z)) {
                        viewer.moveMicrophone(id, name, position);
                    }
                    break;
                }
                case 'microphone:clear': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    viewer.clearMicrophones();
                    break;
                }
                case 'helper:set':
                case 'marker:set': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    const helper = parseHelper(data.helper ?? data.marker ?? data);
                    if (helper) {
                        if ((!helpersVisibilityExplicit && data.visible !== false) || data.visible === true) {
                            if (!observer.get('helpers.visible')) observer.set('helpers.visible', true);
                        }
                        viewer.setHelper(helper);
                    }
                    break;
                }
                case 'helper:set-many':
                case 'marker:set-many': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    const list: unknown[] = Array.isArray(data.helpers) ? data.helpers : (Array.isArray(data.markers) ? data.markers : []);
                    const helpers = list.map(parseHelper).filter((h): h is NonNullable<ReturnType<typeof parseHelper>> => h !== null);
                    if (helpers.length > 0 && ((!helpersVisibilityExplicit && data.visible !== false) || data.visible === true)) {
                        if (!observer.get('helpers.visible')) observer.set('helpers.visible', true);
                    }
                    viewer.setHelpers(helpers);
                    break;
                }
                case 'helper:clear':
                case 'marker:clear': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    viewer.clearHelpers(typeof data.group === 'string' ? data.group : undefined);
                    break;
                }
                case 'helper:visibility':
                case 'marker:visibility': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    helpersVisibilityExplicit = true;
                    observer.set('helpers.visible', !!data.visible);
                    if (typeof data.group === 'string') observer.set('helpers.group', data.group);
                    break;
                }
                case 'helper:editable':
                case 'marker:editable': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    observer.set('helpers.editable', !!data.editable);
                    if (data.editable) {
                        observer.set('helpers.visible', true);
                        observer.set('debug.alignmentTarget', 'helper');
                        observer.set('debug.alignmentGizmoMode', 'move');
                    }
                    break;
                }
                case 'helper:focus':
                case 'marker:focus': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    const id = typeof data.id === 'string' ? data.id : '';
                    const distance = typeof data.distance === 'number' ? data.distance : undefined;
                    const duration = typeof data.duration === 'number' ? data.duration : undefined;
                    if (id) viewer.focusHelper(id, distance, duration);
                    break;
                }
                case 'helper:follow':
                case 'marker:follow': {
                    if (!isHelpersMessagingAllowed(url.searchParams)) break;
                    const id = typeof data.id === 'string' ? data.id : null;
                    viewer.followHelper(id);
                    break;
                }
                default:
                    break;
            }
        });

        observer.on('poi.activeId:set', (activeId: string) => {
            const poiListRaw = observer.get('poi.list');
            let poiList: Array<{ id: string; number: number; title?: string; description?: string; color?: string; trigger?: boolean; systemName?: string }> = [];
            try {
                const parsed = JSON.parse(String(poiListRaw ?? '[]'));
                poiList = Array.isArray(parsed) ? parsed : [];
            } catch {
                poiList = [];
            }

            if (activeId) {
                const poi = poiList.find(entry => entry.id === activeId);
                // playing=true → переключение пришло от плеера тура. Хост по этому
                // флагу НЕ перематывает текст к точке (иначе тур постоянно уводит
                // страницу от окна модели), а только подсвечивает её.
                const tourPlaying = !!observer.get('poi.playing');
                postToViewerParent({
                    type: 'poi-selected',
                    id: activeId,
                    number: poi?.number ?? null,
                    title: poi?.title ?? null,
                    description: poi?.description ?? null,
                    color: poi?.color ?? null,
                    trigger: poi?.trigger ?? false,
                    systemName: poi?.systemName ?? null,
                    tour: tourPlaying
                });
            } else {
                postToViewerParent({
                    type: 'poi-cleared'
                });
            }
        });

        // Каждый клик по точке-триггеру (даже повторный по той же).
        observer.on('poi.triggerHit:set', (raw: string) => {
            try {
                const hit = JSON.parse(String(raw || '{}'));
                if (!hit || !hit.id) return;
                // Анимацию точки плеер играет САМ — диапазон пришёл в самом хите.
                // Не зависим от внешнего хоста: работает в редакторе и автономно.
                if (hit.animClip || hit.animFrom != null || hit.animTo != null) {
                    const msg: Record<string, unknown> = { type: 'play-animation' };
                    if (hit.animClip) msg.clip = hit.animClip;
                    if (hit.animFrom != null) msg.frame = hit.animFrom;
                    if (hit.animTo != null) msg.to = hit.animTo;
                    if (hit.animFps != null) msg.fps = hit.animFps;
                    window.postMessage(msg, window.location.origin);
                }
                // Хосту — только нота сэмплера (звук живёт на стороне сайта).
                // systemName необязателен: триггер может быть чисто анимационным.
                postToViewerParent({
                    type: 'poi-selected',
                    id: hit.id,
                    trigger: true,
                    systemName: hit.systemName || null
                });
            } catch { /* ignore */ }
        });

        observer.on('animation.progress:set', (progress: number) => {
            if (viewer.suppressAnimationProgressUpdate) return;
            let duration = 0;
            viewer.entities.forEach((e) => {
                const d = e.anim?.baseLayer?.activeStateDuration;
                if (d) duration = d;
            });
            const clip = observer.get('animation.selectedTrack') ?? null;
            const fps = 24;
            const time = progress * duration;
            postToViewerParent({
                type: 'animation-time',
                clip,
                time,
                frame: Math.round(time * fps),
                fps,
                duration,
                progress
            });
        });

        // get list of files, decode them
        const files: ViewerFile[] = [];

        // handle OS-based file association in PWA mode
        const promises: Promise<any>[] = [];
        if ('launchQueue' in window) {
            window.launchQueue.setConsumer((launchParams: LaunchParams) => {
                for (const fileHandle of launchParams.files) {
                    promises.push(
                        fileHandle.getFile().then((file) => {
                            files.push({ url: URL.createObjectURL(file), filename: file.name, sizeBytes: file.size, blob: file });
                        })
                    );
                }
            });
        }

        // handle search params
        for (const [key, value] of url.searchParams) {
            switch (key) {
                case 'load':
                case 'assetUrl': {
                    const loadUrl = safeDecodeURIComponent(value);
                    const parsedUrl = parseAllowedModelUrl(loadUrl, window.location.href, false);
                    if (parsedUrl) {
                        files.push({ url: parsedUrl.href, filename: loadUrl });
                    }
                    break;
                }
                case 'id':
                case 'efkId': {
                    // Невидимый идентификатор для связи файла с записью инструмента
                    // на портале. UI не показывает — метаданные живут на портале.
                    if (value) observer.set('metadata.identifier', value);
                    break;
                }
                case 'cameraPosition': {
                    const pos = value.split(',').map(Number);
                    if (pos.length === 3 && pos.every(Number.isFinite)) {
                        viewer.initialCameraPosition = new Vec3(pos);
                    }
                    break;
                }
                case 'sceneView': {
                    viewer.initialEmbedSceneView = parseEmbedSceneView(value);
                    break;
                }
                case 'cameraFocus': {
                    const pos = value.split(',').map(Number);
                    if (pos.length === 3 && pos.every(Number.isFinite)) {
                        viewer.initialCameraFocus = new Vec3(pos);
                    }
                    break;
                }
                case 'dummyWebGPU': {
                    if (typeof __IS_RELEASE_BUILD__ === 'boolean' && !__IS_RELEASE_BUILD__) {
                        const dummy = new DummyWebGPU(viewer.app);
                    }
                    break;
                }
                default: {
                    if (reservedQueryParams.has(key) || !allowedQueryObserverKeys.has(key)) {
                        break;
                    }
                    if (observer.has(key)) {
                        switch (typeof observer.get(key)) {
                            case 'boolean':
                                observer.set(key, value.toLowerCase() === 'true');
                                break;
                            case 'number': {
                                const num = Number(value);
                                if (Number.isFinite(num)) observer.set(key, key === 'camera.dofDistance' ? focusDistanceLimit(num) : num);
                                break;
                            }
                            default:
                                observer.set(key, safeDecodeURIComponent(value));
                                break;
                        }
                    }
                    break;
                }
            }
        }

        Promise.all(promises).then(async () => {
            const manifest = url.searchParams.get('manifest');
            const parsedManifest = manifest ? parseAllowedModelUrl(manifest, url.href, false) : null;
            const safePosterUrl = parseSafeHttpUrl(url.searchParams.get('poster'), url.href)?.href ?? null;
            if (parsedManifest) {
                const start = () => viewer.loadRepresentationManifest(parsedManifest.href, url.searchParams.get('representation') ?? undefined);
                if (embedConfig.enabled && !embedConfig.autoplay) {
                    observer.set('ui.embed.placeholderUrl', safePosterUrl);
                    observer.set('ui.embed.waiting', true);
                    window.startEmbedPlayback = () => {
                        observer.set('ui.embed.waiting', false);
                        window.startEmbedPlayback = undefined;
                        start();
                    };
                } else if (embedConfig.enabled && !url.searchParams.has('eager')) whenPainted(start);
                else start();
            } else if (files.length > 0) {
                // Заставка-заглушка: приоритет — явный ?poster= (ручной/авто URL с
                // хоста), иначе ищем по имени файла модели (model.png рядом).
                const placeholder: Promise<string | null> = safePosterUrl ?
                    Promise.resolve(safePosterUrl) :
                    (embedConfig.enabled ? findEmbedPlaceholder(files) : Promise.resolve(null));
                if (embedConfig.enabled && !embedConfig.autoplay) {
                    // Здесь заставка — это ровно то, что зритель видит до клика, поэтому её
                    // дожидаемся: иначе экран ожидания успеет мигнуть пустотой.
                    observer.set('ui.embed.placeholderUrl', await placeholder);
                    observer.set('ui.embed.waiting', true);
                    window.startEmbedPlayback = () => {
                        observer.set('ui.embed.waiting', false);
                        window.startEmbedPlayback = undefined;
                        viewer.loadFiles(files);
                    };
                } else {
                    // А здесь заставка — лишь подложка под индикатором загрузки, и держать
                    // ради неё скачивание модели незачем: ставим её, когда найдётся.
                    placeholder.then(found => observer.set('ui.embed.placeholderUrl', found))
                    .catch(() => observer.set('ui.embed.placeholderUrl', null));
                    // Ждать кадров имеет смысл только во встройке: полноэкранный вьюер
                    // виден всегда, и откладывать его загрузку в фоновой вкладке значило
                    // бы менять поведение без нужды. `?eager=1` снимает отсрочку — на
                    // случай, если хост показывает встройку способом, который мы не учли.
                    if (embedConfig.enabled && !url.searchParams.has('eager')) {
                        whenPainted(() => viewer.loadFiles(files));
                    } else {
                        viewer.loadFiles(files);
                    }
                }
            }
        });
    }).catch((err) => {
        // `createGraphicsDevice` normally degrades to WebGL2/null instead of rejecting, so a
        // rejection here means even the fallback failed. If a manual backend override was in
        // effect, drop it and reload once into Auto so the user is never left on a blank screen.
        // The sessionStorage guard prevents a reload loop if Auto also fails.
        console.error('Failed to create graphics device:', err);
        const alreadyRecovered = (() => {
            try {
                return window.sessionStorage?.getItem('mv:backend-recovered') === '1';
            } catch {
                return false;
            }
        })();
        if (requestedBackend !== 'auto' && !alreadyRecovered) {
            persistRequestedBackend('auto');
            try {
                window.sessionStorage?.setItem('mv:backend-recovered', '1');
            } catch { /* ignore */ }
            const recovered = withoutBackendOverride(url);
            if (recovered.href === window.location.href) window.location.reload();
            else window.location.assign(recovered.href);
        }
    });
};

// start main
main();
