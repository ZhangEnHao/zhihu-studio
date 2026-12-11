/**
 * 极简 DOM 桩：用来在 Node 里跑一遍界面代码（冒烟）。
 *
 * 目的不是测布局，而是确保「视图能挂载、状态更新不抛异常、事件处理接线正确」——
 * 手写 DOM 的界面最容易栽在这类运行时错误上，而这恰恰是 TypeScript 查不出来的。
 */
export class StubEvent {
  type: string;
  target: StubElement | null = null;
  defaultPrevented = false;

  constructor(type: string) {
    this.type = type;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

export class StubNode {
  parent: StubElement | null = null;
}

export class StubTextNode extends StubNode {
  readonly nodeType = 3;
  textContent: string;

  constructor(value: string) {
    super();
    this.textContent = value;
  }
}

export class StubElement extends StubNode {
  readonly nodeType = 1;
  readonly tagName: string;
  children: Array<StubElement | StubTextNode> = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  listeners = new Map<string, Array<(event: StubEvent) => void>>();

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
  }

  get classList() {
    const self = this;
    return {
      add: (name: string) => self.setClassName(`${self.className} ${name}`),
      remove: (name: string) => self.setClassName(self.className.split(/\s+/).filter((item) => item !== name).join(' ')),
      toggle: (name: string, force?: boolean) => {
        const has = self.className.split(/\s+/).includes(name);
        const next = force ?? !has;
        if (next) self.classList.add(name);
        else self.classList.remove(name);
      },
      contains: (name: string) => self.className.split(/\s+/).includes(name),
    };
  }

  private setClassName(value: string): void {
    const cleaned = value.split(/\s+/).filter(Boolean).join(' ');
    if (cleaned) this.attributes.set('class', cleaned);
    else this.attributes.delete('class');
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.setClassName(value);
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }

  set id(value: string) {
    this.attributes.set('id', value);
  }

  get textContent(): string {
    return this.children.map((child) => (child instanceof StubTextNode ? child.textContent : child.textContent)).join('');
  }

  set textContent(value: string) {
    this.children = [new StubTextNode(String(value))];
    for (const child of this.children) child.parent = this;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  append(...nodes: Array<StubElement | StubTextNode | string>): void {
    for (const node of nodes) {
      const child = typeof node === 'string' ? new StubTextNode(node) : node;
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes: Array<StubElement | StubTextNode | string>): void {
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  addEventListener(type: string, handler: (event: StubEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, handler: (event: StubEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((candidate) => candidate !== handler),
    );
  }

  /** 触发事件（冒烟测试里手动派发）。 */
  fire(type: string): void {
    const event = new StubEvent(type);
    event.target = this;
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; height: number; width: number } {
    return { top: 0, bottom: this.clientHeight, left: 0, right: 0, height: this.clientHeight, width: 0 };
  }

  querySelector(selector: string): StubElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): StubElement[] {
    const matcher = compileSelector(selector);
    const out: StubElement[] = [];
    const walk = (node: StubElement): void => {
      for (const child of node.children) {
        if (child instanceof StubElement) {
          if (matcher(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  closest(selector: string): StubElement | null {
    const matcher = compileSelector(selector);
    let node: StubElement | null = this;
    while (node) {
      if (matcher(node)) return node;
      node = node.parent;
    }
    return null;
  }

  contains(other: StubElement): boolean {
    if (this === other) return true;
    return this.children.some((child) => child instanceof StubElement && child.contains(other));
  }
}

/** 支持 .class / tag / [attr="value"] 以及空格分隔的后代选择器。 */
function compileSelector(selector: string): (element: StubElement) => boolean {
  const groups = selector
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((group) =>
      group
        .split(/(?=[.#\[])/)
        .filter(Boolean)
        .map((part) => {
          if (part.startsWith('.')) return { kind: 'class' as const, value: part.slice(1) };
          if (part.startsWith('[')) {
            const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
            if (!match) return null;
            return { kind: 'attr' as const, name: match[1] as string, value: match[2] };
          }
          return { kind: 'tag' as const, value: part.toUpperCase() };
        })
        .filter((part): part is NonNullable<typeof part> => part !== null),
    );

  const matchesGroup = (element: StubElement, group: Array<{ kind: string; value?: string; name?: string }>): boolean =>
    group.every((part) => {
      if (part.kind === 'tag') return element.tagName === part.value;
      if (part.kind === 'class') return element.className.split(/\s+/).includes(part.value as string);
      const actual = element.attributes.get(part.name as string);
      return part.value === undefined ? actual !== undefined : actual === part.value;
    });

  /** 后代选择器：从右往左找祖先。 */
  const matchesChain = (element: StubElement, index: number): boolean => {
    const group = groups[index] as Array<{ kind: string; value?: string; name?: string }>;
    if (!matchesGroup(element, group)) return false;
    if (index === 0) return true;
    let ancestor = element.parent;
    while (ancestor) {
      if (matchesChain(ancestor, index - 1)) return true;
      ancestor = ancestor.parent;
    }
    return false;
  };

  return (element: StubElement): boolean => matchesChain(element, groups.length - 1);
}

export class StubDocument {
  private elements = new Map<string, StubElement>();
  documentElement = new StubElement('html');
  body = new StubElement('body');
  hidden = false;

  createElement(tag: string): StubElement {
    return new StubElement(tag);
  }

  createTextNode(value: string): StubTextNode {
    return new StubTextNode(value);
  }

  getElementById(id: string): StubElement | null {
    const existing = this.elements.get(id);
    if (existing) return existing;
    const found = this.documentElement.querySelectorAll(`[id="${id}"]`)[0] ?? this.body.querySelectorAll(`[id="${id}"]`)[0];
    if (found) {
      this.elements.set(id, found);
      return found;
    }
    return null;
  }

  registerMountPoint(id: string): StubElement {
    const element = new StubElement('div');
    element.id = id;
    this.body.append(element);
    this.elements.set(id, element);
    return element;
  }

  addEventListener(): void {
    /* 忽略 */
  }
}

export interface InstalledStub {
  document: StubDocument;
  /** 还原被污染的全局（同一进程里跑多个测试文件时必须还原）。 */
  restore: () => void;
}

/** 把桩装到全局，返回句柄。 */
export function installDomStub(): InstalledStub {
  const globalAny = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const keys = ['document', 'window', 'HTMLElement', 'Element', 'Node', 'Event', 'fetch', 'requestAnimationFrame', 'cancelAnimationFrame', 'location', '__studio'];
  for (const key of keys) saved.set(key, globalAny[key]);

  const document = new StubDocument();
  globalAny.document = document;
  globalAny.window = globalThis;
  globalAny.HTMLElement = StubElement;
  globalAny.Element = StubElement;
  globalAny.Node = StubNode;
  globalAny.Event = StubEvent;
  globalAny.requestAnimationFrame = (callback: () => void) => {
    setTimeout(callback, 0);
    return 1;
  };
  globalAny.cancelAnimationFrame = () => undefined;
  globalAny.location = { hash: '#/tasks', href: 'http://127.0.0.1/', search: '' };

  return {
    document,
    restore: () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete globalAny[key];
        else globalAny[key] = value;
      }
    },
  };
}

/** 把 element 注册成 HTMLElement 以便 instanceof 判断通过。 */
export function asElement(node: unknown): StubElement {
  if (!(node instanceof StubElement)) throw new Error('不是元素');
  return node;
}
