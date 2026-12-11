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
    onOpenDir: (task: TaskConfig) => void openOutputDir(task.id),
    onRemove: (task: TaskConfig) => void removeTask(task),
  };

  // ---------------------------------------------------------------- 抽屉 / 编辑器
  function ensureDrawer(): DrawerHandle {
    if (!drawer) {
      drawer = createDrawer(root, {
        // 关掉抽屉不丢草稿：再次点「编辑」还接着改；想丢弃请点「取消」
        onClose: () => undefined,
        // 表单里是用户正在填的东西：点遮罩 / 按 ESC 都不该关（误触就白填了）
        closeOnOverlay: false,
        closeOnEscape: false,
        // 但「×」和「取消」是显式动作：有未保存修改时先确认一次
        canClose: () => {
          if (!draft?.dirty) return true;
          return window.confirm('放弃未保存的修改？');
        },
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
    // 识别/保存进行中：按钮禁用，避免连点重复请求（识别本身要打知乎接口）
    return [
      createButton('识别链接', { variant: 'ghost', disabled: busy, onClick: () => void recognize() }),
      createButton('保存', { variant: 'primary', disabled: busy, onClick: () => void save() }),
      createButton('取消', { variant: 'ghost', onClick: () => closeEditor() }),
    ];
  }

  /** 用户显式关闭（取消 / ×）：走守卫，有未保存修改会先确认。 */
  function closeEditor(): void {
    drawer?.requestClose();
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
      const recognized = await recognize();
      if (!recognized) return; // 识别失败：不保存，抽屉留着让用户改链接
    }

    busy = true;
    try {
      const saved = await api.saveTask(draft!.toPayload());
      // 保存成功 = 这一轮编辑结束：原地采纳服务端结果（不清空草稿、不换对象），然后收起抽屉
      draft!.adopt(saved);
      editor?.sync();
      // 立刻反映到列表（不等下一次拉取），随后再全量刷新一次保证与服务端一致
      store.upsertTask(saved);
      ctx.toast('任务已保存', 'info');
      await ctx.refresh();
      renderRows(currentTasks());
      // 关闭前把 draft 清掉：此时没有「未保存修改」，不该弹确认框
      draft = null;
      editor = null;
      drawer?.close();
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
   * **识别成功后抽屉保持打开**：用户通常识别完还要核对/改参数再保存，
   * 关掉抽屉会让「识别」变成一次白跑的往返。
   */
  async function recognize(): Promise<boolean> {
    if (!draft || busy) return false;
    const target = (draft.config.target ?? '').trim();
    if (!target) {
      ctx.toast('先填知乎链接或昵称，再点「识别链接」', 'warn');
      return false;
    }
    busy = true;
    refreshDrawerChrome();
    editor?.setRecognition('busy', '正在识别作者…');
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
        // 原地采纳：表单组件持有的是这个草稿对象，不能换成新实例
        draft.adopt(saved);
        draft.profile = profile;
        editor?.sync();
        refreshDrawerChrome();
        // 本地先就地更新这一条，列表标题立刻跟着变；随后再全量刷新对齐服务端
        store.upsertTask(saved);
        await ctx.refresh();
        renderRows(currentTasks());
      }

      const bookName = draft.displayName;
      editor?.setRecognition(
        'ok',
        bookName ? `已识别：${profile.screenName}（书名：${bookName}）` : `已识别：${profile.screenName}`,
      );
      ctx.toast(
        bookName ? `识别到作者：${profile.screenName}（书名：${bookName}）` : `识别到作者：${profile.screenName}`,
        'info',
      );
      // **识别成功不关抽屉**：用户通常还要核对/改参数再保存，关掉等于白跑一次往返
      return true;
    } catch (error) {
      // 识别失败：抽屉保持打开、草稿保留，并把原因写在表单顶部（不只靠角落 toast）
      const message = (error as Error).message;
      editor?.setRecognition('error', `识别失败：${message}`);
      ctx.toast(`识别失败：${message}`, 'error');
      return false;
    } finally {
      busy = false;
      refreshDrawerChrome(); // 恢复按钮可用状态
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

  /**
   * 打开这个任务的产物目录。
   *
   * 目录由服务端解析（最近一次生成的 outputDir / 按 target 精确匹配的工作区），
   * 界面不拼路径：书名、分卷、自定义产物目录都会让「output/<昵称>」这种猜测失效。
   */
  async function openOutputDir(id: string): Promise<void> {
    try {
      const result = await api.openTaskDir(id);
      ctx.toast(`已打开：${result.path}`, 'info');
    } catch (error) {
      ctx.toast((error as Error).message, 'warn');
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
