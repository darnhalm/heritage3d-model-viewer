import React from 'react';

import { t } from '../../i18n/translations';
import type { ObserverData, SetProperty } from '../../types';
import { MAX_FOCUS_DISTANCE } from '../../viewer/surface-focus';

import { Slider, Toggle } from './index';

export const CloseUpBlurControls = ({ camera, calibrated, lang, setProperty }: {
    camera: ObserverData['camera'];
    calibrated: boolean;
    lang: ObserverData['ui']['language'];
    setProperty: SetProperty;
}) => camera.mode === 'orbit' && (
    <>
        <span title={t('In orbit mode, move more than twice as close to a small detail. Background blur requires a known scale and a distance under 60 cm from the surface.', lang)} style={{ display: 'contents' }}>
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
        {camera.autoDof === true && calibrated && <Slider
            label={t('Activation distance (m)', lang)}
            precision={2}
            min={0.05}
            max={MAX_FOCUS_DISTANCE}
            step={0.05}
            value={camera.dofDistance ?? MAX_FOCUS_DISTANCE}
            setProperty={(value: number) => setProperty('camera.dofDistance', value)} />}
    </>
);
