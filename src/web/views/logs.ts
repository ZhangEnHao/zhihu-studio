/**
 * 运行日志页：阶段进度条 + 结构化日志控制台。
 *
 * 布局是 `.view-logs`（grid: 自动行 + 1fr 行），控制台自己再拆成
 * 工具栏 / 列表 / 详情三行——所以日志再多也不会把页面撑高，工具栏永远可见。
 */
import type { LogLevel } from '../../shared/contracts.js';
import { api } from '../api.js';
import { el } from '../dom.js';
import { store, type AppState, type LogFilter } from '../store.js';
import { LogConsole } from '../components/logconsole.js';
import type { ViewContext, ViewInstance } from '../main.js';

const STAGE_LABEL: Record<string, string> = {
  config: '配置',
  resolve: '识别',
  list: '清单',
  detail: '正文',
  comments: '评论',
  dedupe: '除重',
  classify: '分类',
  order: '排序',
  cover: '封面',
  render: '排版',
  epub: 'EPUB',
  report: '收尾',
};

export function mountLogsView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view view-logs' });
  const summary = el('div', { class: 'card tight' });
  const console = new LogConsole(store.state.filter, {
    onClear: async () => {
      try {
        await api.clearLogs();
        store.resetLogs();
        console.setEntries([]);
        ctx.toast('日志显示已清空（磁盘文件保留）', 'info');
      } catch (error) {
        ctx.toast((error as Error).message, 'error');
      }
    },
    onDiagnostics: async () => {
      try {
        const result = await api.diagnostics();
        ctx.toast(`诊断信息已导出：${result.path}`, 'info');
      } catch (error) {
        ctx.toast((error as Error).message, 'error');
      }
    },
    onOpenOutputDir: async () => {
      const dir = store.state.info?.outputDir;
      if (!dir) return;
      try {
        await api.openPath(dir);
      } catch (error) {
        ctx.toast((error as Error).message, 'error');
      }
    },
    onFilterChange: (patch: Partial<LogFilter>) => {
      store.setFilter(patch);
      console.setFilter(store.state.filter);
    },
  });
  console.attachSelection();
  root.append(summary, console.root);

  const unsubscribeLog = store.onLog((entries) => console.append(entries));

  void (async () => {
    try {
      const history = await api.logs({ limit: '3000', minLevel: store.state.filter.minLevel });
      console.setEntries(history.entries);
      if (!store.state.logs.length) store.appendLogs(history.entries);
    } catch (error) {
      ctx.toast(`读取日志失败：${(error as Error).message}`, 'error');
    }
  })();

  let lastSummaryKey = '';
  let lastFilterKey = JSON.stringify(store.state.filter);

  return {
    root,
    update(state: AppState) {
      // 过滤条件可能被外部（快捷键/持久化设置）改掉，这里以 store 为准同步一次
      const filterKey = JSON.stringify(state.filter);
      if (filterKey !== lastFilterKey) {
        lastFilterKey = filterKey;
        console.setFilter(state.filter);
      }
      const active = state.tasks.activeRun;
      const activeEntry = active ? state.tasks.tasks.find((entry) => entry.config.id === active.taskId) : undefined;
      const task = activeEntry?.config;
      const progress = active ? state.progress.get(active.taskId) ?? activeEntry?.runtime?.progress : undefined;
      const key = JSON.stringify({
        active: active?.runId,
        stage: progress?.stage,
        status: progress?.status,
        done: progress?.done,
        total: progress?.total,
        msg: progress?.message,
        counts: state.logCounts,
      });
      if (key === lastSummaryKey) return;
      lastSummaryKey = key;

      const chips: HTMLElement[] = [];
      const order = ['config', 'resolve', 'list', 'detail', 'comments', 'dedupe', 'classify', 'order', 'cover', 'render', 'epub', 'report'];
      for (const stage of order) {
        const isCurrent = progress?.stage === stage;
        const status = isCurrent ? progress?.status ?? 'waiting' : 'waiting';
        chips.push(
          el(
            'span',
            { class: `stage-chip ${stageClass(status)}` },
            STAGE_LABEL[stage] ?? stage,
          ),
        );
      }

      const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
      summary.replaceChildren(
        el(
          'div',
          { class: 'card-head', style: 'margin-bottom:8px' },
          el('h3', {}, active ? `运行中：${task?.name || task?.target || active.taskId}` : '空闲（没有任务在运行）'),
          progress ? el('span', { class: 'chip accent' }, `${progress.stageTitle} ${percent}%`) : el('span', {}),
          el('div', { class: 'spacer' }),
          el('span', { class: 'chip' }, `日志 ${state.logs.length} 行`),
          el('span', { class: 'chip warn' }, `WARN ${state.logCounts.warn ?? 0}`),
          el('span', { class: 'chip error' }, `ERROR ${state.logCounts.error ?? 0}`),
        ),
        el('div', { class: 'stage-strip' }, ...chips),
        el('div', { class: 'small muted', style: 'margin-top:6px' }, progress?.message ?? ''),
        el('div', { class: 'progress', style: 'margin-top:8px' }, el('i', { style: `width:${percent}%` })),
      );
    },
    destroy() {
      unsubscribeLog();
    },
  };
}

function stageClass(status: string): string {
  if (status === 'start' || status === 'progress') return 'running';
  if (status === 'success') return 'success';
  if (status === 'partial') return 'partial';
  if (status === 'failure') return 'failure';
  return '';
}

export type { LogLevel };
