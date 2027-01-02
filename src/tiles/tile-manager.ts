/**
 * Менеджер тайлов 3D Tiles: обход дерева, выбор уровня детализации, загрузка и выгрузка.
 *
 * Один менеджер обслуживает один тайлсет. Он владеет корневой entity, под которую вешается
 * контент, и полностью отвечает за её содержимое: вьюер про отдельные тайлы не знает.
 *
 * Системы координат. Тайлсет живёт в системе Z-вверх (у больших наборов — ECEF, с
 * координатами порядка 6.4e6), контент внутри тайлов — обычный glTF, то есть Y-вверх, а
 * вьюер рисует в Y-вверх. Отсюда две разные поправки:
 *
 * - на корневой entity — поворот Z-вверх → Y-вверх и сдвиг, ставящий тайлсет к началу
 *   координат (без него ECEF-набор оказался бы за 6400 км от камеры, где float32 в
 *   вершинных данных и в матрицах уже не хватает);
 * - на каждом контенте — обратный поворот Y-вверх → Z-вверх, потому что трансформации
 *   тайлов заданы в системе тайлсета, а glTF под ними — нет.
 *
 * Для простого тайлсета без своих трансформаций две поправки схлопываются в единицу, и
 * контент рисуется ровно так, как его сделал автор.
 */

import {
    BoundingBox, Entity, Frustum, Layer, Mat4, PROJECTION_ORTHOGRAPHIC, Quat, SEMANTIC_TEXCOORD0, SORTMODE_MANUAL, StandardMaterial, Vec3,
    FILTER_NEAREST, FILTER_LINEAR, FILTER_LINEAR_MIPMAP_LINEAR,
    type AppBase, type BoundingSphere, type CameraComponent, type MeshInstance, type RenderComponent, type Texture
} from 'playcanvas';

import { StreamedClayMaterials } from '../clay-material';
import type { DebugLines, DebugSolid } from '../debug-lines';
import type { SourceFrame } from '../embed-scene-view';
import { lodColorAbgr } from '../lod-palette';
import { expandSubtree, loadSubtreeAt, readImplicitTiling } from './implicit-tiling';
import { readOrthoProfile, readOrthoRasterDetails, type OrthoProfile, type OrthoRasterDetails } from './ortho-profile';
import {
    createTimeoutSignal, destroyTileContent, gltfUpAxisTransform, loadTileContent,
    TILE_FETCH_TIMEOUT_MS, type TileContentResult
} from './tile-content';
import { DiskCachedTileResourceProvider, type DiskCacheStats } from './tile-disk-cache';
import { TileLodFade } from './tile-lod-fade';
import { TileMaterialLighting } from './tile-material-lighting';
import { distanceToObb, makeWorldObb, screenSpaceError } from './tile-math';
import { resolutionColorAbgr } from '../resolution-palette';
import { TileDebugTrace, type TileDebugContext } from './tile-debug-trace';
import { isCentralInView } from './tile-focus';
import { TileRequestQueue, compareTilePriority } from './tile-request-queue';
import { networkTileResourceProvider, type TileResourceProvider } from './tile-resource';
import {
    TILE_FAILED, TILE_LOADING, TILE_QUEUED, TILE_READY, TILE_UNLOADED,
    type Tile, type TileStats, type TileRefinementMode
} from './tile-types';
import { buildTileTree, fetchTilesetJson, findTightBoundingBox, forEachTile, recomputeWorldVolumes } from './tileset-loader';
import {
    cloneWalkRegions, interiorRadius, lerpWalkRegions, WalkTileStreaming,
    type WalkDebugRegions, type WalkTileView
} from './walk-tile-streaming';
import { isMobileLayout } from '../helpers';

/** Режим раскраски отладочных OBB тайлов. */
// Режима «по состоянию» здесь нет намеренно: рисуются только выбранные тайлы, и красить их
// всех одним цветом означало сообщать то, что и так видно по факту отрисовки.
export type TileDebugMode = 'lod' | 'resolution' | 'quality';

export type TileDebugStyle = {
    lineThickness: number;
    /** `true` — шахматное чередование яркости; `false` — ровный цвет текущего State/LOD. */
    checker: boolean;
    /** Полупрозрачная заливка OBB в шахматном режиме. */
    checkerFill: boolean;
};

/** Данные выбранного кликом тайла для HUD и внешних инструментов отладки. */
export type TileDebugInfo = {
    urls: string[];
    depth: number;
    geometricError: number;
    screenSpaceError: number;
    distance: number;
    state: string;
    bytes: number;
    contentCount: number;
    triangles: number;
    refine: 'ADD' | 'REPLACE';
    selected: boolean;
    inFrustum: boolean;
};

/** Цвета состояний тайла для отладки, формат 0xAABBGGRR. */
const STATE_COLORS: Record<string, number> = {
    [TILE_QUEUED]: 0xff00ffff, // жёлтый — в очереди
    [TILE_LOADING]: 0xff0080ff, // оранжевый — грузится
    [TILE_READY]: 0xff00ff00, // зелёный — готов
    [TILE_FAILED]: 0xff0000ff // красный — ошибка
};
/** Ярко-голубой — тайл выбран обходом для отрисовки (перекрывает цвет состояния). */
/** Белый контур — тайл, выбранный кликом в инспекторе. */
const PICKED_COLOR = 0xffffffff;
/** Единица полуширины контурных лент в долях расстояния до камеры. Значение UI 2 = прежние 0.002. */
export const EDGE_WIDTH_UNIT = 0.001;

/**
 * Сколько положений камеры хранить для перемотки.
 *
 * Храним от начала загрузки, а не скользящим окном: начало — единственный момент, когда дерево
 * строится с нуля, и именно его разглядывают. Скользящее окно этот момент как раз и выбрасывает,
 * потому что до него обычно доходят позже, чем через минуту.
 *
 * Запись при переполнении прекращается, а не вытесняет голову. Цена вопроса невелика: запись —
 * две матрицы, вектор и два числа, около четверти килобайта; двадцать тысяч записей это меньше
 * пяти мегабайт при бюджете тайлов в шестьдесят четыре.
 */
const LOAD_VIEW_HISTORY_LIMIT = 20000;

/**
 * Индекс тайла вдоль его полуоси в единицах полного размера бокса — для шахматной чётности.
 * Сосед, смещённый на целый бокс вдоль оси, меняет индекс ровно на 1.
 *
 * @param center - Центр бокса (мировые координаты).
 * @param axis - Полуось бокса.
 * @returns Дробный индекс вдоль оси (вызывающий округляет).
 */
/**
 * Как тайл называется на самом деле.
 *
 * В спецификации 3D Tiles идентификатора у тайла нет: это безымянный узел дерева. Зато есть
 * две вещи, по которым его можно узнать снаружи:
 *
 * - у неявной тайлизации — координаты узла `уровень/x/y`, каноническая адресация из
 *   спецификации, по ней же строится путь к содержимому;
 * - у обычной — имя файла содержимого, которое можно открыть и проверить.
 *
 * Сквозной счётчик (`tile.id`) остаётся лишь на случай, когда нет ни того, ни другого. Он
 * зависит от порядка разбора и между запусками не совпадает, поэтому помечен решёткой —
 * чтобы его не приняли за адрес.
 *
 * @param tile - Тайл.
 * @returns Короткая подпись для оверлея.
 */
function tileIdentity(tile: Tile): string {
    const coord = tile.implicit?.coord;
    if (coord) {
        // Четвёртая координата только у октодерева: у квадродерева она всегда ноль и шума в
        // подписи не стоит.
        return coord.z ? `${coord.level}/${coord.x}/${coord.y}/${coord.z}` :
            `${coord.level}/${coord.x}/${coord.y}`;
    }
    const uri = tile.contentUris[0];
    if (uri) {
        // Берём папку вместе с именем. Одного имени мало: набор из нескольких внешних
        // тайлсетов повторяет в каждом одну и ту же схему имён (`a`, `b0`, `c00`…), и на
        // экране появлялись пары одинаковых подписей из разных веток.
        const parts = uri.split('?')[0].split('/').filter(Boolean);
        const name = (parts.pop() ?? '').replace(/\.[^.]+$/, '');
        const folder = parts.pop() ?? '';
        const label = folder ? `${folder}/${name}` : name;
        if (label) return label.length > 16 ? `…${label.slice(-15)}` : label;
    }
    return `#${tile.id}`;
}

export function gridIndex(center: Vec3, axis: Vec3): number {
    const lenSq = axis.lengthSq();
    if (lenSq < 1e-12) {
        return 0;
    }
    return (center.x * axis.x + center.y * axis.y + center.z * axis.z) / (2 * lenSq);
}

/**
 * Затемнить RGB цвета 0xAABBGGRR, сохранив альфу — для шахматного чередования яркости
 * контуров у соседних блоков.
 *
 * @param clr - Исходный цвет.
 * @param factor - Множитель яркости (0..1).
 * @returns Затемнённый цвет.
 */
export function dimColor(clr: number, factor: number): number {
    const r = Math.round((clr & 0xff) * factor);
    const g = Math.round(((clr >> 8) & 0xff) * factor);
    const b = Math.round(((clr >> 16) & 0xff) * factor);
    const a = (clr >>> 24) & 0xff;
    return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/**
 * Заменить альфа-канал цвета 0xAABBGGRR.
 *
 * @param clr - Исходный упакованный цвет.
 * @param alpha - Новый альфа-канал 0..255.
 * @returns Цвет с заменённой альфой.
 */
function withAlpha(clr: number, alpha: number): number {
    return (((alpha & 0xff) << 24) | (clr & 0x00ffffff)) >>> 0;
}

/**
 * Временный регулятор нагрузки: пока камера движется, детализация не наращивается, а после
 * остановки уточнение идёт малыми порциями. Качество не ограничивается — обход по-прежнему
 * стремится к тому же порогу экранной ошибки, меняется только темп.
 *
 * Обход дерева бюджетом не обрывается: он за один проход строит набор показанных тайлов, и
 * оборванный обход дал бы мигание. Ограничиваются только раскрытие иерархии и заявки.
 */
export type InteractiveLoadingOptions = {
    /** Сколько камера должна простоять, прежде чем уточнение возобновится, мс. */
    settleMs?: number;
    /** Сдвиг картинки за кадр, с которого камера считается движущейся, пиксели. */
    motionThresholdPx?: number;
    /** Верхняя отметка очереди контента: дойдя до неё, новые заявки не ставятся. */
    queueHighWater?: number;
    /** Нижняя отметка: постановка возобновляется, когда в очереди осталось столько. */
    queueLowWater?: number;
    /** Бюджет раскрытия иерархии на кадр, мс. Перерасход вычитается из следующих кадров. */
    hierarchyBudgetMs?: number;
    /** Через сколько непрерывного движения пропустить малую порцию, мс. */
    starvationMs?: number;
    /** Размер этой порции: заявок на контент и раскрытий иерархии. */
    starvationRequests?: number;
};

export type TileManagerOptions = {
    app: AppBase;
    /** Камера, по которой считаются расстояния и фрустум. */
    camera: Entity;
    /** Узел, под который вешается корень тайлсета (у нас — `sceneContentRoot`). */
    parent: Entity;
    /** Позвать, когда картинка изменилась: у вьюера `app.autoRender === false`. */
    onChange: (transformChanged?: boolean) => void;
    /** Порог экранной ошибки в пикселях. 16 — значение по умолчанию в 3DTilesRendererJS. */
    errorTarget?: number;
    /** Одновременных загрузок. */
    maxConcurrent?: number;
    /** Optional bound for slower point-cloud decoding; other sources retain their existing queue. */
    maxPendingRequests?: number;
    interactiveLoading?: InteractiveLoadingOptions;
    minimumRenderableDepth?: number;
    /** Сколько готовых, но невидимых тайлов держать в памяти. */
    maxCachedTiles?: number;
    /**
     * Потолок кэша по байтам контента. По умолчанию считается от площади вьюпорта,
     * см. `cacheByteBudget`.
     */
    maxCachedBytes?: number;
    /** Куда писать предупреждения о неподдержанных частях формата. */
    onWarning?: (message: string) => void;
    /** Reader for ordinary URLs or entries in a 3TZ container. */
    resourceProvider?: TileResourceProvider;
    /** Geoscan overviews cover the model, while the root tile box can contain large empty space. */
    frameRootContent?: boolean;
    /** Display baked photogrammetry colours even when the source GLB omits KHR_materials_unlit. */
    forceUnlit?: boolean;
    forceLit?: boolean;
    sourceFrame?: SourceFrame;
};

const UP_AXIS_ROTATION = -90;

/** Ширина зоны гистерезиса вокруг порога SSE, доля от порога. */
const HYSTERESIS = 0.15;

/** Сколько авто-повторов делаем на временных сетевых сбоях/таймаутах, прежде чем пометить тайл FAILED. */
const MAX_TILE_RETRIES = 2;

/** Задержки перед повторной загрузкой тайла (мс). */
const TILE_RETRY_DELAYS_MS = [1500, 4000];

/**
 * Бюджет кэша тайлов: байт контента на пиксель вьюпорта.
 *
 * Тайлы отбираются по экранной ошибке в пикселях, поэтому рабочий набор растёт вместе с
 * разрешением — бюджет, привязанный к площади вьюпорта, держит одинаковый запас и на
 * телефоне, и на 4K, чего фиксированное число тайлов не даёт.
 *
 * Байты здесь — размер скачанных GLB, а не занятая видеопамять: точной цифры по VRAM у нас
 * нет, а сетевой объём ей примерно пропорционален: распаковка обычно даёт 4–10×.
 * 48 Б/px — это ~100 МБ GLB на 1920×1080.
 */
const CACHE_BYTES_PER_PIXEL = 48;

/** Нижняя граница бюджета: в маленьком окне кэш не должен схлопываться до бесполезного. */
const CACHE_BYTES_MIN = 64 * 1024 * 1024;

/** Верхняя граница: на 4K линейный рост упёрся бы в память раньше, чем принёс пользу. */
const CACHE_BYTES_MAX = 256 * 1024 * 1024;

/** Порог `navigator.deviceMemory` (ГБ), ниже которого бюджет делится пополам. */
const CACHE_LOW_MEMORY_GB = 4;

/**
 * Потолок бюджета для телефонов и планшетов.
 *
 * По числу пикселей телефон выглядит как настольный монитор (390×844 при dpr 3 — это почти
 * 3 Мпx), а по доступной памяти — нет. Формула «байт на пиксель» отвечает на вопрос
 * «сколько тайлов понадобится» и отвечает верно; отдельный потолок отвечает на «сколько
 * можно себе позволить». Одного `deviceMemory` для этого мало: его отдаёт только Chromium,
 * а в Safari на iPhone его нет.
 *
 * Почему именно 128 МБ. Потолок обязан срабатывать не всегда, иначе он просто константа:
 * при 64 МБ он совпал бы с `CACHE_BYTES_MIN`, и на телефоне бюджет был бы ровно 64 МБ при
 * любом экране, а расчёт по пикселям под ним не значил бы ничего. При 128 МБ он режет
 * только самые плотные экраны (от ~2.8 Мпx), а телефон попроще получает свой расчётный
 * бюджет. Устройства, где браузер честно признаётся в малой памяти, к этому моменту уже
 * поделены пополам и в потолок не упираются.
 *
 * Число всё равно остаётся гипотезой: коэффициент распаковки гуляет от ~1× (геометрия без
 * сжатия плюс текстуры в KTX2) до десятков крат (JPEG в текстуре разворачивается в RGBA),
 * а мобильный профиль пока не проверен. Уточнять его нужно замером на реальном устройстве,
 * а не подбором.
 */
const CACHE_BYTES_MOBILE_MAX = 128 * 1024 * 1024;

const isNonRetryableTileError = (err: unknown): boolean => {
    if (err instanceof TypeError || err instanceof SyntaxError || err instanceof RangeError) return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /\b(?:TypeError|SyntaxError|RangeError)\b|\bHTTP\s+(?:400|403|404|410)\b/.test(msg);
};

/**
 * VR-бюджет кэша (сжатые GLB): по реальным замерам `dumpsys meminfo` на Quest 3 при 192 МБ
 * кэша браузер занимал лишь ~171 МБ PSS (285 МБ RSS / 35 МБ GL mtrack), но жёсткий потолок
 * вызывал постоянное вытеснение и повторный парсинг GLB с диска (82% времени, падение FPS вдвое).
 * 256 МБ базово и 384 МБ при выделенной зоне предзагрузки держат в ОЗУ и комнату, и внешний фон.
 */
const CACHE_BYTES_VR_MAX = 256 * 1024 * 1024;

/** Повышенный безопасный VR-бюджет кэша (сжатые GLB) при явном выделении области предзагрузки на карте. */
const CACHE_BYTES_VR_ZONE_MAX = 384 * 1024 * 1024;

/** Потолок числа загруженных тайлов в VR. */
const VR_MAX_CACHED_TILES = 900;

/** Повышенный потолок числа загруженных тайлов в VR при активной зоне предзагрузки с карты. */
const VR_ZONE_MAX_CACHED_TILES = 1280;

/** Угловая скорость поворота головы (град/с), при которой временно придерживаются мелкие запросы. */
const VR_FAST_TURN_DEG_PER_SEC = 55;

/** Короткая выдержка (мс) после быстрого поворота головы до возобновления мелкого уточнения. */
const VR_TURN_SETTLE_MS = 140;

/** Потолок ожидающих заявок в VR, чтобы при обзоре больших сцен очередь не копила тысячи устаревших тайлов. */
const VR_MAX_PENDING_REQUESTS = 192;

/** Целевой верхний порог видимых тайлов в VR (выше 135 на Quest 3 FPS начинает падать с 56 к 39→21). */
const VR_VISIBLE_TILES_HIGH = 135;

/** Нижняя граница гистерезиса адаптивного VR-регулятора видимых тайлов. */
const VR_VISIBLE_TILES_LOW = 110;

/** Максимальный множитель адаптивного VR-регулятора draw-call'ов. */
const VR_DRAW_CALL_SCALE_MAX = 2.2;

/** Внутренний конус максимальной резкости взгляда в VR (~18° в радианах). */
const VR_FOVEA_INNER_RAD = (18 * Math.PI) / 180;

/** Внешний край периферийного спада детализации в VR (~48° в радианах). */
const VR_FOVEA_OUTER_RAD = (48 * Math.PI) / 180;

/** Буфер (в мировых единицах / м) вокруг выделенной области предзагрузки, где сохраняется полная детализация фасадов. */
const PRELOAD_ZONE_FOCUS_MARGIN = 12;

/** Расстояние (м) от границы области предзагрузки, при уходе дальше которого снимается ограничение LOD снаружи. */
const PRELOAD_ZONE_EXIT_RELEASE = 28;

/** Максимальная глубина тайлов вне выделенной области (+буфер), пока пользователь находится в зоне фокуса. */
const PRELOAD_ZONE_OUTSIDE_MAX_DEPTH = 7;

/** Через сколько кадров вне поля зрения снимать ожидающую VR-заявку (~0.35–0.4 с). */
const VR_QUEUE_STALE_FRAMES = 30;

/** Через сколько кадров вне поля зрения отменять уже идущую VR-загрузку (~2 с). */
const VR_RUNNING_STALE_FRAMES = 180;

/**
 * Во сколько раз нехватка памяти может загрубить порог экранной ошибки.
 *
 * Одного вытеснения мало: видимые тайлы не выгружаются никогда, поэтому если в бюджет не
 * влезает уже сам видимый набор, вытеснять нечего — кэш вырождается в «видимое и ничего
 * сверх», и любое движение камеры перекачивает тайлы заново. Выход — не держать
 * недостижимую детализацию, а честно её понизить: порог ошибки растёт, дерево уточняется
 * мельче, набор становится легче. Так же поступает CesiumJS
 * (`memoryAdjustedScreenSpaceError` при выходе за `cacheBytes`).
 *
 * Потолок в 8× нужен, чтобы патологический тайлсет не сваливался в один корневой тайл:
 * лучше показать грубо и переполнить бюджет, чем показать пустоту.
 */
const MEMORY_ERROR_SCALE_MAX = 8;

/**
 * Шаг подъёма порога за кадр, доля.
 *
 * Мелкий намеренно: скачок порога — это одномоментная смена уровня по всему экрану. При 2%
 * за кадр удвоение занимает порядка трети секунды, что читается как плавное огрубление, а
 * не как рывок.
 */
const MEMORY_ERROR_SCALE_STEP = 0.02;

/**
 * Шаг возврата порога к базовому за кадр, доля.
 *
 * Возврат намеренно медленнее подъёма вчетверо, и это не эстетика. Подъём — реакция на то,
 * что памяти не хватает уже сейчас; возврат — всего лишь проба, не полегчало ли, и каждая
 * такая проба стоит повторной закачки тайлов. При равных скоростях система встаёт в
 * качели: сбросили детализацию — влезли в бюджет — тут же вернули — снова не влезли.
 * Асимметрия оставляет систему в безопасном состоянии и заставляет её лишь изредка
 * проверять, можно ли обратно.
 */
const MEMORY_ERROR_RELAX_STEP = 0.005;

/**
 * Доля бюджета, ниже которой порог начинает возвращаться к базовому.
 *
 * Зазор между «повышать» и «понижать» обязателен: без него порог начнёт колебаться вокруг
 * границы бюджета, потому что каждое его изменение само меняет объём набора.
 */
const MEMORY_RELEASE_FRACTION = 0.8;

const tmpMat = new Mat4();
const tmpXrProjMat = new Mat4();
const rotationMat = new Mat4();
const tmpQuat = new Quat();
const tmpVec = new Vec3();

const tmpVecCentral = new Vec3();

/**
 * Разложить матрицу в позицию/поворот/масштаб и применить к entity.
 *
 * Своё разложение, а не `Quat.setFromMat4` напрямую: у тайлов бывает масштаб в
 * трансформации, а извлекать поворот из ненормированного базиса нельзя.
 *
 * @param entity - Куда применить.
 * @param m - Матрица в системе родителя.
 */
const MINIMAP_MAX_SIZE = 224;

function halfToLinear(word: number): number {
    if ((word & 0x8000) !== 0) return 0;
    const exp = (word >>> 10) & 0x1f;
    const frac = word & 0x03ff;
    if (exp === 0) return Math.pow(2, -14) * (frac / 1024);
    if (exp === 0x1f) return frac ? 0 : 65504;
    return Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function linearToReinhardSrgbByte(linear: number): number {
    const mapped = linear / (1 + Math.max(0, linear));
    const srgb = mapped <= 0.0031308 ? mapped * 12.92 : 1.055 * Math.pow(mapped, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

/**
 * Downsample the coarsest loaded 2D overview tile into a lightweight minimap preview URL,
 * cropping away any padding/border UV regions present in COG or 3TZ quads.
 *
 * @param meshInstance - Root tile quad mesh instance.
 * @param map - Root tile base color/emissive texture.
 * @param widthPx - Logical full-resolution image width in pixels.
 * @param heightPx - Logical full-resolution image height in pixels.
 * @returns WebP/PNG data URL, or empty string if no CPU-accessible texture source exists.
 */
function captureOrthoPreview(
    meshInstance: MeshInstance,
    map: Texture,
    widthPx: number,
    heightPx: number
): string {
    if (typeof document === 'undefined') return '';
    const src = (map as unknown as { _levels?: unknown[] })._levels?.[0];
    if (!src) return '';
    const isHalfArray = src instanceof Uint16Array;
    const isBitmap = typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
    const isImage = typeof HTMLImageElement !== 'undefined' && src instanceof HTMLImageElement;
    const isCanvas = typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement;
    if (!isHalfArray && !isBitmap && !isImage && !isCanvas) return '';

    const imgW = isHalfArray ? map.width : (isImage ? (src.naturalWidth || src.width) : src.width);
    const imgH = isHalfArray ? map.height : (isImage ? (src.naturalHeight || src.height) : src.height);
    if (!(imgW > 0) || !(imgH > 0)) return '';

    let uMin = 0, uMax = 1, vMin = 0, vMax = 1;
    const mesh = meshInstance.mesh;
    const vertexCount = mesh?.vertexBuffer?.numVertices ?? 0;
    if (mesh?.getVertexStream && vertexCount > 0) {
        const uvs = new Float32Array(vertexCount * 2);
        if (mesh.getVertexStream(SEMANTIC_TEXCOORD0, uvs) > 0) {
            uMin = Infinity; uMax = -Infinity; vMin = Infinity; vMax = -Infinity;
            for (let i = 0; i < uvs.length; i += 2) {
                const u = uvs[i], v = uvs[i + 1];
                if (u < uMin) uMin = u;
                if (u > uMax) uMax = u;
                if (v < vMin) vMin = v;
                if (v > vMax) vMax = v;
            }
            if (!(uMax > uMin) || !(vMax > vMin)) {
                uMin = 0; uMax = 1; vMin = 0; vMax = 1;
            }
        }
    }

    const scale = Math.min(1, MINIMAP_MAX_SIZE / Math.max(1, widthPx, heightPx));
    const dstW = Math.max(1, Math.round(widthPx * scale));
    const dstH = Math.max(1, Math.round(heightPx * scale));
    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    if (isHalfArray) {
        if (src.length < imgW * imgH * 4) return '';
        const imageData = ctx.createImageData(dstW, dstH);
        const dst = imageData.data;
        for (let y = 0; y < dstH; y++) {
            const v = vMin + ((y + 0.5) / dstH) * (vMax - vMin);
            const sy = Math.max(0, Math.min(imgH - 1, Math.floor(v * imgH)));
            for (let x = 0; x < dstW; x++) {
                const u = uMin + ((x + 0.5) / dstW) * (uMax - uMin);
                const sx = Math.max(0, Math.min(imgW - 1, Math.floor(u * imgW)));
                const sIdx = (sy * imgW + sx) * 4;
                const dIdx = (y * dstW + x) * 4;
                dst[dIdx] = linearToReinhardSrgbByte(halfToLinear(src[sIdx]));
                dst[dIdx + 1] = linearToReinhardSrgbByte(halfToLinear(src[sIdx + 1]));
                dst[dIdx + 2] = linearToReinhardSrgbByte(halfToLinear(src[sIdx + 2]));
                dst[dIdx + 3] = Math.max(0, Math.min(255, Math.round(halfToLinear(src[sIdx + 3]) * 255)));
            }
        }
        ctx.putImageData(imageData, 0, 0);
    } else {
        ctx.drawImage(
            src,
            uMin * imgW, vMin * imgH, (uMax - uMin) * imgW, (vMax - vMin) * imgH,
            0, 0, dstW, dstH
        );
    }
    const webp = canvas.toDataURL('image/webp', 0.82);
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png');
}

function setLocalFromMat4(entity: Entity, m: Mat4) {
    const d = m.data;
    const sx = Math.hypot(d[0], d[1], d[2]) || 1;
    const sy = Math.hypot(d[4], d[5], d[6]) || 1;
    const sz = Math.hypot(d[8], d[9], d[10]) || 1;

    // Позиция снимается до того, как построен базис поворота: вызывающая сторона обычно
    // передаёт сюда общий временный `Mat4`, и запись в него затёрла бы исходные данные.
    entity.setLocalPosition(d[12], d[13], d[14]);
    entity.setLocalScale(sx, sy, sz);

    rotationMat.set([
        d[0] / sx, d[1] / sx, d[2] / sx, 0,
        d[4] / sy, d[5] / sy, d[6] / sy, 0,
        d[8] / sz, d[9] / sz, d[10] / sz, 0,
        0, 0, 0, 1
    ]);
    entity.setLocalRotation(tmpQuat.setFromMat4(rotationMat));
}

/**
 * Ниже какого расстояния от начала координат тайлсет считается негеографическим.
 *
 * Земной радиус — 6.37e6, локальные наборы живут в единицах и сотнях. Промежуток между
 * этими масштабами такой, что порог можно ставить грубо.
 */
const GEOREFERENCED_DISTANCE = 1e6;

/**
 * Поворот из ECEF в локальную систему «восток-север-верх» в заданной точке.
 *
 * Нужен, чтобы у георефересованного тайлсета вверх смотрела **местная** вертикаль, а не
 * земная ось: иначе сцена оказывается завалена на угол, равный дополнению широты.
 *
 * @param ecefPosition - Точка привязки тайлсета в ECEF.
 * @returns Матрица поворота; единичная, если точка не похожа на ECEF.
 */
function ecefToEnuRotation(ecefPosition: Vec3): Mat4 {
    const rotation = new Mat4();
    if (ecefPosition.length() < GEOREFERENCED_DISTANCE) {
        return rotation;
    }

    const up = ecefPosition.clone().normalize();
    // Восток — перпендикуляр к плоскости «земная ось / местная вертикаль». На самих
    // полюсах он вырождается, там берём произвольное направление.
    const east = new Vec3().cross(Vec3.BACK, up);
    if (east.length() < 1e-6) {
        east.set(1, 0, 0);
    }
    east.normalize();
    const north = new Vec3().cross(up, east).normalize();

    // Строки матрицы — базис ENU, то есть это транспонирование (и обращение) поворота
    // «ENU → ECEF». Раскладка данных у Mat4 по столбцам.
    rotation.set([
        east.x, north.x, up.x, 0,
        east.y, north.y, up.y, 0,
        east.z, north.z, up.z, 0,
        0, 0, 0, 1
    ]);
    return rotation;
}

export class TileManager {
    private app: AppBase;

    private camera: Entity;

    private options: Required<Pick<TileManagerOptions, 'errorTarget' | 'maxConcurrent' | 'maxCachedTiles'>>;

    /** Явный потолок кэша в байтах; `null` — считать от вьюпорта. */
    private maxCachedBytes: number | null;

    orthoProfile: OrthoProfile | null = null;

    orthoRaster: OrthoRasterDetails | null = null;

    isHdrSource = false;

    onHdrDetected?: () => void;

    imagePreviewUrl = '';

    private imageLayer: Layer | null = null;

    private lastOrthoHeight = 0;

    private nearest = false;

    private imageFilterMode: 'auto' | 'nearest' | 'linear' = 'auto';

    /** Во сколько раз порог экранной ошибки сейчас загрублен под нехватку памяти. */
    private errorTargetScale = 1;

    /** Адаптивный VR-множитель для удержания числа видимых тайлов в комфортном коридоре Quest 3 (~110–135). */
    private vrDrawCallScale = 1;

    /** Единичный вектор взгляда головы в VR для расчёта фовеатного спада детализации (кэш на кадр). */
    private readonly vrGazeForward = new Vec3(0, 0, -1);

    private readonly interactive: Required<InteractiveLoadingOptions> | null;

    /** Режим уточнения текущего кадра, см. `TileStats.refinement`. */
    private refinement: TileRefinementMode = 'full';

    /** Положение и направление камеры прошлого кадра — для оценки движения. */
    private readonly lastCameraPos = new Vec3();

    private readonly lastCameraForward = new Vec3();

    private hasLastCamera = false;

    /** Когда камера двигалась в последний раз и когда уточнение в последний раз шло. */
    private lastMotionMs = Number.NEGATIVE_INFINITY;

    private lastRefineMs = Number.NEGATIVE_INFINITY;

    /** Гистерезис очереди контента: ставим ли заявки сейчас. */
    private admitting = true;

    /** Сколько заявок можно поставить в этом кадре и лучшие кандидаты на эти места. */
    private admitRoom = 0;

    private readonly admitCandidates: Tile[] = [];

    /** Bounded visible metadata candidates, selected after the complete traversal. */
    private readonly hierarchyCandidates: Tile[] = [];

    /** Остаток бюджета раскрытия иерархии, мс; уходит в минус при перерасходе. */
    private hierarchyCreditMs = 0;

    /** Сколько раскрытий ещё можно начать в этом кадре (ограничено только в `trickle`). */
    private hierarchyStartsLeft = Number.POSITIVE_INFINITY;

    private hierarchyRunning = 0;

    /** Счётчики кадра для статистики. */
    private frameHierarchyDeferred = 0;

    private frameContentDeferred = 0;

    private frameNodesVisited = 0;

    private frameTraversalMs = 0;

    /** Накопленное с прошлого кадра время: привязка контента и раскрытие иерархии. */
    private attachMsAccum = 0;

    private hierarchyMsAccum = 0;

    private readonly minimumRenderableDepth: number;

    private nearClipHint = Infinity;

    private onChange: (transformChanged?: boolean) => void;

    private onWarning: (message: string) => void;

    private readonly resourceProvider: TileResourceProvider;

    private readonly diskCache: DiskCachedTileResourceProvider | null;

    private readonly frameRootContent: boolean;

    private readonly sourceFrame?: SourceFrame;

    private readonly materialLighting: TileMaterialLighting;

    private readonly clayMaterials = new StreamedClayMaterials();

    private clayEnabled = false;

    /** Корень тайлсета в сцене: несёт поворот осей и рецентровку. */
    readonly root: Entity;

    /** Корневой тайл. */
    private rootTile: Tile | null = null;

    /** Deepest level in the known hierarchy, independent of the camera selection. */
    maxLodDepth = 0;

    /** Адрес tileset.json — база для шаблонов URI неявного дерева. */
    private baseUrl = '';

    private queue: TileRequestQueue;

    private readonly maxPendingRequests: number;

    private readonly walking = new WalkTileStreaming();

    private walkingActive = false;

    private walkingLoadSeconds = 1.5;

    private interiorSphereRadius: number | null = null;

    private interiorSphereCenter = new Vec3();

    /** Rolling samples of completed tile downloads for live aggregate throughput (Mbps). */
    private netSamples: Array<{ bytes: number; startMs: number; endMs: number }> = [];

    private cachedNetMbps: number | null = null;

    /** Optional user-selected XZ preload zone drawn on the top-down VR map. */
    private preloadZone: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null;

    private readonly preloadZonePinned = new Set<Tile>();

    /** Internal REPLACE nodes whose entire zone footprint is already covered by TILE_READY leaves. */
    private readonly preloadZoneReadyAncestors = new Set<Tile>();

    private preloadZoneCompletedDepth = 0;

    private preloadZoneDone = false;

    private preloadZoneReady = 0;

    private preloadZoneTotal = 0;

    private preloadZoneRamReady = 0;

    private preloadZoneRamOnDisk = 0;

    private preloadZoneRamTotal = 0;

    private preloadZoneDiskReady = 0;

    private preloadZoneDiskInRam = 0;

    private preloadZoneDiskOnDisk = 0;

    private preloadZoneDiskTotal = 0;

    private preloadZoneDiskBytes = 0;

    private preloadZoneEstTotalBytes = 0;

    private preloadZoneBytes = 0;

    private preloadZoneMinY = Number.POSITIVE_INFINITY;

    private preloadZoneMaxY = Number.NEGATIVE_INFINITY;

    private preloadZonePhase: 'ram' | 'disk' | 'done' = 'ram';

    private preloadZoneLastStepMs = 0;

    private preloadZoneMetaDone = false;

    private preloadZoneRamDepth = 5;

    private preloadZoneDiskDepth = 5;

    private preloadZoneRamTargets: Tile[] = [];

    private preloadZoneDiskTargets: Tile[] = [];

    private readonly preloadZoneDiskInFlight = new Set<string>();

    private readonly preloadZoneDiskFailed = new Set<string>();

    private readonly preloadZoneDiskRetries = new Map<string, number>();

    private readonly preloadZoneDiskRetryAfter = new Map<string, number>();

    private preloadZoneDiskAbort: AbortController | null = null;

    /** Активен ли режим фокуса на выделенной области (всё за рамкой +12 м ограничено обзорным LOD). */
    private preloadZoneFocusActive = false;

    /** Целевая глубина предзагрузки области (`11` — быстро в ОЗУ, `12` — макс. детализация на диск). */
    private preloadZoneMaxDepth = 12;

    /** Режим изоляции области (аналог NASA LoadRegionPlugin `mask: true`): скрывает и не грузит всё за рамкой. */
    private preloadZoneIsolate = false;

    /** Двухпроходное уточнение кадра (аналог Cesium `progressiveResolutionHeightFraction = 0.35`). */
    private progressiveCoarsePassActive = false;

    private frameHasCoarseGap = false;

    /** Фоновый прогрев следующей точки Тура POI или точки прилёта камеры (Cesium `preloadFlightDestinations`). */
    private prefetchFocusPos: Vec3 | null = null;

    private prefetchFocusRadius = 24;

    private prefetchFocusDepth = 10;

    private readonly prefetchFocusPinned = new Set<Tile>();

    private prefetchFocusLastStepMs = 0;

    /** Одноразовый таймер пробуждения для троттлинга предзагрузки и бэкоффа ретраев при `autoRender === false`. */
    private wakeupTimer: ReturnType<typeof setTimeout> | null = null;

    /** Экспериментальный VR-ограничитель LOD по фактическому Texel Density / PPD шлема. */
    private vrTexelDensityCapEnabled = false;

    /** True when the live camera/interior view has pending or active downloads this frame. */
    private frameHasPendingVisibleTiles = false;

    /** Cached ratio `cachedBytes / byteBudget` for the current frame. */
    private lastFrameMemoryRatio = 0;

    private dynamicSseMode: 'off' | 'walk' | 'vr' = 'off';

    private readonly runningTiles = new Set<Tile>();

    private failedTilesCount = 0;

    private readonly walkingImplicitQueued = new Set<Tile>();


    private frustum = new Frustum();

    private xrFrustums: Frustum[] = [];

    private vrLastForward = new Vec3();

    private vrHasLastForward = false;

    private vrLastUpdateMs = 0;

    private vrFastTurnUntilMs = 0;

    private vrFastTurning = false;

    private isSphereInFrustum(sphere: BoundingSphere): boolean {
        if (this.xrFrustums.length > 0) {
            return this.xrFrustums.some(f => f.containsSphere(sphere) !== 0);
        }
        return this.frustum.containsSphere(sphere) !== 0;
    }

    /**
     * Заморозка отбора: пока `true`, фрустум и параметры камеры в `update` не
     * пересчитываются — LOD и выбор тайлов считаются от камеры на момент заморозки, а живую
     * можно свободно двигать и смотреть, что выбрала «первая» (Фаза 2 отладки).
     */
    private frozen = false;

    /**
     * Отладочная изоляция уровня LOD: если не `null`, показываются тайлы только этой глубины.
     * Обход уточняется по экранной ошибке, но не глубже неё, — далёкие фрагменты, до которых
     * SSE не дотягивает, не грузятся, а видны только достигнутые тайлы уровня.
     */
    private lodIsolate: number | null = null;

    /**
     * Отметка на истории загрузки: показывать только то, что доехало не позже неё.
     * `-1` — перемотка выключена.
     */
    private replayLimit = -1;

    /** Production clipping volume in world → unit-box local coordinates. */
    private clipBoxWorldToLocal: Mat4 | null = null;

    /** false: keep inside the box; true: keep outside it. */
    private clipBoxInvert = false;

    private readonly clipBoxCorner = new Vec3();

    private frame = 0;

    /** Матрица «система тайлсета → мир». */
    private tilesetToWorld = new Mat4();

    /** Мировая матрица родителя на момент последнего пересчёта габаритов. */
    private parentWorld = new Mat4();

    /** Тайлы с загруженным контентом — кандидаты на вытеснение. */
    private loaded = new Set<Tile>();

    /** Выбранные в прошлом кадре — чтобы понять, изменилась ли картинка. */
    private prevSelection: Tile[] = [];

    /** Dithered LOD cross-fade controller (VR-only optional smooth transitions). */
    private readonly lodFade = new TileLodFade();

    /** Coarse overview tiles protected from frustum cancellation & eviction while the VR map warms up. */
    private readonly overviewProtectedTiles = new Set<Tile>();

    private overviewWarmupUntil = 0;

    /** Обратная карта для точного клика по поверхности контента. */
    private meshToTile = new WeakMap<MeshInstance, Tile>();

    /** Тайл, выбранный кликом в режиме инспектора. */
    private debugPickedTile: Tile | null = null;

    /** Показывать только контент выбранного кликом тайла. */
    private debugIsolatePicked = false;

    /** Параметры камеры текущего кадра — обход читает их, а не таскает пятым аргументом. */
    private view = { cameraPos: new Vec3(), sseDenominator: 1, viewportHeight: 1 };

    /** Высота картинки без учёта понижения на время движения; задаётся вьюером. */
    stableRenderHeight = 0;

    /**
     * Сколько тайлов уже доехало за жизнь этого набора.
     *
     * Номер присваивается в момент готовности содержимого и больше не меняется: отладка
     * показывает историю загрузки, а не текущую очередь. Историю можно спокойно рассматривать,
     * остановив камеру, — очередь же перескакивала бы при каждом её движении.
     */
    private loadCounter = 0;

    /** Независимый от recording счётчик для подписей живой загрузки. */
    private arrivalCounter = 0;

    private readonly arrivalLodCounters = new Map<number, number>();

    /** Monotonic start of the explicit recording; null outside recording. */
    private recordingStartMs: number | null = null;

    /** Real duration of the last/current recording in seconds. */
    private recordingDuration = 0;

    private diagnosticTrace: TileDebugTrace | null = null;

    /**
     * Exact rendered tile sets captured whenever selection changes during recording.
     *
     * Load timestamps alone cannot reproduce cached-tile switches: a camera can select an
     * already loaded branch without causing another network event. Keeping the actual slices
     * also makes replay independent from later SSE/cache decisions.
     */
    private readonly recordedSelections: Array<{ time: number, tiles: Tile[] }> = [];

    /**
     * Tiles that appeared in at least one recorded slice. They stay resident until the next
     * recording (or the debug session ends), otherwise cache eviction turns the beginning of a
     * long replay into the nearest coarse ancestor while only its recent tail remains correct.
     */
    private readonly recordedTiles = new Set<Tile>();

    /** Счётчики порядка загрузки по уровням детализации: ключ — глубина тайла. */
    private readonly lodCounters = new Map<number, number>();

    /**
     * След камеры вдоль истории загрузки: где она стояла в момент каждого доезда.
     *
     * Без него перемотка врёт наполовину: тайлы ехали к тем положениям камеры, а отбор для них
     * считался бы от той, на которой нажали заморозку. Храним и матрицу вида-проекции для
     * фрустума, и мировую матрицу — по ней рисуется сама камера.
     */
    private readonly loadViews: Array<{
        sequence: number,
        time: number,
        world: Mat4,
        viewProj: Mat4,
        cameraPos: Vec3,
        viewportHeight: number,
        sseDenominator: number,
        walkRegions: WalkDebugRegions | null
    }> = [];

    /** Финальная поза эпизода: отдельный последний ключ после последней загрузки. */
    private replayEndWorld: Mat4 | null = null;

    private replayWalkRegions: WalkDebugRegions | null = null;

    /** Переиспользуемые значения для плавной интерполяции камеры при проигрывании. */
    private readonly replayWorld = new Mat4();

    private readonly replayFromPosition = new Vec3();

    private readonly replayToPosition = new Vec3();

    private readonly replayFromRotation = new Quat();

    private readonly replayToRotation = new Quat();

    private readonly replayRotation = new Quat();

    /**
     * Вид на момент заморозки: куда возвращать отбор, когда перемотку сняли.
     *
     * На заморозке обход вид не обновляет, а перемотка его подменяет. Без снимка возврат к
     * «сейчас» оставлял бы отбор от той камеры, на которой стояла отметка, — сцена под
     * снятой перемоткой была бы не та, что до неё.
     */
    private freezeView: {
        viewProj: Mat4,
        cameraPos: Vec3,
        viewportHeight: number,
        sseDenominator: number,
        walkRegions: WalkDebugRegions | null
    } | null = null;

    /**
     * Отметить тайл как доехавший: общий номер и номер внутри своего уровня.
     *
     * @param tile - Тайл, содержимое которого готово.
     */
    private markLoadOrder(tile: Tile) {
        if (tile.arrivalSequence <= 0) {
            tile.arrivalSequence = ++this.arrivalCounter;
            const arrivalInLod = (this.arrivalLodCounters.get(tile.depth) ?? 0) + 1;
            this.arrivalLodCounters.set(tile.depth, arrivalInLod);
            tile.arrivalLodSequence = arrivalInLod;
        }
        if (this.recordingStartMs === null) return;
        tile.loadSequence = ++this.loadCounter;
        tile.loadTime = this.recordingElapsed();
        const next = (this.lodCounters.get(tile.depth) ?? 0) + 1;
        this.lodCounters.set(tile.depth, next);
        tile.lodSequence = next;
    }

    private recordingElapsed() {
        return this.recordingStartMs === null ? this.recordingDuration :
            Math.max(0, (performance.now() - this.recordingStartMs) / 1000);
    }

    /** Capture the camera continuously, so replay is one time-based keyframe animation. */
    recordFrame() {
        if (this.recordingStartMs !== null) this.diagnosticTrace?.frame();
        if (this.recordingStartMs === null || this.loadViews.length >= LOAD_VIEW_HISTORY_LIMIT) return;
        const cameraComponent = this.camera.camera;
        if (!cameraComponent) return;
        const time = this.recordingElapsed();
        const last = this.loadViews[this.loadViews.length - 1];
        if (last && time - last.time < 1 / 60) return;
        this.recordingDuration = time;
        this.loadViews.push({
            sequence: this.loadCounter,
            time,
            world: this.camera.getWorldTransform().clone(),
            viewProj: new Mat4().mul2(cameraComponent.projectionMatrix, cameraComponent.viewMatrix),
            cameraPos: this.camera.getPosition().clone(),
            viewportHeight: this.view.viewportHeight,
            sseDenominator: this.view.sseDenominator,
            walkRegions: cloneWalkRegions(this.walking.getDebugRegions())
        });
    }

    /**
     * Capture one exact rendered LOD slice and retain its content for deterministic replay.
     *
     * @param selection - Tiles rendered in the current frame.
     */
    private recordSelection(selection: Tile[]) {
        if (this.recordingStartMs === null || this.recordedSelections.length >= LOAD_VIEW_HISTORY_LIMIT) return;
        const last = this.recordedSelections[this.recordedSelections.length - 1];
        if (last && last.tiles.length === selection.length &&
            selection.every((tile, index) => last.tiles[index] === tile)) return;

        const tiles = selection.slice();
        if (this.diagnosticTrace) tiles.forEach(tile => this.diagnosticTrace.register(tile));
        tiles.forEach(tile => this.recordedTiles.add(tile));
        this.recordedSelections.push({ time: this.recordingElapsed(), tiles });
    }

    /**
     * Return the last exact rendered slice at or before the replay cursor.
     *
     * @param time - Replay cursor in seconds.
     * @returns The recorded selection, or `null` when no state was captured.
     */
    private recordedSelectionAt(time: number): Tile[] | null {
        if (this.recordedSelections.length === 0) return null;
        let low = 0;
        let high = this.recordedSelections.length - 1;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (this.recordedSelections[middle].time <= time) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        return this.recordedSelections[low].tiles;
    }

    /**
     * Направление, вокруг которого тайлы считаются центральными; задаётся вьюером.
     *
     * `null` — приоритет как раньше, без учёта экранного положения. Иначе это единичный вектор:
     * взгляд камеры (фовеальный режим) или луч через указатель (курсорный). Вьюер знает и о
     * настройке, и об указателе, поэтому решение принимает он, а обход только меряет угол.
     */
    focusDirection: Vec3 | null = null;

    /**
     * Начало луча фокуса в мировых координатах (для ортографической проекции / 2D,
     * где все лучи параллельны и смещается точка на ближней плоскости); задаётся вьюером.
     */
    focusOrigin: Vec3 | null = null;

    private disposed = false;

    private needsTreeStats = true;

    private stats: TileStats = {
        tiles: 0,
        ready: 0,
        loading: 0,
        queued: 0,
        failed: 0,
        selected: 0,
        bytes: 0,
        bytesBudget: 0,
        errorTarget: 0,
        errorTargetScale: 1,
        maxSelectedDepth: 0,
        depthCounts: [],
        hierarchyPending: 0,
        hierarchyRunning: 0,
        contentPending: 0,
        contentRunning: 0,
        contentDeferred: 0,
        traversalMs: 0,
        nodesVisited: 0,
        hierarchyMs: 0,
        attachMs: 0,
        refinement: 'full'
    };

    /** Габариты всего тайлсета в мировых координатах — стабильные, не зависят от LOD. */
    readonly bounds = new BoundingBox();

    private rootGeometryBounds: BoundingBox | null = null;

    /**
     * A REPLACE root represents the whole model. Keep its actual size across refinement
     * and eviction so padding in the metadata cannot turn an overview into a close-up.
     * Structural and additive roots use the stable tileset bounds.
     *
     * @returns World-space subject bounds for surface focus.
     */
    get focusBounds(): BoundingBox {
        const root = this.rootTile;
        if (!this.rootGeometryBounds && root?.entity && root.refine === 'REPLACE') {
            const meshes = this.getTileMeshInstances(root);
            const box = meshes[0]?.aabb.clone();
            if (box) {
                for (let i = 1; i < meshes.length; i++) box.add(meshes[i].aabb);
            }
            this.rootGeometryBounds = box ?? this.bounds;
        }
        return this.rootGeometryBounds ?? this.bounds;
    }

    /**
     * «Плотные» габариты корня из метаданных, если тайлсет их сообщает.
     *
     * Кадрировать камеру по кубическому `boundingVolume` неявного дерева — значит увести
     * её в разы дальше самой модели: у храма из ion куб 115 × 95 × 119 м на постройку
     * вдвое меньше.
     */
    private tightRootBox: number[] | null = null;

    constructor(options: TileManagerOptions) {
        this.app = options.app;
        this.camera = options.camera;
        this.onChange = options.onChange;
        this.onWarning = options.onWarning ?? (() => {});
        this.resourceProvider = options.resourceProvider ?? networkTileResourceProvider;
        this.diskCache = this.resourceProvider instanceof DiskCachedTileResourceProvider ? this.resourceProvider : null;
        this.frameRootContent = options.frameRootContent ?? false;
        this.sourceFrame = options.sourceFrame;
        this.materialLighting = new TileMaterialLighting(options.forceUnlit ?? false, options.forceLit ?? false);
        this.options = {
            errorTarget: options.errorTarget ?? 16,
            maxConcurrent: options.maxConcurrent ?? 6,
            maxCachedTiles: options.maxCachedTiles ?? 128
        };
        this.maxCachedBytes = options.maxCachedBytes ?? null;

        this.root = new Entity('tilesRoot', this.app);
        options.parent.addChild(this.root);

        this.queue = new TileRequestQueue(this.options.maxConcurrent);
        this.maxPendingRequests = options.maxPendingRequests ?? Infinity;
        this.minimumRenderableDepth = Math.max(0, Math.floor(options.minimumRenderableDepth ?? 0));
        const interactive = options.interactiveLoading;
        this.interactive = interactive ? {
            settleMs: interactive.settleMs ?? 220,
            motionThresholdPx: interactive.motionThresholdPx ?? 1,
            queueHighWater: Math.max(1, interactive.queueHighWater ?? 12),
            queueLowWater: Math.max(0, Math.min(interactive.queueLowWater ?? 4,
                (interactive.queueHighWater ?? 12) - 1)),
            hierarchyBudgetMs: interactive.hierarchyBudgetMs ?? 3,
            starvationMs: interactive.starvationMs ?? 1500,
            starvationRequests: interactive.starvationRequests ?? 2
        } : null;

    }

    /**
     * Загрузить тайлсет и построить дерево.
     *
     * @param url - Адрес tileset.json.
     */
    async load(url: string) {
        this.diskCache?.setRootTilesetUrl(url);
        const json = await fetchTilesetJson(url, this.resourceProvider);
        if (this.disposed) {
            return;
        }

        const warnings: string[] = [];

        this.orthoProfile = readOrthoProfile(json.asset?.extras);
        this.orthoRaster = readOrthoRasterDetails(json.asset?.extras);
        const colorExtras = (json.asset?.extras as { color?: { range?: string } } | undefined)?.color;
        if (colorExtras?.range === 'hdr') {
            this.isHdrSource = true;
            if (this.orthoRaster) this.orthoRaster.colorRange = 'hdr';
        }
        if (this.orthoProfile) {
            this.options.errorTarget = 1;
            this.options.maxCachedTiles = 512;
            this.maxCachedBytes = (isMobileLayout() ? 128 : 320) * 1024 ** 2;
            this.materialLighting.setMode('unlit');
            const layer = new Layer({ name: 'Heritage 2D', opaqueSortMode: SORTMODE_MANUAL });
            this.imageLayer = layer;
            // After the sky, before depth capture and overlays.
            this.app.scene.layers.insertOpaque(layer, 2);
            this.camera.camera.layers = [...this.camera.camera.layers, layer.id];
        }

        // Рецентровка считается по корневому тайлу ДО построения дерева: она входит в
        // матрицу «тайлсет → мир», по которой считаются габариты всех тайлов.
        this.setupRootTransform(json.root.transform, json.root.boundingVolume?.box, json.root.boundingVolume?.sphere);
        this.updateTilesetToWorld();

        this.baseUrl = url;
        this.rootTile = buildTileTree(json.root, {
            baseUrl: url,
            tilesetToWorld: this.tilesetToWorld,
            warnings,
            provider: this.resourceProvider
        });

        // Неявное дерево: тайлов в JSON нет, они разворачиваются из масок `.subtree`.
        // Корневое поддерево грузится сразу — без него на экране не будет вообще ничего.
        const implicit = readImplicitTiling(json.root, url, this.rootTile.refine);
        if (implicit) {
            this.maxLodDepth = Math.max(0, implicit.availableLevels - 1);
            this.rootTile.implicit = {
                info: implicit,
                coord: { level: 0, x: 0, y: 0, z: 0 },
                expanded: false,
                pending: false
            };
            // Шаблон контента корня — это шаблон, а не готовый URI: до масок неизвестно,
            // есть ли у корневого тайла контент вообще.
            this.rootTile.contentUris = [];
            await this.expandImplicit(this.rootTile, true);
        }

        this.tightRootBox = findTightBoundingBox(json, json.root);
        const contentBox = json.root.content?.boundingVolume?.box;
        if (!this.tightRootBox && this.frameRootContent && contentBox?.length === 12 && contentBox.every(Number.isFinite)) {
            this.tightRootBox = contentBox.slice();
        }
        if (this.orthoRaster && this.orthoRaster.levels === undefined) {
            this.orthoRaster.levels = this.getTreeDepth() + 1;
        }

        // Корневой геометрической ошибкой тайлсета (`json.geometricError`) считается ошибка
        // «ничего не загружено»; на выбор LOD внутри дерева она не влияет, поэтому её
        // достаточно запомнить для отладки.
        this.computeBounds();

        [...new Set(warnings)].forEach(w => this.onWarning(w));
        this.onChange();
    }

    /**
     * Поставить корневой entity поворот осей и сдвиг к началу координат.
     *
     * Итоговая матрица — `Rx(-90) * (ECEF → ENU) * T(-центр)`:
     *
     * 1. сдвиг ставит тайлсет в начало координат (иначе ECEF-координаты порядка 6.4e6 не
     *    переживут float32 в матрицах и вершинах);
     * 2. поворот ECEF → ENU ставит **локальную** вертикаль вверх. Без него «верхом» сцены
     *    становится земная ось, и модель оказывается завалена на угол, равный дополнению
     *    широты: у храма это 28°, и по наклонённому рельефу потом режет плоскость
     *    shadow catcher'а;
     * 3. `Rx(-90)` переводит Z-вверх (система тайлсета) в Y-вверх (система вьюера).
     *
     * У негеографических тайлсетов (координаты маленькие) шаг 2 пропускается.
     *
     * @param rootTransform - `transform` корневого тайла (16 чисел) или undefined.
     * @param box - `boundingVolume.box` корневого тайла.
     * @param sphere - `boundingVolume.sphere` корневого тайла.
     */
    private setupRootTransform(rootTransform: number[] | undefined, box?: number[], sphere?: number[]) {
        if (this.sourceFrame) {
            this.root.setLocalPosition(...this.sourceFrame.position);
            this.root.setLocalRotation(...this.sourceFrame.rotation);
            this.root.setLocalScale(...this.sourceFrame.scale);
            return;
        }
        // Центр тайлсета в его собственной системе — считаем в Float64,
        // чтобы ECEF-координаты (~6.4e6 м) не теряли ~15–25 см точности в Float32 Mat4.
        let bx = 0;
        let by = 0;
        let bz = 0;
        if (box && box.length >= 12) {
            bx = box[0];
            by = box[1];
            bz = box[2];
        } else if (sphere && sphere.length >= 4) {
            bx = sphere[0];
            by = sphere[1];
            bz = sphere[2];
        }
        let cx = bx;
        let cy = by;
        let cz = bz;
        if (rootTransform?.length === 16) {
            cx = rootTransform[0] * bx + rootTransform[4] * by + rootTransform[8] * bz + rootTransform[12];
            cy = rootTransform[1] * bx + rootTransform[5] * by + rootTransform[9] * bz + rootTransform[13];
            cz = rootTransform[2] * bx + rootTransform[6] * by + rootTransform[10] * bz + rootTransform[14];
        }

        const center = new Vec3(cx, cy, cz);
        const rotMat = new Mat4().mul2(
            new Mat4().setFromAxisAngle(Vec3.RIGHT, UP_AXIS_ROTATION),
            ecefToEnuRotation(center)
        );
        const r = rotMat.data;
        const rotQuat = new Quat().setFromMat4(rotMat);
        // -R * center computed strictly in IEEE-754 Float64.
        const tx = -(r[0] * cx + r[4] * cy + r[8] * cz);
        const ty = -(r[1] * cx + r[5] * cy + r[9] * cz);
        const tz = -(r[2] * cx + r[6] * cy + r[10] * cz);
        this.root.setLocalPosition(tx, ty, tz);
        this.root.setLocalRotation(rotQuat);
        this.root.setLocalScale(1, 1, 1);
    }

    /**
     * Transform global source coordinates (including ECEF annotations) into the viewer.
     * @returns A snapshot of the same transform used for tile bounding volumes.
     */
    getSourceToWorldTransform(): Mat4 {
        return this.root.getWorldTransform().clone();
    }

    /**
     * Full IEEE-754 Float64 source-to-world 4x4 column-major matrix (avoids Float32 ~20 cm
     * quantization of 6.4e6 m ECEF translations during GeoJSON import/export round-trips).
     *
     * @returns 16-element column-major Float64Array transform.
     */
    getSourceToWorldTransform64(): Float64Array {
        const p = this.root.getLocalPosition();
        const q = this.root.getLocalRotation();
        const s = this.root.getLocalScale();
        const x = q.x, y = q.y, z = q.z, w = q.w;
        const x2 = x + x, y2 = y + y, z2 = z + z;
        const xx = x * x2, xy = x * y2, xz = x * z2;
        const yy = y * y2, yz = y * z2, zz = z * z2;
        const wx = w * x2, wy = w * y2, wz = w * z2;

        const local = new Float64Array(16);
        local[0] = (1 - (yy + zz)) * s.x;
        local[1] = (xy + wz) * s.x;
        local[2] = (xz - wy) * s.x;
        local[3] = 0;
        local[4] = (xy - wz) * s.y;
        local[5] = (1 - (xx + zz)) * s.y;
        local[6] = (yz + wx) * s.y;
        local[7] = 0;
        local[8] = (xz + wy) * s.z;
        local[9] = (yz - wx) * s.z;
        local[10] = (1 - (xx + yy)) * s.z;
        local[11] = 0;
        local[12] = p.x;
        local[13] = p.y;
        local[14] = p.z;
        local[15] = 1;

        const parent = this.root.parent;
        if (!parent) return local;
        const pm = parent.getWorldTransform().data;
        const out = new Float64Array(16);
        for (let col = 0; col < 4; col++) {
            const c = col * 4;
            const b0 = local[c], b1 = local[c + 1], b2 = local[c + 2], b3 = local[c + 3];
            out[c] = pm[0] * b0 + pm[4] * b1 + pm[8] * b2 + pm[12] * b3;
            out[c + 1] = pm[1] * b0 + pm[5] * b1 + pm[9] * b2 + pm[13] * b3;
            out[c + 2] = pm[2] * b0 + pm[6] * b1 + pm[10] * b2 + pm[14] * b3;
            out[c + 3] = pm[3] * b0 + pm[7] * b1 + pm[11] * b2 + pm[15] * b3;
        }
        return out;
    }

    /**
     * Snapshot the local frame without decomposing a float32 ECEF matrix again.
     * @returns Stable source-to-local transform.
     */
    getSourceFrame(): SourceFrame {
        return {
            position: this.root.getLocalPosition().toArray() as SourceFrame['position'],
            rotation: this.root.getLocalRotation().toArray() as SourceFrame['rotation'],
            scale: this.root.getLocalScale().toArray() as SourceFrame['scale']
        };
    }

    /**
     * Warm a replacement while its predecessor remains visible. Require coverage from
     * every first content branch, rather than replacing a complete model with one tile.
     * @param signal - Cancels an obsolete project selection.
     * @param timeout - Maximum wait for the overview, in milliseconds.
     */
    async prepareReplacement(signal: AbortSignal, timeout = 30000): Promise<void> {
        const started = Date.now();
        await new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout>;
            const finish = (error?: Error) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', aborted);
                if (error) reject(error); else resolve();
            };
            function aborted() {
                finish(new DOMException('Selection cancelled', 'AbortError'));
            }
            const check = () => {
                if (signal.aborted || this.disposed) return aborted();
                const cover: Tile[] = [];
                let pending = false;
                let failed = false;
                let visited = 0;
                const visit = (tile: Tile) => {
                    if (++visited > 4096 || cover.length > 256) {
                        failed = true; return;
                    }
                    if (tile.externalTilesetUri) {
                        if (tile.state === TILE_UNLOADED) this.requestExternalTileset(tile);
                        if (tile.state === TILE_FAILED) failed = true;
                        else if (tile.externalRoot) visit(tile.externalRoot);
                        else pending = true;
                    } else if (tile.contentUris.length && tile.depth >= this.minimumRenderableDepth) {
                        cover.push(tile);
                        this.requestContent(tile, true);
                    } else if (tile.implicit && !tile.implicit.expanded) {
                        this.expandImplicit(tile, true);
                        pending = true;
                    } else {
                        tile.children.forEach(visit);
                    }
                };
                if (this.rootTile) visit(this.rootTile);
                if (failed || cover.some(tile => tile.state === TILE_FAILED)) return finish(new Error('Could not load the model overview.'));
                if (!pending && !cover.length) return finish(new Error('No supported overview tiles for this model.'));
                if (!pending && cover.every(tile => tile.state === TILE_READY)) return finish();
                if (Date.now() - started > timeout) return finish(new Error('The model did not load in time.'));
                timer = setTimeout(check, 50);
            };
            signal.addEventListener('abort', aborted, { once: true });
            check();
        });
    }

    /** Пересчитать матрицу «тайлсет → мир» из текущих трансформаций сцены. */
    private updateTilesetToWorld() {
        this.tilesetToWorld.copy(this.root.getWorldTransform());
    }

    /**
     * Синхронизировать мировые bounding volumes с текущей иерархией сцены.
     *
     * @returns `true`, если трансформ тайлсета изменился.
     */
    syncTransform(): boolean {
        if (!this.rootTile || this.disposed) {
            return false;
        }
        const rootWorld = this.root.getWorldTransform();
        if (matricesEqual(rootWorld, this.parentWorld)) {
            return false;
        }
        this.parentWorld.copy(rootWorld);
        this.rootGeometryBounds = null;
        this.updateTilesetToWorld();
        this.walking.invalidate();
        recomputeWorldVolumes(this.rootTile, this.tilesetToWorld);
        this.computeBounds();
        this.onChange(true);
        return true;
    }

    /** Габариты тайлсета по корневому тайлу — стабильны и не зависят от загруженного. */
    private computeBounds() {
        if (!this.rootTile?.obb) {
            this.bounds.center.set(0, 0, 0);
            this.bounds.halfExtents.set(1, 1, 1);
            return;
        }
        // Для кадрирования предпочитаем «плотные» габариты, если тайлсет их сообщил;
        // на выбор уровня детализации и отсечение это не влияет — там свой объём тайла.
        const worldMatrix = tmpMat.mul2(this.tilesetToWorld, this.rootTile.transform);
        const tight = this.tightRootBox && makeWorldObb({ box: this.tightRootBox }, worldMatrix);
        const obb = tight ?? this.rootTile.obb;
        // Осеориентированная оболочка OBB: полуразмер по каждой оси — сумма модулей
        // проекций полуосей.
        const he = new Vec3();
        obb.halfAxes.forEach((axis) => {
            he.x += Math.abs(axis.x);
            he.y += Math.abs(axis.y);
            he.z += Math.abs(axis.z);
        });
        this.bounds.center.copy(obb.center);
        this.bounds.halfExtents.copy(he);
    }

    /**
     * Кадровое обновление: обход дерева, выбор тайлов, заявки на загрузку, вытеснение.
     *
     * Вызывается вьюером каждый кадр (в том числе когда рендера не будет — обход дешёвый,
     * а решение «нужен ли кадр» принимается по изменению набора видимых тайлов).
     * @param walkView - Interior sphere for orbit, fly or walk, with optional floor support.
     */
    update(walkView?: WalkTileView) {
        if (!this.rootTile || this.disposed || !this.root.enabled) {
            return;
        }

        // Сцену можно двигать гизмо — тогда мировые габариты и ошибка устаревают.
        this.syncTransform();

        const cameraComponent = this.camera.camera;
        if (!cameraComponent) {
            return;
        }

        this.frame++;
        this.queue.setFrame(this.frame);
        if (this.orthoProfile && (cameraComponent.projection === PROJECTION_ORTHOGRAPHIC || this.imageFilterMode !== 'auto')) {
            const gsd = this.orthoProfile.gsdMeters * this.tilesetToWorld.transformVector(this.orthoProfile.up, tmpVecCentral).length();
            const autoNearest = cameraComponent.projection === PROJECTION_ORTHOGRAPHIC &&
                gsd * this.renderHeight() > 2 * cameraComponent.orthoHeight;
            const nearest = this.imageFilterMode === 'nearest' ? true :
                (this.imageFilterMode === 'linear' ? false : autoNearest);
            if (nearest !== this.nearest) {
                this.nearest = nearest;
                for (const { material } of this.getLoadedMeshInstances()) {
                    if (!(material instanceof StandardMaterial)) continue;
                    const map = material.emissiveMap ?? material.diffuseMap;
                    if (map) map.magFilter = nearest ? FILTER_NEAREST : FILTER_LINEAR;
                }
            }
        }

        // На заморозке держим фрустум и параметры камеры с момента заморозки: обход считает
        // ошибку и отбор от «первой» камеры, а живую можно свободно двигать.
        if (!this.frozen) {
            const xrViews = cameraComponent.camera?.xrActive ? cameraComponent.camera.xrViews : null;
            if (xrViews && xrViews.length > 0) {
                while (this.xrFrustums.length < xrViews.length) {
                    this.xrFrustums.push(new Frustum());
                }
                this.xrFrustums.length = xrViews.length;
                for (let i = 0; i < xrViews.length; i++) {
                    // Widen stereo culling frustum (~+12° horizontal, ~+4° vertical) symmetrically
                    // around the optical axis so side tiles activate before entering the lenses
                    // without submitting excessive off-screen geometry to the mobile GPU.
                    tmpXrProjMat.copy(xrViews[i].projMat);
                    tmpXrProjMat.data[0] *= 0.80;
                    tmpXrProjMat.data[8] *= 0.80;
                    tmpXrProjMat.data[5] *= 0.92;
                    tmpXrProjMat.data[9] *= 0.92;
                    tmpMat.mul2(tmpXrProjMat, xrViews[i].viewOffMat);
                    this.xrFrustums[i].setFromMat4(tmpMat);
                }
                this.frustum.setFromMat4(xrViews[0].projViewOffMat);
                this.view.cameraPos.copy(this.camera.getPosition());
                this.view.viewportHeight = xrViews[0].viewport.w > 0 ? xrViews[0].viewport.w : this.renderHeight();
                const p11 = Math.abs(xrViews[0].projMat.data[5]);
                this.view.sseDenominator = p11 > 1e-6 ? 2 / p11 : 2 * Math.tan(0.5 * verticalFovRadians(cameraComponent));

                const nowMs = performance.now();
                const fwd = this.camera.forward;
                if (this.vrHasLastForward && this.vrLastUpdateMs > 0) {
                    const dtSec = Math.max(0.004, Math.min(0.25, (nowMs - this.vrLastUpdateMs) * 0.001));
                    const dot = Math.min(1, Math.max(-1, fwd.dot(this.vrLastForward)));
                    const angDegPerSec = (Math.acos(dot) * (180 / Math.PI)) / dtSec;
                    if (angDegPerSec >= VR_FAST_TURN_DEG_PER_SEC) {
                        this.vrFastTurnUntilMs = nowMs + VR_TURN_SETTLE_MS;
                    }
                }
                this.vrLastForward.copy(fwd);
                this.vrHasLastForward = true;
                this.vrLastUpdateMs = nowMs;
                this.vrFastTurning = nowMs < this.vrFastTurnUntilMs && this.loaded.size > 0;
            } else {
                this.xrFrustums.length = 0;
                this.vrHasLastForward = false;
                this.vrFastTurning = false;
                this.vrFastTurnUntilMs = 0;
                tmpMat.mul2(cameraComponent.projectionMatrix, cameraComponent.viewMatrix);
                this.frustum.setFromMat4(tmpMat);

                this.view.cameraPos.copy(this.camera.getPosition());
                this.view.viewportHeight = this.renderHeight();
                this.view.sseDenominator = 2 * Math.tan(0.5 * verticalFovRadians(cameraComponent));
            }
        }

        // Память меряется до обхода: обход обязан идти уже с поправленным порогом, иначе
        // он успеет заказать то, что бюджет не переживёт. Обратная связь на кадр отстаёт —
        // это и нужно, мгновенная реакция дала бы колебания.
        const cachedBytes = this.cachedBytes();
        const byteBudget = this.cacheByteBudget();
        this.updateErrorTargetScale(cachedBytes, byteBudget);

        const wasInterior = this.interiorSphereRadius !== null;
        this.walkingActive = !!walkView && !this.frozen && !this.queue.isPaused;
        this.interiorSphereRadius = walkView ? interiorRadius(walkView) : null;
        if (walkView) {
            this.interiorSphereCenter.copy(walkView.regionCenter ?? this.view.cameraPos);
        }
        this.queue.setWalking(this.walkingActive);
        if (!this.walkingActive && wasInterior) this.walking.clear();

        // Replay the exact set that was rendered at this instant. Re-running traversal from
        // camera/load timestamps is only an approximation and loses cached selection changes.
        if (this.frozen && this.replayLimit >= 0) {
            const recorded = this.recordedSelectionAt(this.replayLimit);
            if (recorded) {
                const selection = recorded.filter(tile => tile.state === TILE_READY && !!tile.entity);
                this.applySelection(selection);
                this.updateStats(selection, byteBudget);
                return;
            }
        }

        this.beginRefinementFrame();
        // Finish updating both sets of requests before dispatching, including the
        // frame that switches back from interior to ordinary streaming.
        const reconcileInterior = wasInterior || !!walkView;
        const vrActive = this.xrFrustums.length > 0;
        if (vrActive && !this.imageLayer) {
            this.vrGazeForward.copy(this.camera.forward).normalize();
            // Weight dense L12+ tiles higher than coarse tiles: 65 L12 tiles (~3.5M tris stereo)
            // saturate Quest 3 Adreno 740 even when total tile count is ~125. Trimming peripheral
            // tiles first via vrDrawCallScale keeps central gaze sharp L12 at 35-50+ FPS.
            let weightedVis = 0;
            for (let i = 0; i < this.prevSelection.length; i++) {
                const d = this.prevSelection[i].depth;
                weightedVis += d >= 12 ? 1.65 : (d === 11 ? 1.15 : 1);
            }
            if (weightedVis > VR_VISIBLE_TILES_HIGH) {
                this.vrDrawCallScale = Math.min(VR_DRAW_CALL_SCALE_MAX, this.vrDrawCallScale * 1.028);
            } else if (weightedVis < VR_VISIBLE_TILES_LOW && this.vrDrawCallScale > 1) {
                const next = this.vrDrawCallScale / 1.012;
                this.vrDrawCallScale = next < 1.005 ? 1 : next;
            }
        } else {
            this.vrDrawCallScale = 1;
        }
        this.preloadZoneFocusActive = vrActive && !this.imageLayer && !!this.preloadZone &&
            this.distanceToPreloadZoneXZ(this.view.cameraPos) <= PRELOAD_ZONE_EXIT_RELEASE;
        this.lastFrameMemoryRatio = byteBudget > 0 ? cachedBytes / byteBudget : 0;
        // Allow 4 concurrent HTTP fetches in VR to hide proxy latency (3-9 s per range read),
        // while `runInVrDecodeSlot` in tile-content.ts serializes main-thread GLB parses 1-at-a-time
        // so Quest 3 frame pacing stays smooth.
        this.queue.setMaxConcurrent(vrActive ? Math.min(this.options.maxConcurrent, 4) : this.options.maxConcurrent);
        this.queue.setCollecting(reconcileInterior || !!this.interactive || vrActive);
        this.frameHasPendingVisibleTiles = false;
        this.frameHasCoarseGap = false;
        const selection: Tile[] = [];
        const traversalStart = performance.now();
        this.visit(this.rootTile, selection);
        this.progressiveCoarsePassActive = !this.imageLayer && this.frameHasCoarseGap;
        if (this.imageLayer && this.rootTile.state === TILE_READY && !selection.includes(this.rootTile)) {
            selection.unshift(this.rootTile);
        }
        this.frameTraversalMs = performance.now() - traversalStart;
        if (this.walkingActive) {
            const scale = this.root.getWorldTransform().getScale();
            this.walking.update(this.rootTile, this.view.cameraPos, { ...walkView, loadSeconds: this.walkingLoadSeconds, memoryScale: this.errorTargetScale }, this.frame, byteBudget, cachedBytes,
                Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)), {
                    content: (tile) => {
                        if (tile.walkPriority === 'support') this.frameHasPendingVisibleTiles = true;
                        this.requestContent(tile);
                    },
                    metadata: (tile) => {
                        if (tile.walkPriority === 'support') this.frameHasPendingVisibleTiles = true;
                        if (tile.externalTilesetUri && !tile.externalRoot && tile.state === TILE_UNLOADED) this.requestExternalTileset(tile);
                        if (tile.implicit && !tile.implicit.expanded && !tile.implicit.pending && !this.walkingImplicitQueued.has(tile)) {
                            this.walkingImplicitQueued.add(tile);
                            this.queue.push({ tile,
                                walkMetadata: true,
                                run: async () => {
                                    this.walkingImplicitQueued.delete(tile);
                                    if (this.disposed || !this.walkingActive || !this.walking.hasTarget(tile)) return;
                                    await this.expandImplicit(tile, tile.walkPriority === 'support');
                                } });
                        }
                    },
                    intersectsClip: tile => this.intersectsClipBox(tile)
                });
            this.appendSurroundings(selection);
        }
        this.admitHierarchyOfFrame();
        this.admitCandidatesOfFrame();
        if (this.overviewProtectedTiles.size > 0) {
            if (performance.now() > this.overviewWarmupUntil) {
                this.overviewProtectedTiles.clear();
            } else {
                this.overviewProtectedTiles.forEach((tile) => {
                    tile.lastUsedFrame = this.frame;
                    // While the VR map preloader is actively building, give its coarse overview
                    // tiles top download priority so they don't starve behind close-up floor tiles.
                    if (tile.state === TILE_QUEUED) {
                        tile.inFrustum = true;
                        tile.error = Math.max(tile.error, 1e6);
                    }
                });
            }
        }
        if (this.preloadZone) {
            this.stepPreloadZone(cachedBytes, byteBudget);
        }
        if (this.prefetchFocusPos) {
            this.stepPrefetchFocus(cachedBytes, byteBudget);
        }
        const maxPending = this.effectiveMaxPendingRequests();
        if (reconcileInterior || vrActive || Number.isFinite(maxPending)) {
            // Membership, not the priority assigned at enqueue time, determines
            // whether a request is still needed after a turn or radius change.
            const inRegion = (tile: Tile) => this.walking.hasTarget(tile) && this.intersectsClipBox(tile) &&
                (tile.walkPriority === 'support' || !tile.obb || distanceToObb(tile.obb, this.interiorSphereCenter) <= this.interiorSphereRadius);
            const needed = (tile: Tile) => {
                if (tile.lastUsedFrame === this.frame || this.overviewProtectedTiles.has(tile) ||
                    this.preloadZonePinned.has(tile) || this.prefetchFocusPinned.has(tile)) return true;
                if (reconcileInterior) return inRegion(tile);
                if (vrActive) return this.frame - tile.lastUsedFrame <= VR_QUEUE_STALE_FRAMES;
                return false;
            };
            this.queue.remove((tile, entry) => {
                if (entry.walkMetadata) {
                    if (tile.implicit?.expanded || !inRegion(tile)) {
                        this.walkingImplicitQueued.delete(tile);
                        return true;
                    }
                    return false;
                }
                if (needed(tile)) return false;
                this.resetQueuedTile(tile);
                return true;
            });
            if ((reconcileInterior || vrActive) && !this.frozen && !this.queue.isPaused) {
                this.runningTiles.forEach((tile) => {
                    const staleRunning = reconcileInterior ?
                        !needed(tile) :
                        (!this.overviewProtectedTiles.has(tile) && !this.preloadZonePinned.has(tile) &&
                            this.frame - tile.lastUsedFrame > VR_RUNNING_STALE_FRAMES);
                    if (staleRunning && tile.loadToken && !tile.loadToken.cancelled) {
                        tile.loadToken.cancelled = true;
                        tile.loadToken.controller?.abort();
                    }
                });
            }
            this.queue.trim(maxPending).forEach((entry) => {
                if (entry.walkMetadata) this.walkingImplicitQueued.delete(entry.tile);
                else this.resetQueuedTile(entry.tile);
            });
        }
        this.queue.setCollecting(false);

        this.applySelection(selection);
        if (this.lodFade.tick()) {
            this.applyDebugVisibility();
            this.onChange();
        }
        const postEvictBytes = this.evictStale(cachedBytes, byteBudget);
        if (!this.frozen && this.errorTargetScale > 1.001 && postEvictBytes < byteBudget * MEMORY_RELEASE_FRACTION) {
            this.onChange();
        }
        if (!this.vrFastTurning || selection.length === 0 || this.overviewProtectedTiles.size > 0) {
            this.queue.dispatch();
        }
        this.updateStats(selection, byteBudget);
    }

    // Keep the ready rear cover enabled for an immediate turn. Never add a
    // descendant over a REPLACE parent still covering missing visible siblings.
    private appendSurroundings(selection: Tile[]) {
        if (!this.walking.surroundings.length) return;
        let visible: Set<Tile> | undefined;
        for (const tile of this.walking.surroundings) {
            if (tile.state !== TILE_READY || !this.walking.protectedTiles.has(tile) ||
                tile.lastUsedFrame === this.frame || !tile.obb || this.isSphereInFrustum(tile.obb.sphere) ||
                distanceToObb(tile.obb, this.interiorSphereCenter) > this.interiorSphereRadius ||
                !this.intersectsClipBox(tile) || this.lodIsolate !== null && tile.depth !== this.lodIsolate ||
                tile.depth < this.minimumRenderableDepth) continue;
            visible ??= new Set(selection);
            let ancestor = tile.parent;
            while (ancestor && !(ancestor.refine === 'REPLACE' && visible.has(ancestor))) ancestor = ancestor.parent;
            if (!ancestor) selection.push(tile);
        }
    }

    /**
     * Обойти тайл: посчитать метрики, заказать контент, выбрать что показывать.
     *
     * @param tile - Тайл.
     * @param selection - Куда складывать выбранные для отрисовки тайлы.
     * @returns `true`, если поддерево закрывает свою область (нечего показывать поверх).
     */
    private visit(tile: Tile, selection: Tile[]): boolean {
        this.frameNodesVisited++;
        // Exact pixels are clipped in the material shader. This conservative tree test
        // only avoids requesting branches that are definitely outside the kept volume.
        if (!this.intersectsClipBox(tile)) {
            return true;
        }
        // NASA LoadRegionPlugin mask mode: when Isolate is enabled for an active preload zone,
        // skip loading and rendering tiles completely outside the zone (+2 m edge margin),
        // cutting 40-60 background draw calls on Quest 3 while inspecting a single building/hall.
        if (this.preloadZoneIsolate && this.preloadZone && !this.tileIntersectsPreloadZone(tile, 2.0)) {
            return true;
        }
        // The view and the bounded 360° traversal share the same radial limit.
        // Only the view decides when visible REPLACE children can replace a parent.
        tile.inFrustum = !tile.obb || this.isSphereInFrustum(tile.obb.sphere);
        if (!tile.inFrustum) {
            // Cesium VR best practice: keep a lightweight coarse fallback rendered behind the head
            // (including through empty structural wrapper nodes in multi-block tilesets) without
            // issuing any new network requests, so rapid 180° head turns never flash empty voids.
            if (this.xrFrustums.length > 0) {
                this.keepLoadedRearWarm(tile);
            }
            return true;
        }
        const distance = tile.obb ? distanceToObb(tile.obb, this.view.cameraPos) : 0;
        const outsideInterior = this.interiorSphereRadius !== null && !!tile.obb &&
            distanceToObb(tile.obb, this.interiorSphereCenter) > this.interiorSphereRadius;
        const inZone = !!this.preloadZone && this.tileIntersectsPreloadZone(tile);
        const inZoneBuffered = inZone || (!!this.preloadZone && this.tileIntersectsPreloadZone(tile, PRELOAD_ZONE_FOCUS_MARGIN));
        const vrOutsideZoneFocus = this.preloadZoneFocusActive && !inZoneBuffered;
        const allowOutsideZoneLoad = !vrOutsideZoneFocus || tile.depth <= PRELOAD_ZONE_OUTSIDE_MAX_DEPTH;
        tile.lastUsedFrame = this.frame;
        tile.distance = distance;
        tile.central = this.isCentral(tile);
        if (!outsideInterior && tile.walkPriority === 'prefetch') {
            tile.walkPriority = undefined;
            this.walking.invalidate();
        }

        if (allowOutsideZoneLoad && tile.externalTilesetUri && !tile.externalRoot && tile.state === TILE_UNLOADED) {
            if (!outsideInterior && !vrOutsideZoneFocus && !this.preloadZonePinned.has(tile) && tile.central && tile.distance < 35) {
                this.frameHasPendingVisibleTiles = true;
            }
            this.requestExternalTileset(tile);
        }

        // Маски неявного узла грузятся по факту того, что обход до него дошёл, — а не по
        // его экранной ошибке. До масок про узел не известно вообще ничего: ни есть ли у
        // него контент, ни есть ли дети. При этом лишнего не качается: сюда попадают
        // только узлы, в которые родитель решил углубиться.
        if (allowOutsideZoneLoad && !this.interactive && tile.implicit && !tile.implicit.expanded) {
            if (!outsideInterior && !vrOutsideZoneFocus && !this.preloadZonePinned.has(tile) && tile.central && tile.distance < 35) {
                this.frameHasPendingVisibleTiles = true;
            }
            this.expandImplicit(tile);
        }

        const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
        // A JSON leaf with renderable content is the final available LOD even when the exporter
        // left a non-zero geometricError on it (the Syria set does this for every depth-5 leaf).
        // External and unexpanded implicit nodes are not leaves yet: their children are pending.
        const terminal = children.length === 0 && !tile.externalTilesetUri &&
            (!tile.implicit || tile.implicit.expanded);

        tile.error = terminal ? 0 : (tile.obb ? this.projectedError(tile) : Infinity);

        if (allowOutsideZoneLoad && this.interactive && tile.implicit && !tile.implicit.expanded && !tile.implicit.pending) {
            this.offerHierarchyCandidate(tile);
        }

        const zoneBranchReady = inZone && this.preloadZoneReadyAncestors.has(tile);
        const zoneChildrenReady = zoneBranchReady || (inZone && children.length > 0 && children.every((c) => {
            const target = c.externalRoot ?? c;
            return target.contentUris.length === 0 || (target.state === TILE_READY && !!target.entity);
        }));
        const vrActive = this.xrFrustums.length > 0;
        const vrEcc = vrActive ? this.vrGazeEccentricity(tile) : 0;
        const releaseHysteresis = (this.interiorSphereRadius !== null || inZone) ? 0.35 : HYSTERESIS;
        const zoneBoost = zoneChildrenReady ? 0.90 : 1;
        // Outside the interior room sphere, never freeze visible building walls or cull to empty void.
        // Only apply a gentle 1.6x SSE coarsening to distant outdoor scenery outside the preload zone
        // so the preloaded building stays 100% sharp from every side and reloads cleanly after eviction.
        const outsideScale = (outsideInterior && !inZone) ? 1.6 : 1;
        const threshold = this.errorTarget(tile.distance, vrEcc) * zoneBoost * outsideScale * (tile.wasRefined ? 1 - releaseHysteresis : 1 + HYSTERESIS);
        // Structural/external nodes have no drawable fallback of their own. Their children
        // must be visited even when the wrapper's geometricError is zero.
        // Only bypass unloaded intermediate nodes when their preloaded leaf cover is ready in RAM;
        // never force-render L11 across 150 m when normal SSE already picks an appropriate LOD.
        const forcePreloadedBranch = zoneBranchReady && tile.refine === 'REPLACE' && tile.state !== TILE_READY;
        const needsDetail = tile.contentUris.length === 0 || tile.error > threshold || forcePreloadedBranch;

        // In VR, while Phase A (RAM L11) of a preload zone is still downloading, cap live view
        // inside the zone at `preloadZoneRamDepth` so live gaze does not flood the queue with
        // 150+ L12/L13 requests and starve Phase A. Once Phase A finishes (or zone is done), cap
        // at `preloadZoneDiskDepth` (L12) so uncached L13/L14 micro-tiles never clog Wi-Fi.
        const vrRamZoneCap = vrActive && inZone && this.preloadZoneMetaDone &&
            !this.preloadZoneDone && this.preloadZonePhase === 'ram' &&
            tile.depth >= this.preloadZoneRamDepth && tile.state === TILE_READY;
        const vrDiskZoneCap = vrActive && inZone && this.preloadZoneMetaDone &&
            (this.preloadZoneDone || this.preloadZonePhase === 'disk') &&
            tile.depth >= this.preloadZoneDiskDepth && tile.state === TILE_READY;
        const vrTexelCap = (() => {
            if (!this.vrTexelDensityCapEnabled || !vrActive) return false;
            if (tile.state !== TILE_READY || !tile.texelDensity || tile.texelDensity <= 0) return false;
            // Below 35 cm (nose-close inspection of carvings/paintings), never cap by texel density.
            if (tile.distance < 0.35) return false;
            const denom = Math.max(this.view.sseDenominator, 1e-4);
            const pxPerWorldUnit = this.view.viewportHeight / (tile.distance * denom);
            // Foveated PPD: full Quest 3 resolution in the central ±18° gaze cone, tapering down to
            // 0.42x at the outer periphery (matching optics + WebXR fixedFoveation=0.5). When the
            // adaptive draw-call governor kicks in (>135 tiles), trim peripheral texels first while
            // protecting gaze center sharpness.
            const foveaPpdScale = 1 - 0.58 * vrEcc;
            const govWeight = 0.25 + 0.75 * vrEcc;
            const govPpdScale = 1 / (1 + (this.vrDrawCallScale - 1) * govWeight);
            const oversample = tile.wasRefined ? 1.25 : 1.05;
            return tile.texelDensity >= pxPerWorldUnit * foveaPpdScale * govPpdScale * oversample;
        })();
        const vrOutsideZoneCap = vrOutsideZoneFocus &&
            tile.depth >= PRELOAD_ZONE_OUTSIDE_MAX_DEPTH && tile.state === TILE_READY;
        const vrMicroCap = vrOutsideZoneCap || vrRamZoneCap || vrDiskZoneCap || vrTexelCap || (vrActive && this.lastFrameMemoryRatio > 0.70 &&
            tile.geometricError > 0 && tile.geometricError <= 0.07 && tile.state === TILE_READY);

        // Уточняем по экранной ошибке (near/крупные — раньше), но при изоляции не глубже
        // выбранного уровня. Так на больших сценах далёкие/мелкие фрагменты не грузятся
        // (SSE их не требует), а показываются только те тайлы уровня D, до которых обход
        // реально дошёл — то есть видимые вблизи фрагменты, а не весь уровень целиком.
        const refine = !terminal && !vrMicroCap && children.length > 0 &&
            (tile.depth < this.minimumRenderableDepth || needsDetail) &&
            (this.lodIsolate === null || tile.depth < this.lodIsolate);

        // Skip downloading intermediate REPLACE meshes when all finer preloaded leaves inside this
        // zone branch are already TILE_READY in RAM (saves ~35-45% bandwidth and memory).
        const skipIntermediateForReadyZone = refine && zoneBranchReady && tile.refine === 'REPLACE' && tile.state === TILE_UNLOADED;
        // Cesium-style two-pass progressive resolution (`progressiveResolutionHeightFraction = 0.35`):
        // While visible coarse tiles (`error > threshold / 0.35`) are still missing after a teleport
        // or fast pan, finish the even coarse cover first before queuing new fine-detail requests.
        const coarseThreshold = threshold / 0.35;
        const isCoarseNeed = !this.imageLayer && !outsideInterior && !vrOutsideZoneFocus &&
            allowOutsideZoneLoad && tile.error > coarseThreshold;
        if (isCoarseNeed && tile.state !== TILE_FAILED && tile.retryAfterMs === undefined && (
            (tile.contentUris.length > 0 && tile.state !== TILE_READY && !skipIntermediateForReadyZone) ||
            (!!tile.externalTilesetUri && !tile.externalRoot) ||
            (!!tile.implicit && !tile.implicit.expanded)
        )) {
            this.frameHasCoarseGap = true;
        }
        const deferFineForCoarsePass = this.progressiveCoarsePassActive && !this.imageLayer &&
            tile.state === TILE_UNLOADED && !isCoarseNeed && !this.preloadZonePinned.has(tile) &&
            tile.walkPriority !== 'support' && tile.depth > 5;
        if (allowOutsideZoneLoad && !skipIntermediateForReadyZone && !deferFineForCoarsePass) {
            this.requestContent(tile);
        }
        if (!outsideInterior && !vrOutsideZoneFocus && tile.contentUris.length > 0 && (tile.state === TILE_QUEUED || tile.state === TILE_LOADING) &&
            !this.preloadZonePinned.has(tile) && tile.central && tile.distance < 30) {
            this.frameHasPendingVisibleTiles = true;
        }

        // Present the preview before descendants compete for Range reads and decoding.
        // A missing preview must never block traversal of the remaining pyramid.
        if (this.imageLayer && tile === this.rootTile && tile.contentUris.length &&
            tile.state !== TILE_FAILED && !this.prevSelection.length && !this.minimumRenderableDepth && this.lodIsolate === null) {
            return this.selectSelf(tile, selection);
        }

        if (terminal) {
            tile.wasRefined = false;
            return this.selectSelf(tile, selection);
        }

        tile.wasRefined = refine;

        if (!refine) {
            return this.selectSelf(tile, selection);
        }

        if (tile.refine === 'ADD') {
            // ADD: родитель остаётся на экране, дети добавляются поверх.
            const selfCovered = this.selectSelf(tile, selection);
            children.forEach(child => this.visit(child, selection));
            return selfCovered;
        }

        // REPLACE: детей показываем только все разом. Иначе на месте недогруженного
        // ребёнка появится дыра — а родитель ещё на экране и закрывает её целиком.
        // In VR on deep tilesets (10-14 levels), ensure all visible direct REPLACE children are
        // loaded before recursing into ready siblings' deep grandchildren. Otherwise deep leaves
        // (depth 11-13) fill the queue and starve the one missing shallow sibling (depth 5-7) that
        // keeps the entire subtree stuck on a coarse parent blob.
        if (this.xrFrustums.length > 0 && tile.contentUris.length > 0 && tile.state === TILE_READY &&
            tile.depth >= this.minimumRenderableDepth && this.lodIsolate === null) {
            let directBlocked = false;
            const parentErr = Number.isFinite(tile.error) ? tile.error : 1e5;
            for (const child of children) {
                if (!this.ensureDirectReplaceChildReady(child, parentErr)) {
                    directBlocked = true;
                }
            }
            if (directBlocked) {
                return this.selectSelf(tile, selection);
            }
        }

        const sub: Tile[] = [];
        let covered = true;
        for (const child of children) {
            covered = this.visit(child, sub) && covered;
        }
        if (covered && sub.length > 0) {
            selection.push(...sub);
            return true;
        }
        // A culled branch needs no fallback. An empty child *inside* the sphere
        // still needs its ready ancestor, even though selectSelf returned true.
        if (this.interiorSphereRadius !== null && covered &&
            !children.some(child => child.lastUsedFrame === this.frame)) return true;
        // If refinement produced no visible/renderable child, keep the deepest ready ancestor.
        // Sparse trees and imperfect child bounds otherwise make a detailed tile disappear as
        // the camera approaches even though no finer content exists for the current view.
        if (tile.contentUris.length > 0 && this.selectSelf(tile, selection)) {
            return true;
        }
        if (covered) {
            return true;
        }
        // У тайлсетов с пустым корнем (Obj2Tiles умеет так — `--no-root-content`) закрывать
        // нечем, и ждать готовности всех детей значило бы держать пустой экран вместо
        // постепенного проявления сцены.
        // Ни дети, ни родитель не готовы — показываем то, что есть.
        selection.push(...sub);
        return false;
    }

    /**
     * Check whether a direct child of a ready REPLACE parent in VR is either culled or ready to
     * render, requesting only missing frontier children without diving into deep subtrees.
     *
     * @param child - Direct child (or transparent external/structural wrapper) of the REPLACE parent.
     * @param parentError - Screen-space error of the blocked parent, propagated to prioritize unblocking.
     * @returns `true` if this child does not block replacing the parent.
     */
    private ensureDirectReplaceChildReady(child: Tile, parentError: number): boolean {
        if (!this.intersectsClipBox(child)) {
            return true;
        }
        child.inFrustum = !child.obb || this.isSphereInFrustum(child.obb.sphere);
        if (!child.inFrustum) {
            this.keepLoadedRearWarm(child);
            return true;
        }
        const distance = child.obb ? distanceToObb(child.obb, this.view.cameraPos) : 0;
        child.lastUsedFrame = this.frame;
        child.distance = distance;
        child.central = this.isCentral(child);

        // If all preloaded zone leaves beneath this intermediate REPLACE node are already ready in
        // RAM, allow traversal to jump directly to those crisp leaves without loading intermediate LODs.
        if (this.preloadZoneReadyAncestors.has(child)) {
            return true;
        }

        if (child.externalTilesetUri && !child.externalRoot) {
            const projErr = child.obb ? this.projectedError(child) : Infinity;
            child.error = Math.max(projErr, parentError * 0.5);
            if (!this.preloadZonePinned.has(child) && child.central && child.distance < 35) {
                this.frameHasPendingVisibleTiles = true;
            }
            if (child.state === TILE_UNLOADED) {
                this.requestExternalTileset(child);
            }
            return false;
        }
        if (child.externalRoot) {
            return this.ensureDirectReplaceChildReady(child.externalRoot, parentError);
        }
        if (child.implicit && !child.implicit.expanded) {
            if (!this.preloadZonePinned.has(child) && child.central && child.distance < 35) {
                this.frameHasPendingVisibleTiles = true;
            }
            if (!this.interactive) {
                this.expandImplicit(child);
            }
            return false;
        }
        if (child.contentUris.length > 0) {
            if (child.state === TILE_READY) {
                return true;
            }
            if (child.state === TILE_FAILED) {
                // Permanently broken after retries: keep parent fallback without keeping eyesBusy stuck.
                return false;
            }
            const projErr = child.obb ? this.projectedError(child) : Infinity;
            child.error = Math.max(projErr, parentError * 0.5);
            if (!this.preloadZonePinned.has(child) && child.central && child.distance < 30) {
                this.frameHasPendingVisibleTiles = true;
            }
            this.requestContent(child);
            return false;
        }
        if (child.children.length === 0) {
            return true;
        }
        let allReady = true;
        for (const grandchild of child.children) {
            if (!this.ensureDirectReplaceChildReady(grandchild, parentError)) {
                allReady = false;
            }
        }
        return allReady;
    }

    /**
     * Conservative OBB-vs-oriented-box test. Tile corners are transformed into the
     * clipping box's unit space. Their AABB can overestimate an intersection but can
     * never reject visible geometry, which is the safe choice for streaming.
     *
     * @param tile - Tile whose world OBB is tested.
     * @returns Whether the tile can contain geometry kept by the clipping mode.
     */
    private intersectsClipBox(tile: Tile): boolean {
        const matrix = this.clipBoxWorldToLocal;
        const obb = tile.obb;
        if (!matrix || !obb) return true;

        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        for (let x = -1; x <= 1; x += 2) {
            for (let y = -1; y <= 1; y += 2) {
                for (let z = -1; z <= 1; z += 2) {
                    const corner = this.clipBoxCorner.copy(obb.center)
                    .addScaled(obb.halfAxes[0], x)
                    .addScaled(obb.halfAxes[1], y)
                    .addScaled(obb.halfAxes[2], z);
                    matrix.transformPoint(corner, corner);
                    minX = Math.min(minX, corner.x);
                    minY = Math.min(minY, corner.y);
                    minZ = Math.min(minZ, corner.z);
                    maxX = Math.max(maxX, corner.x);
                    maxY = Math.max(maxY, corner.y);
                    maxZ = Math.max(maxZ, corner.z);
                }
            }
        }

        if (this.clipBoxInvert) {
            // In outside mode only reject tiles proven fully contained by the box.
            return !(minX >= -0.5 && maxX <= 0.5 && minY >= -0.5 && maxY <= 0.5 && minZ >= -0.5 && maxZ <= 0.5);
        }
        return !(maxX < -0.5 || minX > 0.5 || maxY < -0.5 || minY > 0.5 || maxZ < -0.5 || minZ > 0.5);
    }

    /**
     * Попробовать выбрать контент самого тайла.
     *
     * @param tile - Тайл.
     * @param selection - Список выбранных для отрисовки.
     * @returns `true`, если область покрыта готовым контентом либо заведомо пуста.
     */
    private selectSelf(tile: Tile, selection: Tile[]): boolean {
        if (tile.depth < this.minimumRenderableDepth) return false;
        // Изоляция уровня: тайлы не своей глубины не выбираем и не считаем «закрывающими»
        // (false), чтобы уже готовые тайлы целевого уровня из `sub` не отбрасывались.
        if (this.lodIsolate !== null && tile.depth !== this.lodIsolate) {
            return false;
        }
        // Неявный узел без загруженных масок — это «пока не знаю»: считать его пустым и
        // закрывающим нельзя, иначе родитель снимет свой контент и на его месте до
        // прихода масок будет дыра.
        if (tile.implicit && !tile.implicit.expanded) {
            return false;
        }
        // An unresolved external JSON is unknown coverage, including after a failed request.
        // Treating it as an empty tile lets a REPLACE ancestor disappear too early.
        if (tile.externalTilesetUri && !tile.externalRoot) return false;
        // Перемотка истории: тайл, доехавший позже отметки, для отбора ещё не существует —
        // ровно как в тот момент времени. Возвращаем «не закрывает», поэтому на экране
        // остаётся родитель, и кадр совпадает с тем, что зритель тогда и видел.
        if (this.replayLimit >= 0 && tile.loadSequence > 0 && tile.loadTime > this.replayLimit) {
            return false;
        }
        if (tile.contentUris.length === 0) {
            return true;
        }
        if (tile.state === TILE_READY && tile.entity) {
            selection.push(tile);
            return true;
        }
        // A failed child does not cover its region. Keep the nearest ready ancestor visible.
        return false;
    }

    /**
     * Walk only already-loaded out-of-frustum branches in VR to keep a shallow coarse cover
     * warm in RAM/VRAM (`lastUsedFrame`) behind the head without rendering off-screen meshes
     * or issuing new downloads, so 180° turns turn meshes on in 0 ms with zero GPU waste.
     *
     * @param tile - Out-of-frustum tile root.
     */
    private keepLoadedRearWarm(tile: Tile) {
        if (tile.depth > 5) return;
        if (tile.state === TILE_READY && tile.contentUris.length > 0) {
            const offDist = tile.obb ? distanceToObb(tile.obb, this.view.cameraPos) : 0;
            const culledErr = tile.obb ? this.projectedError(tile) : 0;
            const offTarget = this.errorTarget(offDist);
            if (tile.depth <= 3 || culledErr <= offTarget * 8) {
                tile.lastUsedFrame = this.frame;
                return;
            }
        }
        const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
        for (const child of children) {
            this.keepLoadedRearWarm(child);
        }
    }

    private scheduleWakeup(delayMs: number) {
        if (this.disposed || this.wakeupTimer !== null) return;
        this.wakeupTimer = setTimeout(() => {
            this.wakeupTimer = null;
            if (!this.disposed) this.onChange();
        }, Math.max(16, Math.round(delayMs)));
    }

    /**
     * Поставить контент тайла в очередь загрузки.
     *
     * @param tile - Тайл.
     * @param force - Bypass the motion regulator for mandatory overview content.
     */
    private requestContent(tile: Tile, force = false) {
        if (tile.contentUris.length === 0 || tile.state !== TILE_UNLOADED) return;
        if (tile.retryAfterMs !== undefined) {
            const remaining = tile.retryAfterMs - performance.now();
            if (remaining > 0) {
                this.scheduleWakeup(remaining + 20);
                return;
            }
            tile.retryAfterMs = undefined;
        }
        // In VR, pause queuing new fine-detail requests while the user is rapidly turning their
        // head (Cesium cullRequestsWhileMoving equivalent) so GLB parsing does not hitch frames.
        if (this.vrFastTurning && !force && tile.depth > 3 && tile.walkPriority !== 'support' &&
            !this.overviewProtectedTiles.has(tile)) {
            return;
        }
        // Walking support is mandatory even while visual refinement is held.
        if (this.interactive && !force && tile.walkPriority !== 'support') {
            this.offerCandidate(tile);
            return;
        }
        const maxPending = this.effectiveMaxPendingRequests();
        if (force && this.queue.pending >= maxPending) return;
        if (!this.queue.accepts(tile, maxPending)) return;
        this.enqueueContent(tile);
    }

    private effectiveMaxPendingRequests(): number {
        return this.xrFrustums.length > 0 ?
            Math.min(this.maxPendingRequests, VR_MAX_PENDING_REQUESTS) :
            this.maxPendingRequests;
    }

    private enqueueContent(tile: Tile) {
        tile.state = TILE_QUEUED;
        const token = { cancelled: false, controller: new AbortController() };
        tile.loadToken = token;

        this.diagnosticTrace?.event('content-queued', tile);
        this.queue.push({
            tile,
            run: async () => {
                if (token.cancelled) {
                    tile.state = TILE_UNLOADED;
                    return;
                }
                tile.state = TILE_LOADING;
                this.runningTiles.add(tile);
                this.diagnosticTrace?.event('content-start', tile);
                let attached = false;
                try {
                    const started = performance.now();
                    const content = await loadTileContent(this.app, tile.contentUris, token, this.resourceProvider);
                    if (content && this.walkingActive && tile.walkPriority === 'prefetch' &&
                        !this.walking.acceptPrefetch(tile, content.bytes)) {
                        destroyTileContent(this.app, content.entity, content.assets, content.cleanup);
                        tile.state = TILE_UNLOADED;
                        this.walking.invalidate();
                        this.diagnosticTrace?.event('content-discarded', tile);
                        return;
                    }
                    if (content) {
                        const ended = performance.now();
                        this.walkingLoadSeconds += (Math.min(8, (ended - started) / 1000) - this.walkingLoadSeconds) * 0.2;
                        if (!content.fromDisk) {
                            this.recordNetworkSample(content.bytes, started, ended);
                        }
                    }
                    this.attachContent(tile, content);
                    attached = Boolean(content && !this.disposed);
                    this.diagnosticTrace?.event(content ? 'content-ready' : 'content-cancelled', tile);
                } catch (err) {
                    // Отменённая загрузка — не ошибка: тайл просто снова «не загружен» и
                    // будет заказан заново, если понадобится. При временном сетевом сбое/таймауте
                    // делаем до MAX_TILE_RETRIES авто-повторов с бэкоффом, чтобы один сбой не
                    // запирал ветку REPLACE навсегда.
                    if (token.cancelled) {
                        tile.state = TILE_UNLOADED;
                        this.diagnosticTrace?.event('content-cancelled', tile, err);
                    } else {
                        const attempt = (tile.retryCount ?? 0) + 1;
                        tile.retryCount = attempt;
                        if (!isNonRetryableTileError(err) && attempt <= MAX_TILE_RETRIES) {
                            const delayMs = TILE_RETRY_DELAYS_MS[Math.min(attempt - 1, TILE_RETRY_DELAYS_MS.length - 1)];
                            tile.state = TILE_UNLOADED;
                            tile.retryAfterMs = performance.now() + delayMs;
                            this.scheduleWakeup(delayMs + 20);
                            this.diagnosticTrace?.event('content-cancelled', tile, err);
                        } else {
                            this.failedTilesCount++;
                            tile.state = TILE_FAILED;
                            this.diagnosticTrace?.event('content-failed', tile, err);
                            console.warn(`Тайл не загрузился: ${tile.contentUris.join(', ')}`, err);
                        }
                    }
                } finally {
                    this.runningTiles.delete(tile);
                    if (token.cancelled) this.walking.invalidate();
                    // Wake up traversal on cancellation/failure so freed concurrency slots refill
                    // immediately even when the camera is stationary (`autoRender === false`).
                    if (!this.disposed && !attached) {
                        this.onChange();
                    }
                }
            }
        });
    }

    private resetQueuedTile(tile: Tile) {
        if (tile.state !== TILE_QUEUED) return;
        this.diagnosticTrace?.event('content-discarded', tile);
        if (tile.loadToken) {
            tile.loadToken.cancelled = true;
            tile.loadToken.controller?.abort();
        }
        tile.loadToken = null;
        tile.state = TILE_UNLOADED;
    }

    /**
     * Привязать загруженный контент к сцене.
     *
     * Вынесено из асинхронной функции намеренно: все поля тайла меняются здесь, в одном
     * синхронном блоке, и между проверкой «контент ещё нужен» и его установкой ничего
     * произойти не может.
     *
     * @param tile - Тайл.
     * @param content - Результат загрузки или `null`, если её отменили.
     */
    private attachContent(tile: Tile, content: TileContentResult | null) {
        const attachStart = performance.now();
        if (!content || this.disposed) {
            if (content) destroyTileContent(this.app, content.entity, content.assets, content.cleanup);
            tile.state = TILE_UNLOADED;
            return;
        }

        tile.entity = content.entity;
        tile.assets = content.assets;
        tile.cleanup = content.cleanup ?? null;
        tile.bytes = content.bytes;
        if (content.isHdr && !this.isHdrSource) {
            this.isHdrSource = true;
            this.onHdrDetected?.();
        }

        // Трансформация тайла задана в системе тайлсета (Z-вверх), а контент под ней —
        // glTF (Y-вверх), отсюда поправка справа.
        tmpMat.mul2(tile.transform, gltfUpAxisTransform());
        setLocalFromMat4(tile.entity, tmpMat);
        tile.entity.enabled = false;
        this.root.addChild(tile.entity);
        if (this.imageLayer) {
            const id = this.imageLayer.id;
            for (const render of tile.entity.findComponents('render') as RenderComponent[]) render.layers = [id];
        }

        const maxTileAniso = Math.min(8, this.app.graphicsDevice.maxAnisotropy || 1);
        const upgradeTileMap = (map: Texture | null | undefined) => {
            if (!map || map.minFilter === FILTER_NEAREST) return;
            // glTF photogrammetry samplers often specify GL_LINEAR (no mipmaps), which causes
            // severe texture shimmering in VR and disables GPU anisotropic filtering.
            if (map.mipmaps && map.minFilter === FILTER_LINEAR) {
                map.minFilter = FILTER_LINEAR_MIPMAP_LINEAR;
            }
            if (maxTileAniso > 1) {
                map.anisotropy = maxTileAniso;
            }
        };
        // Deterministic hardware polygonOffset to eliminate coplanar z-fighting on overlapping
        // 3D Tile skirts and during LOD cross-fades: finer LODs always sit strictly closer than
        // coarser parents, and adjacent siblings (including octree vertical neighbors and
        // cross-block borders) get distinct 8-color 3D spatial slots.
        const spatialSlot = (() => {
            if (tile.implicit?.coord) {
                const c = tile.implicit.coord;
                return (c.x & 1) | ((c.y & 1) << 1) | ((c.z & 1) << 2);
            }
            if (tile.obb) {
                const sx = Math.max(1e-3, tile.obb.halfAxes[0].length() * 2);
                const sy = Math.max(1e-3, tile.obb.halfAxes[1].length() * 2);
                const sz = Math.max(1e-3, tile.obb.halfAxes[2].length() * 2);
                const gx = Math.round(tile.obb.center.x / sx);
                const gy = Math.round(tile.obb.center.y / sy);
                const gz = Math.round(tile.obb.center.z / sz);
                return (gx & 1) | ((gz & 1) << 1) | ((gy & 1) << 2);
            }
            return tile.id & 7;
        })();
        const lodCoarseness = Math.max(0, Math.min(10, 14 - tile.depth));
        const tileDepthBias = lodCoarseness * 24 + spatialSlot * 6;
        const tileSlopeBias = lodCoarseness * 1.4 + spatialSlot * 0.45;

        let totalTexAreaPx = 0;
        const countedMaps = new Set<Texture>();
        this.getTileMeshInstances(tile).forEach((meshInstance) => {
            this.materialLighting.apply(meshInstance.material);
            if (!this.imageLayer) {
                meshInstance.material.depthBias = tileDepthBias;
                meshInstance.material.slopeDepthBias = tileSlopeBias;
            }
            if (!this.imageLayer && meshInstance.material instanceof StandardMaterial) {
                const mat = meshInstance.material;
                upgradeTileMap(mat.diffuseMap);
                upgradeTileMap(mat.emissiveMap);
                const primaryMap = mat.diffuseMap ?? mat.emissiveMap;
                if (primaryMap && primaryMap.width > 0 && primaryMap.height > 0 && !countedMaps.has(primaryMap)) {
                    countedMaps.add(primaryMap);
                    totalTexAreaPx += primaryMap.width * primaryMap.height;
                }
            }
            if (this.imageLayer) {
                meshInstance.drawOrder = tile.depth;
                const material = meshInstance.material;
                material.depthTest = false;
                material.depthWrite = false;
                if (material instanceof StandardMaterial) {
                    material.useSkybox = false;
                    const map = material.emissiveMap ?? material.diffuseMap;
                    if (map) {
                        map.magFilter = this.nearest ? FILTER_NEAREST : FILTER_LINEAR;
                        map.minFilter = map.mipmaps ? FILTER_LINEAR_MIPMAP_LINEAR : FILTER_LINEAR;
                        if (maxTileAniso > 1) map.anisotropy = maxTileAniso;
                        tile.bytes += map.gpuSize;
                        if (tile === this.rootTile && !this.imagePreviewUrl && this.orthoProfile) {
                            this.imagePreviewUrl = captureOrthoPreview(
                                meshInstance, map, this.orthoProfile.widthPx, this.orthoProfile.heightPx
                            );
                        }
                    }
                }
                material.update();
            }
            if (this.clayEnabled) this.clayMaterials.apply(meshInstance);
            this.meshToTile.set(meshInstance, tile);
        });

        if (totalTexAreaPx > 0 && tile.obb) {
            const ax0 = tile.obb.halfAxes[0].length();
            const ax1 = tile.obb.halfAxes[1].length();
            const ax2 = tile.obb.halfAxes[2].length();
            // Two largest half-axes define the dominant surface patch span of the tile.
            let max1 = ax0;
            let max2 = ax1;
            if (max2 > max1) {
                const tmp = max1;
                max1 = max2;
                max2 = tmp;
            }
            if (ax2 > max1) {
                max2 = max1;
                max1 = ax2;
            } else if (ax2 > max2) {
                max2 = ax2;
            }
            const span = max2 > 1e-4 ? 2 * Math.sqrt(max1 * max2) : Math.max(2 * max1, 1e-4);
            // ~0.85 conservative UV packing efficiency factor.
            tile.texelDensity = (Math.sqrt(totalTexAreaPx) * 0.85) / span;
        }
        tile.retryCount = 0;
        tile.retryAfterMs = undefined;
        tile.loadedFromDisk = Boolean(content.fromDisk);
        tile.loadedAtFrame = this.frame;
        tile.state = TILE_READY;
        this.markLoadOrder(tile);
        this.loaded.add(tile);
        this.attachMsAccum += performance.now() - attachStart;
        this.walking.invalidate();
        this.onChange();
    }

    /**
     * Развернуть неявное поддерево тайла: загрузить маски и создать по ним детей.
     *
     * Ленивость здесь принципиальна: у тайлсета из Cesium ion 185 файлов масок на 552
     * тайла, и грузить их разом значило бы 185 запросов до первой картинки.
     *
     * @param tile - Тайл, за которым стоит неявное поддерево.
     * @param force - Bypass the motion regulator for mandatory overview content.
     */
    private async expandImplicit(tile: Tile, force = false) {
        const implicit = tile.implicit;
        if (!implicit || implicit.expanded || implicit.pending) {
            return;
        }
        // Раскрытие иерархии — тоже работа главного потока: у COPC маски собираются из уже
        // разобранной иерархии без сети, поэтому ограничивать число одновременных загрузок
        // бессмысленно, ограничивается время.
        if (!force && !this.admitHierarchy()) {
            this.frameHierarchyDeferred++;
            return;
        }
        implicit.pending = true;
        this.hierarchyRunning++;
        this.diagnosticTrace?.event('hierarchy-start', tile);

        try {
            // Синхронная часть запроса (до первого `await` внутри) идёт прямо здесь, в обходе.
            const requestStart = performance.now();
            const request = loadSubtreeAt(implicit.info, implicit.coord, undefined, this.resourceProvider);
            this.chargeHierarchy(performance.now() - requestStart);
            const subtree = await request;
            if (this.disposed || this.rootTile === null) {
                this.hierarchyRunning--;
                return;
            }

            const expandStart = performance.now();
            const warnings: string[] = [];
            const deferred = expandSubtree(tile, implicit.coord, subtree, implicit.info, {
                tilesetToWorld: this.tilesetToWorld,
                parentTransform: tile.transform,
                baseUrl: this.baseUrl,
                warnings,
                provider: this.resourceProvider
            });

            // Заглушки на границе поддерева: их маски загрузятся, когда обход дойдёт.
            deferred.forEach(({ tile: child, coord }) => {
                child.implicit = { info: implicit.info, coord, expanded: false, pending: false };
            });

            implicit.expanded = true;
            this.diagnosticTrace?.event('hierarchy-ready', tile);
            [...new Set(warnings)].forEach(w => this.onWarning(w));
            this.onChange();
            this.chargeHierarchy(performance.now() - expandStart);
        } catch (err) {
            this.diagnosticTrace?.event('hierarchy-failed', tile, err);
            console.warn('Не удалось развернуть неявное поддерево', implicit.coord, err);
            // Больше не пробуем: иначе обход будет долбить один и тот же битый файл.
            this.hierarchyRunning--;
            this.finishImplicit(implicit, true);
            return;
        }
        this.hierarchyRunning--;
        this.finishImplicit(implicit, false);
    }

    /**
     * Можно ли начать ещё одно раскрытие иерархии в этом кадре.
     *
     * @returns `false`, если регулятор держит уточнение или бюджет кадра исчерпан.
     */
    private admitHierarchy(): boolean {
        if (!this.interactive) {
            return this.queue.pending < this.maxPendingRequests;
        }
        // Очередь контента не принимает заявки — значит, новые узлы всё равно некому
        // грузить, а дерево и обход от них только растут.
        if (this.refinement === 'hold' || !this.admitting ||
            this.hierarchyCreditMs <= 0 || this.hierarchyStartsLeft <= 0 || this.hierarchyRunning >= this.options.maxConcurrent) {
            return false;
        }
        this.hierarchyStartsLeft--;
        return true;
    }

    /**
     * Списать время раскрытия иерархии с бюджета. Продолжение после `await` выполняется уже
     * вне обхода, поэтому перерасход уходит в долг следующим кадрам.
     *
     * @param ms - Затраченное время, мс.
     */
    private chargeHierarchy(ms: number) {
        this.hierarchyMsAccum += ms;
        this.hierarchyCreditMs -= ms;
    }

    /** Определить режим уточнения кадра и выставить его бюджеты. */
    private beginRefinementFrame() {
        this.frameHierarchyDeferred = 0;
        this.frameContentDeferred = 0;
        this.frameNodesVisited = 0;
        this.admitCandidates.length = 0;
        this.hierarchyCandidates.length = 0;

        const interactive = this.interactive;
        if (!interactive) {
            this.refinement = 'full';
            return;
        }

        const now = performance.now();
        if (this.cameraMovedPx() >= interactive.motionThresholdPx) {
            this.lastMotionMs = now;
        }

        if (this.loaded.size === 0 || now - this.lastMotionMs >= interactive.settleMs) {
            // Пока на экране пусто, держать нечего: грубый уровень важнее плавности.
            this.refinement = 'full';
        } else if (now - this.lastRefineMs >= interactive.starvationMs) {
            // Камера движется давно (ходьба, медленный зум): без малой порции облако не
            // уточнилось бы никогда.
            this.refinement = 'trickle';
        } else {
            this.refinement = 'hold';
        }
        if (this.refinement !== 'hold') {
            this.lastRefineMs = now;
        }

        // Гистерезис: дойдя до верхней отметки, ждём нижней. Иначе очередь каждый кадр
        // доливается по одной заявке и постоянно стоит на границе лимита.
        const pending = this.queue.pending;
        if (pending >= interactive.queueHighWater) {
            this.admitting = false;
        } else if (pending <= interactive.queueLowWater) {
            this.admitting = true;
        }

        const trickle = this.refinement === 'trickle';
        this.admitRoom = this.refinement === 'hold' || !this.admitting ? 0 :
            Math.min(interactive.queueHighWater - pending,
                trickle ? interactive.starvationRequests : Number.POSITIVE_INFINITY);
        this.hierarchyStartsLeft = trickle ? interactive.starvationRequests : Number.POSITIVE_INFINITY;
        if (this.refinement !== 'hold') {
            this.hierarchyCreditMs = Math.min(interactive.hierarchyBudgetMs,
                this.hierarchyCreditMs + interactive.hierarchyBudgetMs);
        }
    }

    /**
     * На сколько пикселей сдвинулась картинка с прошлого кадра — грубая оценка по повороту
     * и смещению камеры. Изменение поля зрения и размера окна движением не считается.
     *
     * @returns Оценка сдвига в пикселях; 0 на заморозке и в первом кадре.
     */
    private cameraMovedPx(): number {
        const position = this.camera.getPosition();
        const forward = this.camera.forward;
        let moved = 0;
        const height = this.camera.camera.projection === PROJECTION_ORTHOGRAPHIC ? this.camera.camera.orthoHeight : 0;
        if (height > 0 && this.hasLastCamera && !this.frozen) {
            tmpVecCentral.sub2(position, this.lastCameraPos);
            const pan = Math.hypot(tmpVecCentral.dot(this.camera.right), tmpVecCentral.dot(this.camera.up));
            moved = (pan + Math.abs(height - this.lastOrthoHeight)) * this.view.viewportHeight / (2 * height);
        } else if (this.hasLastCamera && !this.frozen) {
            // Пикселей на радиан в центре кадра.
            const pixelsPerRadian = this.view.viewportHeight / Math.max(this.view.sseDenominator, 1e-6);
            const cos = Math.min(1, Math.max(-1, forward.dot(this.lastCameraForward)));
            const turn = Math.acos(cos);

            // Смещение переводится в угол через расстояние до ближайшего показанного.
            const obb = this.rootTile?.obb;
            const radius = obb ? obb.sphere.radius : 1;
            const toRoot = obb ? distanceToObb(obb, position) : 0;
            const reference = Math.max(toRoot, Number.isFinite(this.nearClipHint) ? 2 * this.nearClipHint : 0, radius * 0.005, 1e-4);
            const shift = position.distance(this.lastCameraPos) / reference;

            moved = (turn + shift) * pixelsPerRadian;
        }
        this.lastOrthoHeight = height;
        this.lastCameraPos.copy(position);
        this.lastCameraForward.copy(forward);
        this.hasLastCamera = true;
        return moved;
    }

    /**
     * Предложить тайл в заявки этого кадра. Держатся только лучшие по приоритету — столько,
     * сколько очередь готова принять.
     *
     * @param tile - Тайл в состоянии «не загружен»; метрики кадра уже посчитаны.
     */
    private offerCandidate(tile: Tile) {
        const candidates = this.admitCandidates;
        if (candidates.includes(tile)) return;
        if (this.admitRoom <= 0) {
            this.frameContentDeferred++;
            return;
        }
        if (candidates.length < this.admitRoom) {
            candidates.push(tile);
            return;
        }
        // Мест нет: кандидат вытесняет худшего, если сам лучше него.
        this.frameContentDeferred++;
        let worst = 0;
        for (let i = 1; i < candidates.length; i++) {
            if (compareTilePriority(candidates[i], candidates[worst], this.frame) > 0) worst = i;
        }
        if (compareTilePriority(tile, candidates[worst], this.frame) < 0) {
            candidates[worst] = tile;
        }
    }

    private compareHierarchyPriority(a: Tile, b: Tile): number {
        const supportA = a.walkPriority === 'support', supportB = b.walkPriority === 'support';
        if (supportA !== supportB) return supportA ? -1 : 1;
        // Establish the coarse footprint before spending the hierarchy budget in one deep
        // octant. Within that footprint, use the same camera/focus priority as content.
        if (a.depth !== b.depth) return a.depth - b.depth;
        return compareTilePriority(a, b, this.frame);
    }

    private offerHierarchyCandidate(tile: Tile) {
        if (this.refinement === 'hold' || !this.admitting || this.hierarchyCreditMs <= 0 ||
            this.hierarchyRunning >= this.options.maxConcurrent) {
            this.frameHierarchyDeferred++;
            return;
        }
        const candidates = this.hierarchyCandidates;
        if (candidates.length < this.options.maxConcurrent) {
            candidates.push(tile);
            return;
        }
        this.frameHierarchyDeferred++;
        let worst = 0;
        for (let i = 1; i < candidates.length; i++) {
            if (this.compareHierarchyPriority(candidates[i], candidates[worst]) > 0) worst = i;
        }
        if (this.compareHierarchyPriority(tile, candidates[worst]) < 0) candidates[worst] = tile;
    }

    private admitHierarchyOfFrame() {
        const candidates = this.hierarchyCandidates;
        if (candidates.length === 0) return;
        candidates.sort((a, b) => this.compareHierarchyPriority(a, b));
        candidates.forEach(tile => this.expandImplicit(tile));
        candidates.length = 0;
    }

    /**
     * Поставить в очередь кандидатов, отобранных обходом. Порядок обхода — в глубину, и без
     * отбора по приоритету детализация шла бы одним октантом, а не от центра кадра.
     */
    private admitCandidatesOfFrame() {
        const interactive = this.interactive;
        const candidates = this.admitCandidates;
        if (!interactive || candidates.length === 0) {
            return;
        }
        candidates.sort((a, b) => compareTilePriority(a, b, this.frame));
        candidates.forEach((tile) => {
            if (tile.state === TILE_UNLOADED) this.enqueueContent(tile);
        });
        candidates.length = 0;
        if (this.queue.pending >= interactive.queueHighWater) {
            this.admitting = false;
        }
    }

    /**
     * Снять пометку «маски грузятся» одним синхронным шагом.
     *
     * Вынесено из асинхронного метода намеренно — те же соображения, что и у
     * `attachContent`: между проверкой и записью полей не должно быть точки ожидания.
     *
     * @param implicit - Состояние неявного узла.
     * @param failed - Помечать ли узел развёрнутым из-за ошибки.
     */
    private finishImplicit(implicit: NonNullable<Tile['implicit']>, failed: boolean) {
        implicit.pending = false;
        this.walking.invalidate();
        if (failed) {
            implicit.expanded = true;
        }
    }

    /**
     * Подгрузить внешний тайлсет и подставить его корень вместо детей тайла.
     *
     * @param tile - Тайл, у которого контент — `tileset.json`.
     */
    private requestExternalTileset(tile: Tile) {
        const uri = tile.externalTilesetUri;
        if (!uri || tile.state !== TILE_UNLOADED) return;
        if (tile.retryAfterMs !== undefined) {
            const remaining = tile.retryAfterMs - performance.now();
            if (remaining > 0) {
                this.scheduleWakeup(remaining + 20);
                return;
            }
            tile.retryAfterMs = undefined;
        }
        tile.state = TILE_QUEUED;
        const token = { cancelled: false, controller: new AbortController() };
        tile.loadToken = token;
        this.diagnosticTrace?.event('external-queued', tile);
        // External JSON can fan out into hundreds of archive reads. Share the geometry
        // queue so metadata cannot flood the connection and delay the visible model.
        this.queue.push({
            tile,
            run: async () => {
                if (token.cancelled || this.disposed) {
                    tile.state = TILE_UNLOADED;
                    return;
                }
                tile.state = TILE_LOADING;
                this.runningTiles.add(tile);
                this.diagnosticTrace?.event('external-start', tile);
                const timeout = createTimeoutSignal(token.controller.signal, TILE_FETCH_TIMEOUT_MS);
                try {
                    const json = await fetchTilesetJson(uri, this.resourceProvider, timeout.signal);
                    token.controller.signal.throwIfAborted();
                    if (this.disposed) return;
                    const warnings: string[] = [];
                    tile.externalRoot = buildTileTree(json.root, {
                        baseUrl: uri,
                        parentTransform: tile.transform,
                        tilesetToWorld: this.tilesetToWorld,
                        parent: tile,
                        warnings,
                        provider: this.resourceProvider
                    });
                    tile.retryCount = 0;
                    tile.retryAfterMs = undefined;
                    tile.state = TILE_READY;
                    this.diagnosticTrace?.event('external-ready', tile);
                    this.walking.invalidate();
                    this.markLoadOrder(tile);
                    [...new Set(warnings)].forEach(w => this.onWarning(w));
                    this.onChange();
                } catch (err) {
                    if (token.cancelled) {
                        tile.state = TILE_UNLOADED;
                        this.diagnosticTrace?.event('external-cancelled', tile, err);
                    } else {
                        const attempt = (tile.retryCount ?? 0) + 1;
                        tile.retryCount = attempt;
                        if (attempt <= MAX_TILE_RETRIES) {
                            const delayMs = TILE_RETRY_DELAYS_MS[Math.min(attempt - 1, TILE_RETRY_DELAYS_MS.length - 1)];
                            tile.state = TILE_UNLOADED;
                            tile.retryAfterMs = performance.now() + delayMs;
                            this.scheduleWakeup(delayMs + 20);
                            this.diagnosticTrace?.event('external-cancelled', tile, err);
                        } else {
                            this.failedTilesCount++;
                            tile.state = TILE_FAILED;
                            this.diagnosticTrace?.event('external-failed', tile, err);
                            console.warn(`Внешний тайлсет не загрузился: ${uri}`, err);
                        }
                    }
                } finally {
                    timeout.cleanup();
                    this.runningTiles.delete(tile);
                    if (token.cancelled) this.walking.invalidate();
                    if (!this.disposed && tile.state !== TILE_READY) {
                        this.onChange();
                    }
                }
            }
        });
    }

    /**
     * Показать выбранные тайлы, спрятать остальные.
     *
     * Кадр запрашивается только если набор изменился: при `autoRender === false` лишний
     * `renderNextFrame` — это лишний кадр каждые 16 мс на неподвижной сцене.
     *
     * @param selection - Тайлы, выбранные обходом этого кадра.
     */
    /**
     * Enable or disable Cesium-style complementary dithered LOD cross-fade transitions.
     *
     * @param enabled - Whether smooth dithered LOD cross-fade is active.
     */
    setLodFadeEnabled(enabled: boolean) {
        if (this.lodFade.setEnabled(enabled)) {
            this.applyDebugVisibility();
            this.onChange();
        }
    }

    /**
     * Enable or disable experimental VR Texel-Density / PPD LOD refinement cap.
     * When enabled in VR, ready tiles whose measured texel density already exceeds
     * ~1.2x the headset's eye pixel resolution at their current distance do not refine deeper.
     *
     * @param enabled - Whether to cap VR tile refinement by measured texel density.
     */
    setVrTexelDensityCap(enabled: boolean) {
        const next = Boolean(enabled);
        if (this.vrTexelDensityCapEnabled === next) return;
        this.vrTexelDensityCapEnabled = next;
        this.onChange();
    }

    private applySelection(selection: Tile[]) {
        const changed = selection.length !== this.prevSelection.length ||
            selection.some((tile, i) => this.prevSelection[i] !== tile);

        if (!changed) return;

        // A cached tile does not fire attachContent again. During an explicit recording,
        // mark it when it first becomes selected by the moving camera; otherwise every
        // cached LOD is stamped at t=0 and all timeline milestones collapse into one dot.
        if (this.recordingStartMs !== null) {
            selection.forEach((tile) => {
                if (tile.state === TILE_READY && tile.loadSequence <= 0) {
                    this.markLoadOrder(tile);
                }
            });
            this.recordSelection(selection);
        }

        if (this.lodFade.enabled && !this.debugIsolatePicked) {
            const nextSet = new Set(selection);
            const prevSet = new Set(this.prevSelection);
            const exiting = this.prevSelection.filter(tile => !nextSet.has(tile));
            const entering = selection.filter(tile => !prevSet.has(tile));
            this.lodFade.onSelectionChanged(exiting, entering);
        }

        this.prevSelection.forEach((tile) => {
            tile.selected = false;
        });

        selection.forEach((tile) => {
            tile.selected = true;
        });

        this.prevSelection = selection.slice();
        this.applyDebugVisibility();
        this.onChange();
    }

    /** Применить обычный LOD-срез либо оставить только выбранный кликом тайл. */
    private applyDebugVisibility() {
        const isolated = this.debugIsolatePicked ? this.debugPickedTile : null;
        this.loaded.forEach((tile) => {
            if (tile.entity) {
                tile.entity.enabled = isolated ? tile === isolated : (tile.selected || this.lodFade.isFadingOut(tile));
            }
        });
    }

    /**
     * Высота картинки в пикселях — та, в которой сцена рисуется на самом деле.
     *
     * Это не размер бэкбуфера: при `camera.pixelScale > 1` сцена рисуется в цель поменьше, а
     * до экрана её растягивает финальный проход. Экранная ошибка обязана считаться от той
     * картинки, которая реально рисуется, иначе уменьшение разрешения не облегчит отбор.
     *
     * Временное понижение на время движения камеры сюда не входит: от него высота меняется
     * дважды за жест, и отбор успевал бы сбросить уровень детализации и заказать его обратно —
     * это видно как моргание. Поэтому вьюер сообщает устойчивую высоту, а к цели рендера мы
     * обращаемся только пока он молчит.
     *
     * @returns Высота картинки в пикселях, минимум 1.
     */
    /**
     * Попадает ли тайл в конус вокруг точки внимания.
     *
     * Конус берём вполовину от вертикального полуугла камеры: достаточно узкий, чтобы «центр»
     * что-то значил, и достаточно широкий, чтобы под него попадало не одно ядро кадра.
     *
     * @param tile - Тайл.
     * @returns `true`, если тайл центральный либо режим приоритета выключен.
     */
    private isCentral(tile: Tile): boolean {
        if (!tile.obb) return true;
        const { orthoHeight, aspectRatio, projection } = this.camera.camera;
        return isCentralInView(
            tile.obb.center,
            tile.obb.sphere.radius,
            projection,
            this.view.cameraPos,
            this.camera.right,
            this.camera.up,
            orthoHeight,
            aspectRatio,
            this.view.sseDenominator,
            this.focusDirection,
            this.focusOrigin
        );
    }

    private projectedError(tile: Tile): number {
        const camera = this.camera.camera;
        return camera.projection === PROJECTION_ORTHOGRAPHIC ?
            tile.geometricError * this.view.viewportHeight / (2 * camera.orthoHeight) :
            screenSpaceError(tile.geometricError, tile.distance, this.view.sseDenominator, this.view.viewportHeight);
    }

    private renderHeight(): number {
        if (this.stableRenderHeight) return Math.max(1, this.stableRenderHeight);
        const target = this.camera.camera?.renderTarget;
        return Math.max(1, target?.height ?? this.app.graphicsDevice.height);
    }

    /**
     * Configure Cesium-style distance-dependent `dynamicScreenSpaceError` relaxation.
     * - `'off'` (desktop orbit/fly): uniform 1.0× SSE across all distances.
     * - `'walk'` (desktop first-person walk): 1.0× near, gently relaxing to ~2.25× at the horizon.
     * - `'vr'` (WebXR stereo): 0.75× near/mid-range (compensating for ~100° stereo FOV), gently relaxing to ~1.75× at the horizon.
     *
     * @param mode - Active dynamic SSE profile.
     */
    setDynamicSseMode(mode: 'off' | 'walk' | 'vr') {
        this.dynamicSseMode = mode;
        this.diskCache?.setWriteThrough(mode === 'vr' || !!this.preloadZone);
    }

    /**
     * Angular gaze eccentricity of a tile in VR: `0` inside the central ±18° sharp fovea cone
     * (or when the tile surrounds the head), ramping smoothly to `1` at ≥48° periphery.
     *
     * @param tile - Tile to test.
     * @returns Normalized eccentricity in `[0, 1]`.
     */
    private vrGazeEccentricity(tile: Tile): number {
        if (!tile.obb) return 0;
        const c = tile.obb.center;
        const p = this.view.cameraPos;
        const dx = c.x - p.x;
        const dy = c.y - p.y;
        const dz = c.z - p.z;
        const dist = Math.hypot(dx, dy, dz);
        const radius = tile.obb.sphere.radius;
        if (dist <= radius + 0.35) return 0;
        const f = this.vrGazeForward;
        const cosAngle = Math.max(-1, Math.min(1, (dx * f.x + dy * f.y + dz * f.z) / dist));
        const centerAngle = Math.acos(cosAngle);
        const halfAngular = Math.asin(Math.min(1, radius / dist));
        const edgeAngle = Math.max(0, centerAngle - halfAngular);
        if (edgeAngle <= VR_FOVEA_INNER_RAD) return 0;
        if (edgeAngle >= VR_FOVEA_OUTER_RAD) return 1;
        return (edgeAngle - VR_FOVEA_INNER_RAD) / (VR_FOVEA_OUTER_RAD - VR_FOVEA_INNER_RAD);
    }

    /**
     * Порог экранной ошибки, действующий сейчас (с учётом Cesium `dynamicScreenSpaceError`
     * по дистанции в VR и пешем режиме прогулки).
     *
     * @param distance - Необязательная дистанция до тайла в мировых единицах.
     * @param vrEccentricity - Угловое смещение от центра взгляда в VR (`0` центр .. `1` край).
     * @returns Порог в пикселях: базовый, загрублённый под память и дистанцию.
     */
    private errorTarget(distance?: number, vrEccentricity = 0): number {
        const base = this.options.errorTarget * this.errorTargetScale;
        // 2D GeoTIFFs require uniform pixel fidelity across the canvas in both desktop and VR.
        if (this.imageLayer) return base;

        const mode = this.xrFrustums.length > 0 ? 'vr' : this.dynamicSseMode;
        if (mode === 'off') return base;

        const d = typeof distance === 'number' && Number.isFinite(distance) ? Math.max(0, distance) : 0;

        if (mode === 'vr') {
            // Keep full crispness within 14 m in the central gaze cone (0.90x), then gently relax
            // toward the horizon (2.0x) and across the peripheral FOV (up to 1.85x at ≥48°), where
            // Quest 3 lenses + fixedFoveation=0.5 already drop resolution. When visible tiles exceed
            // 135, the adaptive governor trims peripheral & mid-far detail first to hold ~50-56 FPS.
            const vrFarSpan = Math.max(90, Math.min(220, this.bounds.halfExtents.length() * 0.35));
            const t = d > 14 ? (1 - Math.exp(-(d - 14) / vrFarSpan)) : 0;
            const distScale = 0.90 + 1.10 * t;
            const foveaScale = 1 + 0.85 * vrEccentricity;
            const farWeight = d > 8 ? Math.min(1, (d - 8) / 14) : 0;
            const govWeight = 0.20 + 0.80 * Math.max(vrEccentricity, farWeight);
            const govScale = 1 + (this.vrDrawCallScale - 1) * govWeight;
            return base * distScale * foveaScale * govScale;
        }

        // Desktop first-person walk: full 1.0x detail up to 25 m, gently relaxing to 2.25x at horizon.
        const farSpan = Math.max(80, Math.min(220, this.bounds.halfExtents.length() * 0.35));
        const t = d > 25 ? (1 - Math.exp(-(d - 25) / farSpan)) : 0;
        return base * (1.0 + 1.25 * t);
    }

    /**
     * Сколько байт контента сейчас в памяти.
     *
     * @returns Сумма по загруженным тайлам.
     */
    private cachedBytes(): number {
        let bytes = 0;
        this.loaded.forEach((tile) => {
            bytes += tile.bytes;
        });
        return bytes;
    }

    /**
     * Подтянуть порог экранной ошибки под текущее давление на память.
     *
     * Вверх — пока кэш не влезает в бюджет; вниз — только когда он опустился заметно ниже
     * (см. `MEMORY_RELEASE_FRACTION`), и вчетверо медленнее. Оба хода мелкими шагами:
     * порог виден на экране как уровень детализации.
     *
     * Полностью колебания это не убирает и убрать не может: тайл неделим, поэтому бюджет
     * меньше одного тайла не выполним в принципе, и система будет медленно ходить между
     * двумя уровнями. На осмысленных бюджетах (много тайлов) она сходится.
     *
     * @param cachedBytes - Сколько байт сейчас в памяти.
     * @param byteBudget - Текущий потолок.
     */
    private updateErrorTargetScale(cachedBytes: number, byteBudget: number) {
        if (cachedBytes > byteBudget) {
            this.errorTargetScale = Math.min(
                MEMORY_ERROR_SCALE_MAX,
                this.errorTargetScale * (1 + MEMORY_ERROR_SCALE_STEP)
            );
        } else if (cachedBytes < byteBudget * MEMORY_RELEASE_FRACTION && this.errorTargetScale > 1) {
            const step = this.imageLayer ? 0.08 : MEMORY_ERROR_RELAX_STEP;
            const next = this.errorTargetScale / (1 + step);
            this.errorTargetScale = next < 1.005 ? 1 : next;
        }
    }

    /**
     * Потолок кэша в байтах контента.
     *
     * Считается на каждом вызове, а не запоминается: и размер окна, и `camera.pixelScale`
     * меняются на ходу, а вместе с ними меняется и то, сколько тайлов отбирается по
     * экранной ошибке.
     *
     * @returns Бюджет в байтах.
     */
    private cacheByteBudget(): number {
        if (this.maxCachedBytes !== null) {
            return this.maxCachedBytes;
        }

        const target = this.camera.camera?.renderTarget;
        const device = this.app.graphicsDevice;
        const pixels = Math.max(1, (target?.width ?? device.width) * (target?.height ?? device.height));
        const budget = Math.min(
            CACHE_BYTES_MAX,
            Math.max(CACHE_BYTES_MIN, pixels * CACHE_BYTES_PER_PIXEL)
        );

        if (this.xrFrustums.length > 0) {
            return this.preloadZone ? CACHE_BYTES_VR_ZONE_MAX : CACHE_BYTES_VR_MAX;
        }

        // `deviceMemory` отдаёт только Chromium; где его нет, остаётся общий потолок.
        const memoryGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
        const lowMemory = typeof memoryGb === 'number' && memoryGb <= CACHE_LOW_MEMORY_GB;
        const scaled = lowMemory ? budget / 2 : budget;

        // Грубый указатель + тач — это телефон или планшет. Проверяются оба признака: у
        // сенсорного ноутбука тачскрин есть, но основной указатель всё равно мышь, и
        // резать ему кэш не за что.
        const coarsePointer = typeof matchMedia === 'function' &&
            matchMedia('(pointer: coarse)').matches &&
            navigator.maxTouchPoints > 0;

        return coarsePointer ? Math.min(scaled, CACHE_BYTES_MOBILE_MAX) : scaled;
    }

    /**
     * Вытеснить лишнее из памяти.
     *
     * Потолка два: по числу тайлов — он держит в узде количество entity и драв-коллов, и по
     * байтам контента — он держит память. Одного числа тайлов мало: 128 тайлов по 10 МБ и
     * 128 по 200 КБ отличаются на три порядка. Превышение любого запускает вытеснение.
     *
     * Порядок вытеснения — та же лестница приоритетов, что и у загрузки, только с конца:
     * первым уходит то, что грузилось бы последним. Видимый сейчас тайл не выгружается
     * никогда — а значит, когда в бюджет не влезает уже сам видимый набор, вытеснение
     * бессильно и память разгружает загрубление порога (`updateErrorTargetScale`).
     *
     * @param cachedBytes - Сколько байт сейчас в памяти.
     * @param byteBudget - Текущий потолок кэша.
     * @returns Остаток кэшированных байт после вытеснения.
     */
    private evictStale(cachedBytes: number, byteBudget: number): number {
        const isVr = this.xrFrustums.length > 0;
        const vrTileCap = this.preloadZone ? VR_ZONE_MAX_CACHED_TILES : VR_MAX_CACHED_TILES;
        const effectiveMaxTiles = isVr ? Math.max(this.options.maxCachedTiles, vrTileCap) : this.options.maxCachedTiles;
        let excessTiles = this.loaded.size - effectiveMaxTiles;
        // Gently trim ~6% headroom on minor budget touch (avoiding -88 MB cliff purges that evict
        // an entire wing of the building); only drop to the full release fraction under sustained pressure.
        const targetBytes = this.errorTargetScale > 1.15 ?
            Math.floor(byteBudget * MEMORY_RELEASE_FRACTION * 0.95) :
            (this.errorTargetScale > 1.001 ? Math.floor(byteBudget * 0.94) : byteBudget);
        let excessBytes = cachedBytes - targetBytes;
        let remainingBytes = cachedBytes;
        if (excessTiles <= 0 && excessBytes <= 0) {
            return remainingBytes;
        }

        const candidates = [...this.loaded].filter(tile => (!this.imageLayer || tile.depth > 1) && tile !== this.debugPickedTile &&
            !this.recordedTiles.has(tile) && !this.walking.protectedTiles.has(tile) && !this.preloadZonePinned.has(tile) &&
            !tile.selected && tile.lastUsedFrame !== this.frame);
        if (isVr) {
            const camPos = this.view.cameraPos;
            const roomRadius = this.interiorSphereRadius;
            const roomCenter = this.interiorSphereCenter;
            const hasZone = !!this.preloadZone;
            candidates.sort((a, b) => {
                // Preload Zone protection: evict ALL unseen non-zone tiles (>depth 3) first, and
                // keep the preloaded RAM cover (<= preloadZoneRamDepth) protected above fine L12
                // tiles so the 384 MB / 1280-tile cache never thrashes back to coarse blobs.
                if (hasZone) {
                    const inZoneA = this.tileIntersectsPreloadZone(a);
                    const inZoneB = this.tileIntersectsPreloadZone(b);
                    const ramD = this.preloadZoneMetaDone ? this.preloadZoneRamDepth : 0;
                    const zGroupA = a.depth <= 3 ? 3 : (inZoneA ? (a.depth <= ramD ? 2 : 1) : 0);
                    const zGroupB = b.depth <= 3 ? 3 : (inZoneB ? (b.depth <= ramD ? 2 : 1) : 0);
                    if (zGroupA !== zGroupB) return zGroupA - zGroupB;
                }
                // Interior Room Accumulator: while inside a room, evict ALL unseen exterior
                // mid/fine tiles first so the full 128 MB / 512-tile cache accumulates and locks
                // the room's walls, ceiling, and floor without resetting as the user walks around.
                if (roomRadius !== null) {
                    const inRoomA = !a.obb || distanceToObb(a.obb, roomCenter) <= roomRadius;
                    const inRoomB = !b.obb || distanceToObb(b.obb, roomCenter) <= roomRadius;
                    const groupA = a.depth <= 3 ? 2 : (inRoomA ? 1 : 0);
                    const groupB = b.depth <= 3 ? 2 : (inRoomB ? 1 : 0);
                    if (groupA !== groupB) return groupA - groupB;
                }
                // Keep coarse overview (<=3) and mid-level REPLACE parents (<=7) longest so head
                // turns never evict shallow church/building blocks and snap whole subtrees to blobs.
                const tierA = a.depth <= 3 ? 2 : (a.depth <= 7 ? 1 : 0);
                const tierB = b.depth <= 3 ? 2 : (b.depth <= 7 ? 1 : 0);
                if (tierA !== tierB) return tierA - tierB;
                // True LRU across 360° head turns: evict older unseen tiles before recently viewed ones.
                const frameDiff = a.lastUsedFrame - b.lastUsedFrame;
                if (Math.abs(frameDiff) > 90) return frameDiff;
                // Among similarly aged tiles, evict deeper & farther leaves first.
                if (a.depth !== b.depth) return b.depth - a.depth;
                const distA = a.obb ? distanceToObb(a.obb, camPos) : a.distance;
                const distB = b.obb ? distanceToObb(b.obb, camPos) : b.distance;
                return distB - distA;
            });
        } else {
            candidates.sort((a, b) => compareTilePriority(b, a, this.frame));
        }

        for (const tile of candidates) {
            if (excessTiles <= 0 && excessBytes <= 0) {
                break;
            }
            // `unloadTile` обнуляет `tile.bytes`, поэтому размер снимается до выгрузки.
            const bytes = tile.bytes;
            this.unloadTile(tile);
            excessTiles--;
            excessBytes -= bytes;
            remainingBytes -= bytes;
        }
        return remainingBytes;
    }

    /**
     * Immediately free off-screen / non-visible tiles from GPU RAM while keeping the current
     * camera frame intact and preserving the persistent Quest 3 flash disk cache.
     *
     * @returns Number of bytes freed from GPU RAM.
     */
    flushRamCache(): number {
        this.preloadZonePinned.clear();
        this.preloadZoneReadyAncestors.clear();
        this.prefetchFocusPinned.clear();
        let freedBytes = 0;
        const toUnload = [...this.loaded].filter(tile => (!this.imageLayer || tile.depth > 1) &&
            tile !== this.debugPickedTile &&
            !this.recordedTiles.has(tile) &&
            !tile.selected &&
            tile.depth > 3);
        for (const tile of toUnload) {
            freedBytes += tile.bytes;
            this.unloadTile(tile);
        }
        this.errorTargetScale = 1;
        this.vrDrawCallScale = 1;
        this.preloadZoneLastStepMs = 0;
        if (freedBytes > 0) {
            this.walking.invalidate();
            this.onChange();
        }
        return freedBytes;
    }

    private unloadTile(tile: Tile) {
        this.lodFade.removeTile(tile);
        this.diagnosticTrace?.event('content-evicted', tile);
        if (tile.loadToken) {
            tile.loadToken.cancelled = true;
            tile.loadToken.controller?.abort();
            tile.loadToken = null;
        }
        this.getTileMeshInstances(tile).forEach((meshInstance) => {
            this.clayMaterials.release(meshInstance);
            this.materialLighting.forget(meshInstance.material);
            this.meshToTile.delete(meshInstance);
        });
        if (this.debugPickedTile === tile) {
            this.debugPickedTile = null;
        }
        destroyTileContent(this.app, tile.entity, tile.assets as never[], tile.cleanup);
        tile.entity = null;
        tile.assets = [];
        tile.cleanup = null;
        tile.bytes = 0;
        tile.loadedFromDisk = false;
        tile.loadedAtFrame = undefined;
        if (tile.state === TILE_FAILED) {
            this.failedTilesCount = Math.max(0, this.failedTilesCount - 1);
        }
        tile.state = TILE_UNLOADED;
        tile.selected = false;
        this.loaded.delete(tile);
        if (this.preloadZoneReadyAncestors.size > 0) {
            let p: Tile | null = tile;
            while (p) {
                this.preloadZoneReadyAncestors.delete(p);
                p = p.parent;
            }
        }
    }

    private updateStats(selection: Tile[], byteBudget: number) {
        const stats: TileStats = {
            tiles: 0,
            ready: 0,
            loading: 0,
            queued: 0,
            failed: 0,
            selected: selection.length,
            bytes: 0,
            bytesBudget: byteBudget,
            errorTarget: this.errorTarget(),
            errorTargetScale: this.errorTargetScale,
            maxSelectedDepth: 0,
            depthCounts: [],
            depthDiskCounts: [],
            depthRamCounts: [],
            diskStreaming: false,
            hierarchyPending: this.frameHierarchyDeferred,
            hierarchyRunning: this.hierarchyRunning,
            contentPending: this.queue.pending,
            contentRunning: this.queue.running,
            contentDeferred: this.frameContentDeferred,
            traversalMs: this.frameTraversalMs,
            nodesVisited: this.frameNodesVisited,
            hierarchyMs: this.hierarchyMsAccum,
            attachMs: this.attachMsAccum,
            netMbps: this.cachedNetMbps,
            refinement: this.refinement
        };
        this.hierarchyMsAccum = 0;
        this.attachMsAccum = 0;

        this.needsTreeStats = true;
        const depthDiskCounts = stats.depthDiskCounts!;
        const depthRamCounts = stats.depthRamCounts!;
        selection.forEach((tile) => {
            stats.maxSelectedDepth = Math.max(stats.maxSelectedDepth, tile.depth);
            stats.depthCounts[tile.depth] = (stats.depthCounts[tile.depth] ?? 0) + 1;
            if (tile.loadedFromDisk) {
                depthDiskCounts[tile.depth] = (depthDiskCounts[tile.depth] ?? 0) + 1;
            } else {
                const warmInRam = this.preloadZonePinned.has(tile) ||
                    (!!this.preloadZone && this.tileIntersectsPreloadZone(tile) && tile.depth <= this.preloadZoneRamDepth) ||
                    (tile.loadedAtFrame !== undefined && this.frame - tile.loadedAtFrame > 180);
                if (warmInRam) {
                    depthRamCounts[tile.depth] = (depthRamCounts[tile.depth] ?? 0) + 1;
                }
            }
        });
        if (this.diskCache && this.runningTiles.size > 0) {
            let allRunningFromDisk = true;
            this.runningTiles.forEach((tile) => {
                if (!tile.contentUris.length || !tile.contentUris.every(u => this.diskCache!.hasCached(u))) {
                    allRunningFromDisk = false;
                }
            });
            stats.diskStreaming = allRunningFromDisk;
        }

        if (this.walkingActive) stats.walk = this.walking.getStats();
        this.stats = stats;
        if (this.diagnosticTrace) this.collectTreeStats();
        this.diagnosticTrace?.sample(stats, this.root.getWorldTransform().data, this.focusDirection);
    }

    /**
     * Мешы видимых сейчас тайлов.
     *
     * Нужны инструментам вьюера (выделение, измерения, точки интереса): они работают по
     * списку `MeshInstance`, а не по графу сцены, и статический список, собранный при
     * загрузке модели, для тайлов не подходит — набор видимого меняется каждый кадр.
     *
     * @returns Меши выбранных обходом тайлов.
     */
    getVisibleMeshInstances(): MeshInstance[] {
        const result: MeshInstance[] = [];
        const visibleTiles = this.debugIsolatePicked && this.debugPickedTile ?
            [this.debugPickedTile] : this.prevSelection;
        visibleTiles.forEach((tile) => {
            if (!tile.entity?.enabled) {
                return;
            }
            result.push(...this.getTileMeshInstances(tile));
        });
        return result;
    }

    /**
     * Offscreen support is available to walking collision probes without drawing it.
     * @returns One covered support LOD, or visible meshes while regional support is unavailable.
     */
    getWalkMeshInstances(): MeshInstance[] {
        // Always include currently visible tile meshes so VR trigger teleport, ruler, and markup
        // hit floors/walls across the entire room, plus off-screen underfoot tiles so walking up
        // stairs or looking straight up never falls through culled steps (both indoors and outdoors).
        const meshes = new Set<MeshInstance>(this.getVisibleMeshInstances());
        if (!this.root.enabled) return [...meshes];
        if (this.walkingActive && this.walking.support.size > 0) {
            this.walking.support.forEach(tile => this.getTileMeshInstances(tile).forEach(mesh => meshes.add(mesh)));
        }
        // Outdoors (e.g. porch stairs, bridges, balconies) walkingActive is false, yet the step
        // directly beneath the user's boots sits below the camera frustum. Include the finest
        // loaded tiles within 4.5 units of the camera without adding coarse parents over ready kids.
        const camPos = this.view.cameraPos;
        const underfootRadius = 4.5;
        this.loaded.forEach((tile) => {
            if (tile.selected || !tile.entity || !tile.obb) return;
            if (distanceToObb(tile.obb, camPos) > underfootRadius) return;
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            if (children.length > 0 && children.some((c) => {
                const target = c.externalRoot ?? c;
                return target.state === TILE_READY && !!target.entity;
            })) {
                return;
            }
            this.getTileMeshInstances(tile).forEach(mesh => meshes.add(mesh));
        });
        return [...meshes];
    }

    /**
     * Record one completed GLB download and recompute aggregate real-world throughput (Mbps)
     * by merging overlapping wall-clock download intervals (avoids 6x concurrency inflation
     * and avoids dropping to 0 when the camera is idle).
     *
     * @param bytes - Downloaded GLB size in bytes.
     * @param startMs - Request start timestamp (`performance.now()`).
     * @param endMs - Request completion timestamp (`performance.now()`).
     */
    private recordNetworkSample(bytes: number, startMs: number, endMs: number) {
        if (bytes <= 0 || endMs <= startMs) return;
        this.netSamples.push({ bytes, startMs, endMs });
        if (this.netSamples.length > 16) {
            this.netSamples.shift();
        }
        const sorted = this.netSamples.slice().sort((a, b) => a.startMs - b.startMs);
        let totalBytes = 0;
        let mergedMs = 0;
        let curStart = sorted[0].startMs;
        let curEnd = sorted[0].endMs;
        for (let i = 0; i < sorted.length; i++) {
            const s = sorted[i];
            totalBytes += s.bytes;
            if (s.startMs <= curEnd) {
                if (s.endMs > curEnd) curEnd = s.endMs;
            } else {
                mergedMs += Math.max(5, curEnd - curStart);
                curStart = s.startMs;
                curEnd = s.endMs;
            }
        }
        mergedMs += Math.max(5, curEnd - curStart);
        if (mergedMs > 0) {
            const mbps = (totalBytes * 8) / (mergedMs * 1000);
            this.cachedNetMbps = Math.round(mbps * 10) / 10;
        }
    }

    private tileIntersectsPreloadZone(tile: Tile, margin = 0): boolean {
        const z = this.preloadZone;
        if (!z) return false;
        const obb = tile.obb;
        if (!obb) return true;
        const ax = obb.halfAxes;
        const ex = Math.abs(ax[0].x) + Math.abs(ax[1].x) + Math.abs(ax[2].x);
        const ez = Math.abs(ax[0].z) + Math.abs(ax[1].z) + Math.abs(ax[2].z);
        return obb.center.x + ex >= z.minX - margin && obb.center.x - ex <= z.maxX + margin &&
            obb.center.z + ez >= z.minZ - margin && obb.center.z - ez <= z.maxZ + margin;
    }

    /**
     * Check whether a world position sits inside (or within `margin` scene units of) the active
     * VR preload zone rectangle. Used to skip heavy auto-interior walking prefetch inside an
     * already preloaded zone where base L11 is resident in RAM and L12 is cached on disk.
     *
     * @param pos - World-space position (typically camera/head).
     * @param margin - Optional outer buffer in scene units.
     * @returns `true` if a preload zone is active and `pos` is within `margin` of it.
     */
    isInPreloadZone(pos: Vec3, margin = 0): boolean {
        return !!this.preloadZone && this.distanceToPreloadZoneXZ(pos) <= margin;
    }

    private distanceToPreloadZoneXZ(pos: Vec3): number {
        const z = this.preloadZone;
        if (!z) return Number.POSITIVE_INFINITY;
        const dx = pos.x < z.minX ? (z.minX - pos.x) : (pos.x > z.maxX ? (pos.x - z.maxX) : 0);
        const dz = pos.z < z.minZ ? (z.minZ - pos.z) : (pos.z > z.maxZ ? (pos.z - z.maxZ) : 0);
        return Math.hypot(dx, dz);
    }

    /**
     * Snapshot of persistent Quest 3 flash disk cache statistics for the current tileset.
     *
     * @returns Disk cache stats, or `null` if disk caching is not attached.
     */
    getDiskCacheStats(): DiskCacheStats | null {
        return this.diskCache ? this.diskCache.getStats() : null;
    }

    /**
     * Clear all tiles cached on local flash storage for the current tileset.
     */
    async clearDiskCache(): Promise<void> {
        this.preloadZoneDiskAbort?.abort();
        this.preloadZoneDiskAbort = null;
        this.preloadZoneDiskInFlight.clear();
        this.preloadZoneDiskFailed.clear();
        this.preloadZoneDiskRetries.clear();
        this.preloadZoneDiskRetryAfter.clear();
        if (this.preloadZone && this.preloadZonePhase !== 'ram') {
            this.preloadZonePhase = 'ram';
            this.preloadZoneDone = false;
            this.preloadZoneCompletedDepth = 0;
            this.preloadZoneRamReady = 0;
            this.preloadZoneRamOnDisk = 0;
            this.preloadZoneRamTotal = 0;
            this.preloadZoneDiskReady = 0;
            this.preloadZoneDiskInRam = 0;
            this.preloadZoneDiskOnDisk = 0;
            this.preloadZoneDiskTotal = 0;
            this.preloadZoneDiskBytes = 0;
            this.preloadZoneEstTotalBytes = 0;
            this.preloadZoneMetaDone = false;
            this.preloadZoneRamTargets = [];
            this.preloadZoneDiskTargets = [];
            this.preloadZoneLastStepMs = 0;
        }
        await this.diskCache?.clear();
        this.onChange();
    }

    /**
     * World-space 3D bounds and state of the active VR preload zone for rendering the subtle
     * perimeter boundary wireframe in 3D space.
     *
     * @returns World bounds and status, or `null` when no preload zone is active.
     */
    getPreloadZoneVisualBounds(): {
        minX: number;
        maxX: number;
        minZ: number;
        maxZ: number;
        minY: number;
        maxY: number;
        done: boolean;
        phase: 'ram' | 'disk' | 'done';
        } | null {
        if (!this.preloadZone) return null;
        const bMin = this.bounds.getMin();
        const bMax = this.bounds.getMax();
        const hasTightY = Number.isFinite(this.preloadZoneMinY) && Number.isFinite(this.preloadZoneMaxY) &&
            this.preloadZoneMaxY > this.preloadZoneMinY;
        return {
            minX: this.preloadZone.minX,
            maxX: this.preloadZone.maxX,
            minZ: this.preloadZone.minZ,
            maxZ: this.preloadZone.maxZ,
            minY: hasTightY ? this.preloadZoneMinY : bMin.y,
            maxY: hasTightY ? this.preloadZoneMaxY : bMax.y,
            done: this.preloadZoneDone,
            phase: this.preloadZoneDone ? 'done' : this.preloadZonePhase
        };
    }

    /**
     * Set or clear a user-selected XZ preload zone (full vertical column from ground to roof/domes).
     * Expands metadata down to leaves directly (skipping intermediate REPLACE meshes to save ~40%
     * bandwidth and RAM), fills GPU RAM up to 192 MB while writing through to flash storage, then
     * continues deeper/remaining leaves straight to Quest 3 flash storage (up to ~2 GB).
     * Always yields Wi-Fi priority to the user's live gaze / interior room while walking.
     *
     * @param zone - World-space XZ rectangle, or `null` to clear and release pinned tiles.
     * @param options - Optional max LOD depth (`11` fast RAM, `12` full Disk) and mask isolation flag.
     * @param options.maxDepth - Maximum preload depth (`11` or `12`).
     * @param options.isolate - Whether to hide and skip tiles outside the zone (`mask: true`).
     */
    setPreloadZone(
        zone: { minX: number; maxX: number; minZ: number; maxZ: number } | null,
        options?: { maxDepth?: number; isolate?: boolean }
    ) {
        if (!zone) {
            this.preloadZone = null;
            this.preloadZoneMaxDepth = 12;
            this.preloadZoneIsolate = false;
            this.preloadZonePinned.clear();
            this.preloadZoneReadyAncestors.clear();
            this.preloadZoneDiskAbort?.abort();
            this.preloadZoneDiskAbort = null;
            this.preloadZoneDiskInFlight.clear();
            this.preloadZoneDiskFailed.clear();
            this.preloadZoneDiskRetries.clear();
            this.preloadZoneDiskRetryAfter.clear();
            this.preloadZonePhase = 'ram';
            this.preloadZoneCompletedDepth = 0;
            this.preloadZoneDone = false;
            this.preloadZoneReady = 0;
            this.preloadZoneTotal = 0;
            this.preloadZoneRamReady = 0;
            this.preloadZoneRamOnDisk = 0;
            this.preloadZoneRamTotal = 0;
            this.preloadZoneDiskReady = 0;
            this.preloadZoneDiskInRam = 0;
            this.preloadZoneDiskOnDisk = 0;
            this.preloadZoneDiskTotal = 0;
            this.preloadZoneDiskBytes = 0;
            this.preloadZoneEstTotalBytes = 0;
            this.preloadZoneBytes = 0;
            this.preloadZoneMinY = Number.POSITIVE_INFINITY;
            this.preloadZoneMaxY = Number.NEGATIVE_INFINITY;
            this.preloadZoneLastStepMs = 0;
            this.preloadZoneMetaDone = false;
            this.preloadZoneRamDepth = 5;
            this.preloadZoneDiskDepth = 5;
            this.preloadZoneRamTargets = [];
            this.preloadZoneDiskTargets = [];
            this.diskCache?.setWriteThrough(this.dynamicSseMode === 'vr');
            this.onChange();
            return;
        }
        const minX = Math.min(zone.minX, zone.maxX);
        const maxX = Math.max(zone.minX, zone.maxX);
        const minZ = Math.min(zone.minZ, zone.maxZ);
        const maxZ = Math.max(zone.minZ, zone.maxZ);
        const nextMaxDepth = options?.maxDepth === 11 ? 11 : 12;
        if (options?.isolate !== undefined) {
            this.preloadZoneIsolate = Boolean(options.isolate);
        }
        if (this.preloadZone &&
            this.preloadZoneMaxDepth === nextMaxDepth &&
            Math.abs(this.preloadZone.minX - minX) < 1e-3 &&
            Math.abs(this.preloadZone.maxX - maxX) < 1e-3 &&
            Math.abs(this.preloadZone.minZ - minZ) < 1e-3 &&
            Math.abs(this.preloadZone.maxZ - maxZ) < 1e-3) {
            this.onChange();
            return;
        }
        this.preloadZone = { minX, maxX, minZ, maxZ };
        this.preloadZoneMaxDepth = nextMaxDepth;
        this.preloadZonePinned.clear();
        this.preloadZoneReadyAncestors.clear();
        this.preloadZoneDiskAbort?.abort();
        this.preloadZoneDiskAbort = new AbortController();
        this.preloadZoneDiskInFlight.clear();
        this.preloadZoneDiskFailed.clear();
        this.preloadZoneDiskRetries.clear();
        this.preloadZoneDiskRetryAfter.clear();
        this.preloadZonePhase = 'ram';
        this.preloadZoneCompletedDepth = 0;
        this.preloadZoneDone = false;
        this.preloadZoneReady = 0;
        this.preloadZoneTotal = 0;
        this.preloadZoneRamReady = 0;
        this.preloadZoneRamOnDisk = 0;
        this.preloadZoneRamTotal = 0;
        this.preloadZoneDiskReady = 0;
        this.preloadZoneDiskInRam = 0;
        this.preloadZoneDiskOnDisk = 0;
        this.preloadZoneDiskTotal = 0;
        this.preloadZoneDiskBytes = 0;
        this.preloadZoneEstTotalBytes = 0;
        this.preloadZoneBytes = 0;
        this.preloadZoneMinY = Number.POSITIVE_INFINITY;
        this.preloadZoneMaxY = Number.NEGATIVE_INFINITY;
        this.preloadZoneLastStepMs = 0;
        this.preloadZoneMetaDone = false;
        this.preloadZoneRamDepth = 5;
        this.preloadZoneDiskDepth = 5;
        this.preloadZoneRamTargets = [];
        this.preloadZoneDiskTargets = [];
        this.diskCache?.setWriteThrough(true);
        this.onChange();
    }

    /**
     * Toggle NASA LoadRegionPlugin-style mask isolation for the active preload zone.
     * When enabled, tiles outside the selected zone (+2 m border) are neither rendered nor loaded.
     *
     * @param enabled - Whether to isolate rendering strictly to the active preload zone.
     */
    setPreloadZoneIsolate(enabled: boolean) {
        const next = Boolean(enabled) && !!this.preloadZone;
        if (this.preloadZoneIsolate === next) return;
        this.preloadZoneIsolate = next;
        this.onChange();
    }

    /**
     * Fast read-only estimate of tile count and size (MB) for a candidate XZ preload rectangle
     * (inspired by Microsoft Flight Simulator Manual Cache), computed from the current tile tree
     * and measured average tile sizes before downloading starts.
     *
     * @param zone - Candidate world-space XZ rectangle.
     * @param zone.minX - Minimum X coordinate.
     * @param zone.maxX - Maximum X coordinate.
     * @param zone.minZ - Minimum Z coordinate.
     * @param zone.maxZ - Maximum Z coordinate.
     * @param maxDepth - Target preload depth (`11` RAM fast, `12` Disk ultra).
     * @returns Estimated tile count, MB size, and depth.
     */
    estimatePreloadZone(
        zone: { minX: number; maxX: number; minZ: number; maxZ: number },
        maxDepth = 12
    ): { tiles: number; estimatedMb: number; depth: number } {
        const targetDepth = maxDepth === 11 ? 11 : 12;
        if (!this.rootTile || this.disposed) {
            return { tiles: 0, estimatedMb: 0, depth: targetDepth };
        }
        const minX = Math.min(zone.minX, zone.maxX);
        const maxX = Math.max(zone.minX, zone.maxX);
        const minZ = Math.min(zone.minZ, zone.maxZ);
        const maxZ = Math.max(zone.minZ, zone.maxZ);

        // Compute measured average tile byte size from already-loaded detailed tiles.
        let sampleBytes = 0;
        let sampleCount = 0;
        this.loaded.forEach((t) => {
            if (t.depth >= 7 && t.bytes > 0) {
                sampleBytes += t.bytes;
                sampleCount++;
            }
        });
        const avgTileMb = sampleCount >= 4 ?
            Math.max(0.18, Math.min(2.2, (sampleBytes / sampleCount) / 1048576)) :
            (targetDepth <= 11 ? 0.44 : 0.92);

        const intersects = (tile: Tile): boolean => {
            const obb = tile.obb;
            if (!obb) return true;
            const ax = obb.halfAxes;
            const ex = Math.abs(ax[0].x) + Math.abs(ax[1].x) + Math.abs(ax[2].x);
            const ez = Math.abs(ax[0].z) + Math.abs(ax[1].z) + Math.abs(ax[2].z);
            return obb.center.x + ex >= minX && obb.center.x - ex <= maxX &&
                obb.center.z + ez >= minZ && obb.center.z - ez <= maxZ;
        };

        let estTiles = 0;
        const walk = (tile: Tile) => {
            if (!intersects(tile)) return;
            const hasUnexpanded = (tile.externalTilesetUri && !tile.externalRoot) ||
                (tile.implicit && !tile.implicit.expanded);
            if (hasUnexpanded) {
                // Estimate child surface tiles inside the clipped fraction of this unexpanded node.
                let overlapFrac = 1;
                if (tile.obb) {
                    const ax = tile.obb.halfAxes;
                    const ex = Math.max(1e-3, Math.abs(ax[0].x) + Math.abs(ax[1].x) + Math.abs(ax[2].x));
                    const ez = Math.max(1e-3, Math.abs(ax[0].z) + Math.abs(ax[1].z) + Math.abs(ax[2].z));
                    const ox = Math.max(0, Math.min(tile.obb.center.x + ex, maxX) - Math.max(tile.obb.center.x - ex, minX));
                    const oz = Math.max(0, Math.min(tile.obb.center.z + ez, maxZ) - Math.max(tile.obb.center.z - ez, minZ));
                    overlapFrac = Math.max(0.08, Math.min(1, (ox * oz) / (4 * ex * ez)));
                }
                const remLevels = Math.max(0, Math.min(5, targetDepth - tile.depth));
                // Photogrammetry octrees subdivide surface patches by ~3.1x per level on average.
                estTiles += Math.max(1, overlapFrac * Math.pow(3.1, remLevels));
                return;
            }
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            if (children.length === 0 || tile.depth >= targetDepth) {
                if (tile.contentUris.length > 0) estTiles += 1;
                return;
            }
            for (let i = 0; i < children.length; i++) {
                walk(children[i]);
            }
        };
        walk(this.rootTile);

        const tiles = Math.min(2400, Math.max(1, Math.round(estTiles)));
        const estimatedMb = Math.max(1, Math.round(tiles * avgTileMb));
        return { tiles, estimatedMb, depth: targetDepth };
    }

    /**
     * Set an idle background prefetch focus point (e.g. next POI tour stop or active camera flight
     * destination, inspired by Cesium `preloadFlightDestinations`). Uses idle network slots only
     * when live camera tiles are settled and RAM usage is below 78%.
     *
     * @param pos - World-space destination point, or `null` to clear prefetch focus.
     * @param radius - World-space radius around `pos` to warm up (default `24`).
     * @param maxDepth - Maximum LOD depth to prefetch (default `10`).
     */
    setPrefetchFocusPoint(pos: Vec3 | null, radius = 24, maxDepth = 10) {
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
            if (this.prefetchFocusPos) {
                this.prefetchFocusPos = null;
                this.prefetchFocusPinned.clear();
            }
            return;
        }
        const clampedRadius = Math.max(2, radius);
        const clampedDepth = Math.max(4, Math.min(11, Math.round(maxDepth)));
        if (this.prefetchFocusPos &&
            this.prefetchFocusPos.distance(pos) < 0.5 &&
            Math.abs(this.prefetchFocusRadius - clampedRadius) < 0.5 &&
            this.prefetchFocusDepth === clampedDepth) {
            return;
        }
        this.prefetchFocusPos = pos.clone();
        this.prefetchFocusRadius = clampedRadius;
        this.prefetchFocusDepth = clampedDepth;
        this.prefetchFocusPinned.clear();
        this.prefetchFocusLastStepMs = 0;
        this.onChange();
    }

    private stepPrefetchFocus(cachedBytes: number, byteBudget: number) {
        const focusPos = this.prefetchFocusPos;
        if (!focusPos || !this.rootTile || this.disposed || this.frozen || this.queue.isPaused || this.imageLayer) return;
        // Yield 100% bandwidth to live eyes, active preload zone, and memory headroom.
        if (this.frameHasPendingVisibleTiles) return;
        if (this.preloadZone && !this.preloadZoneDone) return;
        if (byteBudget > 0 && cachedBytes >= byteBudget * 0.78) return;
        if (this.queue.pending >= 8) return;

        const now = performance.now();
        if (now - this.prefetchFocusLastStepMs < 500) return;
        this.prefetchFocusLastStepMs = now;

        const isVr = this.xrFrustums.length > 0;
        const depthCap = isVr ? Math.min(this.prefetchFocusDepth, 10) : this.prefetchFocusDepth;
        const radius = this.prefetchFocusRadius;
        let issuedMeta = 0;
        const candidates: Array<{ tile: Tile; dist: number }> = [];

        const walk = (tile: Tile) => {
            if (!this.intersectsClipBox(tile)) return;
            const dist = tile.obb ? distanceToObb(tile.obb, focusPos) : 0;
            if (dist > radius) return;
            if (tile.externalTilesetUri && !tile.externalRoot) {
                if (tile.state === TILE_UNLOADED && issuedMeta < 2) {
                    tile.error = Math.max(tile.error, 8);
                    this.requestExternalTileset(tile);
                    this.prefetchFocusPinned.add(tile);
                    issuedMeta++;
                }
                return;
            }
            if (tile.implicit && !tile.implicit.expanded) {
                if (!tile.implicit.pending && issuedMeta < 2) {
                    this.expandImplicit(tile, true);
                    issuedMeta++;
                }
                return;
            }
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            const isTarget = children.length === 0 || tile.depth >= depthCap;
            if (tile.contentUris.length > 0 && (isTarget || tile.refine === 'ADD')) {
                if (tile.state === TILE_READY) {
                    this.prefetchFocusPinned.add(tile);
                } else if (tile.state === TILE_UNLOADED) {
                    candidates.push({ tile, dist });
                }
            }
            if (!isTarget) {
                for (let i = 0; i < children.length; i++) {
                    walk(children[i]);
                }
            }
        };
        walk(this.rootTile);

        if (candidates.length > 1) {
            candidates.sort((a, b) => a.dist - b.dist);
        }
        const maxIssue = isVr ? 1 : 2;
        for (let i = 0; i < candidates.length && i < maxIssue; i++) {
            const tile = candidates[i].tile;
            tile.error = Math.max(tile.error, 8);
            this.requestContent(tile, true);
            this.prefetchFocusPinned.add(tile);
        }
    }

    /**
     * Current VR map preload zone progress snapshot (RAM + Quest 3 flash disk cache).
     *
     * @returns Status object with active/done/phase flags, depth, counts, and byte usage.
     */
    getPreloadZoneStatus(): {
        active: boolean;
        done: boolean;
        phase: 'ram' | 'disk' | 'done';
        depth: number;
        ready: number;
        total: number;
        ramDepth: number;
        ramReady: number;
        ramInRam: number;
        ramOnDisk: number;
        ramTotal: number;
        diskDepth: number;
        diskReady: number;
        diskInRam: number;
        diskOnDisk: number;
        diskTotal: number;
        zoneDiskBytes: number;
        zoneEstTotalBytes: number;
        bytes: number;
        budgetBytes: number;
        diskAvailable: boolean;
        diskBytes: number;
        diskBudgetBytes: number;
        } {
        const disk = this.diskCache?.getStats();
        return {
            active: !!this.preloadZone,
            done: this.preloadZoneDone,
            phase: this.preloadZoneDone ? 'done' : this.preloadZonePhase,
            depth: this.preloadZoneCompletedDepth,
            ready: this.preloadZoneReady,
            total: this.preloadZoneTotal,
            ramDepth: this.preloadZoneMetaDone ? this.preloadZoneRamDepth : 0,
            ramReady: this.preloadZoneRamReady,
            ramInRam: this.preloadZoneRamReady,
            ramOnDisk: this.preloadZoneRamOnDisk,
            ramTotal: this.preloadZoneRamTotal,
            diskDepth: this.preloadZoneMetaDone && this.preloadZoneDiskDepth > this.preloadZoneRamDepth ? this.preloadZoneDiskDepth : 0,
            diskReady: this.preloadZoneDiskReady,
            diskInRam: this.preloadZoneDiskInRam,
            diskOnDisk: this.preloadZoneDiskOnDisk,
            diskTotal: this.preloadZoneDiskTotal,
            zoneDiskBytes: this.preloadZoneDiskBytes,
            zoneEstTotalBytes: this.preloadZoneEstTotalBytes,
            bytes: this.preloadZoneBytes,
            budgetBytes: this.cacheByteBudget(),
            diskAvailable: Boolean(disk?.available),
            diskBytes: disk?.bytes ?? 0,
            diskBudgetBytes: disk?.budgetBytes ?? 0
        };
    }

    private launchDiskPrefetch(uri: string) {
        if (!this.diskCache || this.preloadZoneDiskInFlight.has(uri) || this.preloadZoneDiskFailed.has(uri)) return;
        const retryAt = this.preloadZoneDiskRetryAfter.get(uri);
        if (retryAt !== undefined) {
            const rem = retryAt - performance.now();
            if (rem > 0) {
                this.scheduleWakeup(rem + 20);
                return;
            }
            this.preloadZoneDiskRetryAfter.delete(uri);
        }
        const abort = this.preloadZoneDiskAbort ?? (this.preloadZoneDiskAbort = new AbortController());
        const signal = abort.signal;
        this.preloadZoneDiskInFlight.add(uri);
        const started = performance.now();
        this.diskCache.prefetchToDisk(uri, signal).then((fetchedBytes) => {
            this.preloadZoneDiskRetries.delete(uri);
            this.preloadZoneDiskRetryAfter.delete(uri);
            if (fetchedBytes > 0) {
                this.recordNetworkSample(fetchedBytes, started, performance.now());
            } else if (this.diskCache && !this.diskCache.hasCached(uri) && !this.diskCache.getStats().quotaExhausted) {
                // Non-cacheable or empty entry: mark failed so Phase B never stalls forever on it.
                this.preloadZoneDiskFailed.add(uri);
            }
        }).catch(() => {
            // Only skip retry/fail tracking when the user explicitly cancelled or cleared the zone.
            if (!signal.aborted) {
                const attempt = (this.preloadZoneDiskRetries.get(uri) ?? 0) + 1;
                this.preloadZoneDiskRetries.set(uri, attempt);
                if (attempt > MAX_TILE_RETRIES) {
                    this.preloadZoneDiskFailed.add(uri);
                    this.preloadZoneDiskRetryAfter.delete(uri);
                } else {
                    const delayMs = TILE_RETRY_DELAYS_MS[Math.min(attempt - 1, TILE_RETRY_DELAYS_MS.length - 1)];
                    this.preloadZoneDiskRetryAfter.set(uri, performance.now() + delayMs);
                    this.scheduleWakeup(delayMs + 20);
                }
            }
        }).finally(() => {
            this.preloadZoneDiskInFlight.delete(uri);
            if (!this.disposed) this.onChange();
        });
    }

    private stepPreloadZone(cachedBytes: number, byteBudget: number) {
        if (!this.preloadZone || !this.rootTile || this.disposed || this.frozen || this.queue.isPaused) return;
        // Throttle to 4 Hz (250 ms) instead of 90 Hz so Quest 3 CPU stays < 0.05 ms/frame.
        // Schedule a one-shot wakeup when throttled so stationary desktop/VR views never stall.
        const now = performance.now();
        const elapsed = now - this.preloadZoneLastStepMs;
        if (elapsed < 250) {
            if (!this.preloadZoneDone) this.scheduleWakeup(260 - elapsed);
            return;
        }
        this.preloadZoneLastStepMs = now;

        // Calculate actual memory occupied by zone tiles in RAM (fast scan of <=640 loaded tiles).
        let zoneLoadedBytes = 0;
        let zoneLoadedTiles = 0;
        this.loaded.forEach((t) => {
            if (this.tileIntersectsPreloadZone(t)) {
                zoneLoadedBytes += t.bytes;
                zoneLoadedTiles++;
            }
        });
        this.preloadZoneBytes = zoneLoadedBytes;

        // Fast O(N) live residency audit across frozen ramTargets & diskTargets (<0.04 ms at 4 Hz)
        // so the dual RAM+Disk bar always reflects which zone tiles are currently in GPU RAM
        // (emerald) vs safely cached on flash Disk (cyan), even after preload finishes.
        const isTileCachedOnDisk = (tile: Tile): boolean => {
            if (!this.diskCache) return false;
            let anyCacheable = false;
            for (let u = 0; u < tile.contentUris.length; u++) {
                const uri = tile.contentUris[u];
                if (!this.diskCache.isCacheable(uri)) continue;
                anyCacheable = true;
                if (!this.diskCache.hasCached(uri)) return false;
            }
            return anyCacheable;
        };

        const refreshDualResidency = () => {
            if (!this.preloadZoneMetaDone) return;
            if (this.preloadZoneRamTargets.length > 0) {
                let inRam = 0;
                let onDiskOnly = 0;
                for (let i = 0; i < this.preloadZoneRamTargets.length; i++) {
                    const t = this.preloadZoneRamTargets[i];
                    if (t.state === TILE_READY && t.entity) inRam++;
                    else if (isTileCachedOnDisk(t)) onDiskOnly++;
                }
                this.preloadZoneRamReady = inRam;
                this.preloadZoneRamOnDisk = onDiskOnly;
                this.preloadZoneRamTotal = Math.max(this.preloadZoneRamTargets.length, inRam + onDiskOnly);
            }
            if (this.preloadZoneDiskTargets.length > 0) {
                let inRam = 0;
                let onDiskOnly = 0;
                for (let i = 0; i < this.preloadZoneDiskTargets.length; i++) {
                    const t = this.preloadZoneDiskTargets[i];
                    if (t.state === TILE_READY && t.entity) inRam++;
                    else if (isTileCachedOnDisk(t)) onDiskOnly++;
                }
                this.preloadZoneDiskInRam = inRam;
                this.preloadZoneDiskOnDisk = onDiskOnly;
                this.preloadZoneDiskTotal = Math.max(this.preloadZoneDiskTargets.length, inRam + onDiskOnly);
                if (this.preloadZonePhase === 'ram' || this.preloadZoneDone) {
                    this.preloadZoneDiskReady = inRam + onDiskOnly;
                }
            }

            // Compute exact downloaded bytes for THIS zone's tiles (independent of unrelated
            // areas cached earlier) plus a live estimated total byte size matching zone progress %.
            let zoneDownloadedBytes = 0;
            const seenUris = new Set<string>();
            const addTileBytes = (t: Tile) => {
                let diskTileBytes = 0;
                for (let u = 0; u < t.contentUris.length; u++) {
                    const uri = t.contentUris[u];
                    if (seenUris.has(uri)) continue;
                    seenUris.add(uri);
                    if (this.diskCache) {
                        diskTileBytes += this.diskCache.getCachedBytes(uri);
                    }
                }
                if (diskTileBytes > 0) {
                    zoneDownloadedBytes += diskTileBytes;
                } else if (t.state === TILE_READY && t.bytes > 0) {
                    zoneDownloadedBytes += t.bytes;
                }
            };
            for (let i = 0; i < this.preloadZoneRamTargets.length; i++) {
                addTileBytes(this.preloadZoneRamTargets[i]);
            }
            for (let i = 0; i < this.preloadZoneDiskTargets.length; i++) {
                addTileBytes(this.preloadZoneDiskTargets[i]);
            }
            this.preloadZoneDiskBytes = zoneDownloadedBytes;

            const hasDiskExtra = this.preloadZoneDiskTargets.length > 0;
            const combinedTotal = hasDiskExtra ?
                (this.preloadZoneRamTotal + this.preloadZoneDiskTotal) :
                this.preloadZoneRamTotal;
            const combinedDone = hasDiskExtra ?
                (Math.min(this.preloadZoneRamTotal, this.preloadZoneRamReady + this.preloadZoneRamOnDisk) +
                    Math.min(this.preloadZoneDiskTotal, this.preloadZoneDiskInRam + this.preloadZoneDiskOnDisk)) :
                Math.min(this.preloadZoneRamTotal, this.preloadZoneRamReady + this.preloadZoneRamOnDisk);
            if (this.preloadZoneDone) {
                this.preloadZoneEstTotalBytes = zoneDownloadedBytes;
            } else if (combinedTotal > 0) {
                // Prior average ~380 KB/tile; blend smoothly into observed average after >= 12 tiles.
                const priorTotal = combinedTotal * 380 * 1024;
                if (combinedDone >= 12 && zoneDownloadedBytes > 0) {
                    const observedTotal = (zoneDownloadedBytes / combinedDone) * combinedTotal;
                    const weight = Math.min(1, (combinedDone - 8) / 40);
                    const est = priorTotal * (1 - weight) + observedTotal * weight;
                    this.preloadZoneEstTotalBytes = Math.max(zoneDownloadedBytes, Math.round(est));
                } else {
                    this.preloadZoneEstTotalBytes = Math.max(zoneDownloadedBytes, priorTotal);
                }
            } else {
                this.preloadZoneEstTotalBytes = 0;
            }
        };

        // Once preloading is complete, keep zero tree-traversal overhead while still updating live
        // RAM/Disk split counts for the map bar.
        if (this.preloadZoneDone) {
            refreshDualResidency();
            return;
        }

        const isVr = this.xrFrustums.length > 0;
        const maxTilesCap = isVr ? Math.max(this.options.maxCachedTiles, VR_ZONE_MAX_CACHED_TILES) : this.options.maxCachedTiles;
        const eyesBusy = this.frameHasPendingVisibleTiles;

        // Helper: collect the exact 100% cover of the selected zone capped at `depthCap`
        // (stops strictly at depthCap, never descending into 20,000+ L14 micro-nodes).
        const collectCover = (depthCap: number, markReadyAncestors: boolean): Tile[] => {
            const out: Tile[] = [];
            const walk = (tile: Tile): { covered: boolean; hasLeaf: boolean } => {
                if (!this.intersectsClipBox(tile) || !this.tileIntersectsPreloadZone(tile)) {
                    return { covered: true, hasLeaf: false };
                }
                if ((tile.externalTilesetUri && !tile.externalRoot) || (tile.implicit && !tile.implicit.expanded)) {
                    return { covered: false, hasLeaf: true };
                }
                const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
                const zoneChildren: Tile[] = [];
                for (let i = 0; i < children.length; i++) {
                    const c = children[i];
                    if (this.intersectsClipBox(c) && this.tileIntersectsPreloadZone(c)) {
                        zoneChildren.push(c);
                    }
                }
                const isTarget = zoneChildren.length === 0 || tile.depth >= depthCap;
                const includeSelf = tile.contentUris.length > 0 && (isTarget || tile.refine === 'ADD');
                if (includeSelf) out.push(tile);

                if (!isTarget) {
                    let allCovered = true;
                    let anyLeaf = false;
                    for (let i = 0; i < zoneChildren.length; i++) {
                        const res = walk(zoneChildren[i]);
                        if (!res.covered) allCovered = false;
                        if (res.hasLeaf) anyLeaf = true;
                    }
                    if (markReadyAncestors && allCovered && anyLeaf && tile.refine === 'REPLACE') {
                        this.preloadZoneReadyAncestors.add(tile);
                    }
                    const selfOk = !includeSelf || (tile.state === TILE_READY && !!tile.entity);
                    return { covered: allCovered && selfOk, hasLeaf: anyLeaf || includeSelf };
                }
                const selfReady = tile.contentUris.length === 0 || (tile.state === TILE_READY && !!tile.entity);
                return { covered: selfReady, hasLeaf: tile.contentUris.length > 0 };
            };
            walk(this.rootTile!);
            return out;
        };

        // Pass 1 (runs ONLY until external metadata finishes expanding, ~1-2 s total):
        // Expand external .json / implicit .subtree up to depth 12, then freeze the RAM & Disk plan.
        if (!this.preloadZoneMetaDone) {
            // Never starve tiny 2-10 KB metadata JSONs behind a busy GLB queue (`pending >= 48`):
            // give them top priority so "Scanning zone…" always finishes in 1-2 s.
            const maxPending = this.effectiveMaxPendingRequests();
            const maxNewMeta = this.queue.pending < Math.max(48, maxPending - 2) ? (eyesBusy ? 6 : 12) : 4;
            let issuedMeta = 0;
            let metaPending = 0;
            let maxTreeDepth = 0;
            let zoneMinY = Number.POSITIVE_INFINITY;
            let zoneMaxY = Number.NEGATIVE_INFINITY;

            const expandMetadata = (tile: Tile) => {
                if (!this.intersectsClipBox(tile) || !this.tileIntersectsPreloadZone(tile)) return;
                if (tile.depth > maxTreeDepth) maxTreeDepth = tile.depth;
                if (tile.obb && tile.contentUris.length > 0 && tile.depth >= 5 && tile.depth <= 11) {
                    const ax = tile.obb.halfAxes;
                    const ey = Math.abs(ax[0].y) + Math.abs(ax[1].y) + Math.abs(ax[2].y);
                    const lo = tile.obb.center.y - ey;
                    const hi = tile.obb.center.y + ey;
                    if (lo < zoneMinY) zoneMinY = lo;
                    if (hi > zoneMaxY) zoneMaxY = hi;
                }
                if (tile.externalTilesetUri && !tile.externalRoot) {
                    if (tile.state === TILE_FAILED) return;
                    metaPending++;
                    if (tile.state === TILE_UNLOADED && issuedMeta < maxNewMeta) {
                        tile.error = Math.max(tile.error, 200);
                        this.requestExternalTileset(tile);
                        this.preloadZonePinned.add(tile);
                        issuedMeta++;
                    } else if (tile.state === TILE_QUEUED || tile.state === TILE_LOADING) {
                        this.preloadZonePinned.add(tile);
                    }
                    return;
                }
                if (tile.implicit && !tile.implicit.expanded) {
                    metaPending++;
                    if (!tile.implicit.pending && issuedMeta < maxNewMeta) {
                        this.expandImplicit(tile, true);
                        issuedMeta++;
                    }
                    return;
                }
                if (tile.depth >= this.preloadZoneMaxDepth) return;
                const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
                for (let i = 0; i < children.length; i++) {
                    expandMetadata(children[i]);
                }
            };

            expandMetadata(this.rootTile);
            if (zoneMaxY > zoneMinY) {
                this.preloadZoneMinY = zoneMinY;
                this.preloadZoneMaxY = zoneMaxY;
            }
            if (metaPending > 0) {
                this.preloadZoneReady = 0;
                this.preloadZoneTotal = metaPending;
                // Keep depth at 0 while scanning subtree JSONs so HUD never flashes L8 -> L12 -> L11.
                this.preloadZoneCompletedDepth = 0;
                return;
            }

            // Metadata expansion finished: compute ramDepth, ramTargets, and diskDepth ONCE.
            const maxDepthCap = Math.min(this.preloadZoneMaxDepth, Math.max(5, maxTreeDepth));
            const ramTileLimit = Math.min(480, Math.max(120, maxTilesCap - 160));
            let ramDepth = Math.min(5, maxDepthCap);
            let ramTargets = collectCover(ramDepth, false);
            for (let d = ramDepth + 1; d <= maxDepthCap; d++) {
                const candidate = collectCover(d, false);
                if (candidate.length <= ramTileLimit) {
                    ramDepth = d;
                    ramTargets = candidate;
                } else {
                    break;
                }
            }
            this.preloadZoneRamDepth = ramDepth;
            this.preloadZoneRamTargets = ramTargets;
            this.preloadZoneDiskDepth = ramDepth < maxDepthCap ? ramDepth + 1 : ramDepth;
            this.preloadZoneRamTotal = ramTargets.length;
            this.preloadZoneRamReady = 0;
            if (this.preloadZoneDiskDepth > ramDepth) {
                const MAX_DISK_PHASE_TILES = 2400;
                const camPosInit = this.view.cameraPos;
                let diskTargets = collectCover(this.preloadZoneDiskDepth, false);
                if (diskTargets.length > 1) {
                    diskTargets.sort((a, b) => {
                        const da = a.obb ? distanceToObb(a.obb, camPosInit) : 0;
                        const db = b.obb ? distanceToObb(b.obb, camPosInit) : 0;
                        return da - db;
                    });
                    if (diskTargets.length > MAX_DISK_PHASE_TILES) {
                        diskTargets = diskTargets.slice(0, MAX_DISK_PHASE_TILES);
                    }
                }
                this.preloadZoneDiskTargets = diskTargets;
                this.preloadZoneDiskTotal = diskTargets.length;
            } else {
                this.preloadZoneDiskTargets = [];
                this.preloadZoneDiskTotal = 0;
            }
            this.preloadZoneDiskReady = 0;
            this.preloadZoneMetaDone = true;
        }

        const diskStats = this.diskCache?.getStats() ?? null;
        const diskCanAccept = Boolean(
            diskStats &&
            diskStats.available &&
            !diskStats.quotaExhausted &&
            diskStats.bytes < diskStats.budgetBytes * 0.96
        );
        const ramFull = zoneLoadedBytes >= byteBudget * 0.85 || zoneLoadedTiles >= maxTilesCap - 32;
        const camPos = this.view.cameraPos;

        if (this.preloadZonePhase === 'ram') {
            // Fast ready-ancestor refresh strictly capped at ramDepth (~400 nodes = <0.1 ms).
            this.preloadZoneReadyAncestors.clear();
            collectCover(this.preloadZoneRamDepth, true);

            const ramTargets = this.preloadZoneRamTargets;
            let ramReady = 0;
            let ramUnfinished = 0;
            const ramToLoad: Tile[] = [];
            for (let i = 0; i < ramTargets.length; i++) {
                const tile = ramTargets[i];
                if (tile.state === TILE_READY && tile.entity) {
                    ramReady++;
                    this.preloadZonePinned.add(tile);
                } else if (tile.state === TILE_QUEUED || tile.state === TILE_LOADING) {
                    ramUnfinished++;
                    this.preloadZonePinned.add(tile);
                } else if (tile.state === TILE_UNLOADED) {
                    ramUnfinished++;
                    ramToLoad.push(tile);
                }
            }
            this.preloadZoneRamReady = ramReady;
            this.preloadZoneRamTotal = Math.max(ramTargets.length, ramReady);
            refreshDualResidency();

            if (ramUnfinished === 0 || ramFull) {
                const hasDiskExtraLevel = this.preloadZoneDiskDepth > this.preloadZoneRamDepth;
                // Release RAM pin once tiles are safely stored on Quest 3 flash disk so the 192 MB
                // RAM window is free for close-up L12 without eviction thrashing; also clear
                // ready-ancestors so evicted leaves never cause L12 -> L5 fallback jumps.
                if (diskStats?.available) {
                    this.preloadZonePinned.clear();
                    this.preloadZoneReadyAncestors.clear();
                }
                if (diskCanAccept && hasDiskExtraLevel && this.preloadZoneDiskTargets.length > 0) {
                    this.preloadZonePhase = 'disk';
                } else {
                    this.preloadZoneCompletedDepth = this.preloadZoneRamDepth;
                    this.preloadZoneReady = ramReady;
                    this.preloadZoneTotal = Math.max(ramTargets.length, ramReady);
                    this.preloadZonePhase = 'done';
                    this.preloadZoneDone = true;
                    return;
                }
            } else {
                const maxPending = this.effectiveMaxPendingRequests();
                const maxNewRam = this.queue.pending < Math.max(48, maxPending - 6) ? (eyesBusy ? 4 : 8) : 0;
                if (ramToLoad.length > 1) {
                    ramToLoad.sort((a, b) => {
                        const da = a.obb ? distanceToObb(a.obb, camPos) : 0;
                        const db = b.obb ? distanceToObb(b.obb, camPos) : 0;
                        return da - db;
                    });
                }
                let issuedRam = 0;
                for (let i = 0; i < ramToLoad.length && issuedRam < maxNewRam; i++) {
                    const tile = ramToLoad[i];
                    tile.error = Math.max(tile.error, 48);
                    this.requestContent(tile, true);
                    this.preloadZonePinned.add(tile);
                    issuedRam++;
                }
                this.preloadZoneCompletedDepth = this.preloadZoneRamDepth;
                this.preloadZoneReady = ramReady;
                this.preloadZoneTotal = Math.max(ramTargets.length, ramReady);
                return;
            }
        }

        // Phase B: stream ultra-detail (diskDepth) straight to Quest 3 flash storage from cached list.
        if (this.preloadZonePhase === 'disk') {
            if (!diskCanAccept || !this.diskCache) {
                this.preloadZoneCompletedDepth = this.preloadZoneDiskDepth;
                this.preloadZonePhase = 'done';
                this.preloadZoneDone = true;
                this.preloadZonePinned.clear();
                this.preloadZoneReadyAncestors.clear();
                refreshDualResidency();
                return;
            }
            const diskTargets = this.preloadZoneDiskTargets;
            let diskReady = 0;
            let diskUnfinished = 0;
            const maxDiskInFlight = eyesBusy ? 2 : 4;
            const nowMs = performance.now();
            let earliestRetryMs = Number.POSITIVE_INFINITY;
            let waitingOnLiveOrWrite = false;
            for (let i = 0; i < diskTargets.length; i++) {
                const tile = diskTargets[i];
                const tileLoadingLive = tile.state === TILE_LOADING || tile.state === TILE_QUEUED;
                let missingDisk = false;
                for (let u = 0; u < tile.contentUris.length; u++) {
                    const uri = tile.contentUris[u];
                    if (!this.diskCache.isCacheable(uri)) continue;
                    if (!this.diskCache.hasCached(uri) && !this.preloadZoneDiskFailed.has(uri)) {
                        missingDisk = true;
                        // Avoid starting a duplicate Phase B request while live walking/gaze is
                        // already downloading this tile into RAM or flushing it to flash storage.
                        if (tileLoadingLive || this.diskCache.isInFlightOrPendingDisk(uri)) {
                            waitingOnLiveOrWrite = true;
                            continue;
                        }
                        const retryAt = this.preloadZoneDiskRetryAfter.get(uri);
                        if (retryAt !== undefined && retryAt > nowMs) {
                            if (retryAt < earliestRetryMs) earliestRetryMs = retryAt;
                        } else if (this.preloadZoneDiskInFlight.size < maxDiskInFlight) {
                            this.launchDiskPrefetch(uri);
                        }
                    }
                }
                if (!missingDisk) diskReady++;
                else diskUnfinished++;
            }
            if (diskUnfinished > 0 && this.preloadZoneDiskInFlight.size === 0) {
                if (waitingOnLiveOrWrite) {
                    this.scheduleWakeup(260);
                } else if (Number.isFinite(earliestRetryMs)) {
                    this.scheduleWakeup(earliestRetryMs - nowMs + 25);
                }
            }
            this.preloadZoneCompletedDepth = this.preloadZoneDiskDepth;
            this.preloadZoneReady = diskReady;
            this.preloadZoneTotal = Math.max(diskTargets.length, diskReady);
            this.preloadZoneDiskReady = diskReady;
            this.preloadZoneDiskTotal = Math.max(diskTargets.length, diskReady);
            refreshDualResidency();
            if (diskTargets.length > 0 && diskUnfinished === 0) {
                this.preloadZonePhase = 'done';
                this.preloadZoneDone = true;
                this.preloadZonePinned.clear();
                this.preloadZoneReadyAncestors.clear();
            }
        }
    }

    /** @returns Walking-region diagnostics, or null outside walking mode. */
    getWalkStreamingStats() {
        return this.walkingActive ? this.walking.getStats() : null;
    }

    /** @returns Active perspective SSE denominator (`2 * tan(fovY / 2)`), including WebXR views. */
    getSseDenominator(): number {
        return this.view.sseDenominator;
    }

    /**
     * Collect the shallowest (coarsest) loaded tile entities covering the whole tileset,
     * independent of camera frustum culling. Used for 1-frame VR top-down map capture.
     *
     * @returns Loaded coarse tile entities.
     */
    getCoarsestLoadedEntities(): Entity[] {
        const result: Entity[] = [];
        if (!this.rootTile || this.disposed) return result;
        const walk = (tile: Tile) => {
            const hasGeometry = tile.state === TILE_READY && !!tile.entity && this.getTileMeshInstances(tile).length > 0;
            if (hasGeometry) {
                result.push(tile.entity!);
                if (tile.refine !== 'ADD') return;
            }
            if (tile.externalRoot) {
                walk(tile.externalRoot);
            }
            for (const child of tile.children) {
                walk(child);
            }
        };
        walk(this.rootTile);
        return result;
    }

    /**
     * Collect one non-overlapping set of loaded tile meshes within `maxRadius` around `origin`
     * in all 360° directions (independent of camera frustum), preferring the deepest ready
     * children covering the region. Used by `InteriorEnclosureProbe` to measure surrounding
     * walls and ceiling without missing surfaces behind the head.
     *
     * @param origin - World-space center of the ray probe.
     * @param maxRadius - Maximum distance in scene units.
     * @param maxDepth - Coarse depth cap to prefer room-shell ancestors over L11/L12 carvings.
     * @returns Nearby loaded mesh instances covering all directions around `origin`.
     */
    getEnclosureProbeMeshInstances(origin: Vec3, maxRadius: number, maxDepth = 9): MeshInstance[] {
        const result: MeshInstance[] = [];
        if (!this.rootTile || this.disposed || !this.root.enabled) return result;
        const walk = (tile: Tile): boolean => {
            if (tile.obb && distanceToObb(tile.obb, origin) > maxRadius) {
                return true;
            }
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            const selfMeshes = tile.state === TILE_READY && tile.entity ? this.getTileMeshInstances(tile) : [];
            // Stop descending once a coarse room-shell ancestor (<= maxDepth) is resident
            // so enclosure raycasts never chew through millions of L11/L12 carving triangles.
            if (selfMeshes.length > 0 && tile.refine !== 'ADD' && tile.depth >= maxDepth) {
                result.push(...selfMeshes);
                return true;
            }
            if (tile.refine === 'ADD' && selfMeshes.length > 0) {
                result.push(...selfMeshes);
            }
            if (children.length > 0) {
                const sub: MeshInstance[] = [];
                let allCovered = true;
                for (const child of children) {
                    const before = result.length;
                    const childOk = walk(child);
                    if (!childOk) allCovered = false;
                    if (result.length > before) {
                        for (let i = before; i < result.length; i++) sub.push(result[i]);
                        result.length = before;
                    }
                }
                if (tile.refine === 'ADD') {
                    result.push(...sub);
                    return allCovered || selfMeshes.length > 0;
                }
                if (allCovered && sub.length > 0) {
                    result.push(...sub);
                    return true;
                }
            }
            if (selfMeshes.length > 0) {
                result.push(...selfMeshes);
                return true;
            }
            return false;
        };
        walk(this.rootTile);
        return result;
    }

    /**
     * Collect one non-overlapping set of loaded exterior tile entities outside `nearCutoff`
     * from `origin` (preferring finer loaded tiles up to depth 8 for crisp distant buildings
     * visible through windows while skipping tiles completely inside the room).
     *
     * @param origin - World-space center of the interior room capture.
     * @param nearCutoff - Approximate interior radius in scene units.
     * @param maxDepth - Maximum tile depth to prefer for crisp silhouettes (defaults to 8).
     * @returns Loaded exterior tile entities covering all 360° directions.
     */
    getExteriorBackdropEntities(origin: Vec3, nearCutoff: number, maxDepth = 8): Entity[] {
        const result: Entity[] = [];
        if (!this.rootTile || this.disposed || !this.root.enabled) return result;
        const walk = (tile: Tile): boolean => {
            if (tile.obb) {
                const farExtent = tile.obb.center.distance(origin) + tile.obb.sphere.radius;
                if (farExtent < nearCutoff) {
                    return true;
                }
            }
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            const selfReady = tile.state === TILE_READY && !!tile.entity && this.getTileMeshInstances(tile).length > 0;
            if (tile.refine === 'ADD' && selfReady) {
                result.push(tile.entity!);
            }
            if (children.length > 0 && tile.depth < maxDepth) {
                const sub: Entity[] = [];
                let allCovered = true;
                for (const child of children) {
                    const before = result.length;
                    const childOk = walk(child);
                    if (!childOk) allCovered = false;
                    if (result.length > before) {
                        for (let i = before; i < result.length; i++) sub.push(result[i]);
                        result.length = before;
                    }
                }
                if (tile.refine === 'ADD') {
                    result.push(...sub);
                    return allCovered || selfReady;
                }
                if (allCovered && sub.length > 0) {
                    result.push(...sub);
                    return true;
                }
            }
            if (selfReady) {
                result.push(tile.entity!);
                return true;
            }
            return false;
        };
        walk(this.rootTile);
        return result;
    }

    /**
     * Request the coarsest non-empty overview branches in the background (even behind the user's
     * back) so the VR look-down map can capture a single complete top-down snapshot as soon as
     * the overview tiles finish streaming.
     *
     * @returns Loaded coarse overview entities, whether more overview tiles are still pending,
     * and the tight world-space bounding box of loaded overview geometry (if any).
     */
    /**
     * Collect and stream a uniform complete top-down map cover for the VR field map.
     *
     * Uses geometric-error refinement (`targetError = span / 38`) combined with a frontier
     * tile budget (`maxCover = 140`) in breadth-first order so empty placeholder stubs and
     * partial coarse root fragments refine cleanly to the exact uniform level covering 100%
     * of the site without exploding into hundreds of deep external sub-tilesets.
     *
     * @returns Loaded cover entities, pending flag, progress counters, and tight world bounds.
     */
    ensureCoarseOverview(): { entities: Entity[]; pending: boolean; readyCount: number; totalCount: number; bounds: BoundingBox | null } {
        const entities: Entity[] = [];
        if (!this.rootTile || this.disposed) {
            return { entities, pending: false, readyCount: 0, totalCount: 0, bounds: null };
        }
        this.overviewWarmupUntil = performance.now() + 3000;
        this.overviewProtectedTiles.clear();

        // Target ~1/38 of the horizontal footprint span (~35 m on a 1.35 km site, ~0.5 m on a
        // 20 m monument). On a 30 GB multi-block site (Palmira), this skips 300-byte stubs and
        // partial root tiles and lands directly on the ~99 uniform ~50 KB tiles (~5 MB total)
        // without descending into the 379 deeper external sub-tilesets.
        const b = this.bounds;
        const spanXZ = b ? Math.max(b.halfExtents.x, b.halfExtents.z) * 2 : 100;
        const targetError = Math.max(0.02, spanXZ / 38);

        let pending = false;
        let readyCount = 0;
        let totalCount = 0;
        let visited = 0;
        let requested = 0;
        const maxVisited = 4096;
        const maxCover = 140;

        const bfs: Tile[] = [this.rootTile];
        let head = 0;
        while (head < bfs.length && visited < maxVisited && totalCount < maxCover) {
            const tile = bfs[head++];
            visited++;

            if (tile.externalTilesetUri) {
                if (tile.state === TILE_UNLOADED) {
                    this.overviewProtectedTiles.add(tile);
                    tile.lastUsedFrame = this.frame;
                    tile.inFrustum = true;
                    tile.error = Math.max(tile.error, 1e6);
                    this.requestExternalTileset(tile);
                    requested++;
                    totalCount++;
                    pending = true;
                    continue;
                }
                if (tile.state === TILE_FAILED) continue;
                if (tile.externalRoot) {
                    bfs.push(tile.externalRoot);
                } else {
                    this.overviewProtectedTiles.add(tile);
                    tile.lastUsedFrame = this.frame;
                    tile.inFrustum = true;
                    tile.error = Math.max(tile.error, 1e6);
                    totalCount++;
                    pending = true;
                }
                continue;
            }

            if (tile.implicit && !tile.implicit.expanded) {
                this.overviewProtectedTiles.add(tile);
                tile.lastUsedFrame = this.frame;
                this.expandImplicit(tile, false);
                totalCount++;
                pending = true;
                continue;
            }

            const hasChildren = tile.children.length > 0;
            const hasContent = tile.contentUris.length > 0 && tile.depth >= this.minimumRenderableDepth;
            const remainingBfs = bfs.length - head;
            const projectedFrontier = totalCount + remainingBfs + tile.children.length;
            const childrenAreAllExternal = hasChildren && tile.children.every(c => !!c.externalTilesetUri);
            const canAffordRefine = projectedFrontier <= maxCover && !(hasContent && childrenAreAllExternal);
            const needsRefine = hasChildren && (!hasContent || (tile.geometricError > targetError && canAffordRefine));

            if (!needsRefine && hasContent) {
                if (tile.state === TILE_READY) {
                    const hasGeometry = !!tile.entity && this.getTileMeshInstances(tile).length > 0;
                    if (hasGeometry) {
                        this.overviewProtectedTiles.add(tile);
                        tile.lastUsedFrame = this.frame;
                        entities.push(tile.entity!);
                        readyCount++;
                        totalCount++;
                        if (tile.refine !== 'ADD') continue;
                    } else if (!hasChildren) {
                        readyCount++;
                        totalCount++;
                        continue;
                    }
                    // Empty placeholder stub with children (e.g. 300-byte stub .b3dm): descend into children.
                } else if (tile.state === TILE_FAILED) {
                    readyCount++;
                    totalCount++;
                    if (tile.refine !== 'ADD') continue;
                } else {
                    this.overviewProtectedTiles.add(tile);
                    tile.lastUsedFrame = this.frame;
                    tile.inFrustum = true;
                    tile.error = Math.max(tile.error, 1e6);
                    if (tile.state === TILE_UNLOADED) {
                        this.requestContent(tile, true);
                    }
                    requested++;
                    totalCount++;
                    pending = true;
                    if (tile.refine !== 'ADD') continue;
                }
            }

            for (const child of tile.children) {
                bfs.push(child);
            }
        }

        if (requested > 0) {
            this.queue.dispatch();
        }

        let tightBounds: BoundingBox | null = null;
        for (const ent of entities) {
            const renders = ent.findComponents('render') as unknown as Array<{ meshInstances?: MeshInstance[] }>;
            for (const r of renders) {
                if (!r.meshInstances) continue;
                for (const mi of r.meshInstances) {
                    if (!tightBounds) {
                        tightBounds = mi.aabb.clone();
                    } else {
                        tightBounds.add(mi.aabb);
                    }
                }
            }
        }

        return { entities, pending, readyCount, totalCount, bounds: tightBounds };
    }

    /**
     * Collect (and stream on demand) a sharp top-down tile cover for a zoomed VR map viewport.
     * Reuses any deeper already-ready tiles in RAM (e.g. L11 inside a preloaded zone) for
     * instant razor-sharp re-capture, while capping new remote fetches to a compact ~48-tile
     * frontier proportional to the zoomed span.
     *
     * @param region - World-space XZ rectangle of the zoomed map viewport.
     * @param region.minX - Minimum X coordinate of the region.
     * @param region.maxX - Maximum X coordinate of the region.
     * @param region.minZ - Minimum Z coordinate of the region.
     * @param region.maxZ - Maximum Z coordinate of the region.
     * @returns Entities to enable, currently-enabled entities to hide during capture, and readiness counts.
     */
    ensureMapRegionCover(region: { minX: number; maxX: number; minZ: number; maxZ: number }): {
        entities: Entity[];
        hideEntities: Entity[];
        pending: boolean;
        readyCount: number;
        totalCount: number;
    } {
        const entities: Entity[] = [];
        const hideEntities: Entity[] = [];
        if (!this.rootTile || this.disposed) {
            return { entities, hideEntities, pending: false, readyCount: 0, totalCount: 0 };
        }
        this.overviewWarmupUntil = performance.now() + 2500;

        const spanXZ = Math.max(1, region.maxX - region.minX, region.maxZ - region.minZ);
        const targetError = Math.max(0.03, spanXZ / 95);
        const maxCover = 48;

        const intersectsRegion = (tile: Tile): boolean => {
            const obb = tile.obb;
            if (!obb) return true;
            const ax = obb.halfAxes;
            const ex = Math.abs(ax[0].x) + Math.abs(ax[1].x) + Math.abs(ax[2].x);
            const ez = Math.abs(ax[0].z) + Math.abs(ax[1].z) + Math.abs(ax[2].z);
            return obb.center.x + ex >= region.minX && obb.center.x - ex <= region.maxX &&
                obb.center.z + ez >= region.minZ && obb.center.z - ez <= region.maxZ;
        };

        const entitySet = new Set<Entity>();
        let pending = false;
        let readyCount = 0;
        let totalCount = 0;
        let requested = 0;
        let visited = 0;
        const maxVisited = 2048;

        const pushReadyEntity = (tile: Tile): boolean => {
            if (tile.state !== TILE_READY || !tile.entity) return false;
            if (this.getTileMeshInstances(tile).length === 0) return false;
            this.overviewProtectedTiles.add(tile);
            tile.lastUsedFrame = this.frame;
            if (!entitySet.has(tile.entity)) {
                entitySet.add(tile.entity);
                entities.push(tile.entity);
            }
            return true;
        };

        const walk = (tile: Tile): boolean => {
            if (visited++ >= maxVisited) return pushReadyEntity(tile);
            if (!this.intersectsClipBox(tile) || !intersectsRegion(tile)) return true;

            if (tile.externalTilesetUri) {
                if (tile.state === TILE_FAILED) return true;
                if (tile.externalRoot) {
                    return walk(tile.externalRoot);
                }
                if (totalCount < maxCover) {
                    this.overviewProtectedTiles.add(tile);
                    tile.lastUsedFrame = this.frame;
                    tile.inFrustum = true;
                    tile.error = Math.max(tile.error, 1e6);
                    if (tile.state === TILE_UNLOADED) {
                        this.requestExternalTileset(tile);
                        requested++;
                    }
                    totalCount++;
                    pending = true;
                }
                return false;
            }

            if (tile.implicit && !tile.implicit.expanded) {
                if (totalCount < maxCover) {
                    this.overviewProtectedTiles.add(tile);
                    tile.lastUsedFrame = this.frame;
                    this.expandImplicit(tile, false);
                    totalCount++;
                    pending = true;
                }
                return false;
            }

            const children = tile.children.filter(c => this.intersectsClipBox(c) && intersectsRegion(c));
            const hasChildren = children.length > 0;
            const hasContent = tile.contentUris.length > 0 && tile.depth >= this.minimumRenderableDepth;

            // Even if tile already satisfies targetError, descend for free into already-ready finer
            // leaves in RAM (up to L12 inside rooms/preloaded zones) so zoomed & floor-sliced maps stay razor sharp.
            const allKidsReadyInRam = hasChildren && tile.depth < 12 && children.every((c) => {
                const t = c.externalRoot ?? c;
                return t.contentUris.length === 0 || (t.state === TILE_READY && !!t.entity);
            });
            const wantRefine = hasChildren && (
                !hasContent ||
                allKidsReadyInRam ||
                (tile.geometricError > targetError && totalCount + children.length <= maxCover)
            );

            if (wantRefine) {
                let allCovered = true;
                const beforeLen = entities.length;
                for (let i = 0; i < children.length; i++) {
                    if (!walk(children[i])) allCovered = false;
                }
                if (tile.refine === 'ADD' && hasContent) {
                    pushReadyEntity(tile);
                } else if (!allCovered && hasContent && tile.state === TILE_READY) {
                    // Roll back partial children and use ready parent as clean Pass-1 fallback.
                    for (let i = beforeLen; i < entities.length; i++) {
                        entitySet.delete(entities[i]);
                    }
                    entities.length = beforeLen;
                    return pushReadyEntity(tile);
                }
                return allCovered;
            }

            if (!hasContent) return true;
            if (tile.state === TILE_READY) {
                readyCount++;
                totalCount++;
                return pushReadyEntity(tile);
            }
            if (tile.state === TILE_FAILED) {
                readyCount++;
                totalCount++;
                return true;
            }
            if (totalCount < maxCover) {
                this.overviewProtectedTiles.add(tile);
                tile.lastUsedFrame = this.frame;
                tile.inFrustum = true;
                tile.error = Math.max(tile.error, 1e6);
                if (tile.state === TILE_UNLOADED) {
                    this.requestContent(tile, true);
                    requested++;
                }
                totalCount++;
                pending = true;
            }
            return false;
        };

        walk(this.rootTile);
        if (requested > 0) {
            this.queue.dispatch();
        }

        // Hide currently rendered tiles outside `entitySet` during the 1-frame ortho capture
        // so coarse parents never z-fight with sharper region tiles.
        for (let i = 0; i < this.prevSelection.length; i++) {
            const ent = this.prevSelection[i].entity;
            if (ent && ent.enabled && !entitySet.has(ent)) {
                hideEntities.push(ent);
            }
        }

        return { entities, hideEntities, pending, readyCount, totalCount };
    }

    /**
     * Пройти по видимым сейчас тайлам вместе с их глубиной в дереве.
     *
     * Нужно раскраске блоков по LOD: цвет выбирается по глубине, а меши приходится брать
     * заново каждый кадр — набор видимого меняется при стриминге.
     *
     * @param callback - Вызывается для каждого видимого тайла: глубина и его меши.
     */
    forEachVisibleTile(
        callback: (
            depth: number,
            meshInstances: MeshInstance[],
            errorRatio: number,
            resolutionK: number
        ) => void
    ) {
        const visibleTiles = this.debugIsolatePicked && this.debugPickedTile ?
            [this.debugPickedTile] : this.prevSelection;
        visibleTiles.forEach((tile) => {
            if (!tile.entity?.enabled) {
                return;
            }
            callback(
                tile.depth,
                this.getTileMeshInstances(tile),
                this.debugErrorRatio(tile),
                this.debugResolutionK(tile)
            );
        });
    }

    /**
     * Габариты реально загруженной геометрии, а не служебных tile bounding volumes.
     *
     * Кэшированные LOD могут дублировать одни и те же участки, но объединённый
     * AABB от этого не меняется. Эти габариты нужны для object pivot; для LOD по-прежнему
     * используются объёмы из tileset.json.
     *
     * @param result - BoundingBox, в который записать результат.
     * @returns `true`, если найден хотя бы один меш.
     */
    /**
     * Меши всей реально загруженной геометрии (по всем `loaded` тайлам, а не только
     * попавшим в кадр). Нужны для подгонки бокса по контуру модели.
     *
     * @returns Плоский список mesh instances загруженного контента.
     */
    getLoadedMeshInstances(): MeshInstance[] {
        const result: MeshInstance[] = [];
        this.loaded.forEach((tile) => {
            result.push(...this.getTileMeshInstances(tile));
        });
        return result;
    }

    /**
     * Change the baked-colour policy for existing content and every subsequently loaded tile.
     *
     * @param enabled - Whether to display base colour without additional lighting.
     */
    setForceUnlit(enabled: boolean) {
        this.setLightingMode(enabled ? 'unlit' : 'source');
    }

    setImageFilterMode(mode: 'auto' | 'nearest' | 'linear') {
        if (this.imageFilterMode === mode) return;
        this.imageFilterMode = mode;
        if (!this.orthoProfile) return;
        if (mode !== 'auto') {
            this.nearest = mode === 'nearest';
            for (const { material } of this.getLoadedMeshInstances()) {
                if (!(material instanceof StandardMaterial)) continue;
                const map = material.emissiveMap ?? material.diffuseMap;
                if (map) map.magFilter = this.nearest ? FILTER_NEAREST : FILTER_LINEAR;
            }
        }
        this.onChange();
    }

    /**
     * Override existing and future materials without losing their authored appearance.
     * @param mode - Explicit lighting, baked colour, or original material policy.
     */
    setLightingMode(mode: 'source' | 'lit' | 'unlit') {
        if (this.imageLayer) mode = 'unlit';
        this.clayMaterials.clear();
        this.materialLighting.setMode(mode);
        this.getLoadedMeshInstances().forEach((mesh) => {
            this.materialLighting.apply(mesh.material);
            if (this.clayEnabled) this.clayMaterials.apply(mesh);
        });
        this.onChange();
    }

    /**
     * Show neutral lit surfaces for resident tiles and content loaded later.
     * @param enabled - Whether the Light Material inspection mode is selected.
     */
    setClayMode(enabled: boolean) {
        if (enabled === this.clayEnabled) return;
        this.clayEnabled = enabled;
        if (enabled) this.getLoadedMeshInstances().forEach(mesh => this.clayMaterials.apply(mesh));
        else this.clayMaterials.clear();
        this.onChange();
    }

    getGeometryBounds(result: BoundingBox): boolean {
        let first = true;
        this.loaded.forEach((tile) => {
            this.getTileMeshInstances(tile).forEach((meshInstance) => {
                if (first) {
                    result.copy(meshInstance.aabb);
                    first = false;
                } else {
                    result.add(meshInstance.aabb);
                }
            });
        });
        return !first;
    }

    /**
     * Все меши контента одного тайла.
     *
     * @param tile - Тайл, меши которого нужны.
     * @returns Меши всех render-компонентов контента.
     */
    private getTileMeshInstances(tile: Tile): MeshInstance[] {
        if (!tile.entity) {
            return [];
        }
        return (tile.entity.findComponents('render') as RenderComponent[])
        .flatMap(component => component.meshInstances);
    }

    /**
     * Выбрать тайл по мешу, найденному raycast'ом; `null` очищает выбор.
     *
     * @param meshInstance - Меш выбранной поверхности или `null`.
     * @returns Данные выбранного тайла или `null`.
     */
    setDebugPickedMeshInstance(meshInstance: MeshInstance | null): TileDebugInfo | null {
        this.debugPickedTile = meshInstance ? (this.meshToTile.get(meshInstance) ?? null) : null;
        this.applyDebugVisibility();
        return this.getDebugPickedTileInfo();
    }

    /**
     * Изолировать выбранный кликом тайл. До первого выбора сохраняется обычный LOD-срез.
     *
     * @param value - Включить изоляцию.
     */
    setDebugIsolatePicked(value: boolean) {
        this.debugIsolatePicked = value;
        this.applyDebugVisibility();
        this.onChange();
    }

    /**
     * Set the production clipping box used to prune definitely invisible branches.
     * Pixel-accurate clipping itself is performed by the viewer's material shaders.
     *
     * @param worldToLocal - World-to-unit-box transform, or null to disable pruning.
     * @param invert - Keep geometry outside instead of inside the box.
     */
    setClipBox(worldToLocal: Mat4 | null, invert = false) {
        this.clipBoxWorldToLocal = worldToLocal ? worldToLocal.clone() : null;
        this.clipBoxInvert = invert;
        this.onChange();
    }

    /**
     * Актуальные данные выбранного кликом тайла.
     *
     * @returns Снимок данных тайла или `null`.
     */
    getDebugPickedTileInfo(): TileDebugInfo | null {
        const tile = this.debugPickedTile;
        if (!tile) {
            return null;
        }
        const triangles = this.getTileMeshInstances(tile).reduce((sum, meshInstance) => {
            const primitives = meshInstance.mesh?.primitive ?? [];
            return sum + primitives.reduce((primitiveSum, primitive) => primitiveSum +
                Math.floor((primitive.count ?? 0) / 3), 0);
        }, 0);
        return {
            urls: tile.contentUris.slice(),
            depth: tile.depth,
            geometricError: tile.geometricError,
            screenSpaceError: tile.error,
            distance: tile.distance,
            state: tile.state,
            bytes: tile.bytes,
            contentCount: tile.contentUris.length,
            triangles,
            refine: tile.refine,
            selected: tile.selected,
            inFrustum: tile.inFrustum
        };
    }

    // Most frames have no stats consumer. Coalesce the full-tree pass across UI,
    // recording and diagnostics, while keeping selection and queue counts per frame.
    private collectTreeStats() {
        if (!this.needsTreeStats) return;
        this.needsTreeStats = false;
        const stats = this.stats;
        if (this.rootTile) {
            forEachTile(this.rootTile, (tile) => {
                this.maxLodDepth = Math.max(this.maxLodDepth, tile.depth);
                stats.tiles++;
                stats.bytes += tile.bytes;
                if (tile.state === TILE_READY) stats.ready++;
                else if (tile.state === TILE_LOADING) stats.loading++;
                else if (tile.state === TILE_QUEUED) stats.queued++;
                else if (tile.state === TILE_FAILED) stats.failed++;
            });
        }
    }

    /**
     * O(1) lightweight snapshot for HUD/UI status strips and prefetch checks without walking
     * the full tileset hierarchy tree (saves ~20-25% CPU on huge 3D tilesets in VR).
     *
     * @returns Current queue, ready/failed counts, refinement mode, and active depth histogram.
     */
    getQuickStats(): {
        ready: number;
        loading: number;
        queued: number;
        failed: number;
        depthCounts: number[];
        depthDiskCounts: number[];
        depthRamCounts: number[];
        diskStreaming: boolean;
        refinement: TileRefinementMode;
        netMbps: number | null;
        } {
        return {
            ready: this.loaded.size,
            loading: this.runningTiles.size,
            queued: this.queue.pending,
            failed: this.failedTilesCount,
            depthCounts: this.stats.depthCounts,
            depthDiskCounts: this.stats.depthDiskCounts ?? [],
            depthRamCounts: this.stats.depthRamCounts ?? [],
            diskStreaming: Boolean(this.stats.diskStreaming),
            refinement: this.refinement,
            netMbps: this.cachedNetMbps
        };
    }

    /**
     * Текущая статистика — для отладочной панели и тестов.
     *
     * @returns Копия статистики; счётчик очереди дополняется ещё не выданными заявками.
     */
    getStats(): TileStats {
        this.collectTreeStats();
        return { ...this.stats };
    }

    /**
     * Заморозить/разморозить отбор тайлов (Фаза 2 отладки). На заморозке фрустум и параметры
     * камеры фиксируются на текущем значении — обход продолжает выбирать то же, что «первая»
     * камера, пока живую двигают.
     *
     * @param value - Замораживать ли.
     */
    setFrozen(value: boolean) {
        if (value !== this.frozen) {
            this.freezeView = null;
            this.replayWalkRegions = null;
            if (!value) this.replayEndWorld = null;
        }
        // Снимок делаем непосредственно в момент нажатия, а не полагаемся на данные
        // предыдущего кадра: визуализируемая камера и источник LOD должны совпадать точно.
        if (value && !this.frozen) {
            const camera = this.camera.camera;
            if (camera) {
                tmpMat.mul2(camera.projectionMatrix, camera.viewMatrix);
                this.frustum.setFromMat4(tmpMat);
                this.view.cameraPos.copy(this.camera.getPosition());
                this.view.viewportHeight = this.renderHeight();
                this.view.sseDenominator = 2 * Math.tan(0.5 * verticalFovRadians(camera));
                this.freezeView = {
                    viewProj: tmpMat.clone(),
                    cameraPos: this.view.cameraPos.clone(),
                    viewportHeight: this.view.viewportHeight,
                    sseDenominator: this.view.sseDenominator,
                    walkRegions: cloneWalkRegions(
                        this.walking.getDebugRegions() ?? this.loadViews[this.loadViews.length - 1]?.walkRegions ?? null
                    )
                };
                // Поза на Stop — последний ключ единой анимации. Без него камера в конце
                // прыгала от последней загрузки к положению, на котором запись остановили.
                this.replayEndWorld = this.camera.getWorldTransform().clone();
            }
        }
        this.frozen = value;
    }

    /**
     * Изолировать уровень LOD (Фаза 2 отладки): показывать тайлы только глубины `depth`,
     * прочие скрыть. Обход уточняется по экранной ошибке, но не глубже `depth`, поэтому на
     * больших сценах грузятся и показываются только видимые вблизи фрагменты уровня.
     *
     * @param depth - Глубина изолируемого уровня, или `null` — снять изоляцию.
     */
    setLodIsolate(depth: number | null) {
        this.lodIsolate = depth;
    }

    /**
     * Отмотать показ к моменту, когда доехало ровно `limit` тайлов.
     *
     * Перемотка ничего не выгружает: она лишь делает вид, что поздние тайлы ещё не пришли,
     * и обход останавливается на родителе — так же, как это было на самом деле.
     *
     * @param limit - Сколько первых загрузок показывать; `-1` снимает перемотку.
     */
    setReplayLimit(limit: number) {
        this.replayLimit = limit;
    }

    /**
     * Поставить отбор на ту камеру, что была в момент `limit`-й загрузки.
     *
     * Работает только на заморозке: там обход не обновляет вид сам, и наши значения держатся.
     *
     * @param limit - Отметка на истории; отрицательная снимает подмену.
     * @returns Мировая матрица камеры того момента, чтобы вьюер нарисовал её на месте.
     */
    applyReplayView(limit: number): Mat4 | null {
        // Состав тайлов остаётся ступенчатым, а камера следует непрерывному временному следу.
        let found = null as (typeof this.loadViews)[number] | null;
        if (limit >= 0) {
            for (let i = 0; i < this.loadViews.length; i++) {
                if (this.loadViews[i].time > limit) break;
                found = this.loadViews[i];
            }
        }
        // До первой загрузки отбор считаем от первого записанного вида: иначе в нулевой
        // точке он на один кадр возвращался к финальной камере эпизода.
        const selectionView = found ?? (limit >= 0 ? this.loadViews[0] : null);
        if (!selectionView) {
            // Отметку сняли, или до неё ничего не доехало: возвращаем вид на момент заморозки.
            // Иначе отбор так и остался бы от камеры с отметки — обход его сам не обновит.
            const freeze = this.freezeView;
            if (freeze) {
                this.frustum.setFromMat4(freeze.viewProj);
                this.view.cameraPos.copy(freeze.cameraPos);
                this.view.viewportHeight = freeze.viewportHeight;
                this.view.sseDenominator = freeze.sseDenominator;
            }
            this.replayWalkRegions = null;
            return null;
        }
        this.frustum.setFromMat4(selectionView.viewProj);
        this.view.cameraPos.copy(selectionView.cameraPos);
        this.view.viewportHeight = selectionView.viewportHeight;
        this.view.sseDenominator = selectionView.sseDenominator;

        const first = this.loadViews[0];
        if (!first) {
            this.replayWalkRegions = null;
            return null;
        }
        let fromView = first;
        let toView: (typeof this.loadViews)[number] | null = null;
        let fromWorld = first.world;
        let toWorld = this.replayEndWorld ?? first.world;
        let fromAt = 0;
        let toAt = Math.max(0.001, this.recordingDuration);
        for (let i = 1; i < this.loadViews.length; i++) {
            const nextAt = this.loadViews[i].time;
            if (nextAt >= limit) {
                toView = this.loadViews[i];
                toWorld = this.loadViews[i].world;
                toAt = nextAt;
                break;
            }
            fromView = this.loadViews[i];
            fromWorld = this.loadViews[i].world;
            fromAt = nextAt;
        }

        // Если прошли все загрузочные ключи, ведём к позе, на которой нажали Stop.
        let toRegions = toView?.walkRegions ?? null;
        if (fromWorld === this.loadViews[this.loadViews.length - 1].world) {
            toWorld = this.replayEndWorld ?? fromWorld;
            toAt = Math.max(fromAt, this.recordingDuration);
            toRegions = this.freezeView?.walkRegions ?? fromView.walkRegions;
        }
        if (toAt <= fromAt || fromWorld === toWorld) {
            this.replayWalkRegions = cloneWalkRegions(fromView.walkRegions);
            return fromWorld;
        }

        const alpha = Math.max(0, Math.min(1, (limit - fromAt) / (toAt - fromAt)));
        this.replayWalkRegions = lerpWalkRegions(fromView.walkRegions, toRegions, alpha);
        fromWorld.getTranslation(this.replayFromPosition);
        toWorld.getTranslation(this.replayToPosition);
        this.replayFromPosition.lerp(this.replayFromPosition, this.replayToPosition, alpha);
        this.replayFromRotation.setFromMat4(fromWorld);
        this.replayToRotation.setFromMat4(toWorld);
        this.replayRotation.slerp(this.replayFromRotation, this.replayToRotation, alpha);
        return this.replayWorld.setTRS(this.replayFromPosition, this.replayRotation, Vec3.ONE);
    }

    /** @returns Active walking streaming spheres for the frozen/replayed or live camera. */
    getDebugWalkRegions(): WalkDebugRegions | null {
        if (this.frozen) {
            return this.replayLimit >= 0 ? cloneWalkRegions(this.replayWalkRegions) : cloneWalkRegions(this.freezeView?.walkRegions ?? null);
        }
        return this.walking.getDebugRegions();
    }

    /**
     * Сколько тайлов доехало за этот сеанс. Верхняя граница шкалы перемотки.
     *
     * @returns Число загрузок с начала показа модели.
     */
    getLoadedCount(): number {
        return this.loadCounter;
    }

    /**
     * Real duration used as the timeline extent.
     *
     * @returns Seconds since Record was pressed, or the final recorded duration.
     */
    getRecordingDuration(): number {
        return this.recordingElapsed();
    }

    /**
     * Начать новый эпизод записи: забыть историю загрузки и след камеры.
     *
     * История копится с момента загрузки модели, и без сброса обнулить её можно только
     * перезагрузкой страницы — два эпизода подряд не отладить. Заодно лечится распухание
     * шкалы: за полчаса полётов набегают тысячи делений, где начальная загрузка занимает
     * один пиксель.
     *
     * Номера снимаем и с самих тайлов, включая внешние тайлсеты, — иначе подписи на сцене
     * остались бы от прошлого эпизода и соврали бы. Уже доехавшие тайлы становятся фоном
     * нового эпизода: с нулевым номером они не считаются поздними и никуда не пропадают.
     * @param context - Effective navigation and loading settings at the recording start.
     */
    resetLoadHistory(context?: TileDebugContext) {
        this.recordingStartMs = performance.now();
        this.diagnosticTrace = new TileDebugTrace(this.recordingStartMs);
        this.diagnosticTrace.event('recording-start');
        if (context) this.diagnosticTrace.context(context);
        this.loadCounter = 0;
        this.loadViews.length = 0;
        this.recordedSelections.length = 0;
        this.recordedTiles.clear();
        this.replayEndWorld = null;
        this.replayWalkRegions = null;
        this.recordingDuration = 0;
        this.lodCounters.clear();
        this.replayLimit = -1;
        const walk = (tile: Tile) => {
            if (tile.state !== TILE_UNLOADED) this.diagnosticTrace?.event(`baseline-${tile.state}`, tile);
            if (tile.implicit?.pending) this.diagnosticTrace?.event('baseline-hierarchy-loading', tile);
            tile.loadSequence = 0;
            tile.loadTime = 0;
            tile.lodSequence = 0;
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            for (let i = 0; i < children.length; ++i) {
                walk(children[i]);
            }
        };
        if (this.rootTile) {
            walk(this.rootTile);
        }
        // Only the currently visible cached tiles belong to the initial state. Other cached
        // tiles are stamped later, when camera movement selects them for the first time.
        this.prevSelection.forEach((tile) => {
            if (tile.state === TILE_READY) this.markLoadOrder(tile);
        });
        this.recordSelection(this.prevSelection);
        this.recordFrame();
    }

    /** Release replay-only cache pins when tile debugging is closed. */
    releaseRecordedSelections() {
        this.recordedSelections.length = 0;
        this.recordedTiles.clear();
        this.diagnosticTrace = null;
        this.replayWalkRegions = null;
    }

    /** Finish the real-time episode at the exact Stop instant. */
    stopLoadHistory() {
        if (this.recordingStartMs === null) return;
        this.recordFrame();
        this.recordingDuration = this.recordingElapsed();
        this.diagnosticTrace?.stop();
        this.recordingStartMs = null;
        this.replayEndWorld = this.camera.getWorldTransform().clone();
    }

    /**
     * Capture effective settings during recording, without using the UI observer here.
     * @param context - Effective navigation and loading settings for this update.
     */
    setDiagnosticContext(context: TileDebugContext) {
        this.diagnosticTrace?.context(context);
    }

    /**
     * @param timeSeconds - Replay time in seconds; omitted to use the final context.
     * @returns Effective recorded settings at the replay cursor, or the final settings.
     */
    getRecordedContext(timeSeconds = Number.POSITIVE_INFINITY) {
        return this.diagnosticTrace?.contextAt(timeSeconds * 1000) ?? null;
    }

    /** @returns A portable diagnostic snapshot; timestamps share a millisecond origin. */
    getDiagnosticRecording() {
        if (!this.diagnosticTrace) return null;
        return {
            format: 'h3d-tile-debug',
            version: 1,
            timeUnit: 'ms',
            durationMs: this.recordingElapsed() * 1000,
            coordinateSystem: 'viewer-world-y-up',
            matrixLayout: 'column-major',
            metrics: { cameraHzMax: 60,
                statsIntervalMs: 100,
                frameTiming: 'application update intervals, not GPU timings',
                requestTiming: 'queue/start/ready includes transfer, decode and attachment',
                residentBytes: 'decoded resident content; not transferred bytes' },
            options: { ...this.options,
                interactiveLoading: this.interactive,
                maxPendingRequests: Number.isFinite(this.maxPendingRequests) ? this.maxPendingRequests : null,
                maxCachedBytes: this.maxCachedBytes,
                minimumRenderableDepth: this.minimumRenderableDepth },
            ...this.diagnosticTrace.snapshot(),
            cameras: this.loadViews.map(view => ({ tMs: view.time * 1000,
                world: Array.from(view.world.data),
                viewProjection: Array.from(view.viewProj.data),
                position: view.cameraPos.toArray(),
                viewportHeight: view.viewportHeight,
                sseDenominator: view.sseDenominator })),
            selections: this.recordedSelections.map(slice => ({ tMs: slice.time * 1000, tileIds: slice.tiles.map(tile => tile.id) })),
            replayLimits: { cameras: LOAD_VIEW_HISTORY_LIMIT,
                selections: LOAD_VIEW_HISTORY_LIMIT,
                cameraLimitReached: this.loadViews.length >= LOAD_VIEW_HISTORY_LIMIT,
                selectionLimitReached: this.recordedSelections.length >= LOAD_VIEW_HISTORY_LIMIT }
        };
    }

    /**
     * Вехи истории для каждого LOD: первое появление и последняя загрузка в эпизоде.
     *
     * Последнюю загрузку намеренно не называем «уровень загружен полностью»: запись знает
     * только фактически доехавшие тайлы и не может доказать, что у уровня не осталось
     * невидимых или ещё не запрошенных частей. Это честная граница активности LOD внутри
     * конкретного записанного эпизода.
     *
     * @returns Вехи уровней по возрастанию первого появления.
     */
    getLoadOrderMilestones(): Array<{
        depth: number,
        sequence: number,
        errorRatio: number,
        lastSequence: number,
        lastErrorRatio: number,
        time: number,
        lastTime: number
    }> {
        if (!this.rootTile || this.disposed) return [];
        const firstAtDepth = new Map<number, Tile>();
        const lastAtDepth = new Map<number, Tile>();
        const stack = [this.rootTile];
        while (stack.length > 0) {
            const tile = stack.pop()!;
            if (tile.loadSequence > 0) {
                const seen = firstAtDepth.get(tile.depth);
                if (seen === undefined || tile.loadSequence < seen.loadSequence) {
                    firstAtDepth.set(tile.depth, tile);
                }
                const lastSeen = lastAtDepth.get(tile.depth);
                if (lastSeen === undefined || tile.loadSequence > lastSeen.loadSequence) {
                    lastAtDepth.set(tile.depth, tile);
                }
            }
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            for (let i = children.length - 1; i >= 0; --i) {
                stack.push(children[i]);
            }
        }
        return [...firstAtDepth.entries()]
        .map(([depth, tile]) => ({
            depth,
            sequence: tile.loadSequence,
            errorRatio: this.debugErrorRatio(tile),
            lastSequence: lastAtDepth.get(depth)?.loadSequence ?? tile.loadSequence,
            lastErrorRatio: this.debugErrorRatio(lastAtDepth.get(depth) ?? tile),
            time: tile.loadTime,
            lastTime: lastAtDepth.get(depth)?.loadTime ?? tile.loadTime
        }))
        .sort((a, b) => a.sequence - b.sequence);
    }

    /**
     * Максимальная глубина в дереве тайлов (включая внешние тайлсеты). Нужна панели, чтобы
     * задать верх ползунка LOD.
     *
     * @returns Наибольшая `depth` среди всех узлов, либо 0.
     */
    getTreeDepth(): number {
        let max = 0;
        const walk = (tile: Tile) => {
            max = Math.max(max, tile.depth);
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            for (let i = 0; i < children.length; ++i) {
                walk(children[i]);
            }
        };
        if (this.rootTile) {
            walk(this.rootTile);
        }
        return max;
    }

    /**
     * Пауза загрузки: новые заявки не стартуют, идущие доигрывают. Снятие догоняет очередь.
     *
     * @param value - Ставить ли на паузу.
     */
    setPaused(value: boolean) {
        this.queue.setPaused(value);
    }

    /**
     * Нарисовать OBB активных тайлов в переданный буфер отладочных линий.
     *
     * «Активные» — те, у кого есть контент в работе или на экране (`state !== unloaded`)
     * либо выбранные обходом. Полностью выгруженные узлы не рисуются, иначе на большом
     * тайлсете дерево тонет в сетке пустых боксов.
     *
     * Обход идёт по тому же принципу, что и `visit`: у тайла с внешним тайлсетом детьми
     * считается его корень.
     *
     * @param lines - Буфер отладочных линий для рёбер (уже очищен вызывающим).
     * @param solid - Буфер полупрозрачной заливки граней (уже очищен вызывающим).
     * @param fill - Буфер опциональной полупрозрачной заливки.
     * @param mode - `state` — цвет по состоянию загрузки; `lod` — по глубине в дереве.
     * @param style - Толщина, цвет и шахматный режим.
     */
    /**
     * Собрать центры выбранных тайлов и их номера в истории загрузки.
     *
     * Возвращаем сырые данные, а не рисуем: текст `DebugLines` не умеет, его кладёт вьюер на
     * канвас поверх сцены. Тайлы без номера пропускаем — они ещё не догрузились.
     *
     * @param out - Массив, куда добавлять записи; переиспользуется между кадрами.
     */
    collectOrderLabels(out: Array<{ center: Vec3, order: number, lodOrder: number, name: string, depth: number }>) {
        out.length = 0;
        if (!this.rootTile || this.disposed) return;
        const stack: Tile[] = [this.rootTile];
        while (stack.length > 0) {
            const tile = stack.pop() as Tile;
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            for (let i = 0; i < children.length; ++i) stack.push(children[i]);
            if (!tile.selected || !tile.obb || tile.arrivalSequence <= 0) continue;
            out.push({
                center: tile.obb.center,
                order: tile.loadSequence > 0 ? tile.loadSequence : tile.arrivalSequence,
                lodOrder: tile.loadSequence > 0 ? tile.lodSequence : tile.arrivalLodSequence,
                name: tileIdentity(tile),
                depth: tile.depth
            });
        }
    }

    debugDraw(lines: DebugLines, solid: DebugSolid, fill: DebugSolid, mode: TileDebugMode, style: TileDebugStyle) {
        if (!this.rootTile || this.disposed) {
            return;
        }
        if (mode === 'quality') this.collectTreeStats();
        const cameraPos = this.camera.getPosition();
        const stack: Tile[] = [this.rootTile];
        while (stack.length > 0) {
            const tile = stack.pop() as Tile;
            const children = tile.externalRoot ? [tile.externalRoot] : tile.children;
            for (let i = 0; i < children.length; ++i) {
                stack.push(children[i]);
            }

            // Рисуем ТОЛЬКО выбранные тайлы — это текущий срез LOD, который выдаёт сам механизм
            // тайлизации (по мере приближения он углубляется). Родительские/грузящиеся боксы не
            // показываем: их наложение превращало оверлей в нечитаемую кашу линий.
            const picked = tile === this.debugPickedTile;
            if (this.debugIsolatePicked && this.debugPickedTile && !picked) {
                continue;
            }
            if (!tile.obb || (!tile.selected && !picked)) {
                continue;
            }
            const schemeColor = mode === 'resolution' ?
                resolutionColorAbgr(this.debugErrorRatio(tile)) : lodColorAbgr(tile.depth, 1, mode === 'quality' ? this.maxLodDepth : undefined);
            const color = picked ? PICKED_COLOR : schemeColor;
            const { center, halfAxes } = tile.obb;

            // Контуры блока толстыми лентами (без заливки — она в ближнем приближении не
            // читалась). Соседние блоки чередуют яркость ребра — граница между «кубиками» видна;
            // чётность из индекса тайла в сетке по трём осям (сосед со сдвигом на бокс меняет её).
            const parity = (
                Math.round(gridIndex(center, halfAxes[0])) +
                Math.round(gridIndex(center, halfAxes[1])) +
                Math.round(gridIndex(center, halfAxes[2]))
            ) & 1;
            const edge = picked || !style.checker || parity ? color : dimColor(color, 0.55);
            const width = Math.min(8, Math.max(0.5, style.lineThickness)) * EDGE_WIDTH_UNIT * (picked ? 1.6 : 1);
            solid.obbEdgesThick(center, halfAxes[0], halfAxes[1], halfAxes[2], cameraPos, width, edge);
            // Шахматная заливка акцентирует только затемнённые клетки: чёрный с opacity 20%.
            // Светлые клетки остаются полностью без заливки, чтобы модель не мутнела целиком.
            if (style.checker && style.checkerFill && tile.selected && !parity) {
                fill.obbFaces(
                    center,
                    halfAxes[0],
                    halfAxes[1],
                    halfAxes[2],
                    withAlpha(0x00000000, 0x33)
                );
            }
        }
    }

    /**
     * Во сколько раз экранная ошибка тайла больше целевой.
     *
     * Считаем заново, а не берём `tile.error`: у листьев дерева он обнулён (уточнять дальше
     * нечего), и раскраска показывала бы ноль там, где на экране обычная картинка.
     *
     * @param tile - Тайл, который сейчас рисуется.
     * @returns Отношение; единица означает попадание в цель.
     */
    private debugErrorRatio(tile: Tile): number {
        const target = this.errorTarget();
        if (!(target > 0) || !tile.obb) return 0;
        const sse = this.projectedError(tile);
        return sse / target;
    }

    /**
     * Свёрнутый множитель для попиксельной раскраски: отношение ошибки к целевой равно
     * `K / расстояние`. Всё, кроме расстояния, у тайла постоянно, поэтому шейдеру достаточно
     * одного числа.
     *
     * @param tile - Тайл, чьи меши будут покрашены.
     * @returns Множитель; ноль означает «красить нечем» и гасит раскраску в шейдере.
     */
    private debugResolutionK(tile: Tile): number {
        const target = this.errorTarget();
        if (!(target > 0) || !(tile.geometricError > 0)) return 0;
        return (tile.geometricError * this.view.viewportHeight) / (this.view.sseDenominator * target);
    }

    /** Снять тайлсет со сцены и освободить всё, что он занимал. */
    destroy() {
        if (this.wakeupTimer !== null) {
            clearTimeout(this.wakeupTimer);
            this.wakeupTimer = null;
        }
        this.lodFade.clear();
        this.overviewProtectedTiles.clear();
        this.preloadZoneDiskAbort?.abort();
        this.preloadZoneDiskAbort = null;
        this.preloadZoneDiskInFlight.clear();
        this.preloadZoneDiskFailed.clear();
        this.preloadZoneDiskRetries.clear();
        this.preloadZoneDiskRetryAfter.clear();
        this.preloadZoneReadyAncestors.clear();
        if (this.disposed) return;
        this.disposed = true;
        this.debugPickedTile = null;
        this.debugIsolatePicked = false;
        this.queue.clear();
        this.runningTiles.clear();
        this.failedTilesCount = 0;
        this.walkingImplicitQueued.clear();
        this.walking.clear();
        if (this.rootTile) {
            forEachTile(this.rootTile, (tile) => {
                if (tile.state !== TILE_UNLOADED) {
                    this.unloadTile(tile);
                }
            });
        }
        this.rootTile = null;
        this.loaded.clear();
        this.clayMaterials.clear();
        this.materialLighting.clear();
        this.loadCounter = 0;
        this.loadViews.length = 0;
        this.recordedSelections.length = 0;
        this.recordedTiles.clear();
        this.lodCounters.clear();
        this.prevSelection = [];
        this.root.destroy();
        if (this.imageLayer) {
            const layer = this.imageLayer;
            this.camera.camera.layers = this.camera.camera.layers.filter(id => id !== layer.id);
            this.app.scene.layers.removeOpaque(layer);
            this.imageLayer = null;
        }
        const closing = this.resourceProvider.close?.();
        if (closing instanceof Promise) {
            closing.catch(err => console.warn('Не удалось закрыть источник тайлсета', err));
        }
    }
}

/**
 * Вертикальный угол обзора камеры в радианах, с учётом режима `horizontalFov`.
 *
 * @param camera - Компонент камеры.
 * @returns Угол в радианах.
 */
function verticalFovRadians(camera: CameraComponent): number {
    const fov = camera.fov * Math.PI / 180;
    if (!camera.horizontalFov) {
        return fov;
    }
    // При горизонтальном FOV вертикальный получается через соотношение сторон.
    const aspect = camera.aspectRatio || 1;
    return 2 * Math.atan(Math.tan(fov * 0.5) / aspect);
}

/**
 * Совпадают ли матрицы с точностью до 1e-6.
 *
 * @param a - Первая.
 * @param b - Вторая.
 * @returns true, если различий нет.
 */
function matricesEqual(a: Mat4, b: Mat4): boolean {
    for (let i = 0; i < 16; ++i) {
        if (Math.abs(a.data[i] - b.data[i]) > 1e-6) {
            return false;
        }
    }
    return true;
}
