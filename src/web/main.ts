/**
 * 前端入口：应用骨架 + 路由 + SSE 接线。
 *
 * 没有框架：五个页面都是「挂载一个 DOM 子树 + 状态变化时更新」的简单对象，
 * 比引入 React/Vue 更省内存，也更容易保证日志列表的渲染性能。
 */
import { api, subscribeEvents } from './api.js';
import { el, on } from './dom.js';
import { store, type AppState } from './store.js';
import { mountTasksView } from './views/tasks/index.js';
import { mountLogsView } from './views/logs.js';
import { mountDataView } from './views/data.js';
import { mountOutputsView } from './views/outputs.js';
import { mountSettingsView } from './views/settings.js';

export interface ViewInstance {
  root: HTMLElement;
  update(state: AppState): void;
  destroy?(): void;
}

export interface ViewContext {
  toast(message: string, level?: 'info' | 'warn' | 'error'): void;
  navigate(route: string): void;
  refresh(): Promise<void>;
}

type RouteId = 'tasks' | 'logs' | 'data' | 'outputs' | 'settings';

const ROUTES: Array<{ id: RouteId; label: string; hint: string }> = [
  { id: 'tasks', label: '任务管理', hint: '填链接、选参数、开始抓取' },
  { id: 'logs', label: '运行日志', hint: '结构化日志、阶段进度、诊断导出' },
  { id: 'data', label: '数据浏览', hint: '看抓到的内容、手改分类' },
  { id: 'outputs', label: '输出历史', hint: '历次生成的 Markdown / HTML / EPUB' },
  { id: 'settings', label: '设置', hint: '引擎、Python、浏览器与目录' },
];

const FACTORIES: Record<RouteId, (ctx: ViewContext) => ViewInstance> = {
  tasks: mountTasksView,
  logs: mountLogsView,
  data: mountDataView,
  outputs: mountOutputsView,
  settings: mountSettingsView,
};

class App {
  private current?: { id: RouteId; instance: ViewInstance };
  private main: HTMLElement;
  private navItems = new Map<RouteId, HTMLElement>();
  private connectionDot: HTMLElement;
  private activeLabel: HTMLElement;
  private toastRoot: HTMLElement;

  constructor() {
    this.toastRoot = document.getElementById('toast-root') as HTMLElement;
    this.connectionDot = el('span', { class: 'dot' });
    this.activeLabel = el('span', { class: 'small muted' }, '');

    const sidebar = el('nav', { class: 'sidebar' });
    for (const route of ROUTES) {
      const item = el(
        'a',
        { class: 'nav-item', href: `#/${route.id}`, 'data-route': route.id },
        el('span', {}, route.label),
      );
      this.navItems.set(route.id, item);
      sidebar.append(item);
    }
    sidebar.append(
      el('div', { class: 'nav-hint' }, '快捷方式：任务页填链接 → 识别 → 开始；日志页可导出诊断信息。'),
    );

    const topbar = el(
      'header',
      { class: 'topbar' },
      el('div', { class: 'brand' }, '知乎文集工作台', el('small', {}, 'zhihu-studio')),
      this.activeLabel,
      el('div', { class: 'spacer' }),
      el('div', { class: 'status' }, this.connectionDot, el('span', { id: 'conn-label' }, '连接中…')),
      buildTopButton('打开输出目录', () => this.openOutputDir()),
    );

    this.main = el('main', { class: 'main' });
    const app = el('div', { class: 'app' }, topbar, el('div', { class: 'app-body' }, sidebar, this.main));
    const root = document.getElementById('app') as HTMLElement;
    root.replaceChildren(app);

    on(window, 'hashchange', () => this.renderRoute());
  }

  private ctx: ViewContext = {
    toast: (message, level = 'info') => this.toast(message, level),
    navigate: (route) => {
      window.location.hash = `#/${route}`;
    },
    refresh: async () => {
      await this.refreshAll();
    },
  };

  async start(): Promise<void> {
    await this.refreshAll();
    this.renderRoute();
    this.connectEvents();
    // 页面隐藏时暂停 SSE 之外的定时器；回头可见时补一次全量刷新
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void this.refreshAll();
    });
  }

  private async refreshAll(): Promise<void> {
    try {
      const [info, tasks] = await Promise.all([api.info(), api.tasks()]);
      store.setInfo(info);
      store.setTasks(tasks);
      document.documentElement.dataset.theme = info.settings.theme ?? 'light';
    } catch (error) {
      this.toast(`初始化失败：${(error as Error).message}`, 'error');
    }
  }

  private connectEvents(): void {
    subscribeEvents(
      {
        onStatus: (connected) => {
          store.setConnected(connected);
          this.updateConnection();
        },
        onLog: (entries) => store.appendLogs(entries),
        onState: (snapshot) => store.setTasks(snapshot),
        onProgress: (payload) => {
          if (payload?.progress) store.setProgress(payload.taskId, payload.progress);
        },
        onToast: (payload) => this.toast(payload.message, payload.level as 'info' | 'warn' | 'error'),
      },
      store.state.lastSeq,
    );
    store.subscribe(() => this.updateConnection());
  }

  private updateConnection(): void {
    const connected = store.state.connected;
    this.connectionDot.classList.toggle('on', connected);
    const label = document.getElementById('conn-label');
    if (label) label.textContent = connected ? '已连接' : '重连中…';
    const active = store.state.tasks.activeRun;
    this.activeLabel.textContent = active
      ? `运行中：${store.taskConfig(active.taskId)?.target ?? active.taskId}`
      : '';
  }

  private renderRoute(): void {
    const hash = window.location.hash.replace(/^#\/?/, '');
    const id = (ROUTES.find((route) => route.id === hash)?.id ?? 'tasks') as RouteId;
    if (this.current?.id === id) {
      this.current.instance.update(store.state);
      return;
    }
    this.current?.instance.destroy?.();
    const factory = FACTORIES[id];
    const instance = factory(this.ctx);
    this.main.replaceChildren(instance.root);
    this.current = { id, instance };
    for (const [routeId, item] of this.navItems) item.classList.toggle('active', routeId === id);
    instance.update(store.state);
    store.subscribe((state) => {
      if (this.current?.instance === instance) instance.update(state);
    });
  }

  toast(message: string, level: 'info' | 'warn' | 'error' = 'info', timeout = 4200): void {
    const node = el('div', { class: `toast ${level === 'info' ? '' : level}` }, message);
    this.toastRoot.append(node);
    window.setTimeout(() => node.remove(), timeout);
  }

  private async openOutputDir(): Promise<void> {
    const outputDir = store.state.info?.outputDir;
    if (!outputDir) return;
    try {
      await api.openPath(outputDir);
    } catch (error) {
      this.toast(`打开失败：${(error as Error).message}`, 'error');
    }
  }
}

function buildTopButton(label: string, handler: () => void): HTMLElement {
  const button = el('button', { class: 'btn sm' }, label);
  on(button, 'click', handler);
  return button;
}

void (async () => {
  const app = new App();
  await app.start();
  // 调试用：控制台能看到状态
  (window as unknown as { __studio: unknown }).__studio = { store };
})();
