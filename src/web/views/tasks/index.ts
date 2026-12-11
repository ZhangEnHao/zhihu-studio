/**
 * 任务管理页（编排层）。
 *
 * 组件划分：
 * - `draft.ts`        编辑态模型（纯数据，可单测）
 * - `task-row.ts`     列表行（键控复用，只 patch 变化的部分）
 * - `task-editor.ts`  表单（构建一次，之后只同步值）
 * - `components/drawer.ts`  右侧抽屉（通用）
 *
 * 交互约定（这次修掉的三处毛病）：
 * 1. 识别链接成功后，**已存在的任务会把 target/name/authorName 落库**，
 *    列表标题立刻跟着变（此前只有抽屉里更新，列表还叫「未命名」）；
 * 2. 保存后**抽屉保持打开、数据不清空**（此前保存即消失，看着像丢了）；
 * 3. 配置放到右侧抽屉，页面不再有「提示写在左侧」的常驻空态卡。
 */
import type { TaskConfig } from '../../../shared/contracts.js';
import { kindLabel } from '../../../shared/naming.js';
import { api } from '../../api.js';
import { createButton } from '../../components/button.js';
import { createDrawer, type DrawerHandle } from '../../components/drawer.js';
import { el, fill } from '../../dom.js';
import type { AppState } from '../../store.js';
import { store } from '../../store.js';
import type { ViewContext, ViewInstance } from '../../main.js';
import { TaskDraft } from './draft.js';
import { createTaskEditor, type TaskEditorView } from './task-editor.js';
import { createTaskRow, statusClass, statusLabel, type TaskRowModel, type TaskRowView } from './task-row.js';

export function mountTasksView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view view-scroll' });

  const listCard = el('div', { class: 'card' });
  root.append(listCard);

  let draft: TaskDraft | null = null;
  let editor: TaskEditorView | null = null;
  let drawer: DrawerHandle | null = null;
  let busy = false;

  /** 行视图按 task.id 复用（性能：进度事件不会重建列表）。 */
  const rows = new Map<string, TaskRowView>();
  const rowOrder: string[] = [];
  /** 列表签名：没变就完全不碰 DOM。 */
  let listSignature = '';

  const handlers = {
    onEdit: (task: TaskConfig) => openEditor(TaskDraft.fromSaved(task)),
    onRecognize: (task: TaskConfig) => {
      openEditor(TaskDraft.fromSaved(task));
      void recognize();
    },
    onPreview: (task: TaskConfig) => void preview(task),
    onRun: (task: TaskConfig) => void runTask(task.id),
    onCancel: (task: TaskConfig) => void cancelTask(task.id),
    onRebuild: (task: TaskConfig) => void rebuild(task.id),
    onRemove: (task: TaskConfig) => void removeTask(task),
  };

  // ---------------------------------------------------------------- 抽屉 / 编辑器
  function ensureDrawer(): DrawerHandle {
    if (!drawer) {
      drawer = createDrawer(root, {
        // 关掉抽屉不丢草稿：再次点「编辑」还接着改；想丢弃请点「取消」
        onClose: () => undefined,
        label: '任务配置',
      });
    }
    return drawer;
  }

  function openEditor(next: TaskDraft): void {
    draft = next;
    editor = null;
    const shell = ensureDrawer();
    shell.open({ title: shellTitle(), subtitle: shellSubtitle(), body: el('div'), footer: [] });
    // 依次构建（createTaskEditor 需要 draft 已就位）
    editor = createTaskEditor(draft, {
      onChange: () => refreshDrawerChrome(),
      onSave: () => save(),
      onCancel: () => closeEditor(),
      onRecognize: async () => {
        await recognize();
      },
    });
    shell.setBody(editor.body);
    shell.setFooter(editor.footer);
    // 打开后同步一次列表的选中态
    renderRows(currentTasks());
  }

  function shellTitle(): string {
    if (!draft) return '任务配置';
    return draft.persisted ? '任务配置' : '新建任务';
  }

  function shellSubtitle(): string {
    if (!draft) return '';
    const name = draft.displayName;
    if (name) return name;
    return draft.persisted ? '未命名' : '填链接 → 识别 → 保存';
  }

  function refreshDrawerChrome(): void {
    if (!draft) return;
    ensureDrawer().setTitle(shellTitle(), shellSubtitle());
    ensureDrawer().setFooter(buildFooter());
  }

  function buildFooter(): HTMLElement[] {
    if (!draft) return [];
    return [
      createButton('识别链接', { variant: 'ghost', onClick: () => void recognize() }),
      createButton('保存', { variant: 'primary', onClick: () => void save() }),
      createButton('取消', { variant: 'ghost', onClick: () => closeEditor() }),
    ];
  }

  /** 关掉抽屉但保留草稿；再次「编辑」同一个任务会带着未保存改动回来。 */
  function closeEditor(): void {
    drawer?.close();
  }

  function dropDraft(): void {
    draft = null;
    editor = null;
    drawer?.close();
  }

  // ---------------------------------------------------------------- 动作
  async function save(): Promise<void> {
    if (!draft || busy) return;

    // 没识别过（书名为空）就先识别：否则会存下一个没有书名的任务，列表只能显示「未命名」
    const needsRecognize = !draft.displayName && Boolean((draft.config.target ?? '').trim());
    if (!draft.displayName && !(draft.config.target ?? '').trim()) {
      ctx.toast('先填知乎链接或昵称，再保存', 'warn');
      return;
    }
    if (needsRecognize) {
      const recognized = await recognize({ closeAfter: false });
      if (!recognized) return; // 识别失败：不保存，抽屉留着让用户改链接
    }

    busy = true;
    try {
      const saved = await api.saveTask(draft!.toPayload());
      // **保存后不关闭、不清空**：把草稿换成服务端返回的版本（含 id），继续留在抽屉里
      draft = TaskDraft.fromSaved(saved);
      editor?.sync();
      refreshDrawerChrome();
      // 立刻反映到列表（不等下一次拉取），随后再全量刷新一次保证与服务端一致
      store.upsertTask(saved);
      ctx.toast('任务已保存', 'info');
      await ctx.refresh();
      renderRows(currentTasks());
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    } finally {
      busy = false;
    }
  }

  /**
   * 识别链接。
   *
   * 返回是否成功——「保存」在没有书名时要先靠它拿书名，失败就不能继续保存。
   * `closeAfter` 为真时识别成功后关闭抽屉（用户手动点「识别链接」的期望：识别完就收起）。
   */
  async function recognize(options: { closeAfter?: boolean } = {}): Promise<boolean> {
    if (!draft || busy) return false;
    const target = (draft.config.target ?? '').trim();
    if (!target) {
      ctx.toast('先填知乎链接或昵称，再点「识别链接」', 'warn');
      return false;
    }
    busy = true;
    try {
      const profile = await api.recognize(draft.config.id, target);
      draft.applyProfile(profile);
      editor?.sync();
      refreshDrawerChrome();

      // 已落库的任务：把识别结果写回去，列表标题才会跟着变。
      // 基数是**服务端已有的那份任务**（不是草稿），只覆盖 target/name/authorName，
      // 这样草稿里其它没保存的改动不会被「识别」顺手写进库。
      if (draft.persisted) {
        const serverTask = currentState()?.tasks.tasks.find((entry) => entry.config.id === draft?.config.id)?.config;
        const base = serverTask ?? draft.config;
        const saved = await api.saveTask({ ...base, ...draft.recognitionPatch() });
        draft = TaskDraft.fromSaved(saved);
        draft.profile = profile;
        editor?.sync();
        refreshDrawerChrome();
        // 本地先就地更新这一条，列表标题立刻跟着变；随后再全量刷新对齐服务端
        store.upsertTask(saved);
        await ctx.refresh();
        renderRows(currentTasks());
      }

      const bookName = draft.displayName;
      ctx.toast(
        bookName
          ? `识别到作者：${profile.screenName}（书名：${bookName}${draft.persisted ? '，已保存' : ''}）`
          : `识别到作者：${profile.screenName}`,
        'info',
      );

      // 识别成功的收尾：默认关掉抽屉（用户要的结果已经拿到了）
      if (options.closeAfter !== false) closeEditor();
      return true;
    } catch (error) {
      // 识别失败：抽屉保持打开、草稿保留，提示可读的原因
      ctx.toast(`识别失败：${(error as Error).message}`, 'error');
      return false;
    } finally {
      busy = false;
    }
  }

  async function preview(task: TaskConfig): Promise<void> {
    busy = true;
    try {
      const result = await api.preview(task.id);
      const counts = Object.entries(result.kinds)
        .map(([kind, count]) => `${kindLabel(kind)} ${count}`)
        .join(' / ');
      ctx.toast(`清单：${result.items.length} 条（${counts}）`, 'info');
    } catch (error) {
      ctx.toast(`预览失败：${(error as Error).message}`, 'error');
    } finally {
      busy = false;
    }
  }

  async function runTask(id: string): Promise<void> {
    try {
      await api.runTask(id);
      ctx.toast('已开始，进度见「运行日志」', 'info');
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  async function cancelTask(id: string): Promise<void> {
    try {
      await api.cancelTask(id);
      ctx.toast('已请求取消，正在收尾…', 'warn');
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  async function rebuild(id: string): Promise<void> {
    try {
      await api.rebuild(id);
      ctx.toast('离线重排版已开始（不联网，用本地数据）', 'info');
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  async function removeTask(task: TaskConfig): Promise<void> {
    if (!window.confirm(`删除任务「${task.name || task.target}」？（不会删掉已生成的书）`)) return;
    try {
      await api.removeTask(task.id);
      if (draft?.config.id === task.id) dropDraft();
      await ctx.refresh();
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  // ---------------------------------------------------------------- 列表渲染
  function currentState(): AppState | null {
    const store = (window as unknown as { __studio?: { store: { state: AppState } } }).__studio;
    return store?.store.state ?? null;
  }

  function currentTasks(): TaskRowModel[] {
    const state = currentState();
    if (!state) return [];
    const editingId = draft?.persisted ? draft.config.id : '';
    return state.tasks.tasks.map((entry) => ({
      config: entry.config,
      runtime: entry.runtime,
      progress: state.progress.get(entry.config.id) ?? entry.runtime?.progress,
      running: state.tasks.activeRun?.taskId === entry.config.id,
      editing: editingId === entry.config.id,
    }));
  }

  function renderRows(models: TaskRowModel[]): void {
    const signature = JSON.stringify(
      models.map((model) => [
        model.config.id,
        model.config.name,
        model.config.target,
        model.config.kinds,
        model.running,
        model.runtime?.status,
        model.editing,
      ]),
    );
    const bodySelector = listCard.querySelector('.task-list');
    const body = bodySelector instanceof HTMLElement ? bodySelector : null;

    if (!body) return;

    if (signature === listSignature) {
      applyProgress(models);
      return;
    }
    listSignature = signature;

    const seen = new Set<string>();
    for (const model of models) {
      seen.add(model.config.id);
      const existing = rows.get(model.config.id);
      if (existing) {
        existing.patch(model);
        continue;
      }
      const view = createTaskRow(model, handlers);
      rows.set(model.config.id, view);
      body.append(view.root);
    }
    for (const [id, view] of rows) {
      if (seen.has(id)) continue;
      view.root.remove();
      rows.delete(id);
    }
    // 顺序若有变化（服务端重排）按新顺序摆放，未变化时这一步是空操作
    rowOrder.length = 0;
    for (const model of models) {
      rowOrder.push(model.config.id);
      const view = rows.get(model.config.id);
      if (view) body.append(view.root);
    }
    applyProgress(models);
  }

  function applyProgress(models: TaskRowModel[]): void {
    for (const model of models) {
      const progress = model.progress;
      const bar = listCard.querySelector<HTMLElement>(`[data-bar="${model.config.id}"]`);
      if (!bar || !progress) continue;
      const percent = progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
      bar.style.width = `${percent}%`;
    }
  }

  function renderShell(state: AppState): void {
    const head = el(
      'div',
      { class: 'card-head' },
      el('h2', {}, `任务（${state.tasks.tasks.length}）`),
      el('span', { class: 'chip' }, state.tasks.activeRun ? '有任务在运行' : '空闲'),
      el('div', { class: 'spacer' }),
      createButton('新建任务', {
        variant: 'primary',
        onClick: () => openEditor(TaskDraft.createNew()),
      }),
    );
    const body = el('div', { class: 'task-list' });
    if (!state.tasks.tasks.length) {
      body.append(el('div', { class: 'empty' }, '还没有任务。点右上角「新建任务」，把知乎主页链接粘进来。'));
    }
    fill(listCard, head, body);
    listSignature = '';
    renderRows(currentTasks());
  }

  let shellSignature = '';

  return {
    root,
    update(state) {
      const nextShell = JSON.stringify({
        count: state.tasks.tasks.length,
        active: state.tasks.activeRun?.taskId ?? '',
      });
      if (nextShell !== shellSignature) {
        shellSignature = nextShell;
        renderShell(state);
        return;
      }
      renderRows(currentTasks());
    },
    destroy() {
      drawer?.destroy();
      drawer = null;
      rows.clear();
    },
  };
}

export { statusClass, statusLabel };
