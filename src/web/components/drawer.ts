/**
 * 右侧抽屉（通用组件）。
 *
 * 任务配置从「页面下方常驻卡片」改成「从右侧滑出的抽屉」，原因：
 * - 任务列表占满视野后，下方卡片会被挤到看不见的地方（用户以为没反应）；
 * - 抽屉有自己的标题/底部操作条与内部滚动，长表单不会把页面顶高。
 *
 * 设计要点（都是踩过坑才这么写的）：
 * - **不依赖 body 的样式**：挂到调用方给的元素上，`position: fixed` 自己撑满视口，
 *   这样单测的 DOM 桩也能跑；
 * - 只有 `open` 时才插入 DOM，关闭后整棵子树移除（不残留监听、不留隐藏节点）；
 * - ESC 与点遮罩关闭，关闭后焦点回到打开它的元素；
 * - 尊重 `prefers-reduced-motion`，并且动画只用 opacity/transform（不触发布局）；
 * - `onClose` 交给调用方决定「关掉要不要丢草稿」，组件不持有业务状态。
 */
import { el, fill, on } from '../dom.js';

export interface DrawerOptions {
  /** 关闭时回调（ESC / 遮罩 / 关闭按钮都会走这里）。 */
  onClose?: () => void;
  /** 无障碍标签，默认用标题。 */
  label?: string;
}

export interface DrawerHandle {
  /** 打开并渲染内容；重复 open 会原地替换内容而不是叠加。 */
  open(config: { title: string; subtitle?: string; body: HTMLElement; footer?: HTMLElement[] }): void;
  /** 只换正文（例如识别后更新表单上部），不重建抽屉骨架。 */
  setBody(body: HTMLElement): void;
  setFooter(buttons: HTMLElement[]): void;
  setTitle(title: string, subtitle?: string): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

export function createDrawer(host: HTMLElement, options: DrawerOptions = {}): DrawerHandle {
  let overlay: HTMLElement | null = null;
  let panel: HTMLElement | null = null;
  let bodyHost: HTMLElement | null = null;
  let footerHost: HTMLElement | null = null;
  let titleNode: HTMLElement | null = null;
  let subtitleNode: HTMLElement | null = null;
  let lastFocused: HTMLElement | null = null;
  let keyHandler: ((event: KeyboardEvent) => void) | null = null;

  function detach(): void {
    if (keyHandler) {
      // 最小 DOM（单测桩）可能没有 removeEventListener；有就解绑，没有也不影响正确性
      document.removeEventListener?.('keydown', keyHandler);
      keyHandler = null;
    }
    overlay?.remove();
    overlay = null;
    panel = null;
    bodyHost = null;
    footerHost = null;
    titleNode = null;
    subtitleNode = null;
  }

  function open(config: {
    title: string;
    subtitle?: string;
    body: HTMLElement;
    footer?: HTMLElement[];
  }): void {
    if (!overlay) {
      lastFocused = (document.activeElement as HTMLElement | null) ?? null;

      titleNode = el('h2', { class: 'drawer-title' }, config.title);
      subtitleNode = el('p', { class: 'drawer-subtitle' }, config.subtitle ?? '');
      bodyHost = el('div', { class: 'drawer-body' });
      footerHost = el('div', { class: 'drawer-footer' });

      const closeButton = el('button', { class: 'btn sm ghost drawer-close', type: 'button', 'aria-label': '关闭' });
      closeButton.textContent = '×';
      on(closeButton, 'click', () => requestClose());

      panel = el(
        'aside',
        {
          class: 'drawer-panel',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': options.label ?? config.title,
          'data-drawer': 'panel',
        },
        el(
          'header',
          { class: 'drawer-head' },
          el('div', { class: 'drawer-heading' }, titleNode, subtitleNode),
          closeButton,
        ),
        bodyHost,
        footerHost,
      );

      overlay = el('div', { class: 'drawer-overlay', 'data-drawer': 'overlay' }, panel);
      // 点遮罩关闭；点面板内部不关（stopPropagation 会挡掉语义，这里用 target 判断更稳）
      on(overlay, 'mousedown', (event) => {
        if (event.target === overlay) requestClose();
      });

      keyHandler = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          requestClose();
        }
      };
      document.addEventListener('keydown', keyHandler);
      host.append(overlay);
    }

    if (titleNode) titleNode.textContent = config.title;
    if (subtitleNode) {
      subtitleNode.textContent = config.subtitle ?? '';
      subtitleNode.style.display = config.subtitle ? '' : 'none';
    }
    if (bodyHost) fill(bodyHost, config.body);
    if (footerHost) fill(footerHost, ...(config.footer ?? []));
  }

  function requestClose(): void {
    close();
    options.onClose?.();
  }

  function close(): void {
    if (!overlay) return;
    detach();
    lastFocused?.focus?.();
  }

  return {
    open,
    setBody(body) {
      if (bodyHost) fill(bodyHost, body);
    },
    setFooter(buttons) {
      if (footerHost) fill(footerHost, ...buttons);
    },
    setTitle(title, subtitle) {
      if (titleNode) titleNode.textContent = title;
      if (subtitleNode) {
        subtitleNode.textContent = subtitle ?? '';
        subtitleNode.style.display = subtitle ? '' : 'none';
      }
    },
    close,
    isOpen: () => Boolean(overlay),
    destroy: () => close(),
  };
}
