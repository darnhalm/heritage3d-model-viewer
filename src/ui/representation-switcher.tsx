import { Container, Label, SelectInput } from '@playcanvas/pcui/react';
import React from 'react';

import { t } from '../i18n/translations';
import { lodColorCss, lodContrastTextColor } from '../lod-palette';
import type { SceneRepresentation } from '../representations';
import { ObserverData } from '../types';
import { syncSelectInputTooltips } from './components';

type ViewerApi = {
    switchRepresentation?: (id: string) => Promise<void>;
};

type TileStripStats = {
    loading: number;
    queued: number;
    failed: number;
    depthCounts: number[];
};

const parseTileStats = (raw?: string): TileStripStats => {
    try {
        const value = JSON.parse(raw ?? '{}') as Partial<TileStripStats>;
        return {
            loading: Number(value.loading) || 0,
            queued: Number(value.queued) || 0,
            failed: Number(value.failed) || 0,
            depthCounts: Array.isArray(value.depthCounts) ? value.depthCounts.map(count => Number(count) || 0) : []
        };
    } catch {
        return { loading: 0, queued: 0, failed: 0, depthCounts: [] };
    }
};

const parseRepresentations = (raw?: string): SceneRepresentation[] => {
    try {
        const parsed: unknown = JSON.parse(raw ?? '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is SceneRepresentation => !!item && typeof item === 'object' &&
            typeof item.id === 'string' && typeof item.label === 'string' && typeof item.url === 'string');
    } catch {
        return [];
    }
};

const LOD_STRIP_COOKIE = 'h3d_lod_strip';
const LOD_STRIP_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const readLodStripExpandedCookie = (): boolean => {
    try {
        const prefix = `${LOD_STRIP_COOKIE}=`;
        const value = document.cookie.split(';')
        .map(part => part.trim())
        .find(part => part.startsWith(prefix))
        ?.slice(prefix.length);
        return value !== 'compact';
    } catch {
        return true;
    }
};

const writeLodStripExpandedCookie = (expanded: boolean) => {
    try {
        const secureSuffix = window.location.protocol === 'https:' ? '; Secure' : '';
        const value = expanded ? 'expanded' : 'compact';
        document.cookie = `${LOD_STRIP_COOKIE}=${value}; Max-Age=${LOD_STRIP_COOKIE_MAX_AGE}; Path=/; SameSite=Lax${secureSuffix}`;
    } catch {
        // Cookies may be unavailable in sandboxed iframes or strict privacy modes.
    }
};

/**
 * Project model selector, visible only when the scene has alternatives.
 *
 * @param props - Component properties.
 * @param props.observerData - Current viewer state.
 * @returns The overlay selector, or `null` when there are no alternatives.
 */
const RepresentationSwitcher = (props: { observerData: ObserverData }) => {
    const state = props.observerData.scene?.representations;
    const representations = React.useMemo(() => parseRepresentations(state?.list), [state?.list]);
    const options = React.useMemo(() => representations.map(item => ({ v: item.id, t: item.label })), [representations]);
    const tileStats = React.useMemo(() => parseTileStats(props.observerData.scene?.tilesetStats), [props.observerData.scene?.tilesetStats]);
    const selected = state?.loading || state?.selected || representations[0]?.id || '';
    const selectedLabel = representations.find(item => item.id === selected)?.label ?? '';
    const selectRef = React.useRef<SelectInput>(null);
    const [lodExpanded, setLodExpanded] = React.useState<boolean>(() => readLodStripExpandedCookie());

    React.useEffect(() => {
        syncSelectInputTooltips(selectRef.current?.element?.dom as HTMLElement | undefined, selectedLabel);
    }, [options, selectedLabel]);

    if (props.observerData.ui?.embed?.enabled && props.observerData.ui.embed.models === false) return null;
    if (representations.length < 2 && !state?.loading && !state?.error) return null;

    const lang = props.observerData.ui?.language;
    const recording = props.observerData.debug?.tileRecording === true;
    const levels = tileStats.depthCounts
    .map((count, lod) => ({ lod, count }))
    .filter(level => level.count > 0);
    const streaming = !!state?.loading || tileStats.loading > 0 || tileStats.queued > 0;
    const stripActionLabel = lodExpanded ? t('Collapse LOD bar', lang) : t('Expand LOD bar', lang);

    return (
        <Container class='viewport-representation-switcher' aria-label={t('Model representations', lang)}>
            <Label class='viewport-representation-label' text={t('Project model', lang)} />
            {representations.length > 1 && (
                <SelectInput
                    ref={selectRef}
                    class='viewport-representation-select'
                    type='string'
                    options={options}
                    value={selected}
                    enabled={!recording}
                    onChange={(value: unknown) => {
                        if (!recording && typeof value === 'string' && value) {
                            const viewer = (window as Window & { viewer?: ViewerApi }).viewer;
                            viewer?.switchRepresentation?.(value);
                        }
                    }}
                />
            )}
            <button
                type='button'
                className={`viewport-representation-lod-strip${lodExpanded ? ' is-expanded' : ' is-compact'}${streaming ? ' is-streaming' : ''}${tileStats.failed ? ' has-errors' : ''}`}
                aria-expanded={lodExpanded}
                aria-label={`${streaming ? t('Loading model', lang) : t('Done', lang)} — ${stripActionLabel}`}
                title={stripActionLabel}
                onClick={() => {
                    setLodExpanded((prev) => {
                        const next = !prev;
                        writeLodStripExpandedCookie(next);
                        return next;
                    });
                }}
            >
                {levels.length > 0 ? levels.map(({ lod, count }) => (
                    <span
                        key={lod}
                        className='viewport-representation-lod-segment'
                        title={`LOD ${lod}: ${count}`}
                        style={{
                            flexGrow: count,
                            backgroundColor: lodColorCss(lod),
                            color: lodContrastTextColor(lod)
                        }}
                    >
                        {lodExpanded && <span className='viewport-representation-lod-label'>{lod}</span>}
                    </span>
                )) : <span className='viewport-representation-lod-pending' />}
            </button>
            {!!state?.loading && (
                <div className='viewport-representation-status-row' role='status'>
                    <span className='viewport-representation-loader' aria-hidden='true' />
                    <span>{t('Loading model', lang)}</span>
                </div>
            )}
            {!!state?.error && <Label class={['viewport-representation-status', 'is-error']} text={state.error} />}
        </Container>
    );
};

export default React.memo(RepresentationSwitcher, (previous, next) => {
    const a = previous.observerData, b = next.observerData;
    return a.scene?.representations?.list === b.scene?.representations?.list &&
        a.scene?.representations?.selected === b.scene?.representations?.selected &&
        a.scene?.representations?.loading === b.scene?.representations?.loading &&
        a.scene?.representations?.error === b.scene?.representations?.error &&
        a.scene?.tilesetStats === b.scene?.tilesetStats &&
        a.debug?.tileRecording === b.debug?.tileRecording &&
        a.ui?.language === b.ui?.language &&
        a.ui?.embed?.enabled === b.ui?.embed?.enabled && a.ui?.embed?.models === b.ui?.embed?.models;
});
