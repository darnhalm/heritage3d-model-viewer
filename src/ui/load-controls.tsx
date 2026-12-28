import { Container, Button, TextInput } from '@playcanvas/pcui/react';
import React, { useRef, useState } from 'react';

import { t } from '../i18n/translations';
import { File, SetProperty, ObserverData } from '../types';
import { parseAllowedModelUrl } from '../url-policy';

const HERITAGE3D_REPO_URL = 'https://github.com/darnhalm/heritage3d-model-viewer';

const validUrl = (url: string) => parseAllowedModelUrl(url) !== null;

const LoadControls = (props: { observerData: ObserverData; setProperty: SetProperty }) => {
    const [urlValue, setUrlValue] = useState('');
    const [dragOver, setDragOver] = useState(false);
    const urlValueRef = useRef('');
    const inputFile = useRef<HTMLInputElement | null>(null);
    urlValueRef.current = urlValue;
    const urlInputValid = validUrl(urlValue.trim());

    const onLoadButtonClick = () => {
        inputFile.current?.click();
    };

    const onFileSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
        const viewer = window.viewer;
        const files = event.target.files;
        if (viewer && files && files.length > 0) {
            const loadList: Array<File> = [];
            for (let i = 0; i < files.length; ++i) {
                const file = files[i];
                loadList.push({
                    url: URL.createObjectURL(file),
                    filename: file.name,
                    sizeBytes: file.size,
                    blob: file
                });
            }
            viewer.loadFiles(loadList);
        }
        event.target.value = '';
    };

    const onUrlSelected = () => {
        const viewer = window.viewer;
        const value = urlValueRef.current.trim();
        if (!viewer || !validUrl(value)) return;
        try {
            const url = new URL(value);
            const filename = url.pathname.split('/').pop() || 'model';
            const hasExtension = !!filename.split('.').splice(1).pop();
            viewer.loadFiles([{
                url: value,
                filename: filename + (hasExtension ? '' : '.glb')
            }]);
        } catch {
            // validUrl already validates URLs; this is a runtime safety guard.
        }
    };

    const lang = props.observerData?.ui?.language;
    return (
        <div id='load-controls'>
            <Container class='load-button-panel' enabled flex>
                <div className='load-header'>
                    <div className='load-brand'>
                        <div className='load-brand-badge' aria-hidden='true'>
                            <svg width='19' height='19' viewBox='235 0 22 20' fill='none'>
                                <path
                                    d='M254.4,17.3L254.4,10.7C254.5,10.6 254.6,10.4 254.6,10.2C254.6,10 254.5,9.8 254.4,9.7L254.4,7.1C254.6,7 254.8,6.8 254.8,6.5C254.8,6.2 254.7,6 254.4,5.9L254.4,5.2C254.6,5.2 254.8,5.1 254.9,4.9C255,4.7 255,4.6 255,4.3L255,4C255,3.8 255,3.6 254.9,3.4C254.8,3.2 254.6,3.1 254.4,3.1L254.4,2.4C254.6,2.3 254.8,2.1 254.8,1.8C254.8,1.4 254.5,1.1 254.1,1.1L237.6,1.1C237.2,1.1 236.9,1.4 236.9,1.8C236.9,2.1 237,2.3 237.3,2.4L237.3,3.2C237.1,3.2 236.9,3.3 236.8,3.5C236.7,3.7 236.7,3.8 236.7,4.1L236.7,4.4C236.7,4.6 236.7,4.8 236.8,5C236.9,5.2 237.1,5.3 237.3,5.3L237.3,6C237.1,6.1 236.9,6.3 236.9,6.6C236.9,6.9 237,7.1 237.3,7.2L237.3,9.8C237.2,9.9 237.1,10.1 237.1,10.3C237.1,10.5 237.2,10.7 237.3,10.8L237.3,17.4C236.9,17.4 236.7,17.7 236.7,18.1C236.7,18.5 237,18.8 237.4,18.8L244,18.8C244.4,18.8 244.7,18.5 244.7,18.1C244.7,17.7 244.4,17.4 244,17.4L244,10.8C244.2,10.7 244.3,10.5 244.3,10.3C244.3,10.1 244.2,9.9 244.1,9.8C244.3,8.9 245.1,8.3 246,8.3C246.9,8.3 247.7,8.9 247.9,9.8C247.8,9.9 247.7,10.1 247.7,10.3C247.7,10.5 247.8,10.7 248,10.8L248,17.4C247.6,17.4 247.3,17.7 247.3,18.1C247.3,18.5 247.6,18.8 248,18.8L254.6,18.8C255,18.8 255.3,18.5 255.3,18.1C255,17.6 254.7,17.3 254.4,17.3ZM241.5,17.3L238.6,17.3L238.6,16.1L241.5,16.1L241.5,17.3ZM241.5,14.8L238.6,14.8L238.6,10.8L241.5,10.8L241.5,14.8ZM241.5,9.5L238.6,9.5L238.6,7.2L241.5,7.2L241.5,9.5ZM253.1,17.3L250.2,17.3L250.2,16.1L253.1,16.1L253.1,17.3ZM253.1,14.8L250.2,14.8L250.2,10.8L253.1,10.8L253.1,14.8ZM253.1,9.5L250.2,9.5L250.2,7.2L253.1,7.2L253.1,9.5ZM253.1,5.8L238.6,5.8L238.6,5.1L253.1,5.1L253.1,5.8ZM253.2,3.2L238.7,3.2L238.7,2.5L253.2,2.5L253.2,3.2Z'
                                    fill='currentColor'
                                />
                            </svg>
                        </div>
                        <div className='load-brand-text'>
                            <div className='load-brand-title'>HERITAGE3D</div>
                            <div className='load-brand-sub'>3D Viewer · v1.0</div>
                        </div>
                    </div>
                    <a
                        className='load-github-link'
                        href={HERITAGE3D_REPO_URL}
                        target='_blank'
                        rel='noopener noreferrer'
                        title='GitHub · HERITAGE3D Viewer'
                        aria-label='GitHub'
                    >
                        <svg width='16' height='16' viewBox='0 0 24 24' fill='currentColor' aria-hidden='true'>
                            <path d='M12 .5a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.04c-3.34.73-4.04-1.61-4.04-1.61-.55-1.38-1.33-1.75-1.33-1.75-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.49.99.11-.78.42-1.3.76-1.6-2.66-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.66.24 2.88.12 3.18.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.63-5.48 5.92.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .5Z' />
                        </svg>
                    </a>
                </div>

                <input
                    type='file'
                    id='file'
                    accept='.glb,.gltf,.ply,.sog,.spz,.json,.3tz,.3dtiles.zip,.tif,.tiff,.geotiff,.hdr,.env'
                    multiple
                    onChange={onFileSelected}
                    ref={inputFile}
                    style={{ display: 'none' }}
                />

                <div
                    id='drag-drop'
                    role='button'
                    tabIndex={0}
                    className={dragOver ? 'is-drag-over' : undefined}
                    onClick={onLoadButtonClick}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onLoadButtonClick();
                        }
                    }}
                    onDragEnter={() => setDragOver(true)}
                    onDragOver={() => setDragOver(true)}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={() => setDragOver(false)}
                >
                    <div className='load-drop-icon' aria-hidden='true'>
                        <svg width='19' height='19' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='1.8' strokeLinecap='round' strokeLinejoin='round'>
                            <path d='M12 15V4' />
                            <path d='m7.5 8.5 4.5-4.5 4.5 4.5' />
                            <path d='M4 15.5v2A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-2' />
                        </svg>
                    </div>
                    <span className='desktop load-drop-title'>{t('Drop files or click to browse', lang)}</span>
                    <span className='mobile load-drop-title'>{t('Click to open files', lang)}</span>
                    <span className='load-drop-formats'>.glb · .gltf · .3tz · .ply · .sog · .spz · .tif · .json</span>
                </div>

                <div className='load-divider' id='or-text'>
                    <span className='load-divider-line' />
                    <span className='load-divider-label'>{t('or by URL', lang)}</span>
                    <span className='load-divider-line' />
                </div>

                <div
                    className='load-url-row'
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' && urlInputValid) {
                            event.preventDefault();
                            onUrlSelected();
                        }
                    }}
                >
                    <TextInput
                        id='glb-url-input'
                        class={['load-url-input', ...(urlValue ? ['has-value'] : [])]}
                        placeholder={urlValue ? '' : t('Enter model URL or public Geoscan link', lang)}
                        keyChange
                        value={urlValue}
                        onChange={(value: string) => setUrlValue(value ?? '')}
                    />
                    <Button
                        id='glb-url-button'
                        class={['load-url-submit', ...(urlInputValid ? ['is-ready'] : [])]}
                        text={t('Open', lang)}
                        enabled={urlInputValid}
                        onClick={onUrlSelected}
                    />
                </div>
            </Container>
        </div>
    );
};

export default LoadControls;
