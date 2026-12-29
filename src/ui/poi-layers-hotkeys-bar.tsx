import React, { useCallback, useEffect, useRef } from 'react';

import { t } from '../i18n/translations';
import type { ObserverData } from '../types';

type PoiLayersHotkeysBarProps = {
    observerData: ObserverData;
    setProperty: (path: string, value: unknown) => void;
};

type ViewerUndoApi = {
    undoPoiEdit?: () => void;
    redoPoiEdit?: () => void;
    cancelPoiShape?: () => void;
    finishPoiShape?: () => void;
};

type KeyCap = {
    label: string;
    tokens?: string[];
};

const isMacPlatform = () => {
    if (typeof navigator === 'undefined') return false;
    const plat = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
        navigator.platform ||
        navigator.userAgent;
    return /mac/i.test(plat);
};

const isTextInputTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
};

const hasAnyToken = (raw: string | undefined, active: Set<string>): boolean => {
    if (!raw || active.size === 0) return false;
    const parts = raw.split(',');
    for (let i = 0; i < parts.length; i++) {
        if (active.has(parts[i])) return true;
    }
    return false;
};

const KbdCombo = ({ keys }: { keys: KeyCap[] }) => (
    <span className='poi-kbd-group'>
        {keys.map((cap, idx) => (
            <React.Fragment key={`${cap.label}-${idx}`}>
                {idx > 0 && <span className='poi-kbd-sep'>+</span>}
                <kbd className='poi-kbd' data-hk={cap.tokens?.join(',')}>{cap.label}</kbd>
            </React.Fragment>
        ))}
    </span>
);

const PoiLayersHotkeysBar = ({ observerData, setProperty }: PoiLayersHotkeysBarProps) => {
    const barRef = useRef<HTMLDivElement | null>(null);
    const heldRef = useRef<Set<string>>(new Set());
    const flashedRef = useRef<Set<string>>(new Set());
    const flashTimersRef = useRef<Map<string, number>>(new Map());

    const lang = observerData.ui?.language;
    const drawTool = observerData.poi?.drawTool === 'pin' ||
        observerData.poi?.drawTool === 'stroke' ||
        observerData.poi?.drawTool === 'polygon' ?
        observerData.poi.drawTool :
        'none';
    const draftCount = Number(observerData.poi?.draftCount ?? 0);

    const viewer = (window as unknown as { viewer?: ViewerUndoApi }).viewer;
    const mac = isMacPlatform();
    const shiftKey = mac ? '⇧' : 'Shift';
    const modKey = mac ? '⌘' : 'Ctrl';
    const altKey = mac ? '⌥' : 'Alt';
    const enterKey = mac ? '↵' : 'Enter';
    const delKey = mac ? '⌫' : 'Del';
    const rmbKey = lang === 'ru' ? 'ПКМ' : (lang === 'zh' ? '右键' : 'RMB');
    const lmbKey = lang === 'ru' ? 'ЛКМ' : (lang === 'zh' ? '左键' : 'LMB');
    const spaceKey = lang === 'ru' ? 'Пробел' : (lang === 'zh' ? '空格' : 'Space');
    const clickWord = lang === 'ru' ? 'клик' : (lang === 'zh' ? '点击' : 'click');
    const dragWord = lang === 'ru' ? 'тянуть' : (lang === 'zh' ? '拖动' : 'drag');
    const undoKeys: KeyCap[] = [
        { label: modKey, tokens: ['mod', 'undo'] },
        { label: 'Z', tokens: ['undo'] }
    ];
    const redoKeys: KeyCap[] = mac ?
        [{ label: '⇧⌘', tokens: ['shift', 'mod', 'redo'] }, { label: 'Z', tokens: ['redo'] }] :
        [{ label: 'Ctrl', tokens: ['mod', 'redo'] }, { label: 'Y', tokens: ['redo'] }];
    const redoItemTokens = mac ? 'shift,mod,redo' : 'mod,redo';

    const syncHighlights = useCallback(() => {
        const root = barRef.current;
        if (!root) return;
        const active = new Set<string>(heldRef.current);
        flashedRef.current.forEach(tok => active.add(tok));

        const kbds = root.querySelectorAll<HTMLElement>('.poi-kbd[data-hk]');
        for (let i = 0; i < kbds.length; i++) {
            const el = kbds[i];
            el.classList.toggle('is-pressed', hasAnyToken(el.dataset.hk, active));
        }
        const items = root.querySelectorAll<HTMLElement>('[data-hk-item]');
        for (let i = 0; i < items.length; i++) {
            const el = items[i];
            el.classList.toggle('is-key-active', hasAnyToken(el.dataset.hkItem, active));
        }
    }, []);

    useEffect(() => {
        const setHeld = (token: string, pressed: boolean): boolean => {
            const held = heldRef.current;
            if (pressed) {
                if (held.has(token)) return false;
                held.add(token);
                return true;
            }
            if (!held.has(token)) return false;
            held.delete(token);
            return true;
        };

        const flashToken = (token: string) => {
            const prevTimer = flashTimersRef.current.get(token);
            if (prevTimer !== undefined) window.clearTimeout(prevTimer);
            flashedRef.current.add(token);
            syncHighlights();
            const timer = window.setTimeout(() => {
                flashTimersRef.current.delete(token);
                flashedRef.current.delete(token);
                syncHighlights();
            }, 200);
            flashTimersRef.current.set(token, timer);
        };

        const syncModifiers = (event: KeyboardEvent): boolean => {
            let changed = false;
            if (setHeld('shift', event.shiftKey)) changed = true;
            if (setHeld('alt', event.altKey)) changed = true;
            if (setHeld('mod', mac ? event.metaKey : event.ctrlKey)) changed = true;
            return changed;
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (isTextInputTarget(event.target)) return;
            let changed = syncModifiers(event);
            if (!event.repeat) {
                if (event.code === 'Space' && setHeld('space', true)) changed = true;
                const modPressed = mac ? event.metaKey : event.ctrlKey;
                if (modPressed && event.code === 'KeyZ') {
                    flashToken(event.shiftKey ? 'redo' : 'undo');
                    return;
                }
                if (!mac && modPressed && event.code === 'KeyY') {
                    flashToken('redo');
                    return;
                }
                if (event.code === 'Enter' || event.code === 'NumpadEnter') {
                    flashToken('enter');
                    return;
                }
                if (event.code === 'Escape') {
                    flashToken('escape');
                    return;
                }
                if (event.code === 'Backspace' || event.code === 'Delete') {
                    flashToken('delete');
                    return;
                }
            }
            if (changed) syncHighlights();
        };

        const onKeyUp = (event: KeyboardEvent) => {
            let changed = syncModifiers(event);
            if (event.code === 'Space' && setHeld('space', false)) changed = true;
            if (changed) syncHighlights();
        };

        const clearAll = () => {
            const hadAny = heldRef.current.size > 0 || flashedRef.current.size > 0;
            heldRef.current.clear();
            flashedRef.current.clear();
            flashTimersRef.current.forEach(timer => window.clearTimeout(timer));
            flashTimersRef.current.clear();
            if (hadAny) syncHighlights();
        };

        const onVisibilityChange = () => {
            if (document.hidden) clearAll();
        };

        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('blur', clearAll);
        document.addEventListener('visibilitychange', onVisibilityChange);

        return () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('keyup', onKeyUp, true);
            window.removeEventListener('blur', clearAll);
            document.removeEventListener('visibilitychange', onVisibilityChange);
            clearAll();
        };
    }, [mac, syncHighlights]);

    useEffect(() => {
        syncHighlights();
    }, [drawTool, syncHighlights]);

    const isDrawing = drawTool === 'stroke' || drawTool === 'polygon';
    const canFinish = (drawTool === 'polygon' && draftCount >= 3) || (drawTool === 'stroke' && draftCount >= 2);

    return (
        <div ref={barRef} id='poi-layers-hotkeys-bar' role='toolbar' aria-label={t('Layers', lang)}>
            {isDrawing ? (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item='mod,undo'
                            onClick={() => viewer?.undoPoiEdit?.()}
                        >
                            <span>{t('Undo', lang)}</span>
                            <KbdCombo keys={undoKeys} />
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item={redoItemTokens}
                            onClick={() => viewer?.redoPoiEdit?.()}
                        >
                            <span>{t('Redo', lang)}</span>
                            <KbdCombo keys={redoKeys} />
                        </button>
                    </div>

                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />

                    <div className='poi-hotkeys-bar-group'>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Curve', lang)}</span>
                            <KbdCombo keys={[{ label: dragWord }]} />
                        </span>
                        <span className='poi-hotkeys-bar-item' data-hk-item='shift'>
                            <span>{t('Snap 15°', lang)}</span>
                            <KbdCombo keys={[{ label: shiftKey, tokens: ['shift'] }]} />
                        </span>
                        <span className='poi-hotkeys-bar-item' data-hk-item='space'>
                            <span>{t('Orbit camera', lang)}</span>
                            <KbdCombo keys={[{ label: spaceKey, tokens: ['space'] }]} />
                        </span>
                    </div>

                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />

                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className={`poi-hotkeys-bar-btn${canFinish ? ' accent' : ''}`}
                            data-hk-item='enter'
                            disabled={!canFinish}
                            onClick={() => viewer?.finishPoiShape?.()}
                        >
                            <span>{drawTool === 'polygon' ? t('Close Area', lang) : t('Finish Line', lang)}</span>
                            <span className='poi-kbd-alt-pair'>
                                <KbdCombo keys={[{ label: rmbKey }]} />
                                <span className='poi-kbd-or'>/</span>
                                <KbdCombo keys={[{ label: enterKey, tokens: ['enter'] }]} />
                            </span>
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item='escape'
                            onClick={() => {
                                if (draftCount > 0) viewer?.cancelPoiShape?.();
                                else setProperty('poi.drawTool', 'none');
                            }}
                        >
                            <span>{t('Cancel', lang)}</span>
                            <KbdCombo keys={[{ label: 'Esc', tokens: ['escape'] }]} />
                        </button>
                    </div>
                </>
            ) : drawTool === 'pin' ? (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Place point', lang)}</span>
                            <KbdCombo keys={[{ label: lmbKey }]} />
                        </span>
                    </div>
                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item='escape'
                            onClick={() => setProperty('poi.drawTool', 'none')}
                        >
                            <span>{t('Exit tool', lang)}</span>
                            <KbdCombo keys={[{ label: 'Esc', tokens: ['escape'] }]} />
                        </button>
                    </div>
                </>
            ) : (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item='mod,undo'
                            onClick={() => viewer?.undoPoiEdit?.()}
                        >
                            <span>{t('Undo', lang)}</span>
                            <KbdCombo keys={undoKeys} />
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            data-hk-item={redoItemTokens}
                            onClick={() => viewer?.redoPoiEdit?.()}
                        >
                            <span>{t('Redo', lang)}</span>
                            <KbdCombo keys={redoKeys} />
                        </button>
                    </div>

                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />

                    <div className='poi-hotkeys-bar-group'>
                        <span className='poi-hotkeys-bar-item' data-hk-item='shift'>
                            <span>{t('Corner / Bézier', lang)}</span>
                            <KbdCombo keys={[{ label: shiftKey, tokens: ['shift'] }, { label: clickWord }]} />
                        </span>
                        <span className='poi-hotkeys-bar-item' data-hk-item='shift'>
                            <span>{t('Box select', lang)}</span>
                            <KbdCombo keys={[{ label: shiftKey, tokens: ['shift'] }, { label: dragWord }]} />
                        </span>
                        <span className='poi-hotkeys-bar-item' data-hk-item='alt'>
                            <span>{t('Break handles', lang)}</span>
                            <KbdCombo keys={[{ label: altKey, tokens: ['alt'] }, { label: dragWord }]} />
                        </span>
                        <span className='poi-hotkeys-bar-item' data-hk-item='delete'>
                            <span>{t('Delete node', lang)}</span>
                            <KbdCombo keys={[{ label: delKey, tokens: ['delete'] }]} />
                        </span>
                    </div>
                </>
            )}
        </div>
    );
};

export default PoiLayersHotkeysBar;
