/**
 * Приоритетная очередь загрузки тайлов.
 *
 * Ключевое отличие от FIFO — приоритеты пересчитываются ПЕРЕД каждой выдачей задач, а не
 * один раз при постановке. Если приоритет фиксируется при постановке, камера уезжает,
 * а очередь ещё десяток секунд
 * грузит то, что было актуально раньше. Ровно этим болеет `GSplatAssetLoader` в движке.
 */

import type { Tile } from './tile-types';

export type QueueEntry = {
    tile: Tile;
    run: () => Promise<void>;
    /** Regional implicit metadata can share a tile with a geometry queue entry. */
    walkMetadata?: boolean;
};

/**
 * Сравнение тайлов по приоритету загрузки. Возвращает отрицательное, если `a` грузить
 * раньше `b`.
 *
 * В ходьбе опора идёт перед изображением, фоновая область — после него.
 * Фон занимает не больше одного слота; без ходьбы действует прежняя лестница.
 * Лестница (сверху вниз, каждая ступень решает при равенстве предыдущей):
 *
 * 1. попал ли тайл в обход последнего кадра — актуальные раньше устаревших;
 * 2. в кадре ли он — «за спиной» грузится позже, но не выкидывается: жёсткий фильтр даёт
 *    пустые области при резком повороте камеры, сортировка — лишь отложенную загрузку;
 * 3. больше экранная ошибка — раньше: этот тайл сильнее портит картинку;
 * 4. ближе к камере — раньше;
 * 5. мельче глубина — раньше, чтобы родитель приходил до детей и было чем закрыть дыру.
 *
 * @param a - Первый тайл.
 * @param b - Второй тайл.
 * @param frame - Номер текущего кадра обхода.
 * @returns Отрицательное, если `a` приоритетнее.
 */
export function compareTilePriority(a: Tile, b: Tile, frame: number): number {
    const supportA = a.walkPriority === 'support';
    const supportB = b.walkPriority === 'support';
    if (supportA !== supportB) return supportA ? -1 : 1;
    const backgroundA = a.walkPriority === 'prefetch' && !(a.lastUsedFrame === frame && a.inFrustum);
    const backgroundB = b.walkPriority === 'prefetch' && !(b.lastUsedFrame === frame && b.inFrustum);
    if (backgroundA !== backgroundB) return backgroundA ? 1 : -1;
    const usedA = a.lastUsedFrame === frame ? 1 : 0;
    const usedB = b.lastUsedFrame === frame ? 1 : 0;
    if (usedA !== usedB) {
        return usedB - usedA;
    }

    return compareVisibleTilePriority(a, b);
}

/**
 * Compare candidates during traversal, before every tile has received the current frame.
 * @param a - First tile.
 * @param b - Second tile.
 * @returns Negative if the first tile has higher priority.
 */
export function compareVisibleTilePriority(a: Tile, b: Tile): number {
    const frustumA = a.inFrustum ? 1 : 0;
    const frustumB = b.inFrustum ? 1 : 0;
    if (frustumA !== frustumB) {
        return frustumB - frustumA;
    }

    // Центр кадра важнее величины ошибки: пользователь смотрит туда, и резкость нужна там
    // раньше. Набор выбранных тайлов от этого не меняется — только очерёдность загрузки.
    const centralA = a.central ? 1 : 0;
    const centralB = b.central ? 1 : 0;
    if (centralA !== centralB) {
        return centralB - centralA;
    }

    if (a.error !== b.error) {
        return b.error - a.error;
    }

    if (a.distance !== b.distance) {
        return a.distance - b.distance;
    }

    return a.depth - b.depth;
}

export class TileRequestQueue {
    private entries: QueueEntry[] = [];

    private active = 0;

    private activeBackground = 0;

    private walking = false;

    private collecting = false;

    /**
     * Batch the walking and visual intents before issuing any new requests.
     * @param value - Whether the walking queue policy is enabled.
     */
    setCollecting(value: boolean) {
        this.collecting = value;
    }

    /**
     * Reserve all but one request slot for support and the current image.
     * @param value - Whether the walking queue policy is enabled.
     */
    setWalking(value: boolean) {
        this.walking = value;
    }


    private worst: Tile | null = null;

    private worstFrame = -1;

    private frame = 0;

    /** На паузе новые загрузки не стартуют; уже идущие доигрываются (см. `dispatch`). */
    private paused = false;

    /**
     * @param maxConcurrent - Сколько загрузок идёт одновременно. Значение по умолчанию —
     * начальная гипотеза из документа (6 для десктопа); мобильному профилю нужно меньше.
     * @param onIdle - Вызывается, когда очередь опустела и активных загрузок не осталось.
     */
    constructor(private maxConcurrent = 6, private onIdle?: () => void) {}

    get pending(): number {
        return this.entries.length;
    }

    get running(): number {
        return this.active;
    }

    /**
     * Номер кадра обхода — используется компаратором как признак «тайл ещё нужен».
     *
     * @param frame - Номер текущего кадра.
     */
    setFrame(frame: number) {
        this.frame = frame;
    }

    /**
     * Adjust maximum concurrent tile fetches/decodes (e.g. lower in VR to prevent main-thread
     * GLB parse and WebGL texture upload hitches).
     *
     * @param limit - New concurrency cap (>= 1).
     */
    setMaxConcurrent(limit: number) {
        this.maxConcurrent = Math.max(1, Math.floor(limit));
    }

    /**
     * Поставить загрузку в очередь без сортировки, когда все слоты заняты.
     *
     * @param entry - Тайл и функция загрузки.
     */
    push(entry: QueueEntry) {
        this.entries.push(entry);
        if (!this.paused && this.active < this.maxConcurrent) this.dispatch();
    }

    /**
     * Стоит ли ставить тайл в очередь, ограниченную `maxEntries` заявками.
     *
     * Пока место есть — да. Когда очередь полна, заявка имеет смысл, только если она
     * приоритетнее худшей из стоящих: иначе её тут же срежет `trim`, а в следующем кадре
     * обход поставит её снова — и так каждый кадр для тысяч далёких узлов.
     *
     * @param tile - Кандидат; его метрики кадра уже должны быть посчитаны.
     * @param maxEntries - Потолок очереди.
     * @returns `true`, если заявку стоит ставить.
     */
    accepts(tile: Tile, maxEntries: number): boolean {
        if (this.entries.length < maxEntries) return true;
        if (this.worstFrame !== this.frame || !this.worst) {
            let worst = this.entries[0].tile;
            for (let i = 1; i < this.entries.length; i++) {
                const candidate = this.entries[i].tile;
                if (this.compareAdmission(candidate, worst) > 0) worst = candidate;
            }
            this.worst = worst;
            this.worstFrame = this.frame;
        }
        // Сравнение без ступени «посещён в этом кадре»: обход ещё идёт, и до худшей заявки
        // он мог не дойти. С этой ступенью проходили все кандидаты подряд — тысячи заявок
        // за кадр, каждая с пересчётом худшей, и всё это тут же срезал `trim`.
        return this.compareAdmission(tile, this.worst) < 0;
    }

    private compareAdmission(a: Tile, b: Tile): number {
        const supportA = a.walkPriority === 'support', supportB = b.walkPriority === 'support';
        if (supportA !== supportB) return supportA ? -1 : 1;
        return compareVisibleTilePriority(a, b);
    }

    /**
     * Bound pending work, preserving queue-entry metadata for cancellation.
     * @param maxEntries - Maximum pending entries.
     * @returns Discarded entries.
     */
    trim(maxEntries: number): QueueEntry[] {
        if (this.entries.length <= maxEntries) return [];
        this.entries.sort((a, b) => compareTilePriority(a.tile, b.tile, this.frame));
        this.worstFrame = -1;
        return this.entries.splice(Math.max(0, maxEntries));
    }

    /**
     * Убрать из очереди ещё не начатые загрузки.
     *
     * @param predicate - Вернуть true для тех тайлов, чьи заявки нужно снять.
     */
    remove(predicate: (tile: Tile, entry: QueueEntry) => boolean) {
        this.entries = this.entries.filter(entry => !predicate(entry.tile, entry));
        this.worstFrame = -1;
    }

    /** Очистить очередь целиком (смена сцены). */
    clear() {
        this.entries = [];
        this.worstFrame = -1;
    }

    /**
     * Пауза загрузки: на паузе `dispatch` не стартует новые задачи. Снятие паузы сразу
     * догоняет очередь.
     *
     * @param value - Ставить ли на паузу.
     */
    setPaused(value: boolean) {
        this.paused = value;
        if (!value) {
            this.dispatch();
        }
    }

    get isPaused(): boolean {
        return this.paused;
    }

    /**
     * Запустить столько задач, сколько позволяет лимит, начиная с самых приоритетных.
     * Лучший кандидат выбирается линейным проходом по свежим данным камеры.
     */
    dispatch() {
        if (this.paused || this.collecting) {
            return;
        }
        if (this.entries.length === 0) {
            if (this.active === 0) {
                this.onIdle?.();
            }
            return;
        }

        while (this.active < this.maxConcurrent && this.entries.length > 0) {
            // A single-slot queue can still use its idle slot. compareTilePriority
            // gives support and the current view precedence over all background work.
            const background = (entry: QueueEntry) => this.walking && entry.tile.walkPriority === 'prefetch' &&
                !(entry.tile.lastUsedFrame === this.frame && entry.tile.inFrustum);
            let best = -1;
            for (let i = 0; i < this.entries.length; i++) {
                if (background(this.entries[i]) && this.activeBackground >= 1) continue;
                if (best < 0 || compareTilePriority(this.entries[i].tile, this.entries[best].tile, this.frame) < 0) best = i;
            }
            if (best < 0) break;
            const entry = this.entries[best];
            const last = this.entries.pop()!;
            if (best < this.entries.length) this.entries[best] = last;
            this.worstFrame = -1;
            const isBackground = background(entry);
            if (isBackground) this.activeBackground++;
            this.active++;
            entry.run().catch(() => {
                // Ошибку обрабатывает сам `run` (помечает тайл FAILED); здесь только
                // страховка, чтобы не потерять слот параллелизма.
            }).finally(() => {
                this.active--;
                if (isBackground) this.activeBackground--;
                this.dispatch();
            });
        }
    }
}
