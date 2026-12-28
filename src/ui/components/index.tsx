import {
    BooleanInput,
    ColorPicker,
    Container,
    Label,
    SelectInput,
    SliderInput,
    VectorInput,
    NumericInput
} from '@playcanvas/pcui/react';
import React from 'react';

import { Option } from '../../types';

type VectorValue = number[];
type ColorValue = number[];
type SelectValue = string | number | boolean | null;

/**
 * Подпись поля в панели.
 *
 * Колонка подписи узкая и длинные названия в ней обрезаются. `title` на обёртке даёт прочитать
 * название целиком: тултип наследуется потомками, а `display: contents` не добавляет коробки и
 * не ломает раскладку — тот же приём, что у кнопок-иконок.
 *
 * @param props - Свойства.
 * @param props.text - Текст подписи.
 * @returns Подпись с всплывающей подсказкой.
 */
const PanelLabel = (props: { text: string }) => (
    <span title={props.text} style={{ display: 'contents' }}>
        <Label class='panel-label' text={props.text} />
    </span>
);

export const Detail = (props: { label: string, value:string|number}) => {
    return <Container class='panel-option'>
        <PanelLabel text={props.label} />
        <Label
            class='panel-value'
            text={String(props.value)}/>
    </Container>;
};

export const Vector = (props: {
    label: string,
    value: VectorValue,
    dimensions: 2 | 3 | 4,
    precision?: number,
    step?: number,
    placeholder?: string[],
    onChange?: (value: number[]) => void,
    enabled?: boolean }) => {

    const input = React.useRef<VectorInput>(null);
    const onChangeRef = React.useRef(props.onChange);
    onChangeRef.current = props.onChange;

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <VectorInput ref={input}
            class='panel-value'
            dimensions={props.dimensions}
            value={props.value}
            precision={props.precision ?? 7}
            step={props.step}
            placeholder={props.placeholder}
            onChange={(value: unknown) => {
                const element = input.current?.element as unknown as { _suppressChange?: boolean };
                if (!element?._suppressChange && Array.isArray(value)) {
                    onChangeRef.current?.(value.map(Number));
                }
            }} />
    </Container>;
};

export const Toggle = (props: {
    label: string,
    enabled?: boolean,
    setProperty: (value: boolean) => void,
    value: boolean }) => {

    const input = React.useRef<BooleanInput>(null);
    const onChange = React.useRef(props.setProperty);
    onChange.current = props.setProperty;

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <BooleanInput ref={input}
            class='panel-value-boolean'
            type='toggle'
            value={props.value}
            onChange={(value: boolean) => {
                // PCUI 5.5 marks React value writes, but BooleanInput still emits change.
                // Do not send a stale React snapshot back into the live observer.
                const element = input.current?.element as unknown as { _suppressChange?: boolean };
                if (!element?._suppressChange) onChange.current(value);
            }} />
    </Container>;
};

export const ToggleColor = (props: {
        label: string,
        booleanValue: boolean,
        setBooleanProperty: (value: boolean) => void,
        colorValue: ColorValue,
        setColorProperty: (value: ColorValue) => void
    }) => {
    return <Container class='panel-option'>
        <PanelLabel text={props.label} />
        <Container class='panel-value'>
            <BooleanInput
                type='toggle'
                value={props.booleanValue}
                onChange={(value: boolean) => props.setBooleanProperty(value)} />
            <ColorPicker
                class='panel-value-toggle-color'
                value={props.colorValue}
                onChange={(value: unknown) => props.setColorProperty(value as ColorValue)} />
        </Container>
    </Container>;
};

export const SelectColor = (props: {
    label: string,
    selectType: 'string' | 'number' | 'boolean',
    selectOptions: Array<Option>,
    selectValue: SelectValue,
    setSelectProperty: (value: SelectValue) => void,
    colorValue: ColorValue,
    setColorProperty: (value: ColorValue) => void }) => {

    return <Container class='panel-option'>
        <PanelLabel text={props.label} />
        <Container class='panel-value'>
            <SelectInput
                class='panel-value-select'
                type={props.selectType}
                options={props.selectOptions}
                value={props.selectValue}
                onChange={(value: unknown) => props.setSelectProperty(value as SelectValue)} />
            <ColorPicker
                class='panel-value-color'
                value={props.colorValue}
                onChange={(value: unknown) => props.setColorProperty(value as ColorValue)} />
        </Container>
    </Container>;
};

export const Slider = (props: {
    label: string,
    value: number,
    setProperty: (value: number) => void,
    precision: number,
    min: number,
    max: number,
    enabled?: boolean
    step?: number }) => {

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <SliderInput
            class='panel-value'
            min={props.min}
            max={props.max}
            sliderMin={props.min}
            sliderMax={props.max}
            precision={props.precision}
            step={props.step ?? 0.01}
            onChange={(value: unknown) => {
                props.setProperty(Number(value));
            }}
            value={props.value}
        />
    </Container>;
};

export const Numeric = (props: {
    label: string,
    value: number,
    setProperty: (value: number) => void,
    min: number,
    max: number,
    enabled?: boolean }) => {

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <NumericInput
            class='panel-value'
            min={props.min}
            max={props.max}
            onChange={(value: unknown) => {
                props.setProperty(Number(value));
            }}
            value={props.value}
        />
    </Container>;
};

export const ColorPickerControl = (props: {
    label: string,
    value: ColorValue,
    setProperty: (value: ColorValue) => void,
    enabled?: boolean,
    hidden?: boolean }) => {

    return <Container class='panel-option' hidden={props.hidden} enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <ColorPicker
            class='panel-value'
            value={props.value}
            onChange={(value: unknown) => props.setProperty(value as ColorValue)} />
    </Container>;
};

export const MorphSlider = (props: {
    value: number,
    setProperty: (value: number) => void,
    name: string,
    precision: number,
    min: number,
    max: number,
    label?: string,
    enabled?: boolean }) => {

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <Label
            class='morph-label'
            flexGrow={'1'}
            flexShrink={'1'}
            text={props.label ? props.label : props.name.substring(0, 1).toUpperCase() + props.name.substring(1, props.name.length)}
            flex />
        <SliderInput
            class='morph-value'
            flexGrow={'0'}
            flexShrink={'0'}
            min={props.min}
            max={props.max}
            sliderMin={props.min}
            sliderMax={props.max}
            precision={props.precision}
            step={0.01}
            onChange={(value: unknown) => {
                props.setProperty(Number(value));
            }}
            value={props.value}
        />
    </Container>;
};

/**
 * Sync native full-text tooltips on a PCUI SelectInput's value box and dropdown option labels.
 *
 * @param root - Root DOM node of the PCUI SelectInput.
 * @param selectedLabel - Full label of the currently selected option.
 */
export const syncSelectInputTooltips = (root: HTMLElement | null | undefined, selectedLabel: string) => {
    if (!root) return;
    const valueContainer = root.querySelector<HTMLElement>('.pcui-select-input-container-value');
    if (valueContainer) valueContainer.title = selectedLabel;
    root.querySelectorAll<HTMLElement>('.pcui-select-input-list > .pcui-label').forEach((item) => {
        item.title = item.textContent ?? '';
    });
};

export const Select = (props: {
    label: string,
    value: SelectValue,
    setProperty: (value: SelectValue) => void,
    type: 'string' | 'number' | 'boolean',
    options: Array<Option>,
    disabledOptions?: Record<string, string>,
    enabled?: boolean,
    selectKey?: string }) => {

    const selectRef = React.useRef<SelectInput>(null);
    // PCUI binds SelectInput.onChange once on mount; keep live props in a ref so dynamic
    // disabledOptions and current value checks never read the initial mount closure.
    const latestRef = React.useRef({
        value: props.value,
        disabledOptions: props.disabledOptions,
        setProperty: props.setProperty
    });
    latestRef.current = {
        value: props.value,
        disabledOptions: props.disabledOptions,
        setProperty: props.setProperty
    };
    const selectedLabel = props.options.find(option => option.v === props.value)?.t ?? '';

    React.useEffect(() => {
        const root = selectRef.current?.element?.dom as HTMLElement | undefined;
        syncSelectInputTooltips(root, selectedLabel);
        if (!root) return;
        root.querySelectorAll<HTMLElement>('.pcui-select-input-list > .pcui-label').forEach((item) => {
            const disabled = !!props.disabledOptions && Object.prototype.hasOwnProperty.call(props.disabledOptions, item.id);
            item.classList.toggle('pcui-disabled', disabled);
            if (disabled) {
                item.setAttribute('aria-disabled', 'true');
                const reason = props.disabledOptions?.[item.id];
                if (reason) item.title = reason;
            } else {
                item.removeAttribute('aria-disabled');
            }
        });
    }, [props.options, props.disabledOptions, selectedLabel]);

    return <Container class='panel-option' enabled={props.enabled ?? true}>
        <PanelLabel text={props.label} />
        <SelectInput
            ref={selectRef}
            key={props.selectKey}
            class='panel-value'
            type={props.type}
            options={props.options}
            value={props.value}
            onChange={(value: unknown) => {
                const input = selectRef.current?.element as unknown as {
                    value?: SelectValue;
                    _suppressChange?: boolean;
                } | undefined;
                if (input?._suppressChange) return;
                const next = value as SelectValue;
                const { disabledOptions, value: currentValue, setProperty } = latestRef.current;
                if (disabledOptions && next !== null && Object.prototype.hasOwnProperty.call(disabledOptions, String(next))) {
                    if (input && input.value !== currentValue) {
                        input._suppressChange = true;
                        try {
                            input.value = currentValue;
                        } finally {
                            input._suppressChange = false;
                        }
                    }
                    return;
                }
                setProperty(next);
            }}
        />
    </Container>;
};

// naked versions

export const NakedSelect = (props: {
    value: SelectValue,
    setProperty: (value: SelectValue) => void,
    width: number,
    type: 'string' | 'number' | 'boolean',
    options: Array<Option>,
    enabled?: boolean,
    id?: string,
    class?: string }) => {

    return <SelectInput
        id={props.id}
        class={props.class}
        width={props.width}
        type={props.type}
        options={props.options}
        enabled={props.enabled ?? true}
        value={props.value}
        onChange={(value: unknown) => {
            props.setProperty(value as SelectValue);
        }}
    />;
};

export const NakedSlider = (props: {
    value: number,
    setProperty: (value: number) => void,
    width?: number,
    precision: number,
    min: number,
    max: number,
    enabled?: boolean,
    id?: string,
    class?: string }) => {

    return <SliderInput
        id={props.id}
        class={props.class}
        width={props.width}
        min={props.min}
        max={props.max}
        sliderMin={props.min}
        sliderMax={props.max}
        precision={props.precision}
        step={0.01}
        enabled={props.enabled ?? true}
        value={props.value}
        onChange={(value: unknown) => {
            props.setProperty(Number(value));
        }}
    />;
};
