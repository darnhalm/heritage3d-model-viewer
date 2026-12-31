export interface MorphTargetData {
    name: string,
    targetIndex: number,
    weight?: number
}

export interface File {
    url: string,
    filename?: string,
    sizeBytes?: number,
    /** Original local file, retained for seekable archive readers such as 3TZ. */
    blob?: Blob,
    /** Range requests for public projects whose backing archive URL is refreshed server-side. */
    /** Internal stable range endpoint; the public project URL remains the scene source. */
    resourceUrl?: string,
    resourceVersion?: string,
    loadSignal?: AbortSignal,
    geoscanType?: 'CESIUM_TILES_3TZ' | 'CESIUM_TILES' | 'COPC_LAZ' | 'RASTER_MAP_COG',
    geoscanProjectName?: string,
    geoscanInitialCamera?: { position: [number, number, number]; direction: [number, number, number]; up: [number, number, number] },
    geoscanLocalCoordinates?: boolean,
    archiveFetch?: (input: string, init?: Parameters<typeof fetch>[1]) => Promise<Response>
}

export interface Option {
    v: string | number | null,
    t: string
}

export interface HierarchyNode {
    name: string,
    path: string,
    children: Array<HierarchyNode>
}

export interface SceneCamera {
    name: string,
    path: string
}

export interface ObserverData {
    theme: {
        primaryColor: {
            r: number,
            g: number,
            b: number
        }
    },
    ui: {
        fullscreen: boolean,
        active?: string,
        walkPlacement?: boolean,
        poiMarkersVisible: boolean,
        spinner: boolean,
        loadProgress?: number,
        /** Показывать ли экран «перетащите модель»: он для пустого плеера. */
        cta?: boolean,
        loadingBackgroundReady?: boolean,
        error?: string,
        warnings?: string[],
        language?: 'en' | 'ru' | 'zh',
        embed?: {
            enabled: boolean,
            preset: 'full' | 'compact' | 'minimal' | 'none',
            autoplay: boolean,
            animAutoplay: boolean,
            animControls: boolean,
            waiting?: boolean,
            placeholderUrl?: string | null,
            parentOrigin?: string | null,
            models?: boolean,
            panel: boolean,
            poi: boolean,
            tour: boolean,
            measure: boolean,
            /** Show the viewport scale bar in an embed independently of the measurement panel. */
            scaleBar?: boolean,
            info: boolean,
            fragment: boolean,
            controls: boolean,
            hd: boolean,
            hdr?: boolean,
            minimap?: boolean,
            share: boolean,
            cameraMode: boolean,
            fullscreen: boolean,
            vr?: boolean,
            fit: boolean,
            reset: boolean
        }
    },
    camera: {
        hdrExposure?: number,
        fov: number,
        tonemapping: string,
        pixelScale: number,
        multisampleSupported: boolean,
        multisample: boolean,
        /** Сила резкости RCAS: 0 выключает фильтр, 1 — полная сила алгоритма. */
        sharpness?: number,
        /** Растягивать кадр через EASU; выключение возвращает билинейную выборку. */
        easu?: boolean,
        /** Temporal anti-aliasing из CameraFrame. */
        taa?: boolean,
        /** Screen-space ambient occlusion из CameraFrame. */
        ssao?: boolean,
        /** Сила SSAO. */
        ssaoIntensity?: number,
        /** Радиус выборки SSAO в экранном пространстве. */
        ssaoRadius?: number,
        /** Атмосферная дымка по расстоянию (FOG_EXP2). */
        haze?: boolean,
        /** Нормализованная плотность дымки (0..1, масштабируется по размеру сцены). */
        hazeDensity?: number,
        /** Цвет дымки в диапазоне 0..1. */
        hazeColor?: { r: number, g: number, b: number },
        /** Бюджет сплатов для стриминговых LOD-сцен в миллионах (0.5..6). */
        splatBudget?: number,
        /** Autofocus blur for close surface inspection, disabled during walking. */
        autoDof?: boolean,
        dofStrength?: number,
        dofDistance?: number,
        /** Имя загруженной LUT; сама локальная текстура в settings JSON не сохраняется. */
        colorLutName?: string,
        /** Сила применения LUT. */
        colorLutIntensity?: number,
    /** `strip` — прежняя восьмибитная полоса PNG, `cube` — проявочная таблица. */
    colorLutKind?: 'strip' | 'cube',
    /** Кодирование линейного значения перед обращением к сетке. */
    colorLutShaper?: 'linear' | 'acescct' | 'slog3' | 'cineon',
    /** Пространство выхода сетки: экранное заменяет тональное преобразование. */
    colorLutOutput?: 'display' | 'linear',
        /** Понижать разрешение сцены, пока камера движется. */
        dynamicScale?: boolean,
        /** Что грузить первым при обходе тайлов (`walk` — ручной интерьер, `auto` — авто-интерьер по лучам). */
        tilePriority?: 'default' | 'foveated' | 'cursor' | 'surface' | 'walk' | 'auto',
        /** Радиус сферы предзагрузки вокруг камеры в режиме просмотра интерьеров (м). */
        interiorRadius?: number,
        /** Задавать пределы расстояния вручную, а не от габаритов сцены. */
        distanceLimitsManual?: boolean,
        /** Показывать 3D-хелпер ближнего и дальнего пределов расстояния вокруг точки фокуса. */
        distanceLimitsHelper?: boolean,
        /** Ближний предел расстояния до точки вращения. */
        distanceMin?: number,
        /** Дальний предел расстояния до точки вращения. */
        distanceMax?: number,
        hq: boolean,
        mode: 'orbit' | 'fly' | 'walk' | '2d',
        flySpeed: number,
        /** Look rotation multiplier used only while walking. */
        walkLookSpeed?: number,
        /** Auto treats Geoscan as baked photogrammetry and keeps other tilesets as authored. */
        tilesetLighting?: 'auto' | 'unlit' | 'lit' | 'source',
        /** Walking eye-height preset, converted using the measurement scene scale. */
        walkHeight?: 'short' | 'average' | 'tall',
        /** Orbit around the model surface under the initial drag point. */
        surfacePivot?: boolean,
        /** Swap the orbit and pan assignments of the left and right mouse buttons. */
        mouseButtonsInverted?: boolean,
        /** Источник колеса: `auto` определяет сам, иначе принудительно мышь или трекпад. */
        pointerDevice?: 'auto' | 'mouse' | 'trackpad',
        position?: [number, number, number] | null,
        focus?: [number, number, number] | null,
        /** Проекция камеры ортогональна. */
        ortho?: boolean,
        /** Показан ли навигационный куб (и рядом с ним переключатель проекции). */
        viewCube?: boolean
    },
    skybox: {
        value: string,
        options: string,
        exposure: number,
        rotation: number,
        background: 'Solid Color' | 'Infinite Sphere' | 'Projective Dome' | 'Projective Box',
        backgroundColor: {
            r: number,
            g: number,
            b: number
        },
        blur: number,
        domeProjection: {
            domeRadius: number,
            tripodOffset: number
        }
    },
    light: {
        enabled: boolean,
        color: {
            r: number,
            g: number,
            b: number
        },
        intensity: number,
        follow: boolean,
        shadow: boolean
    },
    shadowCatcher: {
        enabled: boolean,
        intensity: number,
        heightOffset: number
    },
    debug: {
        renderMode: 'default' | 'clay' | 'albedo' | 'opacity' | 'worldNormal' | 'specularity' | 'gloss' | 'metalness' | 'ao' | 'emission' | 'lighting' | 'uv0' | 'uv_checker',
        stats: boolean,
        wireframe: boolean,
        wireframeColor: {
            r: number,
            g: number,
            b: number
        },
        bounds: boolean,
        skeleton: boolean,
        axes: boolean,
        grid: boolean,
        alignmentMode?: boolean,
        alignmentGizmoMode?: 'move' | 'rotate' | 'resize',
        alignmentTarget?: 'model' | 'helper' | 'box' | 'pivot',
        normals: number,
        uvCheckerScale: number,
        selectedUvSet: number,
        withTextureOnly: boolean,
        texelDensityHeatmap?: boolean,
        /** Отладочный оверлей тайлов: OBB активных тайлов + живой HUD. */
        tileDebug?: boolean,
        /** Раскраска OBB: по состоянию загрузки или по глубине LOD. */
        tileDebugMode?: 'lod' | 'resolution' | 'quality',
        /** Отметка на истории загрузки: показывать первые N доехавших тайлов; -1 — выключено. */
        tileReplay?: number,
        /** Толщина контурных лент тайлов; 2 соответствует исходному размеру. */
        tileLineThickness?: number,
        /** Единый цвет каркаса или текущая шахматная схема. */
        tileLineStyle?: 'solid' | 'checker',
        /** Полупрозрачная заливка OBB в шахматном режиме. */
        tileCheckerFill?: boolean,
        /** Режим клика по поверхности для выбора и инспекции тайла. */
        tilePick?: boolean,
        /** Показывать номера порядка загрузки в центрах тайлов. */
        tileOrderLabels?: boolean,
        /** Нумеровать порядок загрузки внутри каждого уровня детализации, а не сквозь весь набор. */
        tileOrderPerLod?: boolean,
        /** Показывать в центрах тайлов их идентификаторы вместо порядка загрузки. */
        tileIdLabels?: boolean,
        /** Показывать только контент выбранного кликом тайла. */
        tileIsolatePick?: boolean,
        /** Заморозка отбора: LOD считается от камеры на момент заморозки. */
        tileFreeze?: boolean,
        /** Идёт ли запись нового эпизода истории загрузки тайлов. */
        tileRecording?: boolean,
        /** Пауза загрузки тайлов; после снятия очередь продолжает работу. */
        tilePaused?: boolean,
        /** Зажим уровня LOD: показывать не глубже выбранной глубины. */
        tileLodLock?: boolean,
        /** Выбранная глубина LOD при зажиме. */
        tileLodLevel?: number,
        /** Раскрашивать потоковый GSplat по реально выбранному движком LOD. */
        /** Красить блоки тайлсета в цвет их уровня детализации. */
        tileLodColor?: boolean,
        gsplatLodColor?: boolean,
        /** Показывать границы leaf-узлов spatial LOD и диагностический HUD. */
        gsplatNodeBounds?: boolean,
        /** Цвет границ GSplat-узлов: состояние стриминга или текущий LOD. */
        gsplatDebugMode?: 'state' | 'lod',
        /** Заморозить камеру, по которой движок выбирает spatial LOD. */
        gsplatFreeze?: boolean,
        /** Не запускать новые GSplat-загрузки; уже идущие запросы завершаются. */
        gsplatPaused?: boolean,
        /** Идёт запись истории стриминга spatial LOD сплатов. */
        gsplatRecording?: boolean,
        /** Показывать порядок загрузки spatial-узлов сплатов. */
        gsplatOrderLabels?: boolean,
        /** Нумеровать spatial-узлы заново внутри каждого LOD. */
        gsplatOrderPerLod?: boolean,
        /** Показывать ID spatial-узлов сплатов. */
        gsplatIdLabels?: boolean,
        /** Режим выбора отдельного spatial-узла кликом. */
        gsplatPick?: boolean,
        /** Изолировать конкретный уровень spatial LOD сплатов. */
        gsplatLodLock?: boolean,
        /** Выбранный уровень spatial LOD сплатов (0 = самый детальный). */
        gsplatLodLevel?: number
    },
    animation: {
        playing: boolean,
        speed: number,
        transition: number,
        loops: number,
        list: string,
        progress: number,
        selectedTrack: string
    },
    scene: {
        urls: string[],
        filenames: string[],
        /** Человекочитаемое название проекта (напр. из Geoscan Cloud projectInfo.name). */
        projectName?: string,
        // Постоянный глобально уникальный идентификатор цифрового двойника.
        // Read-only: назначается согласованным источником сайта/API, не генерируется
        // локально. При отсутствии показывается состояние «не назначен».
        twinId?: string | null,
        nodes: string,
        selectedNode: {
            path: string,
            name?: string,
            position: {
                0: number,
                1: number,
                2: number
            },
            rotation: {
                0: number,
                1: number,
                2: number,
                3: number
            },
            scale: {
                0: number,
                1: number,
                2: number
            }
        },
        meshCount?: number,
        materialCount?: number,
        textureCount?: number,
        vertexCount?: number,
        primitiveCount?: number,
        textureVRAM?: number,
        meshVRAM?: number,
        bounds?: any,
        boundsCenter?: any,
        materialChannelsWithTextures?: string,
        materialChannelFilenames?: string,
        /** Формат текстуры по каналу (JSON): имя, сжатость для GPU, размер в пикселях. */
        materialChannelFormats?: string,
        selectedMaterialNames?: string,
        selectedMaterialFactors?: {
            metallicPercent: number | null,
            roughnessPercent: number | null,
            opacityPercent: number | null
        },
        selectedMaterialColor?: {
            r: number,
            g: number,
            b: number
        } | null,
        selectedSpecularColor?: {
            r: number,
            g: number,
            b: number
        } | null,
        availableUvSets?: string,
        texelDensitySummary?: string,
        texelDensityReport?: string,
        variant: {
            /** Пустая строка означает исходные материалы glTF. */
            selected: string
        },
        variants: {
            list: string,
            /** Variant name currently decoding its deferred embedded textures. */
            loading?: string,
            /** Manual colors that expose otherwise unclassified variants in the public quick switcher. */
            colors?: Record<string, string>
        },
        loadTime?: number,
        cameras: string,
        selectedCamera: string,
        hasGsplat?: boolean,
        /** Максимальный уровень LOD у загруженного spatial-сплатсета — верх ползунка изоляции. */
        gsplatMaxLod?: number,
        /** Все материалы сцены unlit (KHR_materials_unlit): свет на затенение не влияет. */
        unlit?: boolean,
        isTileset?: boolean,
        image2d?: boolean,
        imageHd?: boolean,
        imageFilter?: 'auto' | 'nearest' | 'linear',
        imageView?: string,
        imagePreview?: string,
        imageDetails?: string,
        tilesetLit?: boolean | null,
        /** Глубина дерева тайлов — верх ползунка LOD в панели. */
        tilesetMaxDepth?: number,
        representations?: {
            list: string, selected: string, loading: string, error: string,
            manifestUrl?: string, geoscanSource?: string
        },
        tilesetLoadCount?: number,
        tilesetStats?: string
    },
    morphs?: Record<string, {
        name: string,
        targets: Record<string, MorphTargetData>
    }>,
    runtime: {
        hdrSource?: boolean,
        hdrLoading?: boolean,
        hdrAvailable?: boolean,
        hdrActive?: boolean,
        hdrRequested?: boolean,
        hdrTextureBytes?: number,
        activeDeviceType: string,
        // User-requested graphics backend: 'auto' | 'webgpu' | 'webgl'. Device-local, never stored in model settings.
        requestedBackend: 'auto' | 'webgpu' | 'webgl',
        /** Resolved gsplat renderer, e.g. 'GPU sort' / 'CPU sort'. Debug/diagnostics only. */
        gsplatRenderer: string,
        viewportWidth: number,
        viewportHeight: number,
        /** Текущее расстояние от камеры до точки вращения. */
        cameraDistance?: number,
        /** Текущая позиция модели (sceneTransform.position) для панели выравнивания. */
        modelPosition?: [number, number, number],
        /** Текущий поворот модели в градусах (sceneTransform.rotation) для панели выравнивания. */
        modelRotation?: [number, number, number],
        /** Число активных живых маркеров/хелперов в сцене. */
        helpersCount?: number,
        xrVrSupported?: boolean,
        xrArSupported?: boolean,
        xrActive?: boolean,
        xrMode?: 'vr' | 'mr' | null,
        xrNeedsWebGLReload?: boolean,
        xrStatus?: 'ready' | 'needs-webgl' | 'no-webxr' | 'iframe-blocked' | 'unsupported'
    },
    xr: {
        comfortVignette: boolean,
        vignetteStrength: number,
        turnMode: 'smooth' | 'mixed' | 'snap',
        snapAngle: number,
        moveSpeed: number,
        turnSpeed: number,
        handGestures?: boolean,
        /** Экспериментальный VR-лимит LOD по фактическому Texel Density / PPD шлема. */
        texelDensityCap?: boolean
    },
    poi: {
        enabled: boolean,
        activeId?: string,
        list: string,
        drawTool?: 'none' | 'pin' | 'stroke' | 'polygon',
        drawColor?: string,
        draftCount?: number,
        subTab?: 'tours' | 'layers',
        activeTour?: string,
        defaultTour?: string,
        extraTours?: string[],
        playing?: boolean,
        /** Authoring frame rate used only to convert the POI timeline display. */
        timeline?: {
            fps?: number
        }
    },
    measure: {
        enabled: boolean,
        unit: 'mm' | 'cm' | 'm',
        /** Экранная полоса масштаба в углу вьюпорта. */
        scaleBar: boolean,
        /** Meters represented by 1 scene/model unit. */
        unitScale: number,
        /** True when the scene's conversion to metres is known. */
        calibrated: boolean,
        /** Current active tool. */
        mode: 'distance' | 'angle' | 'area',
        /** Last measured distance in meters. */
        lastDistance: number | null,
        /** Last measured angle in degrees (0..180). */
        lastAngle: number | null,
        /** Last measured area in square meters. */
        lastArea: number | null,
        /** Max deviation of picked points from the best-fit plane, in meters. */
        areaPlanarity: number | null,
        /** How many points are already picked in the current measurement. */
        pointCount: number,
        /** How many completed measurements are currently stored on the scene. */
        completedCount?: number,
        /** Known real-world distance (in current unit) for recalibrating unitScale. */
        knownDistance: number,
        /** Warning shown when scene-scale calibration collapses multiple distance segments to one. */
        knownDistanceWarning: boolean
    },
    /** Temporary production clipping tool; intentionally excluded from model settings. */
    fragment: {
        enabled: boolean,
        selecting: boolean,
        invert: boolean,
        /** Подсвечивать линию, по которой бокс рассекает поверхность модели. */
        outline?: boolean,
        /** Толщина подсветки контура в пикселях. */
        outlineWidth?: number,
        editMode: 'move' | 'resize' | 'rotate',
        center: [number, number, number],
        size: [number, number, number],
        /** Форма области выделения фрагмента. */
        shape?: 'box' | 'sphere',
        /** Радиус сферы; у бокса не используется. */
        radius?: number,
        rotation: [number, number, number],
        initialized: boolean
    },
    dimensionBox: {
        enabled: boolean,
        initialized: boolean,
        /** Box dimensions in scene/model units. Real size = size * measure.unitScale. */
        size: [number, number, number],
        /** Box center in scene/model coordinates. */
        center: [number, number, number],
        /** Box orientation in world-space Euler degrees. */
        rotation: [number, number, number]
    },
    helpers?: {
        visible: boolean,
        editable: boolean,
        group: string,
        activeId?: string
    },
    /**
     * Legacy observer field kept for state compatibility. Runtime selection is always
     * automatic; `?webgl` is the only supported override.
     */
    graphicsBackend: 'auto' | 'webgl',
    centerScene: boolean,
    /**
     * Метаданные убраны из плеера — источник правды портал. Остаётся только
     * невидимый идентификатор для связи файла с записью инструмента (через ?id=).
     */
    metadata?: {
        identifier?: string;
    };
}

export type SetProperty = (path: string, value: any) => void;
