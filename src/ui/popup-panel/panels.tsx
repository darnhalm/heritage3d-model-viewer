import { Button, Container, Label, TextAreaInput, TextInput, TreeView, TreeViewItem } from '@playcanvas/pcui/react';
import React from 'react';

import type { EmbedSceneView } from '../../embed-scene-view';
import { addEventListenerOnClickOnly, extract, isMobileLayout } from '../../helpers';
import { t } from '../../i18n/translations';
import type { OrthoRasterDetails } from '../../tiles/ortho-profile';
import { SetProperty, ObserverData, HierarchyNode } from '../../types';
import { Detail, Slider, Toggle, Select, ColorPickerControl, ToggleColor, Numeric, Vector } from '../components';
import { CloseUpBlurControls } from '../components/close-up-blur-controls';
import MorphTargetPanel from '../left-panel/morph-target-panel';

type MouseButton = 'left' | 'right' | 'wheel';

// Adapted from PlayCanvas SuperSplat Viewer. See static/icons/LICENSE-SuperSplat-MIT.txt.
const MouseHint = ({ button, doubleClick }: { button: MouseButton, doubleClick?: boolean }) => (
    <span className='control-mouse-hint' data-mouse-button={button} aria-hidden='true'>
        <svg viewBox='0 0 18 26' focusable='false'>
            {button === 'left' && <path fill='currentColor' d='M1 9a8 8 0 0 1 8-8v8Z' />}
            {button === 'right' && <path fill='currentColor' d='M17 9a8 8 0 0 0-8-8v8Z' />}
            <rect x='1' y='1' width='16' height='24' rx='8' fill='none' stroke='currentColor' strokeWidth='1.5' />
            <path d='M9 1v8M1 9h16' fill='none' stroke='currentColor' strokeOpacity='.55' />
            {button === 'wheel' && <rect x='7' y='3.5' width='4' height='7.5' rx='2' fill='currentColor' />}
        </svg>
        {doubleClick && <span>×2</span>}
    </span>
);

const ControlDetail = (props: {
    label: string,
    value: string | string[],
    icon?: string,
    mouseButton?: MouseButton,
    doubleClick?: boolean,
    trackpadIcon?: '1' | '2',
    swipeIcon?: 'left' | 'right'
}) => {
    return (
        <Container class={['panel-option', 'control-detail']}>
            <span title={props.label} style={{ display: 'contents' }}><Label class='panel-label' text={props.label} /></span>
            <div className='panel-value control-value'>
                {props.mouseButton && <MouseHint button={props.mouseButton} doubleClick={props.doubleClick} />}
                {props.trackpadIcon && (
                    <span className='control-gesture-hint' aria-hidden='true'>
                        <span className={`control-icon control-icon-trackpad-${props.trackpadIcon}`} />
                        {props.doubleClick && <span>×2</span>}
                    </span>
                )}
                {props.swipeIcon === 'left' && <span className='control-icon control-icon-swipe-left' />}
                {props.swipeIcon === 'right' && <span className='control-icon control-icon-swipe-right' />}
                {props.icon && <span className='material-symbols-outlined control-icon' aria-hidden='true'>{props.icon}</span>}
                {Array.isArray(props.value) ? (
                    <span className='control-keys'>{props.value.map(key => <kbd key={key}>{key}</kbd>)}</span>
                ) : <span>{props.value}</span>}
            </div>
        </Container>
    );
};

const NavigationGuide = ({ camera, lang, setProperty }: {
    camera: ObserverData['camera'],
    lang: ObserverData['ui']['language'],
    setProperty: SetProperty
}) => {
    const { mode, mouseButtonsInverted, pointerDevice, flySpeed } = camera;
    const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const trackpad = !touch && pointerDevice === 'trackpad';
    if (mode === '2d') {
        return (
            <section className='info-navigation' aria-label={t('Navigation', lang)}>
                <div className='info-navigation-heading'>
                    <span>{t('Navigation', lang)}</span>
                    <span className='info-navigation-mode' aria-live='polite'>{t('2D mode', lang)}</span>
                </div>
                {touch ? (
                    <>
                        <ControlDetail label={t('Pan', lang)} value={t('One Finger Drag', lang)} trackpadIcon='1' />
                        <ControlDetail label={t('Zoom', lang)} value={t('Pinch', lang)} icon='pinch' />
                        <ControlDetail label={t('Set Focus and Zoom One Step', lang)} value={t('Double Tap', lang)} icon='touch_double' />
                    </>
                ) : (
                    <>
                        <ControlDetail
                            label={t('Pan', lang)}
                            value={t(trackpad ? 'Click and drag' : 'Left Mouse', lang)}
                            {...(trackpad ? { trackpadIcon: '1' as const } : { mouseButton: 'left' as const })}
                        />
                        {trackpad ?
                            <ControlDetail label={t('Zoom', lang)} value={t('Pinch', lang)} icon='pinch' /> :
                            <ControlDetail label={t('Zoom', lang)} value={t('Mouse Wheel', lang)} mouseButton='wheel' />}
                        <ControlDetail
                            label={t('Set Focus and Zoom One Step', lang)}
                            value={t('Double Click', lang)}
                            {...(trackpad ? { trackpadIcon: '1' as const, doubleClick: true } : { mouseButton: 'left' as const, doubleClick: true })}
                        />
                    </>
                )}
            </section>
        );
    }
    const orbit = mode === 'orbit';
    const walk = mode === 'walk';
    const lookButton = mouseButtonsInverted ? 'right' : 'left';
    const panButton = mouseButtonsInverted ? 'left' : 'right';
    const modeLabel = t({ orbit: 'Orbit mode', fly: 'Fly mode', walk: 'Walk mode' }[mode], lang);
    const dragHint = (button: 'left' | 'right') => (trackpad ? {
        value: t(button === 'left' ? 'Click and drag' : 'Secondary click and drag', lang),
        trackpadIcon: button === 'left' ? '1' as const : '2' as const
    } : {
        value: t(walk ? (button === 'left' ? 'Hold Left Mouse' : 'Hold Right Mouse') : (button === 'left' ? 'Left Mouse' : 'Right Mouse'), lang),
        mouseButton: button
    });

    return (
        <section className='info-navigation' aria-label={t('Navigation', lang)}>
            <div className='info-navigation-heading'>
                <span>{t('Navigation', lang)}</span>
                <span className='info-navigation-mode' aria-live='polite'>{modeLabel}</span>
            </div>
            {orbit && touch && (
                <>
                    <ControlDetail label={t('Orbit', lang)} value={t(mouseButtonsInverted ? 'Two Finger Drag' : 'One Finger Drag', lang)} trackpadIcon={mouseButtonsInverted ? '2' : '1'} />
                    <ControlDetail label={t('Pan', lang)} value={t(mouseButtonsInverted ? 'One Finger Drag' : 'Two Finger Drag', lang)} trackpadIcon={mouseButtonsInverted ? '1' : '2'} />
                </>
            )}
            {!touch && (
                <>
                    {orbit && trackpad ? (
                        <ControlDetail label={t('Orbit', lang)} value={t('Two-finger swipe', lang)} trackpadIcon='2' />
                    ) : (
                        <ControlDetail label={t(orbit ? 'Orbit' : 'Look Around', lang)} {...dragHint(lookButton)} />
                    )}
                    {!walk && (
                        <ControlDetail label={t('Pan', lang)} {...dragHint(panButton)} />
                    )}
                </>
            )}
            {orbit && (
                touch || trackpad ?
                    <ControlDetail label={t('Zoom', lang)} value={t('Pinch', lang)} icon='pinch' /> :
                    <ControlDetail label={t('Zoom', lang)} value={t('Mouse Wheel', lang)} mouseButton='wheel' />
            )}
            {!orbit && (
                touch ? (
                    <>
                        {!walk && <ControlDetail label={t('Look Around', lang)} value={t('Drag on right', lang)} swipeIcon='right' />}
                        <ControlDetail label={t('Move', lang)} value={t('Drag on left', lang)} swipeIcon='left' />
                    </>
                ) : (
                    <>
                        <ControlDetail label={t('Move', lang)} value={['W', 'A', 'S', 'D']} />
                        {walk && <ControlDetail label={t('Jump', lang)} value={[t('Space', lang)]} />}
                        {!walk && <ControlDetail label={t('Descend / ascend', lang)} value={['Q', 'E']} />}
                    </>
                )
            )}
            {touch ? (
                <ControlDetail label={t('Set Focus and Zoom One Step', lang)} value={t('Double Tap', lang)} icon='touch_double' />
            ) : trackpad ? (
                <ControlDetail label={t('Set Focus and Zoom One Step', lang)} value={t('Double Click', lang)} trackpadIcon='1' doubleClick />
            ) : (
                <ControlDetail label={t('Set Focus and Zoom One Step', lang)} value={t('Double Click', lang)} mouseButton='left' doubleClick />
            )}
            {!orbit && (
                <div className='fly-speed-control'>
                    <Slider
                        label={t('Movement speed', lang)}
                        precision={1}
                        min={0.1}
                        max={5}
                        step={0.1}
                        value={flySpeed}
                        setProperty={(value: number) => setProperty('camera.flySpeed', value)}
                    />
                </div>
            )}
            {walk && (
                <div className='walk-look-speed-control' title={t('Look rotation sensitivity in walk mode', lang)}>
                    <Slider
                        label={t('Look speed', lang)}
                        precision={2}
                        min={0.01}
                        max={3}
                        step={0.01}
                        value={camera.walkLookSpeed ?? 1}
                        setProperty={(value: number) => setProperty('camera.walkLookSpeed', value)}
                    />
                </div>
            )}
            {walk && (
                <div className='walk-height-control' title={t('Walking eye height above the ground', lang)}>
                    <Select
                        label={t('Walking height', lang)}
                        type='string'
                        options={[
                            { v: 'short', t: t('Short walking height', lang) },
                            { v: 'average', t: t('Average walking height', lang) },
                            { v: 'tall', t: t('Tall walking height', lang) }
                        ]}
                        value={camera.walkHeight ?? 'average'}
                        setProperty={(value: string) => setProperty('camera.walkHeight', value)}
                    />
                </div>
            )}
        </section>
    );
};

declare global {
    interface Navigator {
      readonly gpu: {
          requestAdapter: () => Promise<{
              requestDevice: () => Promise<{
                  createCommandEncoder: () => {
                      beginRenderPass: (descriptor: unknown) => { end: () => void };
                      finish: () => unknown;
                  };
                  queue: {
                      submit: (commands: unknown[]) => void;
                  };
              }>;
          }>;
      };
    }
}

const bytesToSizeString = (bytes: number): string => {
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    if (bytes === 0) return 'n/a';
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), sizes.length - 1);
    return (i === 0) ? `${bytes} ${sizes[i]}` : `${(bytes / (1024 ** i)).toFixed(1)} ${sizes[i]}`;
};

const parseImageDetails = (raw?: string): OrthoRasterDetails | null => {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<OrthoRasterDetails>;
        if (typeof parsed.widthPx !== 'number' || typeof parsed.heightPx !== 'number' || typeof parsed.gsdMeters !== 'number') {
            return null;
        }
        return parsed as OrthoRasterDetails;
    } catch {
        return null;
    }
};

const formatResolution = (w: number, h: number): string => {
    const mp = (w * h) / 1e6;
    const mpStr = mp >= 100 ? mp.toFixed(0) : mp >= 1 ? mp.toFixed(1) : mp.toFixed(2);
    return `${w.toLocaleString()} × ${h.toLocaleString()} px (${mpStr} MP)`;
};

const formatBitDepthAndChannels = (details: OrthoRasterDetails): string | null => {
    const parts: string[] = [];
    if (typeof details.bitsPerSample === 'number') {
        const typeLabel = details.sampleFormat ?? 'uint';
        parts.push(`${details.bitsPerSample}-bit ${typeLabel}`);
    }
    if (typeof details.samplesPerPixel === 'number') {
        const ch = details.samplesPerPixel;
        const label = ch === 1 ? 'Gray (1 ch)' : ch === 2 ? 'Gray+A (2 ch)' : ch === 3 ? 'RGB (3 ch)' : ch === 4 ? 'RGBA (4 ch)' : `${ch} ch`;
        parts.push(label);
    }
    return parts.length ? parts.join(' · ') : null;
};

const formatGsd = (gsdMeters: number): string => {
    if (gsdMeters < 0.01) return `${(gsdMeters * 1000).toFixed(2)} mm/px`;
    if (gsdMeters < 10) return `${gsdMeters.toFixed(3)} m/px`;
    return `${gsdMeters.toFixed(1)} m/px`;
};

// Постоянный идентификатор цифрового двойника. Read-only строка с копированием;
// визуально отделена от временных ID (имя файла, URL, путь узла сцены). Значение
// приходит из согласованного источника сайта/API; при отсутствии — «не назначен».
const TwinIdRow = (props: { twinId?: string | null, lang: string }) => {
    const [copied, setCopied] = React.useState(false);
    const value = (props.twinId ?? '').trim();
    const assigned = value.length > 0;
    const copy = () => {
        if (!assigned) return;
        navigator.clipboard?.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };
    return (
        <div className={`twin-id-row${assigned ? '' : ' unassigned'}`}>
            <div className='twin-id-info'>
                <span className='twin-id-label' title={t('Permanent digital twin identifier', props.lang)}>{t('TWIN_ID', props.lang)}</span>
                <span className='twin-id-value'>{assigned ? value : t('TWIN_ID not assigned', props.lang)}</span>
            </div>
            {assigned ? (
                <button
                    type='button'
                    className='twin-id-copy'
                    title={t('Copy TWIN_ID', props.lang)}
                    aria-label={t('Copy TWIN_ID', props.lang)}
                    onClick={copy}
                >
                    <span className='material-symbols-outlined'>{copied ? 'check' : 'content_copy'}</span>
                </button>
            ) : null}
        </div>
    );
};

// Миграция полезной части прежней ID-панели: путь и имя выбранного узла сцены
// с копированием пути. Показывается в сведениях о модели только при выделении.
/** Клетка кадра в иллюстрации очереди. */
type OrderCell = {
    c: number;
    r: number;
    x: number;
    y: number;
    distance: number;
    sse: number;
};

/** Куда переезжает указатель в курсорном режиме, в долях кадра. */
const CURSOR_WAYPOINTS = [
    { x: 0.28, y: 0.32 },
    { x: 0.74, y: 0.26 },
    { x: 0.6, y: 0.72 },
    { x: 0.2, y: 0.62 }
];

/**
 * Иллюстрация порядка загрузки тайлов.
 *
 * Кадр 16x8 клеток: клетки загораются в том же порядке, в каком за ними пошла бы очередь, а
 * цвет показывает место в ней — тёплый рано, холодный поздно. Порядок считается по той же
 * лестнице, что в обходе: сперва центральные, затем по грубости, затем по близости.
 *
 * В курсорном режиме указатель переезжает между точками и очередь пересобирается от нового
 * места: без движения он был бы неотличим от взгляда, ведь оба рисуют круг в кадре.
 *
 * Рисуем на канвасе, а не сотней элементов: панель живёт поверх трёхмерной сцены, и лишние
 * сто узлов с переходами ей ни к чему.
 *
 * @param props - Свойства.
 * @param props.mode - Выбранный режим очереди.
 * @returns Канвас с проигрыванием очереди.
 */
const WalkTileIllustration = React.memo(({ lang, radius = 8, walking = false }: { lang?: string; radius?: number; walking?: boolean }) => {
    const ref = React.useRef<HTMLCanvasElement>(null);
    const radiusRef = React.useRef(radius);
    const walkingRef = React.useRef(walking);
    radiusRef.current = radius;
    walkingRef.current = walking;

    React.useEffect(() => {
        const canvas = ref.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) return;

        const COLS = 18, ROWS = 10;
        const W = canvas.width, H = canvas.height;
        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const pathAt = (t: number) => {
            const angle = (t * Math.PI * 2) - Math.PI * 0.5;
            const px = 160 + Math.sin(angle) * 44;
            const py = 72 + Math.sin(angle * 2) * 8;
            return { px, py };
        };

        const renderPose = (t: number, phase: number) => {
            const { px, py } = pathAt(t);
            const normalizedRadius = Math.max(0, Math.min(1, (radiusRef.current - 2) / 38));
            const sphereRx = 28 + normalizedRadius * 42;
            const sphereRy = sphereRx * 0.72;
            const supportRadius = 21;

            ctx.clearRect(0, 0, W, H);
            ctx.fillStyle = '#202427';
            ctx.beginPath();
            ctx.roundRect(0, 0, W, H, 6);
            ctx.fill();

            for (let r = 0; r < ROWS; r++) {
                for (let c = 0; c < COLS; c++) {
                    const cx = 8 + c * 17 + 7.5;
                    const cy = 8 + r * 12 + 5;
                    const dx = cx - px;
                    const dy = cy - py;
                    const dist = Math.hypot(dx, dy);
                    const ellDist = Math.hypot(dx / sphereRx, dy / sphereRy);

                    const support = walkingRef.current && dist < supportRadius;
                    const surrounding = !support && ellDist <= 1;

                    let fill = '#343d43';
                    let alpha = 0.45;
                    if (support) {
                        fill = '#e8a33d';
                        alpha = 0.96;
                    } else if (surrounding) {
                        const pulse = 0.72 + 0.14 * Math.sin(phase - ellDist * 2.2);
                        fill = '#568fad';
                        alpha = Math.max(0.4, pulse - ellDist * 0.25);
                    }
                    ctx.fillStyle = fill;
                    ctx.globalAlpha = alpha;
                    ctx.fillRect(8 + c * 17, 8 + r * 12, 15, 10);
                }
            }
            ctx.globalAlpha = 1;

            ctx.save();
            // Сфера окружения на 360° вокруг камеры (без конуса упреждения).
            ctx.strokeStyle = 'rgba(134, 186, 214, 0.72)';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.ellipse(px, py, sphereRx, sphereRy, 0, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);

            if (walkingRef.current) {
                // Жёсткое кольцо опоры под ногами при физической ходьбе.
                ctx.strokeStyle = '#ffd58d';
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.ellipse(px, py, supportRadius, supportRadius * 0.65, 0, 0, Math.PI * 2);
                ctx.stroke();
            }

            // Маркер камеры.
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = '#252c30';
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.arc(px, py, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
        };

        if (reduced) {
            renderPose(0, 0);
            return;
        }

        let raf = 0;
        const start = performance.now();
        const PERIOD_MS = 5200;
        const tick = (now: number) => {
            const elapsed = now - start;
            const t = (elapsed % PERIOD_MS) / PERIOD_MS;
            const phase = (elapsed * 0.006) % (Math.PI * 2);
            renderPose(t, phase);
            raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(raf);
    }, []);

    return (
        <canvas
            ref={ref}
            width={320}
            height={144}
            className='tile-order-illustration walk-tile-illustration'
            role='img'
            aria-label={t('Interior tile loading: 360-degree sphere around the camera.', lang)}
        />
    );
});

const TileOrderIllustration = (props: { mode: string; lang?: string; interiorRadius?: number; walking?: boolean }) => {
    const ref = React.useRef<HTMLCanvasElement>(null);

    React.useEffect(() => {
        const canvas = ref.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) return;

        const COLS = 16, ROWS = 8, CONE = 0.24;
        const W = canvas.width, H = canvas.height;
        const cw = W / COLS, ch = H / ROWS;

        const cells: OrderCell[] = [];
        for (let r = 0; r < ROWS; r++) {
            for (let c = 0; c < COLS; c++) {
                const i = r * COLS + c;
                const noise = Math.abs(Math.sin(i * 12.9898 + 4.1414) * 43758.5453 % 1);
                // Верх кадра дальше от камеры: грубость на экране падает с расстоянием.
                const distance = 1 + (ROWS - 1 - r) * 1.3;
                cells.push({
                    c,
                    r,
                    x: (c + 0.5) / COLS,
                    y: (r + 0.5) / ROWS,
                    distance,
                    sse: (0.4 + noise * 1.6) / distance
                });
            }
        }

        // Пока шрифт иконок не загружен, `fillText` нарисовал бы имя глифа словами. Ждём его
        // готовности: первый кадр иллюстрации в худшем случае идёт без стрелки.
        let fontReady = false;
        document.fonts?.load?.('20px "Material Symbols Outlined"', 'arrow_selector_tool')
        .then(() => {
            fontReady = true;
        })
        .catch(() => {
            fontReady = false;
        });

        const central = (cell: OrderCell, focus: { x: number, y: number }) => Math.hypot(cell.x - focus.x, (cell.y - focus.y) * 0.5) <= CONE;

        const orderFor = (focus: { x: number, y: number } | null): OrderCell[] => [...cells].sort((a, b) => {
            if (focus) {
                const ca = central(a, focus) ? 1 : 0;
                const cb = central(b, focus) ? 1 : 0;
                if (ca !== cb) return cb - ca;
            }
            if (a.sse !== b.sse) return b.sse - a.sse;
            return a.distance - b.distance;
        });

        const marker: 'arrow' | 'ring' = props.mode === 'surface' ? 'ring' : 'arrow';
        const draw = (seq: OrderCell[], upTo: number, focus: { x: number, y: number } | null, pointer: boolean) => {
            ctx.clearRect(0, 0, W, H);
            for (let k = 0; k < upTo; k++) {
                const cell = seq[k];
                const t = k / (seq.length - 1);
                ctx.fillStyle = `rgb(${Math.round(232 + (86 - 232) * t)}, ${Math.round(163 + (150 - 163) * t)}, ${Math.round(61 + (184 - 61) * t)})`;
                ctx.fillRect(cell.c * cw + 0.5, cell.r * ch + 0.5, cw - 1, ch - 1);
            }
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
            ctx.lineWidth = 1;
            ctx.strokeRect(0.5, 0.5, W - 1, H - 1);

            if (!focus) return;
            ctx.strokeStyle = 'rgba(232, 163, 61, 0.9)';
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.ellipse(focus.x * W, focus.y * H, CONE * W, CONE * H * 2, 0, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);

            if (!pointer) return;

            if (marker === 'ring') {
                // Тот же кружок, что маркер привязки к поверхности во вьюпорте: белое кольцо.
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
                ctx.lineWidth = 3.5;
                ctx.beginPath();
                ctx.arc(focus.x * W, focus.y * H, 6, 0, Math.PI * 2);
                ctx.stroke();
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.98)';
                ctx.lineWidth = 2;
                ctx.stroke();
                return;
            }

            if (!fontReady) return;
            // Стрелка указателя — готовый глиф Material Symbols `arrow_selector_tool`, а не
            // самодельный многоугольник: рисованный вручную получался кривым, а глиф уже есть
            // в наборе шрифта, которым размечен весь интерфейс.
            const px = focus.x * W, py = focus.y * H;
            ctx.font = '20px "Material Symbols Outlined"';
            ctx.textBaseline = 'top';
            ctx.lineWidth = 3;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)';
            ctx.strokeText('arrow_selector_tool', px - 3, py - 2);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText('arrow_selector_tool', px - 3, py - 2);
        };

        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

        const animated = props.mode === 'cursor' || props.mode === 'surface';
        if (!animated) {
            const focus = props.mode === 'default' ? null : { x: 0.5, y: 0.5 };
            const seq = orderFor(focus);
            if (reduced) {
                draw(seq, seq.length, focus, false);
                return;
            }
            let k = 0;
            let timer = 0;
            const tick = () => {
                k = Math.min(seq.length, k + 3);
                draw(seq, k, focus, false);
                if (k < seq.length) timer = window.setTimeout(tick, 26);
            };
            tick();
            return () => window.clearTimeout(timer);
        }

        // Курсорный режим и режим опорной точки: отметка переезжает, очередь пересобирается.
        if (reduced) {
            const focus = CURSOR_WAYPOINTS[0];
            draw(orderFor(focus), cells.length, focus, true);
            return;
        }

        let timer = 0;
        let stopped = false;
        // Три круга по точкам — достаточно, чтобы понять идею, и не крутится вечно поверх сцены.
        const CYCLES = 3;
        let visited = 0;

        const glide = (from: { x: number, y: number }, to: { x: number, y: number }, done: () => void) => {
            const steps = 14;
            let i = 0;
            const step = () => {
                if (stopped) return;
                const t = i / steps;
                const eased = t * t * (3 - 2 * t);
                const focus = { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased };
                draw([], 0, focus, true);
                i++;
                if (i <= steps) timer = window.setTimeout(step, 26);
                else done();
            };
            step();
        };

        const reveal = (focus: { x: number, y: number }, done: () => void) => {
            const seq = orderFor(focus);
            let k = 0;
            const step = () => {
                if (stopped) return;
                k = Math.min(seq.length, k + 3);
                draw(seq, k, focus, true);
                if (k < seq.length) timer = window.setTimeout(step, 26);
                else timer = window.setTimeout(done, 700);
            };
            step();
        };

        const cycle = (index: number) => {
            if (stopped) return;
            const from = CURSOR_WAYPOINTS[(index + CURSOR_WAYPOINTS.length - 1) % CURSOR_WAYPOINTS.length];
            const to = CURSOR_WAYPOINTS[index % CURSOR_WAYPOINTS.length];
            glide(from, to, () => reveal(to, () => {
                visited++;
                if (visited < CYCLES * CURSOR_WAYPOINTS.length) cycle(index + 1);
            }));
        };

        cycle(0);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
        };
    }, [props.mode]);

    return props.mode === 'walk' ?
        <WalkTileIllustration lang={props.lang} radius={props.interiorRadius} walking={props.walking} /> :
        <canvas ref={ref} width={320} height={120} className='tile-order-illustration' />;
};

const SelectedObjectRow = (props: { path: string, name?: string | null, lang: string }) => {
    const [copied, setCopied] = React.useState(false);
    if (!props.path) return null;
    const copy = () => {
        navigator.clipboard?.writeText(props.path);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };
    return (
        <div className='selected-object-block'>
            <div className='selected-object-row'>
                <span className='selected-object-label'>{t('Name', props.lang)}</span>
                <span className='selected-object-value'>{props.name || '-'}</span>
            </div>
            <div className='selected-object-row'>
                <span className='selected-object-label'>{t('Path', props.lang)}</span>
                <span className='selected-object-value' title={props.path}>{props.path}</span>
                <button
                    type='button'
                    className='selected-object-copy'
                    title={t('Copy path', props.lang)}
                    aria-label={t('Copy path', props.lang)}
                    onClick={copy}
                >
                    <span className='material-symbols-outlined'>{copied ? 'check' : 'content_copy'}</span>
                </button>
            </div>
        </div>
    );
};

type InfoTab = 'controls' | 'information';
type EmbedGeneratorState = {
    savedView: EmbedSceneView | null,
    saveCamera: boolean,
    models: boolean,
    saveFov: boolean,
    saveBackground: boolean,
    saveAppearance: boolean,
    embedType: 'responsive' | 'fixed',
    preset: 'full' | 'compact' | 'minimal' | 'none',
    width: number,
    height: number,
    parentOrigin: string,
    panel: boolean,
    autoplay: boolean,
    allowFullscreen: boolean,
    vr: boolean,
    poi: boolean,
    tour: boolean,
    measure: boolean,
    scaleBar: boolean,
    info: boolean,
    fragment: boolean,
    controls: boolean,
    hd: boolean,
    hdr: boolean,
    minimap: boolean,
    share: boolean,
    cameraMode: boolean,
    animControls: boolean,
    fit: boolean,
    reset: boolean,
    language: 'auto' | 'en' | 'ru' | 'zh',
    copied: 'link' | 'embed' | false,
    advancedOpen: boolean,
    codeOpen: boolean
};

// Флаги состава интерфейса для встройки: иконка + перечёркивание для выключенного
// состояния. Иконки — SVG через CSS mask, чтобы активный/выключенный различались
// не только цветом, но и фоном/рамкой/перечёркиванием.
const SHARE_FLAG_ICONS: Record<string, string> = {
    panel: 'static/icons/left-panel-icon.svg',
    allowFullscreen: 'static/icons/fullscreen-icon.svg',
    vr: 'static/icons/vr-icon.svg',
    poi: 'static/icons/tab-poi-icon.svg',
    tour: 'static/icons/tour-icon.svg',
    measure: 'static/icons/ruler-icon.svg',
    scaleBar: 'static/icons/fragment-scale-icon.svg',
    info: 'static/icons/info-icon.svg',
    fragment: 'static/icons/fragment-frame-icon.svg',
    controls: 'static/icons/mouse-icon.svg',
    hd: 'static/icons/hd-icon.svg',
    hdr: 'static/icons/hdr-icon.svg',
    minimap: 'static/icons/minimap-icon.svg',
    share: 'static/icons/share-icon.svg',
    cameraMode: 'static/icons/orbit-mode.svg',
    animControls: 'static/icons/embed-play.svg',
    fit: 'static/icons/fit-screen-icon.svg',
    reset: 'static/icons/reset-camera-icon.svg'
};

const ShareFlagButton = (props: { flagKey: string, label: string, on: boolean, lang: string, onToggle: () => void }) => {
    const stateWord = props.on ? t('shown', props.lang) : t('hidden', props.lang);
    const title = `${props.label}: ${stateWord}`;
    return (
        <button
            type='button'
            className={`share-flag${props.on ? ' on' : ' off'}`}
            aria-pressed={props.on}
            aria-label={title}
            title={title}
            onClick={props.onToggle}
        >
            <span
                className='share-flag-icon'
                style={{ backgroundImage: `url(${SHARE_FLAG_ICONS[props.flagKey]})` }}
            />
            <span className='share-flag-label'>{props.label}</span>
        </button>
    );
};

class InfoPanel extends React.Component <{
    observerData: ObserverData,
    setProperty: SetProperty }> {
    state: { tab: InfoTab; aboutOpen: boolean; additionalOpen: boolean } = {
        tab: 'controls',
        aboutOpen: true,
        additionalOpen: false
    };

    modelHierarchyRef = React.createRef<HTMLDivElement>();

    componentDidUpdate(prevProps: Readonly<{ observerData: ObserverData }>, prevState: Readonly<{ tab: InfoTab; aboutOpen: boolean }>) {
        const prevPath = prevProps.observerData?.scene?.selectedNode?.path ?? '';
        const path = this.props.observerData?.scene?.selectedNode?.path ?? '';
        if (path && path !== prevPath && this.state.tab === 'information') {
            const selectedEl = this.modelHierarchyRef.current?.querySelector<HTMLElement>('.pcui-treeview-item.pcui-treeview-item-selected');
            selectedEl?.scrollIntoView({ block: 'nearest' });
        } else if (this.state.tab === 'information' && prevState.tab !== 'information' && path) {
            const selectedEl = this.modelHierarchyRef.current?.querySelector<HTMLElement>('.pcui-treeview-item.pcui-treeview-item-selected');
            selectedEl?.scrollIntoView({ block: 'nearest' });
        }
    }

    render() {
        const { observerData, setProperty } = this.props;
        if (!observerData) return null;
        const scene = observerData.scene;
        const lang = observerData?.ui?.language;
        const embed = observerData?.ui?.embed;
        const showControlsTab = !(embed?.enabled) || embed.controls;
        const showInformationTab = !(embed?.enabled) || embed.info;
        // Дерево сцены требует ширины и точного указателя. На узком экране оставляем сведения
        // о модели, но не показываем технический инструмент выбора узлов.
        const showModelObjects = !isMobileLayout();
        const showFitControl = !(embed?.enabled) || embed.fit;
        const showResetControl = !(embed?.enabled) || embed.reset;
        const mouseButtonsInverted = observerData.camera.mouseButtonsInverted ?? false;
        const pointerDevice = String(observerData.camera.pointerDevice ?? 'auto');
        const activeTab = (() => {
            if (this.state.tab === 'controls' && showControlsTab) return 'controls';
            if (this.state.tab === 'information' && showInformationTab) return 'information';
            if (showControlsTab) return 'controls';
            if (showInformationTab) return 'information';
            return null;
        })();
        let variantListOptions: Array<{ v: string, t: string }> = [];
        try {
            const parsed = JSON.parse(scene?.variants?.list || '[]');
            variantListOptions = Array.isArray(parsed) && parsed.length > 0 ? [
                { v: '', t: t('Original material', lang) },
                ...parsed.map((v: string) => ({ v: String(v), t: String(v) }))
            ] : [];
        } catch {
            variantListOptions = [];
        }
        const hasModel = Boolean(scene && scene.nodes !== '[]');
        const modelContentKey = `${scene?.representations?.selected || ''}|${scene?.urls?.join('|') || ''}`;

        return (
            <div className='popup-panel-parent info-panel-parent' hidden={observerData?.ui?.active !== 'info'}>
                <Container class={['popup-panel', 'info-panel']} flex>
                    <div className='info-panel-tabs'>
                        {showControlsTab && (
                            <Button
                                class={['info-tab', ...(activeTab === 'controls' ? ['active'] : [])]}
                                text={t('Controls', lang)}
                                onClick={() => this.setState({ tab: 'controls' })}
                            />
                        )}
                        {showInformationTab && (
                            <Button
                                class={['info-tab', ...(activeTab === 'information' ? ['active'] : [])]}
                                text={t('Information', lang)}
                                onClick={() => this.setState({ tab: 'information' })}
                            />
                        )}
                    </div>
                    {activeTab === 'controls' && (
                        <div className='info-controls-content'>
                            <Select
                                label={t('Pointer device', lang)}
                                type='string'
                                options={[
                                    { v: 'auto', t: t('Detect automatically', lang) },
                                    { v: 'mouse', t: t('Mouse', lang) },
                                    { v: 'trackpad', t: t('Trackpad', lang) }
                                ]}
                                value={pointerDevice}
                                setProperty={(value: string) => setProperty('camera.pointerDevice', value)}
                            />
                            <NavigationGuide camera={observerData.camera} lang={lang} setProperty={setProperty} />
                            {(showFitControl || showResetControl) && (
                                <div className='info-quick-actions'>
                                    {showFitControl && (
                                        <button type='button' className='info-quick-action' onClick={() => window.viewer?.frameScene?.()}>
                                            <span className='material-symbols-outlined' aria-hidden='true'>fit_screen</span>
                                            <span>{t('Frame Scene', lang)}</span>
                                            <kbd>F</kbd>
                                        </button>
                                    )}
                                    {showResetControl && (
                                        <button type='button' className='info-quick-action' onClick={() => window.viewer?.resetCamera?.()}>
                                            <span className='material-symbols-outlined' aria-hidden='true'>restart_alt</span>
                                            <span>{t('Reset Camera', lang)}</span>
                                            <kbd>R</kbd>
                                        </button>
                                    )}
                                </div>
                            )}
                            <details className='info-disclosure' open={this.state.additionalOpen}
                                onToggle={(event) => {
                                    if (event.currentTarget.open !== this.state.additionalOpen) this.setState({ additionalOpen: event.currentTarget.open });
                                }}>
                                <summary>{t('Additional', lang)}</summary>
                                <div className='info-disclosure-content'>
                                    {observerData.camera.mode !== '2d' && (
                                        <>
                                            <Toggle
                                                label={t('Surface pivot', lang)}
                                                value={observerData.camera.surfacePivot ?? true}
                                                setProperty={(value: boolean) => setProperty('camera.surfacePivot', value)}
                                            />
                                            <Toggle
                                                label={t('Invert mouse buttons', lang)}
                                                value={mouseButtonsInverted}
                                                setProperty={(value: boolean) => setProperty('camera.mouseButtonsInverted', value)}
                                            />
                                            <CloseUpBlurControls camera={observerData.camera} calibrated={observerData.measure.calibrated} lang={lang} setProperty={setProperty} />
                                        </>
                                    )}
                                    {observerData.poi.list && observerData.poi.list !== '[]' && (!embed?.enabled || embed.poi) && (
                                        <Toggle
                                            label={t('Point of interest markers', lang)}
                                            value={observerData.ui.poiMarkersVisible}
                                            setProperty={(value: boolean) => setProperty('ui.poiMarkersVisible', value)}
                                        />
                                    )}
                                    <Toggle
                                        label={t('Show performance stats', lang)}
                                        value={observerData?.debug?.stats ?? false}
                                        setProperty={(value: boolean) => setProperty('debug.stats', value)}
                                    />
                                    {scene.isTileset ? (() => {
                                        const cameraMode = observerData.camera?.mode ?? 'orbit';
                                        const surfaceEnabled = cameraMode === 'orbit' && (observerData.camera?.surfacePivot ?? true);
                                        const priorityOptions = [
                                            { v: 'default', t: t('By error and distance', lang) },
                                            { v: 'foveated', t: t('Center of view first', lang) },
                                            { v: 'cursor', t: t('Under the cursor first', lang) },
                                            { v: 'surface', t: t('Around the grab point first', lang) },
                                            { v: 'walk', t: t('Interior viewing', lang) },
                                            { v: 'auto', t: t('Auto interior (raycast)', lang) }
                                        ];
                                        const disabledPriorityOptions: Record<string, string> = {};
                                        if (!surfaceEnabled) disabledPriorityOptions.surface = t('Around the grab point first', lang);
                                        const priorityValue = String(observerData.camera?.tilePriority ?? 'default');
                                        const interiorRadius = Number(observerData.camera?.interiorRadius ?? 8);
                                        return (
                                            <>
                                                <Label text={t('Tiles', lang)} class='popup-panel-heading' />
                                                <Select
                                                    label={t('Tile loading order', lang)}
                                                    type='string'
                                                    options={priorityOptions}
                                                    disabledOptions={disabledPriorityOptions}
                                                    value={priorityValue}
                                                    setProperty={(value: string) => setProperty('camera.tilePriority', value)}
                                                />
                                                {priorityValue === 'walk' && (
                                                    <Slider
                                                        label={t('Interior sphere radius (m)', lang)}
                                                        precision={1}
                                                        min={2}
                                                        max={40}
                                                        step={0.5}
                                                        value={interiorRadius}
                                                        setProperty={(value: number) => setProperty('camera.interiorRadius', value)}
                                                    />
                                                )}
                                                {observerData.ui?.active === 'info' && this.state.additionalOpen && (
                                                    <TileOrderIllustration
                                                        mode={priorityValue}
                                                        lang={lang}
                                                        interiorRadius={interiorRadius}
                                                        walking={cameraMode === 'walk'}
                                                    />
                                                )}
                                            </>
                                        );
                                    })() : null}
                                </div>
                            </details>
                        </div>
                    )}
                    {activeTab === 'information' && (
                        <div className='info-panel-model-combined'>
                            <details
                                className='info-disclosure info-about-disclosure'
                                open={this.state.aboutOpen}
                                onToggle={event => this.setState({ aboutOpen: event.currentTarget.open })}
                            >
                                <summary>{t('About', lang)}</summary>
                                <div className='info-disclosure-content info-about-block'>
                                    <div className='about-header'>
                                        <img src='static/heritage3d-logo.svg?v=2218652' alt='' className='about-logo' />
                                        <div className='about-title'>HERITAGE3D Viewer v1.0</div>
                                    </div>
                                    <div className='about-description'>
                                        {t('This viewer is a modified version of the open-source project PlayCanvas Model Viewer (MIT License):', lang)}
                                    </div>
                                    <a href='https://github.com/playcanvas/model-viewer' target='_blank' rel='noopener noreferrer' className='about-link'>https://github.com/playcanvas/model-viewer</a>
                                    <div className='about-description'>
                                        {t('UI components are based on PlayCanvas PCUI (MIT License):', lang)}
                                    </div>
                                    <a href='https://github.com/playcanvas/pcui' target='_blank' rel='noopener noreferrer' className='about-link'>https://github.com/playcanvas/pcui</a>
                                    <div className='about-description'>
                                        {t('Icons: Google Material Icons', lang)} — <a href='https://fonts.google.com/icons' target='_blank' rel='noopener noreferrer' className='about-link'>fonts.google.com/icons</a>
                                    </div>
                                    <div className='about-description'>
                                        {t('Flags: flag-icons', lang)} — <a href='https://github.com/lipis/flag-icons' target='_blank' rel='noopener noreferrer' className='about-link'>github.com/lipis/flag-icons</a>
                                    </div>
                                    <div className='about-description'>
                                        {t('HDRI environments (CC0): Poly Haven', lang)} — <a href='https://polyhaven.com/hdris' target='_blank' rel='noopener noreferrer' className='about-link'>polyhaven.com/hdris</a>
                                    </div>
                                    <div className='about-description'>
                                        {t('Tile streaming architecture inspired by NASA-AMMOS/3DTilesRendererJS (Apache License 2.0):', lang)}
                                    </div>
                                    <a href='https://github.com/NASA-AMMOS/3DTilesRendererJS' target='_blank' rel='noopener noreferrer' className='about-link'>https://github.com/NASA-AMMOS/3DTilesRendererJS</a>
                                    <div className='about-description'>
                                        {t('Edge upscaling and sharpening use the AMD FidelityFX FSR 1.0 algorithms, EASU and RCAS (MIT License):', lang)}
                                    </div>
                                    <a href='https://gpuopen.com/fidelityfx-superresolution/' target='_blank' rel='noopener noreferrer' className='about-link'>https://gpuopen.com/fidelityfx-superresolution/</a>
                                </div>
                            </details>
                            <details className='info-disclosure'>
                                <summary>{t('Model', lang)}</summary>
                                <div className='info-disclosure-content' key={modelContentKey}>
                                    {hasModel ? (
                                        <>
                                            {scene.projectName ? (
                                                <Detail label={t('Project', lang)} value={scene.projectName} />
                                            ) : null}
                                            <Detail label={t('Filename', lang)} value={scene.filenames?.join(', ') || '-'} />
                                            {variantListOptions.length > 0 ? (
                                                <Select
                                                    label={t('Variant', lang)}
                                                    type='string'
                                                    options={variantListOptions}
                                                    value={scene.variant?.selected ?? ''}
                                                    setProperty={(value: string) => setProperty('scene.variant.selected', value)}
                                                />
                                            ) : null}
                                        </>
                                    ) : (
                                        <div style={{ color: '#888', fontSize: 13 }}>{t('No model loaded. Drag & drop a glTF/GLB file.', lang)}</div>
                                    )}
                                </div>
                            </details>
                            {showModelObjects ? (
                                <details className='info-disclosure'>
                                    <summary>{t('Model objects', lang)}</summary>
                                    <div className='info-disclosure-content'>
                                        <Label text={t('Hierarchy', lang)} class='popup-panel-heading' />
                                        {hasModel ? (() => {
                                            let modelHierarchy: Array<HierarchyNode> = [];
                                            const selectedPath = scene?.selectedNode?.path ?? '';
                                            const isSelfOrAncestor = (path: string) => {
                                                if (!path) return true;
                                                if (selectedPath === path) return true;
                                                return selectedPath.startsWith(`${path}/`) ||
                                           selectedPath.startsWith(`${path}.`) ||
                                           selectedPath.startsWith(`${path}>`);
                                            };
                                            try {
                                                modelHierarchy = JSON.parse(scene.nodes || '[]');
                                                if (!Array.isArray(modelHierarchy)) modelHierarchy = [];
                                            } catch {
                                                modelHierarchy = [];
                                            }
                                            const mapNodes = (nodes: Array<HierarchyNode>) => nodes.map((node: HierarchyNode) => (
                                                <TreeViewItem
                                                    key={node.path}
                                                    text={node.name}
                                                    selected={selectedPath === node.path}
                                                    open={isSelfOrAncestor(node.path)}
                                                    onSelect={(deselect: () => void) => {
                                                        setProperty('scene.selectedNode.path', node.path);
                                                        const remove = addEventListenerOnClickOnly(document.body, () => {
                                                            deselect();
                                                            remove();
                                                        }, 4);
                                                    }}
                                                    onDeselect={() => setProperty('scene.selectedNode.path', '')}
                                                >
                                                    {mapNodes(node.children || [])}
                                                </TreeViewItem>
                                            ));
                                            return modelHierarchy.length > 0 ? (
                                                <div className='info-panel-hierarchy' ref={this.modelHierarchyRef}>
                                                    <TreeView key={`model-hierarchy-${modelContentKey}-${selectedPath}`} allowReordering={false} allowDrag={false}>
                                                        {mapNodes(modelHierarchy)}
                                                    </TreeView>
                                                </div>
                                            ) : (
                                                <div style={{ color: '#888', fontSize: 13 }}>{t('No hierarchy data.', lang)}</div>
                                            );
                                        })() : (
                                            <div style={{ color: '#888', fontSize: 13 }}>{t('No model loaded.', lang)}</div>
                                        )}
                                        {hasModel && (scene?.selectedNode?.path ?? '') ? (
                                            <>
                                                <Label text={t('Selected object', lang)} class='popup-panel-heading' />
                                                <SelectedObjectRow path={scene.selectedNode.path} name={scene.selectedNode.name} lang={lang} />
                                            </>
                                        ) : null}
                                    </div>
                                </details>
                            ) : null}
                            <details className='info-disclosure'>
                                <summary>{t('Technical details', lang)}</summary>
                                <div className='info-disclosure-content' key={modelContentKey}>
                                    <TwinIdRow twinId={scene.twinId} lang={lang} />
                                    {hasModel ? (() => {
                                        const imageDetails = parseImageDetails(scene.imageDetails);
                                        if (imageDetails) {
                                            const bitDepth = formatBitDepthAndChannels(imageDetails);
                                            const compressionValue = [
                                                imageDetails.compression,
                                                imageDetails.tileSize ? `${imageDetails.tileSize[0]}×${imageDetails.tileSize[1]}` : null
                                            ].filter(Boolean).join(' · ');
                                            const colorRangeLabel = imageDetails.colorRange === 'hdr' ?
                                                `HDR${imageDetails.colorSpace ? ` (${imageDetails.colorSpace})` : ''}` :
                                                `SDR${imageDetails.colorSpace ? ` (${imageDetails.colorSpace})` : ''}`;
                                            return (
                                                <>
                                                    <Detail label={t('Resolution', lang)} value={formatResolution(imageDetails.widthPx, imageDetails.heightPx)} />
                                                    {imageDetails.sourceFormat ? (
                                                        <Detail label={t('File format', lang)} value={imageDetails.sourceFormat} />
                                                    ) : null}
                                                    {typeof imageDetails.fileBytes === 'number' && imageDetails.fileBytes > 0 ? (
                                                        <Detail label={t('File size', lang)} value={bytesToSizeString(imageDetails.fileBytes)} />
                                                    ) : null}
                                                    {bitDepth ? (
                                                        <Detail label={t('Bit depth & channels', lang)} value={bitDepth} />
                                                    ) : null}
                                                    <Detail label={t('Color range', lang)} value={colorRangeLabel} />
                                                    {compressionValue ? (
                                                        <Detail label={t('Compression', lang)} value={compressionValue} />
                                                    ) : null}
                                                    {typeof imageDetails.levels === 'number' ? (
                                                        <Detail label={t('Pyramid levels', lang)} value={imageDetails.levels} />
                                                    ) : null}
                                                    <Detail label={t('Pixel size (GSD)', lang)} value={formatGsd(imageDetails.gsdMeters)} />
                                                    {imageDetails.crs ? (
                                                        <Detail label={t('Projection (CRS)', lang)} value={imageDetails.crs} />
                                                    ) : null}
                                                    <Detail label={t('Load time', lang)} value={scene.loadTime ?? '-'} />
                                                    {scene.bounds && typeof scene.bounds === 'object' ? (
                                                        <Vector label={t('Bounds', lang)} dimensions={3} value={scene.bounds} enabled={false} />
                                                    ) : (
                                                        <Detail label={t('Bounds', lang)} value='-' />
                                                    )}
                                                </>
                                            );
                                        }
                                        return (
                                            <>
                                                <Detail label={t('Meshes', lang)} value={scene.meshCount ?? '-'} />
                                                <Detail label={t('Materials', lang)} value={scene.materialCount ?? '-'} />
                                                <Detail label={t('Textures', lang)} value={scene.textureCount ?? '-'} />
                                                <Detail label={t('Primitives', lang)} value={scene.primitiveCount ?? '-'} />
                                                <Detail label={t('Verts', lang)} value={scene.vertexCount ?? '-'} />
                                                <Detail label={t('Mesh VRAM', lang)} value={bytesToSizeString(scene.meshVRAM ?? 0)} />
                                                <Detail label={t('Texture VRAM', lang)} value={bytesToSizeString(scene.textureVRAM ?? 0)} />
                                                <Detail label={t('Load time', lang)} value={scene.loadTime ?? '-'} />
                                                {scene.bounds && typeof scene.bounds === 'object' ? (
                                                    <Vector label={t('Bounds', lang)} dimensions={3} value={scene.bounds} enabled={false} />
                                                ) : (
                                                    <Detail label={t('Bounds', lang)} value='-' />
                                                )}
                                            </>
                                        );
                                    })() : null}
                                </div>
                            </details>
                            {observerData.morphs && Object.keys(observerData.morphs).length > 0 ? (
                                <details className='info-disclosure'>
                                    <summary>{t('Morph targets', lang)}</summary>
                                    <div className='info-disclosure-content'>
                                        <MorphTargetPanel
                                            morphs={observerData.morphs}
                                            progress={observerData.animation?.progress ?? 0}
                                            setProperty={setProperty}
                                            bare
                                        />
                                    </div>
                                </details>
                            ) : null}
                        </div>
                    )}
                </Container>
            </div>
        );
    }
}

const rgbToArr = (rgb: { r: number, g: number, b: number }) => [rgb.r, rgb.g, rgb.b, 1];
const arrToRgb = (arr: number[]) => {
    return { r: arr[0], g: arr[1], b: arr[2] };
};

class MeasurementsPanel extends React.Component <{
    observerData: ObserverData,
    setProperty: SetProperty }> {
    private setMode = (mode: 'distance' | 'angle' | 'area') => {
        if (this.props.observerData.measure.mode === mode) return;
        this.props.setProperty('measure.mode', mode);
    };

    shouldComponentUpdate(nextProps: Readonly<{
        observerData: ObserverData;
        setProperty: SetProperty; }>): boolean {
        const a = nextProps.observerData;
        const b = this.props.observerData;
        return a.ui?.active !== b.ui?.active ||
               a.ui?.language !== b.ui?.language ||
               a.measure?.enabled !== b.measure?.enabled ||
               a.measure?.unit !== b.measure?.unit ||
               a.measure?.scaleBar !== b.measure?.scaleBar ||
               a.measure?.unitScale !== b.measure?.unitScale ||
               a.measure?.knownDistance !== b.measure?.knownDistance ||
               a.measure?.knownDistanceWarning !== b.measure?.knownDistanceWarning ||
               a.measure?.lastDistance !== b.measure?.lastDistance ||
               a.measure?.lastAngle !== b.measure?.lastAngle ||
               a.measure?.lastArea !== b.measure?.lastArea ||
               a.measure?.areaPlanarity !== b.measure?.areaPlanarity ||
               a.measure?.pointCount !== b.measure?.pointCount ||
               a.measure?.completedCount !== b.measure?.completedCount ||
               a.measure?.mode !== b.measure?.mode;
    }

    render() {
        const props = this.props;
        const measureData = props.observerData.measure;
        const lang = props.observerData?.ui?.language;
        const mode = measureData.mode || 'distance';
        const factor = measureData.unit === 'mm' ? 1000 : (measureData.unit === 'cm' ? 100 : 1);
        const precision = measureData.unit === 'mm' ? 0 : 2;
        // Расстояние, угол и площадь подписаны у самих измерений во вьюпорте, поэтому здесь
        // остаётся только отклонение от плоскости: его на экране не нарисовать.
        const areaSqM = measureData.lastArea;
        const planarity = measureData.areaPlanarity;
        const planarityValue = planarity === null ?
            '-' :
            `${(planarity * factor).toFixed(precision)} ${measureData.unit}`;
        const planarityWarn = planarity !== null && areaSqM !== null && areaSqM > 0 &&
            (planarity / Math.sqrt(areaSqM)) > 0.05;
        const canTransferToLayers = (measureData.completedCount ?? 0) > 0 ||
            (mode === 'area' && (measureData.pointCount ?? 0) >= 3);

        return (
            <div className='popup-panel-parent'>
                <Container class='popup-panel' flex hidden={props.observerData.ui.active !== 'measurement'}>
                    <Label text={t('Measurement', lang)} class='popup-panel-heading' />

                    <div className='measure-mode-toolbar'>
                        <button
                            type='button'
                            title={t('Distance tool', lang)}
                            className={`measure-mode-btn${mode === 'distance' ? ' active' : ''}`}
                            onClick={() => this.setMode('distance')}
                        >
                            <span className='material-symbols-outlined'>linear_scale</span>
                        </button>
                        <button
                            type='button'
                            title={t('Angle tool', lang)}
                            className={`measure-mode-btn${mode === 'angle' ? ' active' : ''}`}
                            onClick={() => this.setMode('angle')}
                        >
                            <span className='material-symbols-outlined'>square_foot</span>
                        </button>
                        <button
                            type='button'
                            title={t('Area tool', lang)}
                            className={`measure-mode-btn${mode === 'area' ? ' active' : ''}`}
                            onClick={() => this.setMode('area')}
                        >
                            <span className='material-symbols-outlined'>crop_3_2</span>
                        </button>
                    </div>


                    {mode === 'area' ? (
                        <Detail
                            label={`${t('Planarity deviation', lang)}${planarityWarn ? ' \u26a0' : ''}`}
                            value={planarityValue}
                        />
                    ) : null}

                    <Toggle
                        label={t('Scale bar', lang)}
                        value={!!measureData.scaleBar}
                        setProperty={(value: boolean) => props.setProperty('measure.scaleBar', value)}
                    />

                    <div className='measure-panel-footer'>
                        <button
                            type='button'
                            className='measure-clear-button'
                            title={t('Clear measurements', lang)}
                            aria-label={t('Clear measurements', lang)}
                            onClick={() => {
                                if (window.viewer) window.viewer.clearMeasurement();
                            }}
                        >
                            <span className='measure-clear-icon' aria-hidden='true' />
                        </button>
                        <button
                            type='button'
                            className={`measure-to-layers-button${canTransferToLayers ? ' ready' : ''}`}
                            disabled={!canTransferToLayers}
                            title={t('Move to layers', lang)}
                            aria-label={t('Move to layers', lang)}
                            onClick={() => window.viewer?.transferMeasurementsToLayers?.()}
                        >
                            <span className='material-symbols-outlined' aria-hidden='true'>layers</span>
                            <span>{t('To layers', lang)}</span>
                        </button>
                    </div>
                </Container>
            </div>
        );
    }
}

class ViewPanel extends React.Component <{
    sceneData: ObserverData['scene'],
    uiData: ObserverData['ui'],
    measureData: ObserverData['measure'],
    runtimeData: ObserverData['runtime'],
    cameraData: ObserverData['camera'],
    setProperty: SetProperty }> {
    declare state: EmbedGeneratorState;

    private presetDefaults: Record<'full' | 'compact' | 'minimal' | 'none', {
        panel: boolean,
        poi: boolean,
        tour: boolean,
        measure: boolean,
        info: boolean,
        fragment: boolean,
        controls: boolean,
        hd: boolean,
        hdr: boolean,
        minimap: boolean,
        share: boolean,
        cameraMode: boolean,
        animControls: boolean,
        allowFullscreen: boolean,
        vr: boolean,
        fit: boolean,
        reset: boolean
    }> = {
            full: { panel: true, poi: true, tour: true, measure: true, info: true, fragment: true, controls: true, hd: true, hdr: true, minimap: true, share: true, cameraMode: true, animControls: true, allowFullscreen: true, vr: true, fit: true, reset: true },
            compact: { panel: false, poi: true, tour: true, measure: false, info: true, fragment: false, controls: true, hd: false, hdr: true, minimap: true, share: false, cameraMode: false, animControls: true, allowFullscreen: true, vr: true, fit: true, reset: true },
            minimal: { panel: false, poi: true, tour: true, measure: false, info: false, fragment: false, controls: false, hd: false, hdr: false, minimap: false, share: false, cameraMode: false, animControls: false, allowFullscreen: true, vr: true, fit: false, reset: true },
            none: { panel: false, poi: false, tour: false, measure: false, info: false, fragment: false, controls: false, hd: false, hdr: false, minimap: false, share: false, cameraMode: false, animControls: false, allowFullscreen: false, vr: false, fit: false, reset: false }
        };

    private buildBaseShareUrl(): URL {
        const url = new URL(window.location.href);
        url.search = '';
        const catalog = this.props.sceneData.representations;
        if (catalog?.manifestUrl) {
            url.searchParams.set('manifest', catalog.manifestUrl);
            if (catalog.selected) url.searchParams.set('representation', catalog.selected);
        }
        (catalog?.manifestUrl ? [] : this.props.sceneData.urls).forEach((modelUrl: string) => {
            let normalizedUrl = modelUrl;
            try {
                const parsed = new URL(modelUrl, window.location.href);
                if (parsed.origin === window.location.origin) {
                    normalizedUrl = `${parsed.pathname}${parsed.search}${parsed.hash}`;
                } else {
                    normalizedUrl = parsed.toString();
                }
            } catch {
                normalizedUrl = modelUrl;
            }
            url.searchParams.append('load', normalizedUrl);
        });
        const saved = this.state.savedView;
        const view: EmbedSceneView = { version: 1 };
        if (this.state.saveCamera) {
            if (saved?.camera) {
                view.camera = saved.camera;
                if (saved.sourceFrame) view.sourceFrame = saved.sourceFrame;
            }
            if (saved?.image2d) view.image2d = saved.image2d;
            if (saved?.ortho !== undefined) view.ortho = saved.ortho;
        }
        if (this.state.saveFov && saved?.fov !== undefined) view.fov = saved.fov;
        if (this.state.saveBackground && saved?.background) view.background = saved.background;
        if (this.state.saveAppearance) {
            if (saved?.hdrExposure !== undefined) view.hdrExposure = saved.hdrExposure;
            if (saved?.variant !== undefined) view.variant = saved.variant;
            if (saved?.imageHd !== undefined) view.imageHd = saved.imageHd;
        }
        if (view.camera || view.image2d || view.fov !== undefined || view.background ||
            view.ortho !== undefined || view.hdrExposure !== undefined ||
            view.variant !== undefined || view.imageHd !== undefined) {
            url.searchParams.set('sceneView', JSON.stringify(view));
        }
        if (this.state.language !== 'auto') {
            url.searchParams.set('lang', this.state.language);
        }
        return url;
    }

    get shareUrl() {
        return this.buildBaseShareUrl().toString();
    }

    get embedSrc() {
        const url = this.buildBaseShareUrl();
        const sceneViewParam = url.searchParams.get('sceneView');
        const langParam = url.searchParams.get('lang');
        url.searchParams.delete('sceneView');
        url.searchParams.delete('lang');
        url.searchParams.set('embed', '1');
        url.searchParams.set('ui', this.state.preset);
        url.searchParams.set('panel', this.state.panel ? '1' : '0');
        url.searchParams.set('autoplay', this.state.autoplay ? '1' : '0');
        url.searchParams.set('poi', this.state.poi ? '1' : '0');
        url.searchParams.set('tour', this.state.tour ? '1' : '0');
        url.searchParams.set('measure', this.state.measure ? '1' : '0');
        url.searchParams.set('scaleBar', this.state.scaleBar ? '1' : '0');
        url.searchParams.set('info', this.state.info ? '1' : '0');
        url.searchParams.set('fragment', this.state.fragment ? '1' : '0');
        url.searchParams.set('controls', this.state.controls ? '1' : '0');
        url.searchParams.set('hd', this.state.hd ? '1' : '0');
        url.searchParams.set('hdr', this.state.hdr ? '1' : '0');
        url.searchParams.set('minimap', this.state.minimap ? '1' : '0');
        url.searchParams.set('share', this.state.share ? '1' : '0');
        url.searchParams.set('cameraMode', this.state.cameraMode ? '1' : '0');
        url.searchParams.set('animControls', this.state.animControls ? '1' : '0');
        url.searchParams.set('fullscreen', this.state.allowFullscreen ? '1' : '0');
        url.searchParams.set('vr', this.state.vr ? '1' : '0');
        url.searchParams.set('fit', this.state.fit ? '1' : '0');
        url.searchParams.set('reset', this.state.reset ? '1' : '0');
        url.searchParams.set('models', this.state.models ? '1' : '0');
        if (sceneViewParam) url.searchParams.set('sceneView', sceneViewParam);
        const parentOrigin = this.state.parentOrigin.trim();
        if (parentOrigin) {
            try {
                const parsed = new URL(parentOrigin);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                    url.searchParams.set('parentOrigin', parsed.origin);
                }
            } catch {
                // Invalid values are omitted; document.referrer remains the runtime fallback.
            }
        }
        if (langParam) {
            url.searchParams.set('lang', langParam);
        }
        return url.toString();
    }

    get embedCode() {
        const allowAttrs: string[] = [];
        if (this.state.autoplay) allowAttrs.push('autoplay');
        if (this.state.allowFullscreen) allowAttrs.push('fullscreen');
        if (this.state.vr) allowAttrs.push('xr-spatial-tracking');
        if (this.state.share) allowAttrs.push('web-share');
        const allowAttribute = allowAttrs.length > 0 ? `allow="${allowAttrs.join('; ')}"` : '';
        if (this.state.embedType === 'responsive') {
            return `<div style="position: relative; width: 100%; height: ${this.state.height}px;">
  <iframe
    title="3D Viewer"
    frameborder="0"
    ${this.state.allowFullscreen ? 'allowfullscreen\n    mozallowfullscreen="true"\n    webkitallowfullscreen="true"' : ''}
    ${allowAttribute}
    src="${this.embedSrc}"
    style="position: absolute; inset: 0; width: 100%; height: 100%; border: 0;"
  ></iframe>
</div>`;
        }
        return `<iframe
  title="3D Viewer"
  frameborder="0"
  ${this.state.allowFullscreen ? 'allowfullscreen\n  mozallowfullscreen="true"\n  webkitallowfullscreen="true"' : ''}
  ${allowAttribute}
  src="${this.embedSrc}"
  width="${this.state.width}"
  height="${this.state.height}"
  style="border: 0;"
></iframe>`;
    }

    constructor(props: {
        sceneData: ObserverData['scene'],
        uiData: ObserverData['ui'],
        measureData: ObserverData['measure'],
        runtimeData: ObserverData['runtime'],
        cameraData: ObserverData['camera'],
        setProperty: SetProperty
    }) {
        super(props);
        const embed = props.uiData?.embed;
        const preset = (embed?.preset ?? 'compact') as EmbedGeneratorState['preset'];
        const defaults = this.presetDefaults[preset];
        this.state = {
            savedView: window.viewer?.getEmbedSceneView() ?? null,
            saveCamera: true,
            models: embed?.models ?? preset !== 'none',
            saveFov: true,
            saveBackground: true,
            saveAppearance: true,
            embedType: 'responsive',
            preset,
            width: 960,
            height: 640,
            parentOrigin: embed?.parentOrigin ?? '',
            panel: embed?.panel ?? defaults.panel,
            autoplay: embed?.autoplay ?? true,
            allowFullscreen: embed?.fullscreen ?? defaults.allowFullscreen,
            vr: embed?.vr ?? defaults.vr,
            poi: embed?.poi ?? defaults.poi,
            tour: embed?.tour ?? defaults.tour,
            measure: embed?.measure ?? defaults.measure,
            scaleBar: embed?.scaleBar ?? props.measureData.scaleBar,
            info: embed?.info ?? defaults.info,
            fragment: embed?.fragment ?? defaults.fragment,
            controls: embed?.controls ?? defaults.controls,
            hd: embed?.hd ?? defaults.hd,
            hdr: embed?.hdr ?? defaults.hdr,
            minimap: embed?.minimap ?? defaults.minimap,
            share: embed?.share ?? defaults.share,
            cameraMode: embed?.cameraMode ?? defaults.cameraMode,
            animControls: embed?.animControls ?? defaults.animControls,
            fit: embed?.fit ?? defaults.fit,
            reset: embed?.reset ?? defaults.reset,
            language: (props.uiData?.language ?? 'auto') as 'auto' | 'en' | 'ru' | 'zh',
            copied: false,
            advancedOpen: false,
            codeOpen: false
        };
    }

    shouldComponentUpdate(nextProps: Readonly<{
        sceneData: ObserverData['scene'];
        uiData: ObserverData['ui'];
        measureData: ObserverData['measure'];
        runtimeData: ObserverData['runtime'];
        cameraData: ObserverData['camera'];
        setProperty: SetProperty; }>, nextState: Readonly<EmbedGeneratorState>): boolean {
        const a = nextProps;
        const b = this.props;
        const urlsA = a.sceneData?.urls || [];
        const urlsB = b.sceneData?.urls || [];
        if (urlsA.length !== urlsB.length) return true;
        for (let i = 0; i < urlsA.length; i++) {
            if (urlsA[i] !== urlsB[i]) return true;
        }
        return a.uiData?.active !== b.uiData?.active ||
               a.uiData?.language !== b.uiData?.language ||
               a.measureData?.scaleBar !== b.measureData?.scaleBar ||
               a.cameraData?.mode !== b.cameraData?.mode ||
               a.runtimeData?.hdrSource !== b.runtimeData?.hdrSource ||
               a.sceneData?.image2d !== b.sceneData?.image2d ||
               a.sceneData?.imageHd !== b.sceneData?.imageHd ||
               a.cameraData?.ortho !== b.cameraData?.ortho ||
               a.cameraData?.hdrExposure !== b.cameraData?.hdrExposure ||
               a.sceneData?.variant?.selected !== b.sceneData?.variant?.selected ||
               JSON.stringify(nextState) !== JSON.stringify(this.state);
    }

    componentDidUpdate(prevProps: Readonly<{ uiData: ObserverData['ui']; sceneData: ObserverData['scene'] }>) {
        const sourceChanged = JSON.stringify(prevProps.sceneData.urls) !== JSON.stringify(this.props.sceneData.urls);
        if (this.props.uiData?.active === 'view' && (prevProps.uiData?.active !== 'view' || sourceChanged)) {
            const scaleBar = !!this.props.measureData.scaleBar;
            this.setState({ scaleBar, savedView: window.viewer?.getEmbedSceneView() ?? null, copied: false });
        }
    }

    private applyPreset = (preset: 'full' | 'compact' | 'minimal' | 'none') => {
        const defaults = this.presetDefaults[preset];
        this.setState({
            preset,
            models: preset !== 'none',
            panel: defaults.panel,
            autoplay: true,
            poi: defaults.poi,
            tour: defaults.tour,
            measure: defaults.measure,
            info: defaults.info,
            fragment: defaults.fragment,
            controls: defaults.controls,
            hd: defaults.hd,
            hdr: defaults.hdr,
            minimap: defaults.minimap,
            share: defaults.share,
            cameraMode: defaults.cameraMode,
            animControls: defaults.animControls,
            allowFullscreen: defaults.allowFullscreen,
            vr: defaults.vr,
            fit: defaults.fit,
            reset: defaults.reset,
            copied: false
        });
    };

    render() {
        const props = this.props;
        const lang = props.uiData?.language;
        return (
            <div className='popup-panel-parent'>
                <Container id='view-panel' class='popup-panel' flex hidden={props.uiData.active !== 'view'}>
                    <div className='share-row-2'>
                        <div className='share-field'>
                            <Label text={t('Embed Type', lang)} />
                            <Select
                                label=''
                                type='string'
                                options={[
                                    { v: 'responsive', t: t('Responsive', lang) },
                                    { v: 'fixed', t: t('Fixed', lang) }
                                ]}
                                value={this.state.embedType}
                                setProperty={(value: 'responsive' | 'fixed') => this.setState({ embedType: value })}
                            />
                        </div>
                        <div className='share-field'>
                            <Label text={t('UI Preset', lang)} />
                            <Select
                                label=''
                                type='string'
                                options={[
                                    { v: 'full', t: t('Full', lang) },
                                    { v: 'compact', t: t('Compact', lang) },
                                    { v: 'minimal', t: t('Minimal', lang) },
                                    { v: 'none', t: t('None', lang) }
                                ]}
                                value={this.state.preset}
                                setProperty={(value: 'full' | 'compact' | 'minimal' | 'none') => this.applyPreset(value)}
                            />
                        </div>
                    </div>
                    <Label text={t('Interface elements', lang)} class={['popup-panel-heading', 'share-flags-heading']} />
                    <div className='share-flags-grid'>
                        <ShareFlagButton flagKey='panel' label={t('Left panel', lang)} on={this.state.panel} lang={lang} onToggle={() => this.setState({ panel: !this.state.panel, copied: false })} />
                        <ShareFlagButton flagKey='allowFullscreen' label={t('Fullscreen', lang)} on={this.state.allowFullscreen} lang={lang} onToggle={() => this.setState({ allowFullscreen: !this.state.allowFullscreen, copied: false })} />
                        <ShareFlagButton flagKey='vr' label={t('VR mode', lang)} on={this.state.vr} lang={lang} onToggle={() => this.setState({ vr: !this.state.vr, copied: false })} />
                        <ShareFlagButton flagKey='poi' label={t('Points & tour', lang)} on={this.state.poi || this.state.tour} lang={lang} onToggle={() => {
                            const next = !(this.state.poi || this.state.tour);
                            this.setState({ poi: next, tour: next, copied: false });
                        }} />
                        <ShareFlagButton flagKey='measure' label={t('Measure', lang)} on={this.state.measure} lang={lang} onToggle={() => this.setState({ measure: !this.state.measure, copied: false })} />
                        <ShareFlagButton flagKey='scaleBar' label={t('Scale bar', lang)} on={this.state.scaleBar} lang={lang} onToggle={() => this.setState({ scaleBar: !this.state.scaleBar, copied: false })} />
                        <ShareFlagButton flagKey='info' label={t('Info', lang)} on={this.state.info} lang={lang} onToggle={() => this.setState({ info: !this.state.info, copied: false })} />
                        <ShareFlagButton flagKey='fragment' label={t('Fragment view', lang)} on={this.state.fragment} lang={lang} onToggle={() => this.setState({ fragment: !this.state.fragment, copied: false })} />
                        <ShareFlagButton flagKey='controls' label={t('Controls', lang)} on={this.state.controls} lang={lang} onToggle={() => this.setState({ controls: !this.state.controls, copied: false })} />
                        <ShareFlagButton flagKey='hd' label={t('HD / SD', lang)} on={this.state.hd} lang={lang} onToggle={() => this.setState({ hd: !this.state.hd, copied: false })} />
                        {!!this.props.runtimeData?.hdrSource && (
                            <ShareFlagButton flagKey='hdr' label='HDR (EV)' on={this.state.hdr} lang={lang} onToggle={() => this.setState({ hdr: !this.state.hdr, copied: false })} />
                        )}
                        {this.props.cameraData?.mode === '2d' && !!this.props.sceneData.image2d && (
                            <ShareFlagButton flagKey='minimap' label={t('Minimap', lang)} on={this.state.minimap} lang={lang} onToggle={() => this.setState({ minimap: !this.state.minimap, copied: false })} />
                        )}
                        <ShareFlagButton flagKey='share' label={t('View & share', lang)} on={this.state.share} lang={lang} onToggle={() => this.setState({ share: !this.state.share, copied: false })} />
                        <ShareFlagButton flagKey='cameraMode' label={t('Camera mode', lang)} on={this.state.cameraMode} lang={lang} onToggle={() => this.setState({ cameraMode: !this.state.cameraMode, copied: false })} />
                        <ShareFlagButton flagKey='animControls' label={t('Animation controls', lang)} on={this.state.animControls} lang={lang} onToggle={() => this.setState({ animControls: !this.state.animControls, copied: false })} />
                        <ShareFlagButton flagKey='fit' label={t('Fit', lang)} on={this.state.fit} lang={lang} onToggle={() => this.setState({ fit: !this.state.fit, copied: false })} />
                        <ShareFlagButton flagKey='reset' label={t('Reset', lang)} on={this.state.reset} lang={lang} onToggle={() => this.setState({ reset: !this.state.reset, copied: false })} />
                    </div>
                    <button
                        type='button'
                        className='share-collapse-toggle'
                        aria-expanded={this.state.advancedOpen}
                        onClick={() => this.setState({ advancedOpen: !this.state.advancedOpen })}
                    >
                        <span className='share-collapse-caret'>{this.state.advancedOpen ? '▾' : '▸'}</span>
                        {t('Advanced', lang)}
                    </button>
                    {this.state.advancedOpen ? (
                        <div className='share-advanced'>
                            {JSON.parse(this.props.sceneData.representations?.list ?? '[]').length > 1 && <Toggle
                                label={t('Model representations', lang)}
                                value={this.state.models}
                                setProperty={(value: boolean) => this.setState({ models: value, copied: false })}
                            />}
                            <Toggle
                                label={t('Save current view', lang)}
                                value={this.state.saveCamera}
                                setProperty={(value: boolean) => this.setState({ saveCamera: value, copied: false })}
                            />
                            <Toggle
                                label={t('Save field of view (FOV)', lang)}
                                value={this.state.saveFov}
                                setProperty={(value: boolean) => this.setState({ saveFov: value, copied: false })}
                            />
                            <Toggle
                                label={t('Save background color', lang)}
                                value={this.state.saveBackground}
                                setProperty={(value: boolean) => this.setState({ saveBackground: value, copied: false })}
                            />
                            <Toggle
                                label={t('Save HDR & variant', lang)}
                                value={this.state.saveAppearance}
                                setProperty={(value: boolean) => this.setState({ saveAppearance: value, copied: false })}
                            />
                            <Toggle
                                label={t('Autoplay', lang)}
                                value={this.state.autoplay}
                                setProperty={(value: boolean) => this.setState({ autoplay: value, copied: false })}
                            />
                            <div className='share-row-2'>
                                {this.state.embedType === 'fixed' ? (
                                    <div className='share-field'>
                                        <Label text={t('Width', lang)} />
                                        <Numeric
                                            label=''
                                            value={this.state.width}
                                            min={200}
                                            max={4096}
                                            setProperty={(value: number) => this.setState({ width: Math.max(200, Math.round(value || 200)) })}
                                        />
                                    </div>
                                ) : null}
                                <div className='share-field'>
                                    <Label text={t('Height', lang)} />
                                    <Numeric
                                        label=''
                                        value={this.state.height}
                                        min={200}
                                        max={4096}
                                        setProperty={(value: number) => this.setState({ height: Math.max(200, Math.round(value || 200)) })}
                                    />
                                </div>
                            </div>
                            <Select
                                label={t('Language', lang)}
                                type='string'
                                options={[
                                    { v: 'auto', t: t('Auto', lang) },
                                    { v: 'en', t: 'EN' },
                                    { v: 'ru', t: 'RU' },
                                    { v: 'zh', t: 'ZH' }
                                ]}
                                value={this.state.language}
                                setProperty={(value: 'auto' | 'en' | 'ru' | 'zh') => this.setState({ language: value })}
                            />
                            <label className='share-field'>
                                <Label text={t('Parent origin', lang)} />
                                <TextInput
                                    class='share-parent-origin-input'
                                    value={this.state.parentOrigin}
                                    placeholder='https://example.com'
                                    keyChange
                                    onChange={(value: unknown) => this.setState({ parentOrigin: String(value ?? ''), copied: false })}
                                />
                            </label>
                        </div>
                    ) : null}
                    <div id='copy-embed-row'>
                        <Button
                            id='copy-link-button'
                            class='secondary'
                            text={t('Copy Link', lang)}
                            onClick={() => {
                                if (navigator.clipboard && window.isSecureContext) {
                                    navigator.clipboard.writeText(this.shareUrl);
                                    this.setState({ copied: 'link' });
                                    window.setTimeout(() => this.setState({ copied: false }), 2000);
                                }
                            }}
                        />
                        <Button
                            id='copy-embed-button'
                            class='secondary'
                            text={t('Copy Embed Code', lang)}
                            onClick={() => {
                                if (navigator.clipboard && window.isSecureContext) {
                                    navigator.clipboard.writeText(this.embedCode);
                                    this.setState({ copied: 'embed' });
                                    window.setTimeout(() => this.setState({ copied: false }), 2000);
                                }
                            }}
                        />
                        {this.state.copied && (
                            <span className='metadata-saved-feedback'>
                                ✓ {t(this.state.copied === 'link' ? 'Link copied' : 'Copied', lang)}
                            </span>
                        )}
                    </div>
                    <button
                        type='button'
                        className='share-collapse-toggle'
                        aria-expanded={this.state.codeOpen}
                        onClick={() => this.setState({ codeOpen: !this.state.codeOpen })}
                    >
                        <span className='share-collapse-caret'>{this.state.codeOpen ? '▾' : '▸'}</span>
                        {this.state.codeOpen ? t('Hide embed code', lang) : t('Show embed code', lang)}
                    </button>
                    {this.state.codeOpen ? (
                        <div id='embed-code-wrapper'>
                            <TextAreaInput
                                class='embed-code-input'
                                readOnly
                                resizable='vertical'
                                value={this.embedCode}
                            />
                        </div>
                    ) : null}
                    <div className='share-capture-actions'>
                        <button
                            type='button'
                            className='share-capture-action'
                            title={t('TAKE A SNAPSHOT AS PNG', lang)}
                            aria-label={t('TAKE A SNAPSHOT AS PNG', lang)}
                            onClick={() => window.viewer?.downloadPngScreenshot()}
                        >
                            <span className='material-symbols-outlined'>photo_camera</span>
                        </button>
                        <button
                            type='button'
                            className='share-capture-action'
                            title={t('COVER IMAGE (1:1)', lang)}
                            aria-label={t('COVER IMAGE (1:1)', lang)}
                            onClick={() => window.viewer?.downloadCoverImageScreenshot()}
                        >
                            <span className='material-symbols-outlined'>crop_square</span>
                        </button>
                    </div>
                </Container>
            </div>
        );
    }
}

export const FragmentPanel = (props: { observerData: ObserverData, setProperty: SetProperty }) => {
    const data = props.observerData.fragment;
    const lang = props.observerData.ui.language;
    const selectionActive = data.selecting || (data.initialized && !data.enabled);

    return (
        <div className='popup-panel-parent' hidden={props.observerData.ui.active !== 'fragment'}>
            <Container class={['popup-panel', 'fragment-panel'].concat(data.selecting ? ['fragment-selecting'] : [])} flex>
                <Label text={t('Fragment view', lang)} class='popup-panel-heading' />
                <Container class='fragment-primary-actions'>
                    <Button
                        class={['secondary', 'fragment-primary-button'].concat(selectionActive ? ['selected'] : [])}
                        text={t('SELECT FRAGMENT', lang)}
                        onClick={() => window.viewer?.toggleFragmentSelection?.()}
                    />
                    <Button
                        class={['secondary', 'fragment-primary-button', 'fragment-isolate-button'].concat(data.enabled ? ['active'] : [])}
                        text={data.enabled ? t('EXIT ISOLATION', lang) : t('ISOLATE FRAGMENT', lang)}
                        enabled={data.initialized && !data.selecting}
                        onClick={() => window.viewer?.toggleFragmentIsolation?.()}
                    />
                </Container>
                {data.enabled && (
                    <Toggle
                        label={t('Highlight section outline', lang)}
                        value={!!data.outline}
                        setProperty={(value: boolean) => props.setProperty('fragment.outline', value)}
                    />
                )}
                {data.enabled && data.outline && (
                    <Slider
                        label={t('Outline width', lang)}
                        precision={1}
                        min={0.5}
                        max={8}
                        step={0.5}
                        value={data.outlineWidth ?? 2}
                        setProperty={(value: number) => props.setProperty('fragment.outlineWidth', value)}
                    />
                )}
                {/* Форму выбирают до выделения: она определяет, что именно появится по клику. */}
                {!data.enabled && (
                    <Container class='fragment-shape-toolbar'>
                        {([
                            ['box', 'fragment-shape-box', 'Box shape'],
                            ['sphere', 'fragment-shape-sphere', 'Sphere shape']
                        ] as const).map(([shape, glyph, title]) => (
                            <span key={shape} title={t(title, lang)} style={{ display: 'contents' }}>
                                <Button
                                    class={[
                                        'secondary', 'fragment-tool-button', glyph,
                                        ...((data.shape ?? 'box') === shape ? ['active'] : [])
                                    ]}
                                    aria-label={t(title, lang)}
                                    aria-pressed={(data.shape ?? 'box') === shape}
                                    onClick={() => props.setProperty('fragment.shape', shape)}
                                />
                            </span>
                        ))}
                    </Container>
                )}
                {data.initialized && (
                    <Container class='fragment-mode-toolbar'>
                        {(([
                            ['move', 'fragment-tool-move', 'Move box'],
                            ['resize', 'fragment-tool-scale', 'Resize box'],
                            ['rotate', 'fragment-tool-rotate', 'Rotate box']
                        ] as const)
                        // Сферу вращать нечем: инструмент поворота для неё бессмыслен.
                        .filter(([mode]) => !((data.shape ?? 'box') === 'sphere' && mode === 'rotate'))
                        ).map(([mode, iconClass, title]) => (
                            <span key={mode} title={t(title, lang)} style={{ display: 'contents' }}>
                                <Button
                                    class={[
                                        'secondary', 'fragment-tool-button', iconClass,
                                        ...(data.editMode === mode ? ['active'] : [])
                                    ]}
                                    aria-label={t(title, lang)}
                                    aria-pressed={data.editMode === mode}
                                    onClick={() => props.setProperty('fragment.editMode', mode)}
                                />
                            </span>
                        ))}
                    </Container>
                )}
                <div className='fragment-hint'>
                    {data.selecting ? t('Click the model where the fragment box should appear.', lang) :
                        t('Adjust the box, then isolate the selected fragment.', lang)}
                </div>
            </Container>
        </div>
    );
};

// Метаданные (Dublin Core) убраны из плеера — источник правды портал.
// Прежняя отдельная ID-панель удалена: постоянный TWIN_ID переехал в
// Information → Model (TwinIdRow), а путь/имя выбранного узла — в сведения о
// выбранном объекте там же (SelectedObjectRow).

export {
    InfoPanel,
    MeasurementsPanel,
    ViewPanel
};
