/**
 * 任务列表：**键控渲染**（按 task.id 复用 DOM）。
 *
 * 为什么不用「每次状态变化就整块 replaceChildren」：
 * 运行中的任务每秒会推好几次进度事件，整块重建会让按钮闪、滚动位置跳、点击落空。
 * 这里改成：第一次建行，之后只 patch 变化的文本/类名/进度条宽度。
 */
import type { RunProgress, TaskConfig, TaskRuntime } from '../../../shared/contracts.js';
import { contentTypeLabel, normalizeBookName } from '../../../shared/naming.js';
import { el } from '../../dom.js';

export interface TaskRowModel {
  config: TaskConfig;
  runtime?: TaskRuntime;
  progress?: RunProgress;
  running: boolean;
  /** 当前正在编辑的任务（右侧抽屉里那一个）。 */
  editing?: boolean;
}

const STAGE_ORDER = [
  'config', 'resolve', 'list', 'detail', 'comments', 'dedupe',
  'classify', 'order', 'cover', 'render', 'epub', 'report',
];
const STAGE_TITLE: Record<string, string> = {
  config: '配置', resolve: '识别', list: '清单', detail: '正文', comments: '评论', dedupe: '除重',
  classify: '分类', order: '排序', cover: '封面', render: '排版', epub: 'EPUB', report: '收尾',
};

export function statusLabel(status: string): string {
  return (
    {
      idle: '未开始',
      running: '运行中',
      success: '已完成',
      partial: '部分完成',
      failure: '失败',
      cancelled: '已取消',
    } as Record<string, string>
  )[status] ?? status;
}

export function statusClass(status: string): string {
  if (status === 'running') return 'accent';
  if (status === 'success') return 'ok';
  if (status === 'partial') return 'warn';
  if (status === 'failure' || status === 'cancelled') return 'error';
  return '';
}

function stageClass(status: string): string {
  if (status === 'start' || status === 'progress') return 'running';
  return status;
}

/** 单行的 DOM 与 patch 能力（行内节点引用一次拿好，之后不再查询）。 */
export interface TaskRowView {
  readonly id: string;
  root: HTMLElement;
  patch(model: TaskRowModel): void;
}

export interface TaskRowHandlers {
  onEdit(task: TaskConfig): void;
  onRecognize(task: TaskConfig): void;
  onPreview(task: TaskConfig): void;
  onRun(task: TaskConfig): void;
  onCancel(task: TaskConfig): void;
  onRebuild(task: TaskConfig): void;
  /** 打开这个任务的产物目录（还没生成过由服务端给出提示）。 */
  onOpenDir(task: TaskConfig): void;
  onRemove(task: TaskConfig): void;
}

export function createTaskRow(model: TaskRowModel, handlers: TaskRowHandlers): TaskRowView {
  const { config, id } = { config: model.config, id: model.config.id };

  const titleText = el('span', { class: 'task-title-text' });
  const statusChip = el('span', { class: 'chip' });
  const kindChip = el('span', { class: 'chip' }, contentTypeLabel(config.kinds));
  const commentChip = el('span', { class: 'chip accent' }, '含评论');
  const flatChip = el('span', { class: 'chip' }, '平铺');
  const offlineChip = el('span', { class: 'chip warn' }, '离线');
  const targetLine = el('div', { class: 'sub' });
  const messageLine = el('div', { class: 'sub' });
  const bar = el('i', { 'data-bar': id, style: 'width:0%' });
  const barWrap = el('div', { class: 'progress', style: 'margin-top:8px' }, bar);

  const stageChips = new Map<string, HTMLElement>();
  const stageStrip = el('div', { class: 'stage-strip' });
  for (const stage of STAGE_ORDER) {
    const chip = el('span', { class: 'stage-chip' }, STAGE_TITLE[stage] ?? stage);
    stageChips.set(stage, chip);
    stageStrip.append(chip);
  }

  const button = (label: string, variant: string, handler: () => void): HTMLButtonElement => {
    const node = el('button', { class: `btn sm ${variant}`.trim(), type: 'button' });
    node.textContent = label;
    node.addEventListener('click', (event) => {
      event.preventDefault();
      handler();
    });
    return node;
  };

  const runButton = button('开始', 'primary', () => handlers.onRun(config));
  const cancelButton = button('取消', 'danger', () => handlers.onCancel(config));

  const actions = el(
    'div',
    { class: 'actions' },
    button('编辑', '', () => handlers.onEdit(config)),
    button('识别链接', '', () => handlers.onRecognize(config)),
    button('预览清单', '', () => handlers.onPreview(config)),
    model.running ? cancelButton : runButton,
    button('重新排版', '', () => handlers.onRebuild(config)),
    button('打开目录', '', () => handlers.onOpenDir(config)),
    button('删除', 'danger', () => handlers.onRemove(config)),
  );

  const root = el(
    'div',
    { class: 'task-row', 'data-task': id },
    el('div', {}, el('div', { class: 'title' }, titleText, statusChip, kindChip, commentChip, flatChip, offlineChip), targetLine, messageLine, barWrap, stageStrip),
    actions,
  );

  // 只有第一个和第三个动作按钮会随运行状态互换，其余按钮保持引用不变（避免闪烁与误点）
  let currentRunButton: HTMLElement = model.running ? cancelButton : runButton;

  function patch(next: TaskRowModel): void {
    const status = next.running ? 'running' : (next.runtime?.status ?? 'idle');
    titleText.textContent = normalizeBookName(next.config.name) || `未命名（${contentTypeLabel(next.config.kinds)}）`;

    statusChip.className = `chip ${statusClass(status)}`.trim();
    statusChip.textContent = statusLabel(status);
    kindChip.textContent = contentTypeLabel(next.config.kinds);
    commentChip.style.display = next.config.withComments ? '' : 'none';
    flatChip.style.display = next.config.flat ? '' : 'none';
    offlineChip.style.display = next.config.offline ? '' : 'none';

    targetLine.textContent = next.config.target || '（还没填链接）';
    const message = next.progress?.message ?? next.runtime?.message ?? '';
    const stageTitle = next.progress?.stageTitle ?? '';
    messageLine.textContent = message ? (stageTitle ? `${stageTitle}：${message}` : message) : '';
    messageLine.style.display = message ? '' : 'none';

    const percent = next.progress && next.progress.total > 0
      ? Math.min(100, Math.round((next.progress.done / next.progress.total) * 100))
      : 0;
    bar.style.width = `${percent}%`;

    const current = next.progress?.stage ?? '';
    for (const [stage, chip] of stageChips) {
      const isCurrent = stage === current;
      const stageStatus = isCurrent ? next.progress?.status ?? 'waiting' : 'waiting';
      chip.className = `stage-chip ${stageClass(stageStatus)}`.trim();
    }

    const wanted = next.running ? cancelButton : runButton;
    if (wanted !== currentRunButton) {
      // 兼容最小 DOM 桩（它没有 replaceWith）：有就用，没有就退回父子替换
      const parent = currentRunButton.parentElement;
      if (typeof currentRunButton.replaceWith === 'function') {
        currentRunButton.replaceWith(wanted);
      } else if (parent) {
        parent.replaceChild(wanted, currentRunButton);
      }
      currentRunButton = wanted;
    }
    root.classList.toggle('selected', Boolean(next.editing));
  }

  patch(model);
  return { id, root, patch };
}
