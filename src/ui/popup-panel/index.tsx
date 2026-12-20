import { Button } from '@playcanvas/pcui/react';
import React from 'react';

import AnimationControls from './animation-controls';
import { FragmentPanel, MeasurementsPanel, ViewPanel, InfoPanel } from './panels';
import { addEventListenerOnClickOnly, isMobileLayout } from '../../helpers';
import { t } from '../../i18n/translations';
import { SetProperty, ObserverData } from '../../types';
import { HdrExposureHud } from '../hdr-exposure-hud';

const HdrToolbarControl = ({ observerData, setProperty }: {
    observerData: ObserverData;
    setProperty: SetProperty;
}) => {
    const slotRef = React.useRef<HTMLDivElement>(null);
    const closeTimerRef = React.useRef<number | null>(null);
    const [hovered, setHovered] = React.useState(false);
    const [pinned, setPinned] = React.useState(false);
    const [dragging, setDragging] = React.useState(false);

    const clearCloseTimer = React.useCallback(() => {
        if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
        }
    }, []);

    const handleEnter = () => {
        clearCloseTimer();
        setHovered(true);
    };

    const handleLeave = () => {
        clearCloseTimer();
        closeTimerRef.current = window.setTimeout(() => {
            setHovered(false);
        }, 180);
    };

    React.useEffect(() => clearCloseTimer, [clearCloseTimer]);

    React.useEffect(() => {
        if (!pinned) return;
        const onPointerDown = (e: PointerEvent) => {
            if (e.target instanceof Node && slotRef.current?.contains(e.target)) return;
            setPinned(false);
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => document.removeEventListener('pointerdown', onPointerDown, true);
    }, [pinned]);

    const lang = observerData.ui?.language;
    const hdrAvailable = observerData.runtime?.hdrAvailable === true;
    const hdrActive = !!observerData.runtime?.hdrActive;
    const stateRef = React.useRef({ hdrAvailable, hdrActive });
    stateRef.current = { hdrAvailable, hdrActive };
    const statusText = t(
        hdrAvailable ?
            (hdrActive ? 'HDR output: on. Click for SDR preview.' : 'SDR preview: click for HDR output.') :
            'HDR output is unavailable in this session. The HDR texture is shown in SDR.',
        lang
    );
    const open = hovered || pinned || dragging;

    return (
        <div
            ref={slotRef}
            className='hdr-button-slot'
            onMouseEnter={handleEnter}
            onMouseLeave={handleLeave}
        >
            {open && (
                <div
                    className='hdr-exposure-tooltip'
                    role='dialog'
                    aria-label={t('Exposure (EV)', lang)}
                    onMouseEnter={handleEnter}
                    onMouseLeave={handleLeave}
                >
                    <HdrExposureHud
                        observerData={observerData}
                        setProperty={setProperty}
                        embedded
                        onDragChange={setDragging}
                    />
                </div>
            )}
            <span title={statusText} style={{ display: 'contents' }}>
                <Button
                    text='HDR'
                    id='hdr-button'
                    width={40}
                    height={40}
                    class={[
                        'popup-button',
                        'hdr-button',
                        hdrActive ? 'hdr-active' : 'hdr-inactive',
                        ...(pinned && !hdrAvailable ? ['selected'] : [])
                    ]}
                    onClick={() => {
                        // PCUI binds Button.onClick once on mount, so read live state from ref.
                        if (stateRef.current.hdrAvailable) {
                            setProperty('runtime.hdrRequested', !stateRef.current.hdrActive);
                        } else {
                            setPinned(prev => !prev);
                        }
                    }}
                />
            </span>
        </div>
    );
};

const PopupPanelControls = (props: { observerData: ObserverData, setProperty: SetProperty }) => {
    return (<>
        <InfoPanel setProperty={props.setProperty} observerData={props.observerData} />
        <MeasurementsPanel setProperty={props.setProperty} observerData={props.observerData} />
        <FragmentPanel setProperty={props.setProperty} observerData={props.observerData} />
        <ViewPanel setProperty={props.setProperty} sceneData={props.observerData.scene} uiData={props.observerData.ui} measureData={props.observerData.measure} runtimeData={props.observerData.runtime} cameraData={props.observerData.camera}/>
    </>);
};

class PopupButtonControls extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    popupPanelElement: HTMLElement | null = null;

    removeDeselectEvents: (() => void) | null = null;

    /** Панель, под которую сейчас стоит подписка на «клик мимо»: без неё подписались бы дважды. */
    armedFor: string | null = null;

    componentDidUpdate() {
        // Панель открывает не только тулбар: двойной клик по боксу фрагмента возвращает её
        // прямо из вьюера, минуя обработчик кнопки. Без этой досылки такая панель осталась бы
        // висеть — закрыть её кликом мимо было бы нечем.
        const active = this.props.observerData.ui.active;
        if (this.armedFor !== active) {
            this.armDeselect(active);
        }
    }

    componentWillUnmount() {
        this.removeDeselectEvents?.();
        this.removeDeselectEvents = null;
    }

    private handleClick = (value: string) => {
        const nextActive = this.props.observerData.ui.active === value ? null : value;
        this.props.setProperty('ui.active', nextActive);
        this.armDeselect(nextActive);
    };

    /**
     * Переподписаться на закрытие панели кликом мимо неё.
     *
     * @param active - Панель, которая теперь открыта, либо `null`, если открытой нет.
     */
    private armDeselect = (active: string | null) => {
        this.armedFor = active;
        if (this.removeDeselectEvents) {
            this.removeDeselectEvents();
            this.removeDeselectEvents = null;
        }

        if (!active) return;

        if (!this.popupPanelElement) this.popupPanelElement = document.getElementById('popup');

        setTimeout(() => {
            const deactivateUi = (e: MouseEvent) => {
                const target = e.target;
                if (target instanceof Node && this.popupPanelElement?.contains(target)) {
                    return;
                }
                // Куб ориентации и переключатель проекции лежат поверх канваса, но это
                // инструменты просмотра, а не «клик мимо панели»: закрывать по ним панель
                // нельзя — вместе с ней исчезли бы они сами.
                if (target instanceof Element && target.closest('#view-cube-container, .projection-toggle-slot')) {
                    return;
                }
                // Choosing a fragment is intentionally a click on the canvas outside
                // the popup. Keep the panel and selection mode alive for that click.
                if (document.querySelector('.fragment-panel.fragment-selecting') && target instanceof HTMLCanvasElement) {
                    return;
                }
                // Точки измерения ставят кликом по модели. Для этой панели клик по канвасу —
                // её собственный рабочий жест, а не «мимо»: закрыв её, мы бы вместе с ней
                // выключили инструмент и стёрли из виду результат.
                if (this.props.observerData.ui.active === 'measurement' &&
                    (target instanceof HTMLCanvasElement ||
                     (target instanceof Element && target.closest('.measure-overlay')))) {
                    return;
                }
                this.props.setProperty('ui.active', null);
                this.removeDeselectEvents?.();
                this.removeDeselectEvents = null;
            };
            this.removeDeselectEvents = addEventListenerOnClickOnly(document.body, deactivateUi, 4);
        });
    };

    render() {
        const buildClass = (value: string) => {
            return (this.props.observerData.ui.active === value) ? ['popup-button', 'selected'] : ['popup-button'];
        };

        const lang = this.props.observerData?.ui?.language;
        const cameraMode = this.props.observerData.ui.walkPlacement ? 'walk' : this.props.observerData.camera.mode;
        const embed = this.props.observerData?.ui?.embed;
        // Вне встройки — всегда; во встройке — по флагу animControls (его дефолт
        // зависит от пресета: full/compact → вкл, minimal → выкл).
        const showAnimationControls = (!(embed?.enabled) || embed?.animControls !== false) &&
            !(isMobileLayout() && (
                this.props.observerData.fragment.selecting ||
                this.props.observerData.fragment.initialized ||
                this.props.observerData.fragment.enabled
            ));
        const showInfoButton = !(embed?.enabled) || embed.info || embed.controls;
        // Измерения требуют точных кликов по поверхности и чтения чисел в панели — на
        // телефоне это нерабочий сценарий, поэтому инструмент туда не выносится.
        const showMeasureButton = (!(embed?.enabled) || embed.measure) && !isMobileLayout();
        const showFitButton = !(embed?.enabled) || embed.fit;
        const showFullscreenButton = !(embed?.enabled) || embed.fullscreen;
        const hasScene = this.props.observerData.scene.nodes !== '[]' || !!this.props.observerData.scene.isTileset;
        const image = cameraMode === '2d';
        const is2dImageScene = image || !!this.props.observerData.scene.image2d;
        const showVrButton = !!this.props.observerData.runtime?.xrVrSupported && hasScene && !is2dImageScene && (!(embed?.enabled) || embed.vr !== false);
        // MR button is temporarily hidden while we focus on VR; MR code remains ready in XrSessionController.
        const showMrButton = false;
        const xrNeedsReload = !!this.props.observerData.runtime?.xrNeedsWebGLReload;
        const xrPrompt = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('xrPrompt') : null;
        const hd = image ? this.props.observerData.scene.imageHd : this.props.observerData.camera.hq;
        const showHdButton = !(embed?.enabled) || embed.hd;
        const showHdrButton = !(embed?.enabled) || (embed.hdr !== false && embed.preset !== 'minimal' && embed.preset !== 'none');
        const showShareButton = !(embed?.enabled) || embed.share;
        const showCameraModeButton = !(embed?.enabled) || embed.cameraMode;
        const showFragmentButton = !!this.props.observerData.scene.isTileset && (!(embed?.enabled) || embed.fragment);
        const fragmentActive = this.props.observerData.fragment.selecting ||
            this.props.observerData.fragment.initialized ||
            this.props.observerData.fragment.enabled;
        const wrap = (titleText: string, btn: React.ReactNode) => (
            <span title={titleText} style={{ display: 'contents' }}>{btn}</span>
        );
        return (
            <div id='popup-buttons-parent'>
                {showAnimationControls && (
                    <AnimationControls key='anim' animationData={this.props.observerData.animation} setProperty={this.props.setProperty} lang={this.props.observerData?.ui?.language} />
                )}
                {showInfoButton && <React.Fragment key='info'>{wrap(t('Info', lang), (
                    <Button
                        class={buildClass('info').concat('info-button')}
                        id='info-button'
                        width={40}
                        height={40}
                        onClick={() => this.handleClick('info')}
                    />
                ))}</React.Fragment>}
                {showHdButton && <React.Fragment key='hd'>{wrap(hd ? t('HD mode', lang) : t('SD mode', lang), (
                    <Button
                        class={['popup-button', 'hd-button', hd ? 'hd-mode' : 'sd-mode']}
                        id='hd-button'
                        width={40}
                        height={40}
                        onClick={() => {
                            // PCUI retains the handler installed before the dataset is loaded.
                            if (window.viewer?.orthoCanvas) window.viewer.toggleImageHd();
                            else this.props.setProperty('camera.hq', !this.props.observerData.camera.hq);
                        }}
                    />
                ))}</React.Fragment>}
                {showHdrButton && this.props.observerData.runtime.hdrSource && (
                    <HdrToolbarControl
                        key='hdr'
                        observerData={this.props.observerData}
                        setProperty={this.props.setProperty}
                    />
                )}
                {showMeasureButton && <React.Fragment key='measurement'>{wrap(t('Measurement', lang), (
                    <Button
                        class={buildClass('measurement')
                        .concat('measurement-button')
                        .concat(this.props.observerData.measure.enabled ? 'measure-enabled' : [])}
                        id='measurement-button'
                        width={40}
                        height={40}
                        onClick={() => {
                            const isOpening = this.props.observerData.ui.active !== 'measurement';
                            this.handleClick('measurement');
                            if (isOpening) {
                                this.props.setProperty('measure.enabled', true);
                            }
                        }}
                    />
                ))}</React.Fragment>}
                {showFragmentButton && <React.Fragment key='fragment'>{wrap(t('Fragment view', lang), (
                    <Button
                        class={buildClass('fragment')
                        .concat('fragment-button')
                        .concat(fragmentActive ? 'fragment-enabled' : [])}
                        id='fragment-button'
                        width={40}
                        height={40}
                        onClick={() => {
                            const isOpening = this.props.observerData.ui.active !== 'fragment';
                            this.handleClick('fragment');
                            if (isOpening && !this.props.observerData.fragment.initialized) {
                                window.viewer?.beginFragmentSelection?.();
                            }
                        }}
                    />
                ))}</React.Fragment>}
                {showShareButton && <React.Fragment key='view'>{wrap(t('View & share', lang), (
                    <Button class={buildClass('view').concat('view-button')} id='view-button' width={40} height={40} onClick={() => this.handleClick('view')} />
                ))}</React.Fragment>}
                {showFitButton && <React.Fragment key='fit-screen'>{wrap(t('Frame scene', lang), (
                    <Button
                        class={['popup-button', 'fit-screen-button']}
                        id='fit-screen-button'
                        width={40}
                        height={40}
                        onClick={() => window.viewer?.frameScene?.()}
                    />
                ))}</React.Fragment>}
                {showCameraModeButton && <React.Fragment key='camera-mode'>{wrap(t({
                    orbit: 'Orbit mode',
                    fly: 'Fly mode',
                    walk: 'Walk mode',
                    '2d': '2D mode'
                }[cameraMode] ?? 'Orbit mode', lang), (
                    <Button
                        class={['popup-button', 'camera-mode-button', image ? 'mode-2d' : cameraMode]}
                        id='camera-mode-button'
                        width={40}
                        height={40}
                        onClick={() => {
                            const modes = ['orbit', 'fly', 'walk'] as const;
                            const currentMode = this.props.observerData.ui.walkPlacement ? 'walk' : this.props.observerData.camera.mode;
                            if (currentMode === '2d') {
                                window.viewer?.orbitImage();
                                return;
                            }
                            if (currentMode === 'walk' && this.props.observerData.scene.image2d) {
                                window.viewer?.enter2dMode();
                                return;
                            }
                            const current = modes.indexOf(currentMode);
                            const mode = modes[(current + 1) % modes.length];
                            if (mode === 'walk' && window.viewer) {
                                window.viewer.beginWalkPlacement();
                            } else {
                                if (this.props.observerData.ui.walkPlacement) window.viewer?.cancelWalkPlacement();
                                this.props.setProperty('camera.mode', mode);
                            }
                        }}
                    />
                ))}</React.Fragment>}
                {showVrButton && <React.Fragment key='vr'>{wrap(t(xrNeedsReload ? 'Switch to WebGL 2 for VR' : 'Enter VR', lang), (
                    <Button
                        text='VR'
                        class={['popup-button', 'xr-launch-button', ...(xrPrompt === 'vr' ? ['xr-prompt'] : [])]}
                        id='vr-button'
                        width={40}
                        height={40}
                        onClick={() => window.viewer?.startXr?.('vr')}
                    />
                ))}</React.Fragment>}
                {showMrButton && <React.Fragment key='mr'>{wrap(t(xrNeedsReload ? 'Switch to WebGL 2 for MR' : 'Enter MR (Passthrough)', lang), (
                    <Button
                        text='MR'
                        class={['popup-button', 'xr-launch-button', ...(xrPrompt === 'mr' ? ['xr-prompt'] : [])]}
                        id='mr-button'
                        width={40}
                        height={40}
                        onClick={() => window.viewer?.startXr?.('mr')}
                    />
                ))}</React.Fragment>}
                {showFullscreenButton && <React.Fragment key='fullscreen'>{wrap(this.props.observerData.ui.fullscreen ? t('Exit fullscreen', lang) : t('Fullscreen', lang), (
                    <Button
                        class={['popup-button', 'fullscreen-button', this.props.observerData.ui.fullscreen ? 'fullscreen-exit' : 'fullscreen-enter']}
                        id='fullscreen-button'
                        width={40}
                        height={40}
                        onClick={() => {
                            const el = document.getElementById('application-container');
                            if (!el) return;
                            if (document.fullscreenElement) {
                                document.exitFullscreen?.();
                            } else {
                                el.requestFullscreen?.();
                            }
                        }}
                    />
                ))}</React.Fragment>}
            </div>
        );
    }
}

class PopupPanel extends React.Component <{ observerData: ObserverData, setProperty: SetProperty }> {
    render() {
        const { observerData } = this.props;
        return (<div id='popup' className={observerData.scene.nodes === '[]' ? 'empty' : undefined}>
            <PopupPanelControls observerData={this.props.observerData} setProperty={this.props.setProperty} />
            <PopupButtonControls observerData={this.props.observerData} setProperty={this.props.setProperty} />
        </div>);
    }
}

export default PopupPanel;
