import React from 'react';

import { t } from '../../i18n/translations';
import type { ObserverData, SetProperty } from '../../types';

import { Slider, Toggle } from './index';

export const CloseUpBlurControls = ({ camera, lang, setProperty }: {
    camera: ObserverData['camera'];
    lang: ObserverData['ui']['language'];
    setProperty: SetProperty;
}) => (
    <>
        <span title={t('Focus on a surface and move closer to softly blur the background. Walking stays sharp.', lang)} style={{ display: 'contents' }}>
            <Toggle
                label={t('Close-up background blur', lang)}
                value={camera.autoDof === true}
                setProperty={(value: boolean) => setProperty('camera.autoDof', value)} />
        </span>
        {camera.autoDof === true && <Slider
            label={t('Blur strength', lang)}
            precision={2}
            min={0}
            max={1}
            step={0.05}
            value={camera.dofStrength ?? 0.7}
            setProperty={(value: number) => setProperty('camera.dofStrength', value)} />}
        {camera.autoDof === true && <Slider
            label={t('Activation distance (m)', lang)}
            precision={2}
            min={0.05}
            max={5}
            step={0.05}
            value={camera.dofDistance ?? 1}
            setProperty={(value: number) => setProperty('camera.dofDistance', value)} />}
    </>
);
