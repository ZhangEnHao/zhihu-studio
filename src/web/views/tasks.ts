/** 任务管理页：填链接 → 识别 → 配参数 → 开始抓取。 */
import type { AuthorProfile, ItemRef, SortField, TaskConfig } from '../../shared/contracts.js';
import { DEFAULT_SORT } from '../../shared/contracts.js';
import {
  CONTENT_TYPES,
  PENDING_CONTENT_TYPES,
  contentTypeId,
  contentTypeKinds,
  contentTypeLabel,
  contentTypeSuffix,
  defaultBookTitle,
  kindLabel,
  normalizeBookName,
} from '../../shared/naming.js';
import { api } from '../api.js';
import { clear, el, fmtNumber, fmtTime, on } from '../dom.js';
import type { AppState } from '../store.js';
import type { ViewContext, ViewInstance } from '../main.js';

const SORT_FIELDS: Array<{ value: SortField; label: string }> = [
  { value: 'voteup', label: '赞同数' },
  { value: 'createdAt', label: '发表时间' },
  { value: 'updatedAt', label: '更新时间' },
  { value: 'commentCount', label: '评论数' },
  { value: 'title', label: '标题' },
];

export function mountTasksView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view view-scroll' });
  let draft: TaskConfig | null = null;
  let profile: AuthorProfile | null = null;
  let preview: ItemRef[] | null = null;
  let signature = '';
  let busy = false;
  /** 书名是否被用户手改过：改过就不再被「昵称 + 内容类型」的默认值覆盖。 */
  let nameTouched = false;

  const listCard = el('div', { class: 'card' });
  const editorCard = el('div', { class: 'card' });
  root.append(listCard, editorCard);

  function render(state: AppState): void {
    const next = JSON.stringify({
      tasks: state.tasks.tasks.map((entry) => ({
        id: entry.config.id,
        target: entry.config.target,
        name: entry.config.name,
        status: entry.runtime?.status,
        message: entry.runtime?.message,
        progress: state.progress.get(entry.config.id) ?? entry.runtime?.progress,
      })),
      active: state.tasks.activeRun,
      selected: state.selectedTaskId,
      draft: draft?.id,
      profile: profile?.token,
      preview: preview?.length,
      busy,
    });
    if (next === signature) {
      updateProgressBars(state);
      return;
    }
    signature = next;
    renderList(state);
    renderEditor(state);
  }

  function updateProgressBars(state: AppState): void {
    for (const entry of state.tasks.tasks) {
      const progress = state.progress.get(entry.config.id) ?? entry.runtime?.progress;
      const bar = root.querySelector<HTMLElement>(`[data-bar="${entry.config.id}"]`);
      if (bar && progress) {
        const percent = progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
        bar.style.width = `${percent}%`;
      }
    }
  }

  function renderList(state: AppState): void {
    const tasks = state.tasks.tasks;
    const head = el(
      'div',
      { class: 'card-head' },
      el('h2', {}, `任务（${tasks.length}）`),
      el('span', { class: 'chip' }, state.tasks.activeRun ? '有任务在运行' : '空闲'),
      el('div', { class: 'spacer' }),
      buildButton('新建任务', 'primary', () => {
        draft = blankTask();
        profile = null;
        preview = null;
        nameTouched = false;
        signature = '';
        render({ ...state });
      }),
    );
    const body = el('div', { class: 'task-list' });
    if (!tasks.length) {
      body.append(el('div', { class: 'empty' }, '还没有任务。点右上角「新建任务」，把知乎主页链接粘进来。'));
    }
    for (const entry of tasks) {
      body.append(renderRow(entry.config, state));
    }
    listCard.replaceChildren(head, body);
  }

  function renderRow(task: TaskConfig, state: AppState): HTMLElement {
    const runtime = state.tasks.tasks.find((item) => item.config.id === task.id)?.runtime;
    const progress = state.progress.get(task.id) ?? runtime?.progress;
    const running = state.tasks.activeRun?.taskId === task.id;
    const status = running ? 'running' : (runtime?.status ?? 'idle');
    const statusChip = el(
      'span',
      { class: `chip ${statusClass(status)}` },
      statusLabel(status),
    );
    const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

    const actions = el(
      'div',
      { class: 'actions' },
      buildButton('编辑', '', () => selectTask(task)),
      buildButton('识别链接', '', async () => {
        selectTask(task);
        await doRecognize(task);
      }),
      buildButton('预览清单', '', async () => {
        selectTask(task);
        await doPreview(task);
      }),
      running
        ? buildButton('取消', 'danger', async () => {
            try {
              await api.cancelTask(task.id);
              ctx.toast('已请求取消，正在收尾…', 'warn');
            } catch (error) {
              ctx.toast((error as Error).message, 'error');
            }
          })
        : buildButton('开始', 'primary', async () => {
            try {
              await api.runTask(task.id);
              ctx.toast('已开始，进度见「运行日志」', 'info');
            } catch (error) {
              ctx.toast((error as Error).message, 'error');
            }
          }),
      buildButton('重新排版', '', async () => {
        try {
          await api.rebuild(task.id);
          ctx.toast('离线重排版已开始（不联网，用本地数据）', 'info');
        } catch (error) {
          ctx.toast((error as Error).message, 'error');
        }
      }),
      buildButton('删除', 'danger', async () => {
        if (!window.confirm(`删除任务「${task.name || task.target}」？（不会删掉已生成的书）`)) return;
        await api.removeTask(task.id);
        if (draft?.id === task.id) draft = null;
        await ctx.refresh();
      }),
    );

    const stageStrip = el('div', { class: 'stage-strip' });
    const stageOrder = ['config', 'resolve', 'list', 'detail', 'comments', 'dedupe', 'classify', 'order', 'cover', 'render', 'epub', 'report'];
    const stageTitle: Record<string, string> = {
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
    for (const stage of stageOrder) {
      const isCurrent = progress?.stage === stage;
      const stageStatus = isCurrent ? progress?.status ?? 'waiting' : 'waiting';
      stageStrip.append(
        el('span', { class: `stage-chip ${statusClassForStage(stageStatus)}` }, stageTitle[stage] ?? stage),
      );
    }

    return el(
      'div',
      { class: `task-row${draft?.id === task.id ? ' selected' : ''}` },
      el(
        'div',
        {},
        el(
          'div',
          { class: 'title' },
          normalizeBookName(task.name) || `未命名（${contentTypeLabel(task.kinds)}）`,
          statusChip,
          el('span', { class: 'chip' }, contentTypeLabel(task.kinds)),
          task.withComments ? el('span', { class: 'chip accent' }, '含评论') : null,
          task.flat ? el('span', { class: 'chip' }, '平铺') : null,
          task.offline ? el('span', { class: 'chip warn' }, '离线') : null,
        ),
        el('div', { class: 'sub' }, `${task.target}`),
        progress?.message ? el('div', { class: 'sub' }, `${progress.stageTitle}：${progress.message}`) : null,
        el(
          'div',
          { class: 'progress', style: 'margin-top:8px' },
          el('i', { 'data-bar': task.id, style: `width:${percent}%` }),
        ),
        stageStrip,
      ),
      actions,
    );
  }

  function selectTask(task: TaskConfig): void {
    draft = { ...task };
    profile = null;
    preview = null;
    nameTouched = Boolean(normalizeBookName(task.name));
    signature = '';
    const state = currentState();
    if (state) render(state);
  }

  /**
   * 编辑期的实时值。
   *
   * 输入框的 input 事件只改 draft、不重渲染（重渲染会把正在输入的光标顶掉），
   * 所以**任何点击动作都必须读这里的值**；早前「保存」读的是渲染那一刻的旧对象，
   * 结果链接没存进任务，点「识别链接」就报「请先填写知乎链接或昵称」。
   */
  function live(): TaskConfig | null {
    return draft;
  }

  /** 书名没被手改过时，按「昵称 + 内容类型」填默认值。 */
  function withAutoName(next: TaskConfig): TaskConfig {
    if (nameTouched) return next;
    const nickname = profile?.screenName?.trim();
    if (!nickname) return next;
    return { ...next, name: defaultBookTitle(nickname, next.kinds) };
  }

  /** 识别链接用哪个目标：优先用编辑框里刚填的（可能还没保存）。 */
  function targetOf(task: TaskConfig): string {
    const current = live();
    if (current && current.id === task.id) return (current.target ?? '').trim();
    return (task.target ?? '').trim();
  }

  function currentState(): AppState | null {
    const store = (window as unknown as { __studio?: { store: { state: AppState } } }).__studio;
    return store?.store.state ?? null;
  }

  function renderEditor(state: AppState): void {
    if (!draft) {
      editorCard.replaceChildren(
        el('div', { class: 'empty' }, '选择左侧任务进行编辑，或点「新建任务」开始配置。'),
      );
      return;
    }
    const task = draft;
    /** 当前编辑值（含输入框里还没保存的改动）。 */
    const base = (): TaskConfig => draft ?? task;
    const set = (patch: Partial<TaskConfig>): void => {
      draft = withAutoName({ ...base(), ...patch });
      signature = '';
      render(state);
    };

    const head = el(
      'div',
      { class: 'card-head' },
      el('h2', {}, task.id.startsWith('task-') && !base().target ? '新建任务' : '任务配置'),
      el('span', { class: 'chip accent' }, contentTypeLabel(base().kinds)),
      el('div', { class: 'spacer' }),
      buildButton('识别链接', '', async () => {
        await doRecognize(base());
      }),
      buildButton('保存', 'primary', async () => {
        try {
          // 必须用 base()：输入框只改 draft 不重渲染，这里的 task 是渲染那一刻的旧值
          const saved = await api.saveTask(base());
          draft = saved;
          nameTouched = Boolean(normalizeBookName(saved.name));
          signature = '';
          ctx.toast('任务已保存', 'info');
          await ctx.refresh();
          const next = currentState();
          if (next) render(next);
        } catch (error) {
          ctx.toast((error as Error).message, 'error');
        }
      }),
      buildButton('取消', '', () => {
        draft = null;
        nameTouched = false;
        signature = '';
        render(state);
      }),
    );

    const targetInput = el('input', {
      class: 'input',
      value: base().target,
      placeholder: 'https://www.zhihu.com/people/xxx 或 url_token / 昵称',
      'data-field': 'target',
    });
    on(targetInput, 'input', () => {
      draft = { ...base(), target: targetInput.value };
      signature = '';
    });

    const nameInput = el('input', {
      class: 'input',
      value: base().name ?? '',
      placeholder: defaultBookTitle(profile?.screenName ?? '昵称', base().kinds),
      'data-field': 'name',
    });
    on(nameInput, 'input', () => {
      // 手改过就尊重用户输入；清空则回到默认规则
      nameTouched = nameInput.value.trim().length > 0;
      draft = { ...base(), name: nameInput.value };
      signature = '';
    });

    const authorInput = el('input', {
      class: 'input',
      value: base().authorName ?? '',
      placeholder: '默认取昵称',
      'data-field': 'author',
    });
    on(authorInput, 'input', () => {
      draft = { ...base(), authorName: authorInput.value };
      signature = '';
    });

    // 内容类型：对齐 zhihuhelp 的任务类型叫法（回答 / 文章 / 混合）
    const typeSelect = el(
      'select',
      { class: 'select sm', 'data-field': 'contentType' },
      ...CONTENT_TYPES.map((option) =>
        el(
          'option',
          { value: option.id, selected: option.id === contentTypeId(base().kinds) },
          `${option.label}（${option.taskType}）`,
        ),
      ),
    );
    on(typeSelect, 'change', () => {
      set({ kinds: contentTypeKinds(typeSelect.value) as TaskConfig['kinds'] });
    });

    // ---------- 排序规则
    const sortRows = el('div', { class: 'row' });
    task.sort.forEach((rule, index) => {
      const fieldSelect = el(
        'select',
        { class: 'select sm' },
        ...SORT_FIELDS.map((field) => el('option', { value: field.value, selected: field.value === rule.field }, field.label)),
      );
      on(fieldSelect, 'change', () => {
        const next = [...base().sort];
        next[index] = { ...rule, field: fieldSelect.value as SortField };
        set({ sort: next });
      });
      const directionSelect = el(
        'select',
        { class: 'select sm' },
        el('option', { value: 'desc', selected: rule.direction === 'desc' }, '降序'),
        el('option', { value: 'asc', selected: rule.direction === 'asc' }, '升序'),
      );
      on(directionSelect, 'change', () => {
        const next = [...base().sort];
        next[index] = { ...rule, direction: directionSelect.value as 'asc' | 'desc' };
        set({ sort: next });
      });
      sortRows.append(
        el(
          'span',
          { class: 'row', style: 'gap:4px' },
          fieldSelect,
          directionSelect,
          buildButton('×', 'xs', () => {
            const next = base().sort.filter((_, position) => position !== index);
            set({ sort: next.length ? next : [{ field: 'voteup', direction: 'desc' }] });
          }),
        ),
      );
    });
    sortRows.append(
      buildButton('+ 规则', 'xs', () => set({ sort: [...base().sort, { field: 'createdAt', direction: 'desc' }] })),
    );

    const numberField = (
      label: string,
      value: number | null | undefined,
      apply: (value: number | null) => void,
      hint?: string,
      placeholder = '不限',
    ): HTMLElement => {
      const input = el('input', {
        class: 'input sm',
        type: 'number',
        value: value === null || value === undefined ? '' : String(value),
        placeholder,
        style: 'width:110px',
      });
      on(input, 'change', () => {
        const raw = input.value.trim();
        apply(raw ? Number(raw) : null);
      });
      const wrapper = el('div', { class: 'field' }, el('label', {}, label), input);
      if (hint) wrapper.append(el('span', { class: 'hint' }, hint));
      return wrapper;
    };

    const imageModeSelect = el(
      'select',
      { class: 'select sm', 'data-field': 'imageMode' },
      el('option', { value: 'original', selected: base().imageMode === 'original' }, '原图（默认）'),
      el('option', { value: 'hd', selected: base().imageMode === 'hd' }, '高清'),
      el('option', { value: 'none', selected: base().imageMode === 'none' }, '无图'),
    );
    on(imageModeSelect, 'change', () => set({ imageMode: imageModeSelect.value as TaskConfig['imageMode'] }));

    const taxonomyInput = el('input', {
      class: 'input sm',
      value: task.taxonomyPath ?? '',
      placeholder: '留空 = 用工作区 _taxonomy.json',
    });
    on(taxonomyInput, 'change', () => set({ taxonomyPath: taxonomyInput.value.trim() || null }));

    const editor = el(
      'div',
      { style: 'display:flex;flex-direction:column;gap:12px' },
      el(
        'div',
        { class: 'grid-2' },
        el('div', { class: 'field' }, el('label', {}, '目标（链接 / url_token / 昵称）'), targetInput),
        el(
          'div',
          { class: 'field' },
          el('label', {}, '书名'),
          nameInput,
          el('span', { class: 'hint' }, `识别到昵称后自动填「${defaultBookTitle('昵称', base().kinds)}」，手改后不再覆盖`),
        ),
      ),
      el(
        'div',
        { class: 'grid-3' },
        el('div', { class: 'field' }, el('label', {}, '署名'), authorInput),
        el(
          'div',
          { class: 'field' },
          el('label', {}, '内容类型（对齐知乎助手任务类型）'),
          typeSelect,
          el(
            'span',
            { class: 'hint' },
            `书名后缀：${contentTypeSuffix(base().kinds)}；暂未支持：${PENDING_CONTENT_TYPES.map(
              (item) => item.label,
            ).join('、')}`,
          ),
        ),
        el('div', { class: 'field' }, el('label', {}, '图片'), imageModeSelect),
      ),
      el('div', { class: 'field' }, el('label', {}, '排序规则（自上而下依次比较）'), sortRows),
      el(
        'div',
        { class: 'grid-4' },
        numberField('只抓赞同 Top N', task.top, (value) => set({ top: value }), '文章不占名额', '不限'),
        numberField('最多翻多少页', task.maxPages, (value) => set({ maxPages: value })),
        numberField('只抓最近 N 天', task.days, (value) => set({ days: value })),
        numberField('最多 N 条（调试）', task.limit, (value) => set({ limit: value })),
      ),
      el(
        'div',
        { class: 'grid-4' },
        numberField('单本最多 N 篇分卷', task.volumeLimit || null, (value) => set({ volumeLimit: value ?? 0 }), '0 = 不分卷'),
        el(
          'div',
          { class: 'field' },
          el('label', {}, '分类'),
          el(
            'div',
            { class: 'row' },
            checkbox('使用分类表', task.useTaxonomy, (checked) => set({ useTaxonomy: checked })),
            checkbox('不分主题', task.flat, (checked) => set({ flat: checked })),
          ),
        ),
        el(
          'div',
          { class: 'field' },
          el('label', {}, '抓取模式'),
          el(
            'div',
            { class: 'row' },
            checkbox('增量续爬', task.incremental, (checked) => set({ incremental: checked })),
            checkbox('全量重抓', task.full, (checked) => set({ full: checked })),
            checkbox('忽略缓存', task.force, (checked) => set({ force: checked })),
          ),
        ),
        el('div', { class: 'field' }, el('label', {}, '分类表文件'), taxonomyInput),
      ),
      el(
        'div',
        { class: 'grid-4' },
        el(
          'div',
          { class: 'field' },
          el('label', {}, '评论区'),
          checkbox('抓评论区', task.withComments, (checked) => set({ withComments: checked })),
        ),
        numberField('扫描主楼数', task.commentScan, (value) => set({ commentScan: value ?? 100 })),
        numberField('保留主楼数', task.commentTop, (value) => set({ commentTop: value ?? 50 })),
        numberField('每楼回复数', task.commentReplies, (value) => set({ commentReplies: value ?? 10 })),
      ),
    );

    const extras: HTMLElement[] = [];
    if (profile) {
      extras.push(
        el(
          'div',
          { class: 'card tight', style: 'background:var(--panel-2)' },
          el('div', { class: 'row' }, el('strong', {}, profile.screenName), el('span', { class: 'chip' }, profile.token)),
          el('div', { class: 'small muted' }, profile.profileUrl),
          el(
            'div',
            { class: 'small' },
            `回答 ${profile.answersCount} · 文章 ${profile.articlesCount} · 想法 ${profile.pinsCount ?? 0} · 关注者 ${
              profile.followersCount ?? 0
            }`,
          ),
          profile.headline ? el('div', { class: 'small muted' }, profile.headline) : null,
        ),
      );
    }
    if (preview) {
      const list = el('ol', {});
      for (const item of preview.slice(0, 200)) {
        list.append(
          el(
            'li',
            {},
            el('span', { class: `chip ${item.kind === 'answer' ? '' : 'accent'}` }, item.kind === 'answer' ? '答' : '文'),
            ' ',
            item.title || '(无标题)',
            el('span', { class: 'meta' }, `${fmtNumber(item.voteup)} 赞 · ${fmtTime(item.createdAt)}`),
          ),
        );
      }
      extras.push(
        el(
          'div',
          { class: 'card tight' },
          el('div', { class: 'card-head' }, el('h3', {}, `清单预览（${preview.length} 条，最多显示 200）`)),
          el('div', { class: 'preview-list' }, list),
        ),
      );
    }

    editorCard.replaceChildren(head, editor, ...extras);

    // 识别/预览的异步动作在渲染后绑定（避免多次重渲染时重建输入框状态）
    void busy;
  }

  async function doRecognize(task: TaskConfig): Promise<void> {
    const target = targetOf(task);
    if (!target) {
      ctx.toast('先填知乎链接或昵称，再点「识别链接」', 'warn');
      return;
    }
    busy = true;
    try {
      const result = await api.recognize(task.id, target);
      profile = result;
      // 识别到昵称后按「昵称 + 内容类型」补默认书名（手改过的不动）
      if (draft) draft = withAutoName(draft);
      const bookName = normalizeBookName(draft?.name);
      ctx.toast(
        bookName ? `识别到作者：${result.screenName}（书名：${bookName}）` : `识别到作者：${result.screenName}`,
        'info',
      );
    } catch (error) {
      ctx.toast(`识别失败：${(error as Error).message}`, 'error');
    } finally {
      busy = false;
      signature = '';
      const state = currentState();
      if (state) render(state);
    }
  }

  async function doPreview(task: TaskConfig): Promise<void> {
    busy = true;
    try {
      const result = await api.preview(task.id);
      preview = result.items;
      const counts = Object.entries(result.kinds)
        .map(([kind, count]) => `${kindLabel(kind)} ${count}`)
        .join(' / ');
      ctx.toast(`清单：${result.items.length} 条（${counts}）`, 'info');
    } catch (error) {
      ctx.toast(`预览失败：${(error as Error).message}`, 'error');
    } finally {
      busy = false;
      signature = '';
      const state = currentState();
      if (state) render(state);
    }
  }

  return {
    root,
    update(state) {
      if (!draft && state.tasks.tasks.length && !state.tasks.activeRun) {
        render(state);
        return;
      }
      render(state);
    },
  };
}

function blankTask(): TaskConfig {
  return {
    id: `task-${Math.random().toString(36).slice(2, 10)}`,
    target: '',
    name: '',
    authorName: '',
    kinds: ['answer', 'article'],
    // 与宿主共用一份默认排序：评论数降序 → 点赞降序
    sort: DEFAULT_SORT.map((rule) => ({ ...rule })),
    flat: false,
    top: null,
    maxPages: null,
    days: null,
    since: null,
    until: null,
    limit: null,
    withComments: false,
    commentScan: 100,
    commentTop: 50,
    commentReplies: 10,
    /** 默认原图（不压缩、不降分辨率）。 */
    imageMode: 'original',
    useTaxonomy: false,
    taxonomyPath: null,
    incremental: true,
    full: false,
    force: false,
    offline: false,
    volumeLimit: 0,
  };
}

function checkbox(label: string, checked: boolean, handler: (checked: boolean) => void): HTMLElement {
  const input = el('input', { type: 'checkbox', checked: checked ? true : undefined });
  on(input, 'change', () => handler(input.checked));
  const wrapper = el('label', { class: 'switch' }, input, label);
  return wrapper;
}

function buildButton(label: string, variant: string, handler: () => void | Promise<void>): HTMLElement {
  const size = variant === 'xs' ? 'xs' : 'sm';
  const cls = variant === 'xs' ? 'btn xs' : variant === 'primary' || variant === 'danger' ? `btn ${size} ${variant}` : `btn ${size}`;
  const button = el('button', { class: cls }, label);
  on(button, 'click', () => {
    void handler();
  });
  return button;
}

function statusLabel(status: string): string {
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

function statusClass(status: string): string {
  if (status === 'running') return 'accent';
  if (status === 'success') return 'ok';
  if (status === 'partial') return 'warn';
  if (status === 'failure' || status === 'cancelled') return 'error';
  return '';
}

function statusClassForStage(status: string): string {
  if (status === 'start' || status === 'progress') return 'running';
  if (status === 'success') return 'success';
  if (status === 'partial') return 'partial';
  if (status === 'failure') return 'failure';
  return '';
}

void clear;
