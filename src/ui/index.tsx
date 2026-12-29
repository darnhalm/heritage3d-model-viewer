import { Observer } from '@playcanvas/observer';
import { Button, Container, Progress } from '@playcanvas/pcui/react';
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { postToViewerParent } from '../embed-messaging';
import { t } from '../i18n/translations';
import { DEFAULT_POI_DURATION_SECONDS, DEFAULT_POI_HOLD_TIME_SECONDS } from '../poi-defaults';
import { ObserverData } from '../types';
import { ErrorBox, WarningsBox } from './errors';
import LeftPanel from './left-panel';
import LoadControls from './load-controls';
import { OrthoHud } from './ortho-hud';
import PoiLayersHotkeysBar from './poi-layers-hotkeys-bar';
import PopupPanel from './popup-panel';
import RepresentationSwitcher from './representation-switcher';
import SelectedNode from './selected-node';
import SpectralVariantSwitcher from './spectral-variant-switcher';
import { isMobileLayout } from '../helpers';

// The editor timeline is not part of the player startup. React requests this chunk only when
// the POI tab becomes active for the first time.
const PoiTimeline = React.lazy(() => import('./poi-timeline'));

// Через сколько применить изменения observer, если кадр так и не наступил.
// Полтора кадра при 60 Гц: пока кадры идут, страховка никогда не срабатывает первой.
const STATE_UPDATE_FALLBACK_MS = 25;

// Тот же приём для полосы прогресса: без кадров её двигает таймер.
const POI_PROGRESS_FALLBACK_MS = 25;

const TOGGLE_POI_TIMELINE_PLAYBACK_EVENT = 'model-viewer:toggle-poi-timeline-playback';

type PoiUiEntry = {
    id: string;
    number: number;
    title?: string;
    duration?: number;
    holdTime?: number;
    trigger?: boolean;
    layer?: string;
    layerType?: 'tour' | 'vector';
    shape?: unknown;
};

type PoiTourGroup = {
    name: string;
    items: PoiUiEntry[];
};

const PoiPlayerTourSwitcher = (props: {
    tours: PoiTourGroup[];
    activeTour: string;
    lang?: string;
    onSelectTour: (tourName: string) => void;
}) => {
    const [open, setOpen] = React.useState(false);
    const rootRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        if (!open) return;
        const onMouseDown = (event: MouseEvent) => {
            const target = event.target as Node | null;
            if (target && rootRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onMouseDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', onMouseDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open]);

    if (props.tours.length <= 1) return null;

    return (
        <div className='poi-player-tour-switcher' ref={rootRef}>
            <button
                type='button'
                className={`poi-player-button poi-player-tour-btn${open ? ' active' : ''}`}
                title={`${t('Switch tour', props.lang)}: ${props.activeTour}`}
                aria-label={t('Switch tour', props.lang)}
                aria-haspopup='menu'
                aria-expanded={open}
                onClick={() => setOpen(prev => !prev)}
            >
                <span className='material-symbols-outlined'>format_list_bulleted</span>
            </button>
            {open && (
                <div className='poi-player-tour-menu' role='menu'>
                    {props.tours.map((tour) => {
                        const isActive = tour.name === props.activeTour;
                        return (
                            <button
                                key={tour.name}
                                type='button'
                                role='menuitem'
                                className={`poi-player-tour-menu-item${isActive ? ' active' : ''}`}
                                onClick={() => {
                                    setOpen(false);
                                    props.onSelectTour(tour.name);
                                }}
                            >
                                <span className={`poi-player-tour-dot${isActive ? ' active' : ''}`} aria-hidden='true' />
                                <span className='poi-player-tour-name'>{tour.name}</span>
                                <span className='poi-player-tour-count'>{tour.items.length}</span>
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

const rgbToCssColor = (color?: { r: number; g: number; b: number } | null) => {
    if (!color) return '#ffffff';
    const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value * 255)));
    return `rgb(${channel(color.r)}, ${channel(color.g)}, ${channel(color.b)})`;
};

// Нейтральный тёмно-серый фон загрузки (НЕ белый и НЕ цветной) — чтобы под
// прогресс-баром не мелькал ни белый кадр, ни «синий» дефолт. Поверх плавно
// проявляется размытая заставка и подгружается реальный цвет сцены.
const DEFAULT_LOADING_BACKGROUND_COLOR = '#2b2e33';

const getSceneHeaderTitle = (scene?: ObserverData['scene']): string => {
    const projectName = typeof scene?.projectName === 'string' ? scene.projectName.trim() : '';
    if (projectName) return projectName;

    const stripExt = (raw: string) => raw
    .replace(/\.(?:copc\.laz|glb|gltf|ply|sog|spz|3tz|tiff?|las|laz|json)$/i, '')
    .trim();

    const extractFromPath = (raw?: string) => {
        if (!raw) return '';
        const clean = raw.split(/[?#]/)[0];
        let decoded = clean;
        try {
            decoded = decodeURIComponent(clean);
        } catch {
            // keep raw if malformed percent-encoding
        }
        const parts = decoded.split('/').filter(Boolean);
        const last = parts[parts.length - 1] ?? '';
        const base = stripExt(last);
        if (/^(?:tileset|lod-meta|index|scene|model)$/i.test(base) && parts.length >= 2) {
            return parts[parts.length - 2];
        }
        return base || last;
    };

    const fromFile = extractFromPath(scene?.filenames?.[0]);
    if (fromFile) return fromFile;
    const fromUrl = extractFromPath(scene?.urls?.[0]);
    if (fromUrl) return fromUrl;
    return 'HERITAGE3D';
};

class App extends React.Component<{ observer: Observer }> {
    state: ObserverData | null = null;

    canvasRef: React.RefObject<HTMLCanvasElement | null>;

    private stateUpdateRaf: number | null = null;

    // Страховочный таймер к кадру: см. `scheduleStateUpdate`.
    private stateUpdateTimer: ReturnType<typeof setTimeout> | null = null;

    // Страховочный таймер цикла прогресса: см. `schedulePoiProgressTick`.
    private poiProgressTimer: ReturnType<typeof setTimeout> | null = null;

    private poiSlideshowTimeout: ReturnType<typeof setTimeout> | null = null;

    private poiProgressRaf: number | null = null;

    private currentPoiStartTime: number = 0;

    private currentPoiDuration: number = 0;

    private currentPoiHoldTime: number = 0;

    private activePoiId: string = '';

    // Токен сессии воспроизведения: инкрементируется при каждом старте карточки,
    // паузе, стопе и ручном переключении. Отложенный колбэк авто-перехода сверяет
    // свой токен с текущим и молча выходит, если тур уже ушёл вперёд/остановлен.
    private poiPlaybackToken: number = 0;

    // Прошедшее время карточки в момент паузы (сек). Пока не null — тур на паузе:
    // прогресс заморожен на этом значении, Play продолжит с него, а не с нуля.
    private poiPausedElapsed: number | null = null;

    // Stop сам переводит playing в false. Флаг не даёт componentDidUpdate
    // принять этот переход за обычную паузу и снова заморозить камеру.
    private poiStopPending: boolean = false;

    // A playhead seek owns the next observer render: componentDidUpdate must preserve the
    // exact elapsed value instead of treating the playing=false change as an ordinary pause.
    private poiSeekPending: boolean = false;

    private wasLeftPanelExpandedBeforeXr = false;

    constructor(props: { observer: Observer }) {
        super(props);

        this.canvasRef = React.createRef();
        this.state = { ...this._retrieveState() };

        props.observer.on('*:set', this.scheduleStateUpdate);

        this.updatePoiProgress();
    }

    componentDidMount(): void {
        document.addEventListener(TOGGLE_POI_TIMELINE_PLAYBACK_EVENT, this.toggleTourPlayback);
    }

    private setOverallProgress = (pct: number) => {
        const fill = document.getElementById('poi-player-progress-fill');
        if (fill) fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    };

    /**
     * Разбудить цикл прогресса, если он спит.
     *
     * Цикл останавливается, когда тур стоит, поэтому каждый запуск воспроизведения должен
     * его завести заново — иначе полоса осталась бы неподвижной.
     */
    private ensurePoiProgressLoop = () => {
        this.schedulePoiProgressTick();
    };

    /**
     * Назначить следующий шаг полосы прогресса.
     *
     * Кадр и страховочный таймер соревнуются, как и в `scheduleStateUpdate`, и по той же
     * причине: у приложения `autoRender = false`, и когда сцене нечего рисовать, браузер
     * кадров не производит. На чистом `requestAnimationFrame` полоса могла не тронуться
     * вовсе — полный прогон это и поймал: тур запустили командой, а полоса осталась на нуле.
     */
    private schedulePoiProgressTick = () => {
        if (this.poiProgressRaf !== null || this.poiProgressTimer !== null) return;

        const tick = () => {
            this.cancelPoiProgressTick();
            this.updatePoiProgress();
        };
        this.poiProgressRaf = requestAnimationFrame(tick);
        this.poiProgressTimer = setTimeout(tick, POI_PROGRESS_FALLBACK_MS);
    };

    /** Снять назначенный шаг: и кадр, и таймер. */
    private cancelPoiProgressTick = () => {
        if (this.poiProgressRaf !== null) {
            cancelAnimationFrame(this.poiProgressRaf);
            this.poiProgressRaf = null;
        }
        if (this.poiProgressTimer !== null) {
            clearTimeout(this.poiProgressTimer);
            this.poiProgressTimer = null;
        }
    };

    private updatePoiProgress = () => {
        const paused = this.poiPausedElapsed !== null;
        const playing = !!this.state?.poi?.playing;

        // Idle/Stop: ни воспроизведения, ни паузы — всё в ноль, и цикл останавливаем.
        // Раньше он крутился всегда: 60 раз в секунду опрашивал DOM на пустой сцене, где
        // ничего не происходит, и не давал вкладке заснуть — при том что у приложения
        // `autoRender = false` и кадры ради самой сцены не запрашиваются.
        if ((!playing && !paused) || !this.activePoiId) {
            document.querySelectorAll('.poi-progress-transition, .poi-progress-hold').forEach((el) => {
                (el as HTMLElement).style.width = '0%';
            });
            this.setOverallProgress(0);
            return;
        }

        const duration = this.currentPoiDuration;
        const holdTime = this.currentPoiHoldTime;
        // На паузе время заморожено на poiPausedElapsed, иначе идёт от старта карточки.
        const cardTotal = duration + holdTime;
        const elapsed = paused ?
            (this.poiPausedElapsed as number) :
            Math.min((Date.now() - this.currentPoiStartTime) / 1000, cardTotal);

        const transitionProgress = Math.min(100, Math.max(0, duration > 0 ? (elapsed / duration) * 100 : 100));
        let holdProgress = 0;
        if (elapsed > duration && holdTime > 0) {
            holdProgress = Math.min(100, Math.max(0, ((elapsed - duration) / holdTime) * 100));
        }

        document.querySelectorAll('.poi-progress-transition').forEach((el) => {
            const castEl = el as HTMLElement;
            if (el.id === `poi-progress-transition-${this.activePoiId}`) castEl.style.width = `${transitionProgress}%`;
            else castEl.style.width = '0%';
        });
        document.querySelectorAll('.poi-progress-hold').forEach((el) => {
            const castEl = el as HTMLElement;
            if (el.id === `poi-progress-hold-${this.activePoiId}`) castEl.style.width = `${holdProgress}%`;
            else castEl.style.width = '0%';
        });

        // Общий прогресс тура: сумма (duration + holdTime) всех обычных точек,
        // завершённые карточки до текущей + прошедшее в текущей.
        const list = this.getPoiList();
        const idx = list.findIndex(poi => String(poi.id) === this.activePoiId);
        let total = 0;
        let before = 0;
        list.forEach((poi, i) => {
            const cardT = (poi.duration ?? DEFAULT_POI_DURATION_SECONDS) + (poi.holdTime ?? DEFAULT_POI_HOLD_TIME_SECONDS);
            total += cardT;
            if (idx >= 0 && i < idx) before += cardT;
        });
        const overallElapsed = before + Math.min(elapsed, cardTotal);
        this.setOverallProgress(total > 0 ? (overallElapsed / total) * 100 : 0);

        this.schedulePoiProgressTick();
    };

    componentWillUnmount(): void {
        document.removeEventListener(TOGGLE_POI_TIMELINE_PLAYBACK_EVENT, this.toggleTourPlayback);
        if (this.stateUpdateRaf !== null) {
            window.cancelAnimationFrame(this.stateUpdateRaf);
            this.stateUpdateRaf = null;
        }
        if (this.poiSlideshowTimeout !== null) {
            clearTimeout(this.poiSlideshowTimeout);
            this.poiSlideshowTimeout = null;
        }
        this.cancelPoiProgressTick();
    }

    /**
     * Свести всплеск изменений observer в одно обновление React.
     *
     * Раньше обновление висело только на `requestAnimationFrame` — и терялось насовсем,
     * если кадра не случалось. У приложения `autoRender = false`: когда рисовать нечего,
     * браузер кадров не производит, и запрошенный callback просто не вызывается. Поймано
     * счётчиками на живом сценарии: `scheduled: 1, ran: 0` — в туре нажали «следующая
     * точка», камера улетела, `poi.activeId` сменился, а подпись осталась от прежней точки
     * и висела так, пока в интерфейсе случайно не менялось что-нибудь ещё.
     *
     * Теперь кадр и таймер соревнуются: кто первым, тот и применяет, второй снимается. Пока
     * кадры идут, всё как было — одно обновление на кадр; когда их нет, состояние доезжает
     * с задержкой таймера, а не теряется.
     */
    private scheduleStateUpdate = () => {
        if (this.stateUpdateRaf !== null || this.stateUpdateTimer !== null) return;

        const apply = () => {
            if (this.stateUpdateRaf !== null) {
                window.cancelAnimationFrame(this.stateUpdateRaf);
                this.stateUpdateRaf = null;
            }
            if (this.stateUpdateTimer !== null) {
                clearTimeout(this.stateUpdateTimer);
                this.stateUpdateTimer = null;
            }
            const prevXr = !!this.state?.runtime?.xrActive;
            const nextState = this._retrieveState();
            if (!prevXr && !!nextState?.runtime?.xrActive) {
                this.wasLeftPanelExpandedBeforeXr = !!document.getElementById('panel-left')?.classList.contains('expanded');
            }
            this.setState(nextState);
        };

        this.stateUpdateRaf = window.requestAnimationFrame(apply);
        this.stateUpdateTimer = setTimeout(apply, STATE_UPDATE_FALLBACK_MS);
    };

    _retrieveState = () => {
        return this.props.observer.json() as ObserverData;
    };

    _setStateProperty = (path: string, value: any) => {
        this.props.observer.set(path, value);
    };

    private getTourGroups(): PoiTourGroup[] {
        try {
            const parsed = JSON.parse(String(this.state?.poi?.list ?? '[]'));
            if (!Array.isArray(parsed)) return [];
            // Тур-плеер показывает только обычные точки. Триггеры и векторные слои
            // в тур/навигацию/слайдшоу не входят.
            const tourEntries = (parsed as PoiUiEntry[]).filter(p => !p.trigger && p.layerType !== 'vector' && !p.shape);
            if (tourEntries.length === 0) return [];
            const lang = this.state?.ui?.language;
            const defaultTour = lang === 'ru' ? 'Тур 1' : (lang === 'zh' ? '导览 1' : 'Tour 1');
            const groups = new Map<string, PoiUiEntry[]>();
            tourEntries.forEach((p) => {
                const key = p.layer?.trim() || defaultTour;
                const bucket = groups.get(key) ?? [];
                bucket.push(p);
                groups.set(key, bucket);
            });
            return [...groups.entries()].map(([name, items]) => ({ name, items }));
        } catch {
            return [];
        }
    }

    private getActiveTourName(groups: PoiTourGroup[]): string {
        if (groups.length === 0) return '';
        const explicitActive = String(this.state?.poi?.activeTour ?? '').trim();
        if (explicitActive && groups.some(g => g.name === explicitActive)) return explicitActive;
        const explicitDefault = String(this.state?.poi?.defaultTour ?? '').trim();
        if (explicitDefault && groups.some(g => g.name === explicitDefault)) return explicitDefault;
        return groups[0].name;
    }

    private getPoiList(): PoiUiEntry[] {
        const groups = this.getTourGroups();
        if (groups.length === 0) return [];
        const activeTour = this.getActiveTourName(groups);
        return groups.find(g => g.name === activeTour)?.items ?? groups[0].items;
    }

    private selectPlayerTour = (tourName: string) => {
        const groups = this.getTourGroups();
        const target = groups.find(g => g.name === tourName);
        if (!target) return;
        const playing = !!this.props.observer.get('poi.playing');
        if (playing) {
            this._setStateProperty('poi.playing', false);
        }
        this.poiPausedElapsed = null;
        this._setStateProperty('poi.activeTour', tourName);
        const first = target.items[0];
        if (first?.id) {
            window.viewer?.focusPoi?.(String(first.id));
        }
    };

    componentDidUpdate(prevProps: Readonly<{ observer: Observer }>, prevState: Readonly<ObserverData>): void {
        const prevXrActive = !!prevState?.runtime?.xrActive;
        const currXrActive = !!this.state?.runtime?.xrActive;
        if (prevXrActive && !currXrActive && this.wasLeftPanelExpandedBeforeXr) {
            this.wasLeftPanelExpandedBeforeXr = false;
            window.requestAnimationFrame(() => {
                document.getElementById('panel-left')?.classList.add('expanded');
            });
        }

        const prevPoiList = prevState?.poi?.list ?? '[]';
        const poiList = this.state?.poi?.list ?? '[]';
        const activeId = this.state?.poi?.activeId ?? '';
        const prevActiveId = prevState?.poi?.activeId ?? '';
        const playing = this.state?.poi?.playing ?? false;
        const prevPlaying = prevState?.poi?.playing ?? false;

        // Авто-фокус первой точки при загрузке нужен ТОЛЬКО для тур-плеера.
        // Если плеер тура скрыт (tour выключен), не выделяем точку автоматически —
        // иначе на хосте текст сам прокручивается к «точке интереса 1» при открытии.
        const embed = this.state?.ui?.embed;
        const tourPlayerShown = !(embed?.enabled && !embed?.tour);
        const preserveProjectView = !!this.state?.scene?.representations?.geoscanSource && !playing;
        if (tourPlayerShown && !preserveProjectView && poiList !== prevPoiList && poiList !== '[]' && !activeId) {
            const firstPoi = this.getPoiList()[0];
            if (firstPoi?.id) {
                window.viewer?.focusPoi?.(String(firstPoi.id));
            }
        }

        const list = this.getPoiList();
        if (this.poiSeekPending) {
            this.poiSeekPending = false;
        } else if (this.poiStopPending && !playing) {
            // Stop уже отменил перелёт и сбросил таймеры. Не вызываем pauseCard
            // повторно на отложенном React-обновлении observer.
            this.poiStopPending = false;
            this.poiPausedElapsed = null;
            this.syncCardMetrics(activeId, list);
        } else if (playing && !prevPlaying && this.poiPausedElapsed !== null && activeId === this.activePoiId) {
            // Возобновление с паузы — продолжаем ту же карточку с замороженной фазы.
            this.resumeCard(activeId, list);
        } else if (playing && (!prevPlaying || activeId !== prevActiveId)) {
            // Старт карточки заново: первый Play или переход на другую точку.
            this.poiPausedElapsed = null;
            this.startCard(activeId, list);
            if (!prevPlaying) this.emitTourState('playing');
        } else if (!playing && prevPlaying) {
            // Пауза — мгновенно замораживаем перелёт камеры, таймер и прогресс.
            this.pauseCard();
        } else if (!playing && activeId !== prevActiveId) {
            // Ручное переключение точки вне воспроизведения: снимаем паузу и
            // синхронизируем метрики карточки (прогресс покажет исходное состояние).
            this.poiPausedElapsed = null;
            this.syncCardMetrics(activeId, list);
        }

        // Цикл прогресса останавливается, когда тур стоит, поэтому будим его здесь. Сюда
        // приходит и команда извне (по API она меняет observer, а не жмёт кнопку) — без
        // этого полоса осталась бы неподвижной, хотя тур пошёл.
        if (playing || this.poiPausedElapsed !== null) {
            this.ensurePoiProgressLoop();
        }
    }

    private scheduleAdvance(seconds: number, activeId: string, list: PoiUiEntry[], token: number) {
        if (this.poiSlideshowTimeout !== null) {
            clearTimeout(this.poiSlideshowTimeout);
        }
        this.poiSlideshowTimeout = setTimeout(() => {
            if (token !== this.poiPlaybackToken) return; // устаревший колбэк — тур ушёл вперёд/на паузу/стоп
            const currentIndex = list.findIndex(poi => String(poi.id) === activeId);
            const nextIndex = currentIndex < list.length - 1 ? currentIndex + 1 : 0;
            const nextPoi = list[nextIndex];
            if (nextPoi?.id) window.viewer?.focusPoi?.(String(nextPoi.id));
        }, Math.max(0, seconds) * 1000);
    }

    private syncCardMetrics(activeId: string, list: PoiUiEntry[]) {
        const currentPoi = list.find(poi => String(poi.id) === activeId);
        this.currentPoiDuration = currentPoi?.duration ?? DEFAULT_POI_DURATION_SECONDS;
        this.currentPoiHoldTime = currentPoi?.holdTime ?? DEFAULT_POI_HOLD_TIME_SECONDS;
        this.currentPoiStartTime = Date.now();
        this.activePoiId = activeId;
    }

    private startCard(activeId: string, list: PoiUiEntry[]) {
        this.poiPlaybackToken++;
        this.syncCardMetrics(activeId, list);
        this.scheduleAdvance(this.currentPoiDuration + this.currentPoiHoldTime, activeId, list, this.poiPlaybackToken);
    }

    private resumeCard(activeId: string, list: PoiUiEntry[]) {
        this.poiPlaybackToken++;
        const elapsed = this.poiPausedElapsed ?? 0;
        this.poiPausedElapsed = null;
        const cardTotal = this.currentPoiDuration + this.currentPoiHoldTime;
        this.currentPoiStartTime = Date.now() - elapsed * 1000;
        this.activePoiId = activeId;
        window.viewer?.resumeCameraFly?.();
        this.scheduleAdvance(cardTotal - elapsed, activeId, list, this.poiPlaybackToken);
        this.emitTourState('playing');
    }

    private pauseCard() {
        this.poiPlaybackToken++; // инвалидируем запланированный авто-переход
        if (this.poiSlideshowTimeout !== null) {
            clearTimeout(this.poiSlideshowTimeout);
            this.poiSlideshowTimeout = null;
        }
        const cardTotal = this.currentPoiDuration + this.currentPoiHoldTime;
        const elapsed = Math.min((Date.now() - this.currentPoiStartTime) / 1000, cardTotal);
        this.poiPausedElapsed = Math.max(0, elapsed);
        window.viewer?.pauseCameraFly?.();
        this.emitTourState('paused');
    }

    private emitTourState(state: 'playing' | 'paused' | 'stopped') {
        postToViewerParent({
            type: 'tour-state',
            state,
            id: this.activePoiId || null,
            elapsed: state === 'stopped' ? 0 : (this.poiPausedElapsed ?? Math.max(0, (Date.now() - this.currentPoiStartTime) / 1000))
        });
    }

    private toggleTourPlayback = () => {
        // Read the live observer value: keyboard presses can arrive before React has
        // rendered the preceding change, and stale component state would turn Play on
        // twice instead of producing Play → Pause.
        const playing = !!this.props.observer.get('poi.playing');
        if (playing) {
            this._setStateProperty('poi.playing', false);
            return;
        }

        // A fresh Play always starts the tour from its first regular POI.
        // Resume is the only case that keeps the currently active POI.
        if (this.poiPausedElapsed === null) {
            const first = this.getPoiList()[0];
            if (first?.id) {
                window.viewer?.focusPoi?.(String(first.id));
            }
        }
        this._setStateProperty('poi.playing', true);
    };

    private selectRelativePoi = (delta: number) => {
        const list = this.getPoiList();
        if (list.length === 0) return;
        const activeId = String(this.state?.poi?.activeId ?? '');
        const currentIndex = Math.max(0, list.findIndex(poi => String(poi.id) === activeId));
        const next = list[(currentIndex + delta + list.length) % list.length];
        if (next?.id) window.viewer?.focusPoi?.(String(next.id));
    };

    /**
     * Absolute real time of the POI tour, used by the lazy timeline cursor.
     *
     * @returns Seconds from the beginning of the first POI track.
     */
    private getPoiPlaybackTime = () => {
        const list = this.getPoiList();
        const activeId = String(this.state?.poi?.activeId ?? '');
        const activeIndex = list.findIndex(poi => String(poi.id) === activeId);
        if (activeIndex < 0) return 0;
        const before = list.slice(0, activeIndex).reduce((sum, poi) => (
            sum + (poi.duration ?? DEFAULT_POI_DURATION_SECONDS) + (poi.holdTime ?? DEFAULT_POI_HOLD_TIME_SECONDS)
        ), 0);
        const cardTotal = this.currentPoiDuration + this.currentPoiHoldTime;
        const elapsed = this.poiPausedElapsed ?? (this.currentPoiStartTime > 0 ?
            Math.max(0, (Date.now() - this.currentPoiStartTime) / 1000) : 0);
        return before + Math.min(cardTotal, elapsed);
    };

    private seekTour = (absoluteTime: number) => {
        const list = this.getPoiList();
        if (list.length === 0) return;
        const totals = list.map(poi => (
            (poi.duration ?? DEFAULT_POI_DURATION_SECONDS) + (poi.holdTime ?? DEFAULT_POI_HOLD_TIME_SECONDS)
        ));
        const total = totals.reduce((sum, value) => sum + value, 0);
        const time = Math.max(0, Math.min(Number.isFinite(absoluteTime) ? absoluteTime : 0, total));
        let before = 0;
        let index = list.length - 1;
        for (let i = 0; i < list.length; i++) {
            if (time < before + totals[i] || i === list.length - 1) {
                index = i;
                break;
            }
            before += totals[i];
        }

        this.poiPlaybackToken++;
        if (this.poiSlideshowTimeout !== null) {
            clearTimeout(this.poiSlideshowTimeout);
            this.poiSlideshowTimeout = null;
        }
        this.poiSeekPending = true;
        this._setStateProperty('poi.playing', false);

        const poi = list[index];
        const elapsed = Math.max(0, time - before);
        this.activePoiId = String(poi.id);
        this.currentPoiDuration = poi.duration ?? DEFAULT_POI_DURATION_SECONDS;
        this.currentPoiHoldTime = poi.holdTime ?? DEFAULT_POI_HOLD_TIME_SECONDS;
        this.currentPoiStartTime = Date.now() - elapsed * 1000;
        this.poiPausedElapsed = elapsed;
        window.viewer?.focusPoi?.(this.activePoiId);
        window.viewer?.pauseCameraFly?.();
        this.ensurePoiProgressLoop();
        this.emitTourState('paused');
    };

    private stopTour = () => {
        this.poiPlaybackToken++;
        if (this.poiSlideshowTimeout !== null) {
            clearTimeout(this.poiSlideshowTimeout);
            this.poiSlideshowTimeout = null;
        }
        const wasPlaying = !!this.state?.poi?.playing;
        this.poiPausedElapsed = null;
        this.poiStopPending = wasPlaying;
        this._setStateProperty('poi.playing', false);

        // Вернуть выбор к первой обычной точке, но не доигрывать начатый
        // focusPoi перелёт: Stop оставляет камеру там, где её остановили.
        const first = this.getPoiList()[0];
        this.currentPoiStartTime = 0;
        if (first?.id) {
            this.activePoiId = String(first.id);
            window.viewer?.focusPoi?.(String(first.id));
        }
        window.viewer?.cancelCameraFly?.();
        this.setOverallProgress(0);
        this.emitTourState('stopped');
    };

    render() {
        if (!this.state) return null;
        const embed = this.state?.ui?.embed;
        const lang = this.state?.ui?.language;
        const tourGroups = this.getTourGroups();
        const activeTourName = this.getActiveTourName(tourGroups);
        const poiList = tourGroups.find(g => g.name === activeTourName)?.items ?? (tourGroups[0]?.items ?? []);
        const activePoiId = this.state?.poi?.activeId || '';
        const activePoiIndex = poiList.findIndex(poi => String(poi.id) === activePoiId);
        const currentPoiIndex = activePoiIndex >= 0 ? activePoiIndex : (poiList.length > 0 ? 0 : -1);
        const currentPoi = currentPoiIndex >= 0 ? poiList[currentPoiIndex] : null;
        const xrActive = !!this.state?.runtime?.xrActive;
        const showLeftPanel = !xrActive && !(embed?.enabled && !embed?.panel);
        const activePopup = this.state.ui.active;
        const showViewerBackdrop = this.state.scene.nodes !== '[]' && (activePopup === 'info' || activePopup === 'view');
        const showLoadControls = !embed?.enabled && (this.state?.ui?.cta ?? true);
        const showSelectedNode = !embed?.enabled && !!this.state?.debug?.withTextureOnly;
        const showEmbedStartOverlay = !!(embed?.enabled && embed?.waiting);
        const showEmbedLoadingBackdrop = !!(embed?.enabled && !embed?.waiting && embed?.placeholderUrl && this.state?.ui?.spinner);
        // На узком экране режим выделения фрагмента забирает низ экрана под свои органы
        // управления, и плееры оказываются поверх них. На широком места хватает всем.
        const fragmentBusy = !!(this.state?.fragment?.selecting || this.state?.fragment?.initialized ||
            this.state?.fragment?.enabled);
        const crowdedByFragment = fragmentBusy && isMobileLayout();
        const showPoiPlayer = !xrActive && !this.state?.ui?.spinner && poiList.length > 0 && !(embed?.enabled && !embed?.tour) && !crowdedByFragment;
        const poiMarkersVisible = this.state.ui.poiMarkersVisible;
        const poiSubTab = this.state?.poi?.subTab === 'layers' ? 'layers' : 'tours';
        const showPoiTimeline = !xrActive && !embed?.enabled && !!this.state?.poi?.enabled && poiSubTab !== 'layers';
        const showPoiLayersBar = !xrActive && !embed?.enabled && !!this.state?.poi?.enabled && poiSubTab === 'layers';
        // Переключатель проекции живёт под навигационным кубом и показывается вместе с ним.
        const showProjectionToggle = !xrActive && !!this.state?.camera?.viewCube;
        const orthographic = !!this.state?.camera?.ortho;
        const showLoadProgressBackdrop = !!this.state?.ui?.spinner;
        const loadProgressBackdropColor = this.state?.ui?.loadingBackgroundReady && this.state?.skybox?.background === 'Solid Color' ?
            rgbToCssColor(this.state.skybox.backgroundColor) :
            DEFAULT_LOADING_BACKGROUND_COLOR;
        const sceneHeaderTitle = getSceneHeaderTitle(this.state?.scene);
        return <div id="application-container" className={showViewerBackdrop ? 'has-viewer-backdrop' : undefined}>
            {showLeftPanel && (
                <Container id="panel-left" width={32} flex resizable='right' resizeMin={220} resizeMax={800}>
                    <div className="header" style={{ display: 'none' }}>
                        <div id="title" title={sceneHeaderTitle}>
                            <span className='panel-header-badge' aria-hidden='true'>
                                <svg width='13' height='13' viewBox='235 0 22 20' fill='currentColor'>
                                    <path d='M254.4,17.3L254.4,10.7C254.5,10.6 254.6,10.4 254.6,10.2C254.6,10 254.5,9.8 254.4,9.7L254.4,7.1C254.6,7 254.8,6.8 254.8,6.5C254.8,6.2 254.7,6 254.4,5.9L254.4,5.2C254.6,5.2 254.8,5.1 254.9,4.9C255,4.7 255,4.6 255,4.3L255,4C255,3.8 255,3.6 254.9,3.4C254.8,3.2 254.6,3.1 254.4,3.1L254.4,2.4C254.6,2.3 254.8,2.1 254.8,1.8C254.8,1.4 254.5,1.1 254.1,1.1L237.6,1.1C237.2,1.1 236.9,1.4 236.9,1.8C236.9,2.1 237,2.3 237.3,2.4L237.3,3.2C237.1,3.2 236.9,3.3 236.8,3.5C236.7,3.7 236.7,3.8 236.7,4.1L236.7,4.4C236.7,4.6 236.7,4.8 236.8,5C236.9,5.2 237.1,5.3 237.3,5.3L237.3,6C237.1,6.1 236.9,6.3 236.9,6.6C236.9,6.9 237,7.1 237.3,7.2L237.3,9.8C237.2,9.9 237.1,10.1 237.1,10.3C237.1,10.5 237.2,10.7 237.3,10.8L237.3,17.4C236.9,17.4 236.7,17.7 236.7,18.1C236.7,18.5 237,18.8 237.4,18.8L244,18.8C244.4,18.8 244.7,18.5 244.7,18.1C244.7,17.7 244.4,17.4 244,17.4L244,10.8C244.2,10.7 244.3,10.5 244.3,10.3C244.3,10.1 244.2,9.9 244.1,9.8C244.3,8.9 245.1,8.3 246,8.3C246.9,8.3 247.7,8.9 247.9,9.8C247.8,9.9 247.7,10.1 247.7,10.3C247.7,10.5 247.8,10.7 248,10.8L248,17.4C247.6,17.4 247.3,17.7 247.3,18.1C247.3,18.5 247.6,18.8 248,18.8L254.6,18.8C255,18.8 255.3,18.5 255.3,18.1C255,17.6 254.7,17.3 254.4,17.3ZM241.5,17.3L238.6,17.3L238.6,16.1L241.5,16.1L241.5,17.3ZM241.5,14.8L238.6,14.8L238.6,10.8L241.5,10.8L241.5,14.8ZM241.5,9.5L238.6,9.5L238.6,7.2L241.5,7.2L241.5,9.5ZM253.1,17.3L250.2,17.3L250.2,16.1L253.1,16.1L253.1,17.3ZM253.1,14.8L250.2,14.8L250.2,10.8L253.1,10.8L253.1,14.8ZM253.1,9.5L250.2,9.5L250.2,7.2L253.1,7.2L253.1,9.5ZM253.1,5.8L238.6,5.8L238.6,5.1L253.1,5.1L253.1,5.8ZM253.2,3.2L238.7,3.2L238.7,2.5L253.2,2.5L253.2,3.2Z' />
                                </svg>
                            </span>
                            <span className='panel-header-title'>{sceneHeaderTitle}</span>
                        </div>
                    </div>
                    <div id="panel-toggle">
                        <svg className='panel-toggle-icon' viewBox='0 0 24 24' aria-hidden='true'>
                            <rect x='3.5' y='4.5' width='17' height='15' rx='2' />
                            <path d='M8 4.5v15M11.5 9h5M11.5 12h5M11.5 15h5' />
                        </svg>
                    </div>
                    <LeftPanel observerData={this.state} setProperty={this._setStateProperty} />
                    {!embed?.enabled && (
                        <div className='lang-switcher'>
                            <button
                                type='button'
                                className={`fi fi-gb fis${this.state?.ui?.language === 'en' ? ' active' : ''}`}
                                title='English'
                                onClick={() => this._setStateProperty('ui.language', 'en')}
                            />
                            <button
                                type='button'
                                className={`fi fi-ru fis${this.state?.ui?.language === 'ru' ? ' active' : ''}`}
                                title='Русский'
                                onClick={() => this._setStateProperty('ui.language', 'ru')}
                            />
                            <button
                                type='button'
                                className={`fi fi-cn fis${this.state?.ui?.language === 'zh' ? ' active' : ''}`}
                                title='中文'
                                onClick={() => this._setStateProperty('ui.language', 'zh')}
                            />
                            <button
                                type='button'
                                className='left-panel-tour-button'
                                title={t('Tour: Help button', lang)}
                                aria-label={t('Tour: Help button', lang)}
                                onClick={() => {
                                    document.querySelector<HTMLElement>('.left-panel-tab-scene')?.click();
                                    // Модуль тура лежит отдельным чанком — по кнопке и грузим.
                                    window.setTimeout(() => {
                                        import('./left-panel/tour')
                                        .then(m => m.startLeftPanelTour(lang))
                                        .catch(() => {});
                                    }, 0);
                                }}
                            >
                                ?
                            </button>
                        </div>
                    )}
                </Container>
            )}
            <div id='canvas-wrapper'>
                <canvas id="application-canvas" ref={this.canvasRef} />
                {showPoiTimeline && (
                    <React.Suspense fallback={null}>
                        <PoiTimeline
                            observerData={this.state}
                            setProperty={this._setStateProperty}
                            onTogglePlay={this.toggleTourPlayback}
                            onStop={this.stopTour}
                            onPrevious={() => this.selectRelativePoi(-1)}
                            onNext={() => this.selectRelativePoi(1)}
                            onSeek={this.seekTour}
                            getPlaybackTime={this.getPoiPlaybackTime}
                        />
                    </React.Suspense>
                )}
                {showPoiLayersBar && (
                    <PoiLayersHotkeysBar
                        observerData={this.state}
                        setProperty={this._setStateProperty}
                    />
                )}
                {showEmbedLoadingBackdrop && (
                    <div id='embed-loading-backdrop'>
                        <img src={embed.placeholderUrl} alt='' />
                    </div>
                )}
                {showEmbedStartOverlay && (
                    <div id='embed-start-overlay'>
                        {embed?.placeholderUrl && (
                            <img id='embed-start-poster' src={embed.placeholderUrl} alt='' />
                        )}
                        <button
                            type='button'
                            id='embed-start-button'
                            title='Start'
                            onClick={() => window.startEmbedPlayback?.()}
                        >
                            <img src='static/icons/embed-play.svg' alt='Start' />
                        </button>
                    </div>
                )}
                {showProjectionToggle && (
                    <span
                        className='projection-toggle-slot'
                        title={orthographic ?
                            t('Orthographic projection (click for perspective)', lang) :
                            t('Perspective projection (click for orthographic)', lang)}
                    >
                        <Button
                            class={['projection-toggle', ...(orthographic ? ['active'] : [])]}
                            text={orthographic ? t('Ortho', lang) : t('Persp', lang)}
                            onClick={() => {
                                // Состояние читаем в момент клика, а не из замыкания рендера:
                                // React-обёртка pcui привязывает onClick один раз при монтировании
                                // и больше его не переустанавливает, поэтому захваченное значение
                                // навсегда осталось бы от первого рендера.
                                const viewer = window.viewer;
                                viewer?.setCameraProjection?.(!viewer?.isOrthographic?.());
                            }}
                        />
                    </span>
                )}
                {showLoadControls && <LoadControls observerData={this.state} setProperty={this._setStateProperty}/>}
                {showSelectedNode && <SelectedNode observerData={this.state} setProperty={this._setStateProperty} />}
                <div className={`viewport-switcher-stack${this.state.scene.nodes === '[]' ? ' empty' : ''}`}>
                    <OrthoHud observerData={this.state} setProperty={this._setStateProperty} />
                    <RepresentationSwitcher observerData={this.state} />
                    <SpectralVariantSwitcher observerData={this.state} setProperty={this._setStateProperty} />
                </div>
                {showPoiPlayer && currentPoi && (
                    <div id='poi-player-overlay'>
                        <div className='poi-player-progress' aria-hidden='true'>
                            <div className='poi-player-progress-fill' id='poi-player-progress-fill' />
                        </div>
                        <button
                            type='button'
                            className='poi-player-button poi-player-play-button'
                            onClick={this.toggleTourPlayback}
                            title={this.state?.poi?.playing ? t('Pause', lang) : t('Play', lang)}
                            aria-label={this.state?.poi?.playing ? t('Pause', lang) : t('Play', lang)}
                        >
                            <span className='material-symbols-outlined'>
                                {this.state?.poi?.playing ? 'pause' : 'play_arrow'}
                            </span>
                        </button>
                        <button
                            type='button'
                            className='poi-player-button'
                            onClick={this.stopTour}
                            title={t('Stop', lang)}
                            aria-label={t('Stop', lang)}
                        >
                            <span className='material-symbols-outlined'>stop</span>
                        </button>
                        <button
                            type='button'
                            className='poi-player-button'
                            onClick={() => {
                                const prevIndex = currentPoiIndex > 0 ? currentPoiIndex - 1 : poiList.length - 1;
                                const prevPoi = poiList[prevIndex];
                                if (prevPoi?.id) window.viewer?.focusPoi?.(String(prevPoi.id));
                            }}
                            title={t('Previous POI', lang)}
                            aria-label={t('Previous POI', lang)}
                        >
                            <span className='material-symbols-outlined'>chevron_left</span>
                        </button>
                        <div className='poi-player-title'>
                            {String(currentPoi.title ?? `POI ${currentPoi.number}`)}
                        </div>
                        <button
                            type='button'
                            className='poi-player-button'
                            onClick={() => {
                                const nextIndex = currentPoiIndex < poiList.length - 1 ? currentPoiIndex + 1 : 0;
                                const nextPoi = poiList[nextIndex];
                                if (nextPoi?.id) window.viewer?.focusPoi?.(String(nextPoi.id));
                            }}
                            title={t('Next POI', lang)}
                            aria-label={t('Next POI', lang)}
                        >
                            <span className='material-symbols-outlined'>chevron_right</span>
                        </button>
                        <PoiPlayerTourSwitcher
                            tours={tourGroups}
                            activeTour={activeTourName}
                            lang={lang}
                            onSelectTour={this.selectPlayerTour}
                        />
                        {(!embed?.enabled || embed.poi) && (
                            <button
                                type='button'
                                className='poi-player-button'
                                aria-label={t('Point of interest markers', lang)}
                                aria-pressed={poiMarkersVisible}
                                aria-controls='poi-overlay'
                                title={t(poiMarkersVisible ? 'Hide point markers' : 'Show point markers', lang)}
                                onClick={() => this._setStateProperty('ui.poiMarkersVisible', !this.props.observer.get('ui.poiMarkersVisible'))}
                            >
                                <span className='poi-player-visibility-icon' aria-hidden='true' />
                            </button>
                        )}
                    </div>
                )}
                {!xrActive && <PopupPanel observerData={this.state} setProperty={this._setStateProperty} />}
                <ErrorBox observerData={this.state} setProperty={this._setStateProperty} />
                <WarningsBox observerData={this.state} setProperty={this._setStateProperty} />
                {showLoadProgressBackdrop && (
                    <div className="load-progress-backdrop" style={{ backgroundColor: loadProgressBackdropColor }} />
                )}
                {this.state?.ui?.spinner && (
                    <div className="load-progress-wrapper">
                        <Progress value={this.state.ui.loadProgress ?? 0} />
                        <div className='load-progress-value'>
                            {`${Math.max(0, Math.min(100, Math.round(this.state.ui.loadProgress ?? 0)))}%`}
                        </div>
                    </div>
                )}
            </div>
            {showViewerBackdrop && <div className='viewer-backdrop' aria-hidden='true' />}
        </div>;
    }
}

export default (observer: Observer) => {
    const root = createRoot(document.getElementById('app'));
    root.render(<App observer={observer}/>);

    // Commit the initial mount synchronously
    flushSync(() => {
        root.render(<App observer={observer} />);
    });

    // Prevent flash of expanded panel: show only after layout is settled (2 frames)
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            document.body.classList.add('ui-ready');
        });
    });
};
