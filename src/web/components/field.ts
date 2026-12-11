/**
 * 表单字段构建器。
 *
 * 每个构建器都返回 `{ root, input }`：**root 供一次性挂载，input 供后续 patch 值**，
 * 这样表单不需要在每次状态变化时整块重建（重建会丢焦点、丢滚动位置，也很浪费）。
 */
import { el, on } from '../dom.js';

export interface FieldHandle<T extends HTMLElement> {
  root: HTMLElement;
  input: T;
  /** 只在值真的变了才写 DOM（避免打断输入法/光标）。 */
  setValue: (value: string | number | null | undefined) => void;
  setDisabled: (disabled: boolean) => void;
  setHint: (html: string) => void;
}

function hintNode(html?: string): HTMLElement | null {
  return html ? el('span', { class: 'hint', html }) : null;
}

function withHint(root: HTMLElement, handle: Omit<FieldHandle<HTMLElement>, 'setHint'>, hint?: HTMLElement | null) {
  let hintEl = hint;
  const api: FieldHandle<HTMLElement> = {
    ...handle,
    setHint: (html: string) => {
      if (!hintEl) {
        hintEl = el('span', { class: 'hint', html });
        root.append(hintEl);
        return;
      }
      hintEl.innerHTML = html;
    },
  };
  return api;
}

export interface FieldOptions {
  label?: string;
  hint?: string;
  placeholder?: string;
  value?: string | number | null;
  field?: string;
  type?: string;
  disabled?: boolean;
  width?: string;
  onChange?: (value: string) => void;
}

export function textField(options: FieldOptions = {}): FieldHandle<HTMLInputElement> {
  const input = el('input', {
    class: options.width ? 'input sm' : 'input',
    type: options.type ?? 'text',
    value: options.value === null || options.value === undefined ? '' : String(options.value),
    placeholder: options.placeholder,
    'data-field': options.field,
    disabled: options.disabled,
    style: options.width ? `width:${options.width}` : undefined,
  }) as HTMLInputElement;

  if (options.onChange) {
    // text 用 input（实时），number 用 change（等失去焦点，避免打字过程被打断）
    on(input, options.type === 'number' ? 'change' : 'input', () => options.onChange?.(input.value));
  }

  const root = el('div', { class: 'field' });
  if (options.label) root.append(el('label', {}, options.label));
  root.append(input);
  const handle = {
    root,
    input,
    setValue: (value: string | number | null | undefined) => {
      const next = value === null || value === undefined ? '' : String(value);
      if (input.value === next && input.getAttribute('value') === next) return;
      input.value = next;
      input.setAttribute('value', next);
    },
    setDisabled: (disabled: boolean) => {
      input.disabled = disabled;
      if (disabled) input.setAttribute('disabled', '');
      else input.removeAttribute('disabled');
    },
  };
  return withHint(root, handle, hintNode(options.hint)) as FieldHandle<HTMLInputElement>;
}

export interface SelectOption {
  value: string;
  label: string;
}

export function selectField(
  options: SelectOption[],
  config: Omit<FieldOptions, 'type' | 'placeholder'> & { selected?: string },
): FieldHandle<HTMLSelectElement> {
  const select = el(
    'select',
    { class: 'select sm', 'data-field': config.field, disabled: config.disabled },
    ...options.map((option) =>
      el('option', { value: option.value, selected: option.value === config.selected }, option.label),
    ),
  ) as HTMLSelectElement;

  if (config.onChange) on(select, 'change', () => config.onChange?.(select.value));

  const root = el('div', { class: 'field' });
  if (config.label) root.append(el('label', {}, config.label));
  root.append(select);
  const handle = {
    root,
    input: select,
    setValue: (value: string | number | null | undefined) => {
      const next = value === null || value === undefined ? '' : String(value);
      if (select.value === next) return;
      select.value = next;
    },
    setDisabled: (disabled: boolean) => {
      select.disabled = disabled;
      if (disabled) select.setAttribute('disabled', '');
      else select.removeAttribute('disabled');
    },
  };
  return withHint(root, handle, hintNode(config.hint)) as FieldHandle<HTMLSelectElement>;
}

export function checkboxField(label: string, checked: boolean, onChange: (checked: boolean) => void): FieldHandle<HTMLInputElement> {
  const input = el('input', { type: 'checkbox', checked: checked ? true : undefined }) as HTMLInputElement;
  on(input, 'change', () => onChange(input.checked));
  const root = el('label', { class: 'switch' }, input, label);
  return {
    root,
    input,
    setValue: (value) => {
      const on_ = Boolean(value);
      if (input.checked === on_) return;
      input.checked = on_;
    },
    setDisabled: (disabled: boolean) => {
      input.disabled = disabled;
    },
    setHint: () => undefined,
  };
}

/** 一行的容器（带标签的只读信息，用于「识别结果」这类展示）。 */
export function infoRow(label: string, value: string): HTMLElement {
  return el('div', { class: 'field' }, el('label', {}, label), el('span', { class: 'mono small' }, value));
}
