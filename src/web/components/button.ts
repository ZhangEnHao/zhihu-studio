/**
 * 按钮：全站唯一的构建入口。
 *
 * 之前 data / outputs / settings / tasks 各自复制了一份同名的 buildButton，
 * 样式变体（primary / danger / ghost / xs）散落四份；收成一处后，
 * 新增变体只改这里，界面不会出现「有的页面按钮样式不一样」。
 */
import { el, on } from '../dom.js';

export type ButtonVariant = 'primary' | 'danger' | 'ghost' | 'xs' | 'sm' | '';

export interface ButtonOptions {
  variant?: ButtonVariant;
  title?: string;
  /** 禁用态（例如任务运行中不允许编辑）。 */
  disabled?: boolean;
  onClick?: () => void | Promise<void>;
}

export function createButton(label: string, options: ButtonOptions = {}): HTMLButtonElement {
  const variant = options.variant ?? '';
  const size = variant === 'xs' ? 'xs' : 'sm';
  const classes = ['btn', size];
  if (variant === 'primary' || variant === 'danger' || variant === 'ghost') classes.push(variant);

  const button = el('button', {
    class: classes.join(' '),
    title: options.title,
    disabled: options.disabled,
    type: 'button',
  }) as HTMLButtonElement;
  button.textContent = label;

  const handler = options.onClick;
  if (handler) {
    on(button, 'click', (event) => {
      event.preventDefault();
      if (button.disabled) return;
      void handler();
    });
  }
  return button;
}

/** 便于渐进替换：旧的 `buildButton(label, variant, handler)` 写法仍可用。 */
export function buildButton(label: string, variant: string, handler: () => void | Promise<void>): HTMLButtonElement {
  return createButton(label, { variant: variant as ButtonVariant, onClick: handler });
}
