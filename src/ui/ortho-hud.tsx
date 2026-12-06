import React from 'react';

import { isMobileLayout } from '../helpers';
import { t } from '../i18n/translations';
import type { ObserverData, SetProperty } from '../types';
import type { OrthoHudState } from '../viewer/ortho-canvas';

const parseHudState = (raw?: string): OrthoHudState | null => {
    if (!raw) return null;
    try {
        const data = JSON.parse(raw) as Partial<OrthoHudState>;
        if (typeof data.zoomPct !== 'number' || typeof data.aspect !== 'number') return null;
        return {
            zoomPct: data.zoomPct,
            rotation: typeof data.rotation === 'number' ? data.rotation : 0,
            fitted: !!data.fitted,
            nx: typeof data.nx === 'number' ? data.nx : 0.5,
            ny: typeof data.ny === 'number' ? data.ny : 0.5,
            nw: typeof data.nw === 'number' ? data.nw : 1,
            nh: typeof data.nh === 'number' ? data.nh : 1,
            aspect: data.aspect
        };
    } catch {
        return null;
    }
};

const FILTER_ORDER = ['auto', 'nearest', 'linear'] as const;

export const OrthoHud = ({ observerData, setProperty }: {
    observerData: ObserverData;
    setProperty: SetProperty;
}) => {
    const mapRef = React.useRef<HTMLDivElement>(null);
    const draggingRef = React.useRef(false);

    if (observerData.camera.mode !== '2d' || !observerData.scene.image2d) return null;
    const embed = observerData.ui.embed;
    if (embed?.enabled && (embed.minimap === false || embed.preset === 'minimal' || embed.preset === 'none')) return null;
    const state = parseHudState(observerData.scene.imageView);
    if (!state) return null;

    const lang = observerData.ui.language;
    const filter = observerData.scene.imageFilter ?? 'auto';
    const nextFilter = FILTER_ORDER[(FILTER_ORDER.indexOf(filter) + 1) % FILTER_ORDER.length];
    const filterLabel = t({
        auto: 'Filter: Auto',
        nearest: 'Filter: Nearest',
        linear: 'Filter: Linear'
    }[filter], lang);
    const filterShort = t({
        auto: 'Auto',
        nearest: 'Nearest',
        linear: 'Linear'
    }[filter], lang);

    const aspect = Math.max(0.25, Math.min(4, state.aspect || 1));
    const rad = ((state.rotation || 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const absCos = Math.abs(cos);
    const absSin = Math.abs(sin);
    const rotW = aspect * absCos + absSin;
    const rotH = aspect * absSin + absCos;
    const rotAspect = rotW / Math.max(1e-6, rotH);

    const vw = Math.min(100, Math.max(0, state.nw * 100));
    const vh = Math.min(100, Math.max(0, state.nh * 100));
    const vx = Math.min(100 - vw, Math.max(0, state.nx * 100 - vw / 2));
    const vy = Math.min(100 - vh, Math.max(0, state.ny * 100 - vh / 2));

    const panAtPointer = (clientX: number, clientY: number) => {
        const el = mapRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const rx = ((clientX - rect.left) / rect.width - 0.5) * rotW;
        const ry = ((clientY - rect.top) / rect.height - 0.5) * rotH;
        const dx = rx * cos + ry * sin;
        const dy = -rx * sin + ry * cos;
        const nx = Math.min(1, Math.max(0, 0.5 + dx / aspect));
        const ny = Math.min(1, Math.max(0, 0.5 + dy));
        window.viewer?.panImageNormalized(nx, ny);
    };

    const showMinimap = !isMobileLayout() && (!state.fitted || state.rotation !== 0);
    const previewUrl = observerData.scene.imagePreview;

    return (
        <div id='ortho-2d-hud' className='ortho-2d-hud'>
            {showMinimap && (
                <div
                    id='ortho-minimap'
                    className='ortho-minimap'
                    title={t('Minimap (drag to pan)', lang)}
                >
                    <div
                        ref={mapRef}
                        className={`ortho-minimap-stage${rotAspect < 1.35 ? ' is-portrait' : ''}`}
                        style={{ aspectRatio: String(rotAspect) }}
                        onPointerDown={(e) => {
                            if (e.button !== 0) return;
                            draggingRef.current = true;
                            e.currentTarget.setPointerCapture(e.pointerId);
                            panAtPointer(e.clientX, e.clientY);
                        }}
                        onPointerMove={(e) => {
                            if (!draggingRef.current) return;
                            panAtPointer(e.clientX, e.clientY);
                        }}
                        onPointerUp={(e) => {
                            draggingRef.current = false;
                            e.currentTarget.releasePointerCapture?.(e.pointerId);
                        }}
                        onPointerCancel={() => {
                            draggingRef.current = false;
                        }}
                    >
                        <div
                            className='ortho-minimap-surface'
                            style={{
                                width: `${(aspect / rotW) * 100}%`,
                                height: `${(1 / rotH) * 100}%`,
                                transform: `translate(-50%, -50%) rotate(${state.rotation}deg)`,
                                ...(previewUrl ? { backgroundImage: `url("${previewUrl}")` } : {})
                            }}
                        >
                            <div
                                className='ortho-minimap-viewport'
                                style={{
                                    left: `min(${vx}%, calc(100% - 4px))`,
                                    top: `min(${vy}%, calc(100% - 4px))`,
                                    width: `${vw}%`,
                                    height: `${vh}%`
                                }}
                            />
                        </div>
                    </div>
                </div>
            )}
            <div className='ortho-hud-bar'>
                <button
                    type='button'
                    id='ortho-zoom-button'
                    className='ortho-hud-btn ortho-hud-zoom'
                    title={t('Toggle 1:1 / Fit', lang)}
                    onClick={() => window.viewer?.toggleImageZoomFitNative()}
                >
                    {`${state.zoomPct}%`}
                </button>
                <button
                    type='button'
                    id='ortho-rotate-ccw'
                    className='ortho-hud-btn ortho-hud-icon ortho-hud-rotate-left'
                    title={t('Rotate left 90°', lang)}
                    aria-label={t('Rotate left 90°', lang)}
                    onClick={() => window.viewer?.rotateImage(-90)}
                />
                <button
                    type='button'
                    id='ortho-rotate-cw'
                    className='ortho-hud-btn ortho-hud-icon ortho-hud-rotate-right'
                    title={t('Rotate right 90°', lang)}
                    aria-label={t('Rotate right 90°', lang)}
                    onClick={() => window.viewer?.rotateImage(90)}
                />
                {state.rotation !== 0 && (
                    <button
                        type='button'
                        id='ortho-rotate-reset'
                        className='ortho-hud-btn ortho-hud-angle'
                        title={t('Reset rotation', lang)}
                        onClick={() => window.viewer?.resetImageRotation()}
                    >
                        {`${Math.round(state.rotation)}°`}
                    </button>
                )}
                <button
                    type='button'
                    id='ortho-filter-button'
                    className={`ortho-hud-btn ortho-hud-filter${filter !== 'auto' ? ' active' : ''}`}
                    title={filterLabel}
                    onClick={() => setProperty('scene.imageFilter', nextFilter)}
                >
                    {filterShort}
                </button>
            </div>
        </div>
    );
};
