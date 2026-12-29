import React from 'react';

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

const isMacPlatform = () => {
    if (typeof navigator === 'undefined') return false;
    const plat = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
        navigator.platform ||
        navigator.userAgent;
    return /mac/i.test(plat);
};

const KbdCombo = ({ keys }: { keys: string[] }) => (
    <span className='poi-kbd-group'>
        {keys.map((key, idx) => (
            <React.Fragment key={`${key}-${idx}`}>
                {idx > 0 && <span className='poi-kbd-sep'>+</span>}
                <kbd className='poi-kbd'>{key}</kbd>
            </React.Fragment>
        ))}
    </span>
);

const PoiLayersHotkeysBar = ({ observerData, setProperty }: PoiLayersHotkeysBarProps) => {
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
    const undoKeys = [modKey, 'Z'];
    const redoKeys = mac ? ['⇧⌘', 'Z'] : ['Ctrl', 'Y'];

    const isDrawing = drawTool === 'stroke' || drawTool === 'polygon';
    const canFinish = (drawTool === 'polygon' && draftCount >= 3) || (drawTool === 'stroke' && draftCount >= 2);

    return (
        <div id='poi-layers-hotkeys-bar' role='toolbar' aria-label={t('Layers', lang)}>
            {isDrawing ? (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            onClick={() => viewer?.undoPoiEdit?.()}
                        >
                            <span>{t('Undo', lang)}</span>
                            <KbdCombo keys={undoKeys} />
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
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
                            <KbdCombo keys={[dragWord]} />
                        </span>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Snap 15°', lang)}</span>
                            <KbdCombo keys={[shiftKey]} />
                        </span>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Orbit camera', lang)}</span>
                            <KbdCombo keys={[spaceKey]} />
                        </span>
                    </div>

                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />

                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className={`poi-hotkeys-bar-btn${canFinish ? ' accent' : ''}`}
                            disabled={!canFinish}
                            onClick={() => viewer?.finishPoiShape?.()}
                        >
                            <span>{drawTool === 'polygon' ? t('Close Area', lang) : t('Finish Line', lang)}</span>
                            <span className='poi-kbd-alt-pair'>
                                <KbdCombo keys={[rmbKey]} />
                                <span className='poi-kbd-or'>/</span>
                                <KbdCombo keys={[enterKey]} />
                            </span>
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            onClick={() => {
                                if (draftCount > 0) viewer?.cancelPoiShape?.();
                                else setProperty('poi.drawTool', 'none');
                            }}
                        >
                            <span>{t('Cancel', lang)}</span>
                            <KbdCombo keys={['Esc']} />
                        </button>
                    </div>
                </>
            ) : drawTool === 'pin' ? (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Place point', lang)}</span>
                            <KbdCombo keys={[lmbKey]} />
                        </span>
                    </div>
                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            onClick={() => setProperty('poi.drawTool', 'none')}
                        >
                            <span>{t('Exit tool', lang)}</span>
                            <KbdCombo keys={['Esc']} />
                        </button>
                    </div>
                </>
            ) : (
                <>
                    <div className='poi-hotkeys-bar-group'>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            onClick={() => viewer?.undoPoiEdit?.()}
                        >
                            <span>{t('Undo', lang)}</span>
                            <KbdCombo keys={undoKeys} />
                        </button>
                        <button
                            type='button'
                            className='poi-hotkeys-bar-btn'
                            onClick={() => viewer?.redoPoiEdit?.()}
                        >
                            <span>{t('Redo', lang)}</span>
                            <KbdCombo keys={redoKeys} />
                        </button>
                    </div>

                    <div className='poi-hotkeys-bar-sep' aria-hidden='true' />

                    <div className='poi-hotkeys-bar-group'>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Corner / Bézier', lang)}</span>
                            <KbdCombo keys={[shiftKey, clickWord]} />
                        </span>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Box select', lang)}</span>
                            <KbdCombo keys={[shiftKey, dragWord]} />
                        </span>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Break handles', lang)}</span>
                            <KbdCombo keys={[altKey, dragWord]} />
                        </span>
                        <span className='poi-hotkeys-bar-item'>
                            <span>{t('Delete node', lang)}</span>
                            <KbdCombo keys={[delKey]} />
                        </span>
                    </div>
                </>
            )}
        </div>
    );
};

export default PoiLayersHotkeysBar;
