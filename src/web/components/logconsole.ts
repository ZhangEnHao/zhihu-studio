/**
 * 日志控制台（虚拟滚动 + 过滤 + 固定工具栏）。
 *
 * 这是对「原始日志区滚动条撑开整个窗口、底部工具栏要滚动才看得见」的正面修复：
 * 控制台自己是一个 grid（工具栏 / 列表 / 详情），列表在中间那一行内部滚动，
 * 所以工具栏永远贴在可见区域里，日志再多也不会改变窗口高度。
 */
import type { LogEntry, LogLevel } from '../../shared/contracts.js';
import { el, fmtClock, on } from '../dom.js';
import type { LogFilter } from '../store.js';
import { countByLevel, filterEntries, matchesFilter, shouldFollow, trimLogs, visibleRange } from './logmath.js';

const ROW_HEIGHT = 22;
const CAPACITY = 6000;

export interface LogConsoleOptions {
  onClear: () => void;
  onDiagnostics: () => void;
  onOpenOutputDir: () => void;
  onFilterChange: (patch: Partial<LogFilter>) => void;
}

export class LogConsole {
  readonly root: HTMLElement;
  readonly viewport: HTMLElement;
  private spacer: HTMLElement;
  private content: HTMLElement;
  private detail: HTMLElement;
  private statusBar: HTMLElement;
  private entries: LogEntry[] = [];
  private visible: LogEntry[] = [];
  private filter: LogFilter;
  private selected?: LogEntry;
  private pinned = true;
  private frame = 0;
  private lastRenderCount = -1;

  constructor(initialFilter: LogFilter, private readonly options: LogConsoleOptions) {
    this.filter = initialFilter;

    const levelSelect = el(
      'select',
      { class: 'select sm', title: '只看这个级别以上的日志' },
      ...(['debug', 'info', 'warn', 'error'] as LogLevel[]).map((level) =>
        el('option', { value: level, selected: level === initialFilter.minLevel }, levelLabel(level)),
      ),
    );
    on(levelSelect, 'change', () => this.options.onFilterChange({ minLevel: levelSelect.value as LogLevel }));

    const sourceSelect = el(
      'select',
      { class: 'select sm', title: '按来源过滤' },
      el('option', { value: '' }, '全部来源'),
      el('option', { value: 'pipeline' }, '流水线'),
      el('option', { value: 'host' }, '宿主'),
      el('option', { value: 'http' }, '接口'),
      el('option', { value: 'ui' }, '界面'),
      el('option', { value: 'engine:zhihu-spyder' }, '爬取引擎'),
      el('option', { value: 'engine' }, '引擎（其它）'),
    );
    on(sourceSelect, 'change', () => this.options.onFilterChange({ source: sourceSelect.value }));

    const search = el('input', {
      class: 'input sm',
      placeholder: '过滤关键字（标题/id/错误码）',
      value: initialFilter.text,
    });
    on(search, 'input', () => this.options.onFilterChange({ text: search.value }));

    const follow = el('button', { class: 'btn xs primary', title: '自动滚到最新' }, '跟随最新');
    on(follow, 'click', () => {
      this.pinned = !this.pinned;
      follow.classList.toggle('primary', this.pinned);
      if (this.pinned) this.scrollToBottom();
    });

    this.statusBar = el('div', { class: 'log-counts' });

    const toolbar = el(
      'div',
      { class: 'log-toolbar' },
      el('div', { class: 'log-toolbar-left' }, levelSelect, sourceSelect, search),
      el(
        'div',
        { class: 'log-toolbar-right' },
        this.statusBar,
        follow,
        el('button', { class: 'btn xs', onclick: '' }, ''),
        buildButton('清空显示', () => this.options.onClear(), 'danger'),
        buildButton('导出诊断', () => this.options.onDiagnostics()),
        buildButton('打开输出目录', () => this.options.onOpenOutputDir()),
      ),
    );
    // 去掉占位按钮
    (toolbar.querySelector('.log-toolbar-right .btn.xs') as HTMLElement | null)?.remove();

    this.spacer = el('div', { class: 'log-spacer' });
    this.content = el('div', { class: 'log-content' });
    this.spacer.append(this.content);
    this.viewport = el('div', { class: 'log-viewport', tabindex: '0' }, this.spacer);
    this.detail = el('div', { class: 'log-detail hidden' });

    on(this.viewport, 'scroll', () => {
      // 只有用户滚到底部才继续跟随；往上翻看历史时不要被新日志拽回去
      this.pinned = shouldFollow(this.viewport.scrollTop, this.viewport.clientHeight, this.viewport.scrollHeight);
      follow.classList.toggle('primary', this.pinned);
      this.scheduleRender();
    });

    this.root = el('div', { class: 'log-console' }, toolbar, this.viewport, this.detail);
    this.render();
  }

  setFilter(filter: LogFilter): void {
    this.filter = filter;
    this.recompute();
  }

  setEntries(entries: LogEntry[]): void {
    const wasPinned = this.pinned;
    this.entries = entries;
    this.recompute();
    if (wasPinned) this.scrollToBottom();
  }

  append(entries: LogEntry[]): void {
    if (!entries.length) return;
    this.entries = trimLogs(this.entries.concat(entries), CAPACITY);
    const matching = entries.filter((entry) => matchesFilter(entry, this.filter));
    if (matching.length) {
      this.visible = trimLogs(this.visible.concat(matching), CAPACITY);
    }
    this.updateCounts();
    if (this.pinned) this.scrollToBottom();
    else this.render();
  }

  private recompute(): void {
    this.visible = filterEntries(this.entries, this.filter);
    this.updateCounts();
    this.render();
    if (this.pinned) this.scrollToBottom();
  }

  private updateCounts(): void {
    const counts = countByLevel(this.entries);
    this.statusBar.replaceChildren(
      el('span', { class: 'chip' }, `显示 ${this.visible.length} / 共 ${this.entries.length}`),
      el('span', { class: 'chip warn' }, `WARN ${counts.warn ?? 0}`),
      el('span', { class: 'chip error' }, `ERROR ${counts.error ?? 0}`),
    );
  }

  private scrollToBottom(): void {
    window.requestAnimationFrame(() => {
      this.viewport.scrollTop = this.viewport.scrollHeight;
      this.render();
    });
  }

  private scheduleRender(): void {
    if (this.frame) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  /** 只渲染视口里的行：6000 条日志也只有一个屏幕的 DOM 节点。 */
  private render(): void {
    const range = visibleRange({
      count: this.visible.length,
      scrollTop: this.viewport.scrollTop,
      viewportHeight: this.viewport.clientHeight || 360,
      rowHeight: ROW_HEIGHT,
    });
    this.spacer.style.height = `${range.totalHeight}px`;
    const { start, end } = range;

    if (this.lastRenderCount === this.visible.length && start === this.lastRenderStart && end === this.lastRenderEnd) {
      return;
    }
    this.lastRenderCount = this.visible.length;
    this.lastRenderStart = start;
    this.lastRenderEnd = end;

    const rows: HTMLElement[] = [];
    for (let index = start; index < end; index += 1) {
      const entry = this.visible[index] as LogEntry;
      rows.push(
        el(
          'div',
          {
            class: `log-row level-${entry.level}${this.selected?.seq === entry.seq ? ' selected' : ''}`,
            'data-seq': String(entry.seq),
            title: entry.msg,
          },
          el('span', { class: 'log-time' }, fmtClock(entry.at)),
          el('span', { class: `log-level level-${entry.level}` }, entry.level.toUpperCase().slice(0, 4)),
          el('span', { class: 'log-source' }, entry.source.replace('engine:', '').replace('pipeline', 'pipe')),
          el('span', { class: 'log-msg' }, entry.msg),
        ),
      );
    }
    this.content.style.transform = `translateY(${start * ROW_HEIGHT}px)`;
    this.content.replaceChildren(...rows);
  }

  private lastRenderStart = -1;
  private lastRenderEnd = -1;

  /** 选中一行看结构化详情（全量字段/extra）。 */
  attachSelection(): void {
    on(this.viewport, 'click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const row = target.closest('.log-row');
      if (!(row instanceof HTMLElement)) return;
      const seq = Number(row.dataset.seq ?? '0');
      const entry = this.entries.find((candidate) => candidate.seq === seq);
      this.selected = entry;
      if (!entry) return;
      this.detail.classList.remove('hidden');
      this.detail.replaceChildren(
        el(
          'div',
          { class: 'log-detail-head' },
          el('strong', {}, `#${entry.seq} ${entry.level.toUpperCase()} · ${fmtClock(entry.at)}`),
          el('button', { class: 'btn xs', onclick: '' }, ''),
        ),
        el('pre', { class: 'log-detail-body' }, JSON.stringify(entry, null, 2)),
      );
      (this.detail.querySelector('button') as HTMLElement | null)?.addEventListener('click', () => {
        this.detail.classList.add('hidden');
        this.selected = undefined;
        this.render();
      });
      this.render();
    });
  }
}

function buildButton(label: string, handler: () => void, variant = ''): HTMLElement {
  const button = el('button', { class: `btn xs${variant ? ` ${variant}` : ''}` }, label);
  on(button, 'click', handler);
  return button;
}

function levelLabel(level: LogLevel): string {
  return { debug: '全部', info: 'INFO+', warn: 'WARN+', error: '仅 ERROR' }[level];
}
