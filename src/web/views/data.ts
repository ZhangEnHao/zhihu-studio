/** 数据浏览页：看抓到的条目、检查正文、手改分类后一键重排。 */
import type { DataItemRow, DataOverview, ItemRecord } from '../../shared/contracts.js';
import { api } from '../api.js';
import { clear, debounce, el, fmtBytes, fmtNumber, fmtTime, on, stripMarkdown } from '../dom.js';
import type { AppState } from '../store.js';
import type { ViewContext, ViewInstance } from '../main.js';

export function mountDataView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view' });
  const toolbar = el('div', { class: 'card tight' });
  const split = el('div', { class: 'split' });
  const listCard = el('div', { class: 'card' });
  const detailCard = el('div', { class: 'card' });
  split.append(listCard, detailCard);
  root.append(toolbar, split);

  let taskId: string | undefined;
  let overview: DataOverview | null = null;
  let rows: DataItemRow[] = [];
  let total = 0;
  let page = 1;
  let pageSize = 60;
  let query = { q: '', kind: '', topic: '', sort: 'voteup', dir: 'desc', minVote: '0' };
  let selected: ItemRecord | null = null;
  let mode: 'items' | 'topics' = 'items';
  let topicsDraft = '';
  let loading = false;
  let listSignature = '';

  const reload = debounce(() => {
    void loadPage();
  }, 220);

  async function ensureTask(state: AppState): Promise<void> {
    const available = state.tasks.tasks.map((entry) => entry.config.id);
    if (!taskId || !available.includes(taskId)) {
      taskId = state.selectedTaskId ?? available[0];
    }
    if (!taskId) return;
    if (!overview) {
      loading = true;
      try {
        overview = await api.data(taskId);
      } catch (error) {
        ctx.toast(`读取工作区失败：${(error as Error).message}`, 'error');
        overview = null;
      } finally {
        loading = false;
      }
      await loadPage();
    }
  }

  async function loadPage(): Promise<void> {
    if (!taskId) return;
    loading = true;
    try {
      const result = await api.items(taskId, {
        page: String(page),
        pageSize: String(pageSize),
        ...query,
      });
      rows = result.rows;
      total = result.total;
      listSignature = '';
    } catch (error) {
      ctx.toast(`读取内容失败：${(error as Error).message}`, 'error');
    } finally {
      loading = false;
      render();
    }
  }

  async function loadTopics(): Promise<void> {
    if (!taskId) return;
    try {
      const result = await api.topics(taskId);
      topicsDraft = JSON.stringify(result.topics, null, 2);
      render();
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  function renderToolbar(state: AppState): void {
    const taskSelect = el(
      'select',
      { class: 'select sm' },
      ...state.tasks.tasks.map((entry) =>
        el(
          'option',
          { value: entry.config.id, selected: entry.config.id === taskId },
          entry.config.name || entry.config.target || entry.config.id,
        ),
      ),
    );
    on(taskSelect, 'change', () => {
      taskId = taskSelect.value;
      overview = null;
      rows = [];
      selected = null;
      page = 1;
      void ensureTask(state);
    });

    const modeItems = el('button', { class: `btn sm${mode === 'items' ? ' primary' : ''}` }, '内容列表');
    on(modeItems, 'click', () => {
      mode = 'items';
      render();
    });
    const modeTopics = el('button', { class: `btn sm${mode === 'topics' ? ' primary' : ''}` }, '分类编辑');
    on(modeTopics, 'click', () => {
      mode = 'topics';
      if (!topicsDraft) void loadTopics();
      render();
    });

    const stats = overview
      ? el(
          'div',
          { class: 'row' },
          el('span', { class: 'chip' }, `条目 ${overview.itemCount}`),
          el('span', { class: 'chip' }, `含评论 ${overview.withComments}`),
          el('span', { class: 'chip' }, `图片 ${overview.imageCount} · ${fmtBytes(overview.imageBytes)}`),
          el('span', { class: 'chip accent' }, `主题 ${overview.topics.length}`),
          overview.profile ? el('span', { class: 'chip' }, overview.profile.screenName) : null,
        )
      : el('span', { class: 'chip warn' }, loading ? '读取中…' : '该任务还没有本地数据');

    toolbar.replaceChildren(
      el(
        'div',
        { class: 'row' },
        taskSelect,
        modeItems,
        modeTopics,
        el('div', { style: 'flex:1' }),
        stats,
        buildButton('刷新', '', () => {
          overview = null;
          void ensureTask(state);
        }),
        overview
          ? buildButton('打开目录', '', async () => {
              try {
                await api.openPath((overview as DataOverview & { root?: string }).root ?? '');
              } catch {
                ctx.toast('目录路径不可用，请到输出历史里打开', 'warn');
              }
            })
          : null,
      ),
    );
  }

  function renderList(): void {
    const head = el(
      'div',
      { class: 'card-head' },
      el('h3', {}, `内容（${total}）`),
      el('div', { class: 'spacer' }),
      el('span', { class: 'chip' }, `第 ${page} 页`),
      buildButton('上一页', '', () => {
        if (page > 1) {
          page -= 1;
          void loadPage();
        }
      }),
      buildButton('下一页', '', () => {
        if (page * pageSize < total) {
          page += 1;
          void loadPage();
        }
      }),
    );

    const searchInput = el('input', { class: 'input sm', placeholder: '搜索标题/ID', value: query.q, style: 'width:180px' });
    on(
      searchInput,
      'input',
      debounce(() => {
        query = { ...query, q: searchInput.value };
        page = 1;
        void loadPage();
      }, 300),
    );

    const kindSelect = el(
      'select',
      { class: 'select sm' },
      el('option', { value: '' }, '全部类型'),
      el('option', { value: 'answer', selected: query.kind === 'answer' }, '回答'),
      el('option', { value: 'article', selected: query.kind === 'article' }, '文章'),
    );
    on(kindSelect, 'change', () => {
      query = { ...query, kind: kindSelect.value };
      page = 1;
      void loadPage();
    });

    const topicSelect = el(
      'select',
      { class: 'select sm' },
      el('option', { value: '' }, '全部主题'),
      ...(overview?.topics ?? []).map((topic) =>
        el('option', { value: topic.name, selected: query.topic === topic.name }, `${topic.name}（${topic.count}）`),
      ),
    );
    on(topicSelect, 'change', () => {
      query = { ...query, topic: topicSelect.value };
      page = 1;
      void loadPage();
    });

    const sortSelect = el(
      'select',
      { class: 'select sm' },
      el('option', { value: 'voteup', selected: query.sort === 'voteup' }, '按赞同'),
      el('option', { value: 'createdAt', selected: query.sort === 'createdAt' }, '按时间'),
      el('option', { value: 'comments', selected: query.sort === 'comments' }, '按评论'),
      el('option', { value: 'title', selected: query.sort === 'title' }, '按标题'),
    );
    on(sortSelect, 'change', () => {
      query = { ...query, sort: sortSelect.value };
      void loadPage();
    });

    const filters = el('div', { class: 'row', style: 'margin-bottom:10px' }, searchInput, kindSelect, topicSelect, sortSelect);

    const table = el('table', { class: 'data' });
    const thead = el(
      'thead',
      {},
      el(
        'tr',
        {},
        el('th', {}, '类型'),
        el('th', {}, '标题'),
        el('th', {}, '主题'),
        el('th', {}, '赞同'),
        el('th', {}, '评论'),
        el('th', {}, '发表时间'),
      ),
    );
    const tbody = el('tbody', {});
    for (const row of rows) {
      const tr = el(
        'tr',
        { class: selected?.id === row.id ? 'selected' : '' },
        el('td', {}, row.kind === 'answer' ? '回答' : '文章'),
        el('td', { class: 'wrap' }, row.title || '(无标题)'),
        el('td', {}, row.topic ?? '—'),
        el('td', {}, fmtNumber(row.voteup)),
        el('td', {}, fmtNumber(row.commentCount)),
        el('td', {}, fmtTime(row.createdAt)),
      );
      on(tr, 'click', () => {
        void openItem(row);
      });
      tbody.append(tr);
    }
    table.append(thead, tbody);

    const wrap = el('div', { class: 'table-wrap' }, table);
    listCard.replaceChildren(head, filters, rows.length ? wrap : el('div', { class: 'empty' }, '没有匹配的内容'));
  }

  async function openItem(row: DataItemRow): Promise<void> {
    if (!taskId) return;
    try {
      selected = await api.item(taskId, row.kind, row.id);
      render();
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  function renderDetail(): void {
    if (!selected) {
      detailCard.replaceChildren(el('div', { class: 'empty' }, '点左侧任意一行查看正文。'));
      return;
    }
    const item = selected;
    const head = el(
      'div',
      { class: 'card-head' },
      el('h3', { class: 'ellipsis', style: 'max-width:60%' }, item.title || '(无标题)'),
      el('div', { class: 'spacer' }),
      el('span', { class: 'chip' }, item.kind === 'answer' ? '回答' : '文章'),
      el('span', { class: 'chip' }, item.topic ?? '未分类'),
      buildButton('清除', '', () => {
        selected = null;
        render();
      }),
    );
    const meta = el(
      'div',
      { class: 'small muted', style: 'margin-bottom:8px' },
      `赞同 ${fmtNumber(item.voteup)} · 评论 ${fmtNumber(item.commentCount)} · 保留评论 ${fmtNumber(
        item.commentsKept ?? 0,
      )} · 图片 ${item.images?.length ?? 0} · ${fmtTime(item.createdAt)} · 正文 ${item.bodyMd.length} 字`,
    );
    const body = el('div', { class: 'body-preview' }, stripMarkdown(item.bodyMd) || '（正文为空）');
    const comments = (item.comments ?? []).slice(0, 8).map((comment) =>
      el(
        'div',
        { class: 'small', style: 'border-top:1px solid var(--border);padding:6px 0' },
        el('strong', {}, `@${comment.author}`),
        comment.isAuthor ? el('span', { class: 'chip accent', style: 'margin-left:6px' }, '作者') : null,
        el('span', { class: 'muted', style: 'margin-left:6px' }, `${comment.voteup} 赞`),
        el('div', { class: 'muted' }, (comment.text ?? '').slice(0, 200)),
      ),
    );
    detailCard.replaceChildren(
      head,
      meta,
      body,
      (item.comments?.length ?? 0) > 0
        ? el('div', { class: 'card-head', style: 'margin-top:10px' }, el('h3', {}, `评论区（前 8 条 / 共 ${item.comments?.length}）`))
        : el('div', {}),
      ...comments,
    );
  }

  function renderTopics(): void {
    const textarea = el('textarea', { class: 'textarea', spellcheck: 'false' }, topicsDraft);
    on(textarea, 'input', () => {
      topicsDraft = textarea.value;
    });
    listCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h3', {}, '分类表（_topics.json）'),
        el('div', { class: 'spacer' }),
        buildButton('重新读取', '', () => void loadTopics()),
        buildButton('保存', 'primary', async () => {
          try {
            const parsed = JSON.parse(topicsDraft) as Record<string, string[]>;
            await api.saveTopics(taskId as string, parsed);
            ctx.toast('分类表已保存；点「离线重排」按新分类重新出书', 'info');
          } catch (error) {
            ctx.toast(`保存失败：${(error as Error).message}`, 'error');
          }
        }),
        buildButton('保存并重排', 'primary', async () => {
          try {
            const parsed = JSON.parse(topicsDraft) as Record<string, string[]>;
            await api.saveTopics(taskId as string, parsed);
            await api.rebuild(taskId as string);
            ctx.toast('已保存分类并开始离线重排（进度见运行日志）', 'info');
          } catch (error) {
            ctx.toast(`重排失败：${(error as Error).message}`, 'error');
          }
        }),
      ),
      el('div', { class: 'small muted', style: 'margin-bottom:8px' }, '格式：{"主题名": ["条目id", ...]}。改完保存后重排即可，不会重新抓取。'),
      textarea,
      el(
        'div',
        { class: 'small muted', style: 'margin-top:8px' },
        `当前主题：${(overview?.topics ?? []).map((topic) => `${topic.name}(${topic.count})`).join('、') || '—'}`,
      ),
    );
    detailCard.replaceChildren(
      el('div', { class: 'card-head' }, el('h3', {}, '主题分布')),
      ...(overview?.topics ?? []).map((topic) =>
        el(
          'div',
          { class: 'row', style: 'justify-content:space-between;border-bottom:1px solid var(--border);padding:5px 0' },
          el('span', {}, topic.name),
          el('span', { class: 'muted' }, `${topic.count} 篇`),
        ),
      ),
    );
  }

  let signature = '';
  function render(): void {
    const state = currentState();
    if (state) renderToolbar(state);
    if (mode === 'topics') {
      renderTopics();
      return;
    }
    const next = `${taskId}|${rows.length}|${total}|${page}|${selected?.id ?? ''}|${JSON.stringify(query)}|${
      overview?.itemCount ?? 0
    }`;
    if (next !== signature) {
      signature = next;
      renderList();
      renderDetail();
    }
  }

  function currentState(): AppState | null {
    const holder = (window as unknown as { __studio?: { store: { state: AppState } } }).__studio;
    return holder?.store.state ?? null;
  }

  return {
    root,
    update(state: AppState) {
      void ensureTask(state).then(() => render());
    },
    destroy() {
      clear(root);
      void listSignature;
      void loading;
    },
  };
}

function buildButton(label: string, variant: string, handler: () => void | Promise<void>): HTMLElement {
  const cls = variant === 'primary' ? 'btn sm primary' : variant === 'danger' ? 'btn sm danger' : 'btn sm';
  const button = el('button', { class: cls }, label);
  on(button, 'click', () => {
    void handler();
  });
  return button;
}
