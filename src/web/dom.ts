/** 极小 DOM 工具集（不引框架：界面逻辑很直白，框架反而是负担）。 */

export type Attrs = Record<string, string | number | boolean | null | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'html') node.innerHTML = String(value);
    else if (key.startsWith('on') && typeof value === 'string') {
      // 由调用方用 on() 绑定真实函数；这里忽略字符串
      continue;
    } else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function on<K extends keyof HTMLElementEventMap>(
  node: EventTarget,
  type: K | string,
  handler: (event: HTMLElementEventMap[K]) => void,
): void {
  node.addEventListener(type, handler as EventListener);
}

export function clear(node: HTMLElement): void {
  node.replaceChildren();
}

/** 允许 null 的子节点集合（原生 replaceChildren 不接受 null）。 */
export function fill(node: HTMLElement, ...children: Array<Node | string | null | undefined | false>): void {
  const nodes: Array<Node | string> = [];
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    nodes.push(child);
  }
  node.replaceChildren(...nodes);
}

export function text(value: string | number | null | undefined): Text {
  return document.createTextNode(value === null || value === undefined ? '' : String(value));
}

export function fmtNumber(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '0';
  if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`;
  return String(Math.round(value));
}

export function fmtTime(ms?: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

export function fmtClock(ms?: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function fmtBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function fmtDuration(ms?: number | null): string {
  if (!ms || ms < 0) return '—';
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  if (minutes < 60) return `${minutes}m${rest}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes - hours * 60}m`;
}

/** 去掉 Markdown 标记，详情预览用。 */
export function stripMarkdown(markdown: string): string {
  return (markdown ?? '')
    .replace(/^```[\s\S]*?^```/gm, '（代码块）')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_`>~]+/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

export function debounce<T extends (...args: never[]) => void>(fn: T, delay = 250): T {
  let timer: number | undefined;
  return ((...args: never[]) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), delay);
  }) as T;
}

/** 事件代理：列表里的按钮不用逐个绑定。 */
export function delegate(
  root: HTMLElement,
  selector: string,
  type: string,
  handler: (element: HTMLElement, event: Event) => void,
): void {
  on(root, type, (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const hit = target.closest(selector);
    if (hit instanceof HTMLElement && root.contains(hit)) handler(hit, event);
  });
}
