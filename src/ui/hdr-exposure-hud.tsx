import React from 'react';

import { t } from '../i18n/translations';
import type { ObserverData, SetProperty } from '../types';

const MIN_EV = -16;
const MAX_EV = 16;
const STEP_EV = 0.25;
const TICKS = Array.from({ length: MAX_EV - MIN_EV + 1 }, (_, i) => MIN_EV + i);

const clampEv = (value: number): number => {
    const clamped = Math.max(MIN_EV, Math.min(MAX_EV, value));
    const snapped = Math.round(clamped / STEP_EV) * STEP_EV;
    return Math.abs(snapped) < 1e-6 ? 0 : snapped;
};

const formatEv = (ev: number): string => {
    if (Math.abs(ev) < 1e-6) return '0 EV';
    const sign = ev > 0 ? '+' : '';
    const num = Number.isInteger(ev) ? String(ev) : ev.toFixed(2).replace(/0$/, '');
    return `${sign}${num} EV`;
};

/**
 * Minimalist floating EV stops ruler placed beside the viewport zoom/scale HUD for HDR sources.
 *
 * @param props - Viewer observer snapshot and property setter.
 * @param props.observerData - Current viewer state snapshot.
 * @param props.setProperty - Observer property setter callback.
 * @param props.embedded - Render inside a parent popover/tooltip instead of standalone viewport stack.
 * @param props.onDragChange - Optional callback notifying parent when scrubbing starts or ends.
 * @returns Exposure stops ruler or null when no HDR source is active.
 */
export const HdrExposureHud = ({ observerData, setProperty, embedded = false, onDragChange }: {
    observerData: ObserverData;
    setProperty: SetProperty;
    embedded?: boolean;
    onDragChange?: (dragging: boolean) => void;
}) => {
    const trackRef = React.useRef<HTMLDivElement>(null);
    const draggingRef = React.useRef(false);

    if (!observerData.runtime?.hdrSource) return null;
    if (!embedded) {
        const embed = observerData.ui.embed;
        if (embed?.enabled && (embed.hdr === false || embed.preset === 'minimal' || embed.preset === 'none')) return null;
    }

    const lang = observerData.ui.language;
    const rawExposure = typeof observerData.camera?.hdrExposure === 'number' &&
        Number.isFinite(observerData.camera.hdrExposure) ?
        observerData.camera.hdrExposure :
        0;
    const exposure = clampEv(rawExposure);
    const pct = ((exposure - MIN_EV) / (MAX_EV - MIN_EV)) * 100;

    const updateFromClientX = (clientX: number) => {
        const el = trackRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        setProperty('camera.hdrExposure', clampEv(MIN_EV + ratio * (MAX_EV - MIN_EV)));
    };

    return (
        <div id='hdr-exposure-hud' className='hdr-exposure-hud'>
            <button
                type='button'
                className={`hdr-exposure-readout${exposure !== 0 ? ' is-modified' : ''}`}
                title={`${t('Exposure (EV)', lang)} — ${formatEv(0)}`}
                onClick={() => setProperty('camera.hdrExposure', 0)}
            >
                {formatEv(exposure)}
            </button>
            <div
                ref={trackRef}
                className='hdr-exposure-track'
                role='slider'
                tabIndex={0}
                aria-label={t('Exposure (EV)', lang)}
                aria-valuemin={MIN_EV}
                aria-valuemax={MAX_EV}
                aria-valuenow={exposure}
                aria-valuetext={formatEv(exposure)}
                title={`${t('Exposure (EV)', lang)}: ${formatEv(exposure)}`}
                onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    draggingRef.current = true;
                    onDragChange?.(true);
                    e.currentTarget.setPointerCapture(e.pointerId);
                    updateFromClientX(e.clientX);
                }}
                onPointerMove={(e) => {
                    if (!draggingRef.current) return;
                    updateFromClientX(e.clientX);
                }}
                onPointerUp={(e) => {
                    draggingRef.current = false;
                    onDragChange?.(false);
                    e.currentTarget.releasePointerCapture?.(e.pointerId);
                }}
                onPointerCancel={() => {
                    draggingRef.current = false;
                    onDragChange?.(false);
                }}
                onDoubleClick={() => setProperty('camera.hdrExposure', 0)}
                onKeyDown={(e) => {
                    let next: number | null = null;
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = exposure - STEP_EV;
                    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = exposure + STEP_EV;
                    else if (e.key === 'PageDown') next = exposure - 1;
                    else if (e.key === 'PageUp') next = exposure + 1;
                    else if (e.key === 'Home' || e.key === '0') next = 0;
                    if (next === null) return;
                    e.preventDefault();
                    setProperty('camera.hdrExposure', clampEv(next));
                }}
            >
                <svg className='hdr-exposure-scale' aria-hidden='true'>
                    <line
                        x1='0%'
                        y1='12'
                        x2='100%'
                        y2='12'
                        stroke='rgba(255, 255, 255, 0.88)'
                        strokeWidth='1'
                        shapeRendering='crispEdges'
                    />
                    {TICKS.map((ev) => {
                        const x = `${((ev - MIN_EV) / (MAX_EV - MIN_EV)) * 100}%`;
                        const isZero = ev === 0;
                        const isMajor = ev % 4 === 0;
                        const isMid = ev % 2 === 0;
                        const y1 = isZero ? 8 : 12;
                        const y2 = isZero ? 19 : (isMajor ? 18 : (isMid ? 16 : 14.5));
                        const opacity = isZero ? 0.98 : (isMajor ? 0.88 : (isMid ? 0.62 : 0.42));
                        return (
                            <line
                                key={ev}
                                x1={x}
                                y1={y1}
                                x2={x}
                                y2={y2}
                                stroke={`rgba(255, 255, 255, ${opacity})`}
                                strokeWidth={isZero ? 1.5 : 1}
                                shapeRendering='crispEdges'
                            />
                        );
                    })}
                </svg>
                <svg
                    className='hdr-exposure-thumb'
                    width='9'
                    height='6'
                    viewBox='0 0 9 6'
                    style={{ left: `${pct}%` }}
                    aria-hidden='true'
                >
                    <polygon points='0,0 9,0 4.5,6' fill='#ffffff' />
                </svg>
            </div>
        </div>
    );
};
