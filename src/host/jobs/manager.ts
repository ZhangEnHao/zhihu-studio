/**
 * 任务管理器：任务配置持久化 + 运行编排 + 运行态广播。
 *
 * 同一时刻只跑一个任务：知乎同一浏览器会话串行抓取既稳又快（并发只会把风控招来），
 * 而且两个任务写同一个工作区目录会互相踩。
 */
import fsp from 'node:fs/promises';

import type {
  AppSettings,
  AuthorProfile,
  BuildResultSummary,
  ItemRef,
  LogLevel,
  OutputRecord,
  RunProgress,
  TaskConfig,
  TaskRuntime,
  TaskStatus,
} from '../../shared/contracts.js';
import { DEFAULT_SORT, STAGE_ORDER, STAGE_TITLE } from '../../shared/contracts.js';
import type { ConfigStore } from '../config.js';
import type { EventBus } from '../events.js';
import { LogBus, ScopedLogger } from '../logbus.js';
import { DEFAULT_STAGES } from '../pipeline/stages.js';
import { CancelledError, StageRegistry, type BuildState, type StageHooks } from '../pipeline/registry.js';
import { WorkspaceStore, bookRootFor, findWorkspaceByTarget, newBuildId } from '../workspace/store.js';
import { EngineSupervisor, EngineError } from '../engine/supervisor.js';
import { loadPacks, probePack, type PackSource } from '../engine/packs.js';
import { ensureDir, exists, readJsonSync, writeJsonAtomic } from '../util/fsx.js';
import { newId } from '../util/text.js';
import path from 'node:path';

export interface TaskView {
  config: TaskConfig;
  runtime: TaskRuntime;
}

export function createTask(partial: Partial<TaskConfig> = {}, settings?: AppSettings): TaskConfig {
  return {
    id: partial.id ?? newId('task'),
    target: partial.target ?? '',
    fetchDriver: partial.fetchDriver,
    name: partial.name,
    authorName: partial.authorName,
    kinds: partial.kinds?.length ? partial.kinds : ['answer', 'article'],
    sort: partial.sort?.length ? partial.sort : DEFAULT_SORT.map((rule) => ({ ...rule })),
    flat: partial.flat ?? false,
    top: partial.top ?? null,
    maxPages: partial.maxPages ?? null,
    days: partial.days ?? null,
    since: partial.since ?? null,
    until: partial.until ?? null,
    limit: partial.limit ?? null,
    withComments: partial.withComments ?? false,
    commentScan: partial.commentScan ?? 100,
    commentTop: partial.commentTop ?? 50,
    commentReplies: partial.commentReplies ?? 10,
    imageMode: partial.imageMode ?? settings?.defaultImageMode ?? 'original',
    useTaxonomy: partial.useTaxonomy ?? false,
    taxonomyPath: partial.taxonomyPath ?? null,
    incremental: partial.incremental ?? true,
    full: partial.full ?? false,
    force: partial.force ?? false,
    offline: partial.offline ?? false,
    volumeLimit: partial.volumeLimit ?? 0,
  };
}

export class TaskManager {
  private tasks: TaskConfig[] = [];
  private runtimes = new Map<string, TaskRuntime>();
  private active: { taskId: string; runId: string; controller: AbortController } | null = null;
  private supervisor: EngineSupervisor | null = null;
  private supervisorPackId = '';

  constructor(
    private readonly config: ConfigStore,
    private readonly logBus: LogBus,
    private readonly events: EventBus,
  ) {
    this.tasks = readJsonSync<TaskConfig[]>(this.config.paths.tasksFile, []).map((task) => createTask(task, this.config.get()));
    for (const task of this.tasks) {
      this.runtimes.set(task.id, { taskId: task.id, status: 'idle' });
    }
    this.logBus.subscribe((entries) => this.events.log(entries));
  }

  // ---------------------------------------------------------------- 任务 CRUD
  list(): TaskView[] {
    return this.tasks.map((task) => ({ config: task, runtime: this.runtimes.get(task.id) ?? { taskId: task.id, status: 'idle' } }));
  }

  get(taskId: string): TaskConfig | undefined {
    return this.tasks.find((task) => task.id === taskId);
  }

  runtimeOf(taskId: string): TaskRuntime {
    return this.runtimes.get(taskId) ?? { taskId, status: 'idle' };
  }

  async save(partial: Partial<TaskConfig> & { id?: string }): Promise<TaskConfig> {
    const existing = partial.id ? this.get(partial.id) : undefined;
    const next = createTask({ ...existing, ...partial, id: existing?.id ?? partial.id }, this.config.get());
    const index = this.tasks.findIndex((task) => task.id === next.id);
    if (index === -1) this.tasks.push(next);
    else this.tasks[index] = next;
    if (!this.runtimes.has(next.id)) this.runtimes.set(next.id, { taskId: next.id, status: 'idle' });
    await this.persist();
    this.emitState();
    return next;
  }

  async remove(taskId: string): Promise<void> {
    if (this.active?.taskId === taskId) {
      this.cancel(taskId);
    }
    this.tasks = this.tasks.filter((task) => task.id !== taskId);
    this.runtimes.delete(taskId);
    await this.persist();
    this.emitState();
  }

  private async persist(): Promise<void> {
    await writeJsonAtomic(this.config.paths.tasksFile, this.tasks, 2);
  }

  snapshot(): { tasks: TaskView[]; activeRun: { taskId: string; runId: string } | null } {
    return {
      tasks: this.list(),
      activeRun: this.active ? { taskId: this.active.taskId, runId: this.active.runId } : null,
    };
  }

  emitState(): void {
    this.events.state(this.snapshot());
  }

  // ---------------------------------------------------------------- 引擎
  ensureSupervisor(): EngineSupervisor {
    const settings = this.config.get();
    const packs = loadPacks([this.config.paths.packsDir, this.config.paths.userPacksDir]);
    const pack = pickPack(packs, settings);
    if (!pack) throw new EngineError('NO_PACK', '没有找到任何引擎包（packs/ 目录为空）');
    if (this.supervisor && this.supervisorPackId === pack.manifest.id) return this.supervisor;
    const probed = probePack(pack, settings);
    // 设置里配置的额外环境变量覆盖到包上（自建镜像/签名器等高级用法）
    if (settings.packEnv && Object.keys(settings.packEnv).length) {
      probed.runtime = { ...probed.runtime, env: { ...(probed.runtime.env ?? {}), ...settings.packEnv } };
    }
    this.supervisor = new EngineSupervisor({
      pack: probed,
      settings,
      dataDir: this.config.paths.dataDir,
      runtimeDir: this.config.paths.runDir,
      logger: new ScopedLogger(this.logBus, { source: `engine:${pack.manifest.id}`, scope: 'supervisor' }),
    });
    this.supervisorPackId = pack.manifest.id;
    return this.supervisor;
  }

  engineStatus(): ReturnType<EngineSupervisor['status']> | null {
    return this.supervisor?.status() ?? null;
  }

  /** 登录 / 检查登录态：日志通过 SSE 实时进界面。 */
  async login(taskIdless?: { timeoutMs?: number }): Promise<{ loggedIn: boolean; name: string }> {
    const supervisor = this.ensureSupervisor();
    const logger = new ScopedLogger(this.logBus, { source: 'engine', scope: 'auth' });
    const client = await supervisor.ensureReady();
    const result = await client.call<{ loggedIn?: boolean; name?: string }>(
      'auth.login',
      { timeoutMs: taskIdless?.timeoutMs ?? 300000 },
      { idleTimeoutMs: 0 },
    );
    logger.info(result?.loggedIn ? `已登录：${result.name ?? ''}` : '未检测到登录态');
    return { loggedIn: Boolean(result?.loggedIn), name: result?.name ?? '' };
  }

  async authStatus(): Promise<{ loggedIn: boolean; name: string }> {
    const supervisor = this.ensureSupervisor();
    const client = await supervisor.ensureReady();
    const result = await client.call<{ loggedIn?: boolean; name?: string }>('auth.status', {}, { idleTimeoutMs: 120000 });
    return { loggedIn: Boolean(result?.loggedIn), name: result?.name ?? '' };
  }

  async selftest(): Promise<unknown> {
    const supervisor = this.ensureSupervisor();
    const client = await supervisor.ensureReady();
    return client.call('selftest', {}, { idleTimeoutMs: 120000 });
  }

  /** 识别链接：解析成作者资料（界面「识别链接」按钮）。 */
  async recognize(target: string): Promise<AuthorProfile> {
    const supervisor = this.ensureSupervisor();
    const client = await supervisor.ensureReady();
    const result = await client.call<{ profile?: AuthorProfile } | AuthorProfile>('profile.resolve', { target });
    const profile = (result as { profile?: AuthorProfile }).profile ?? (result as AuthorProfile);
    if (!profile?.token) throw new Error('没解析出作者，检查链接是否有效或是否已登录');
    return profile;
  }

  /** 预览清单：只翻列表，不抓正文。 */
  async preview(taskId: string): Promise<{ items: ItemRef[]; kinds: Record<string, number> }> {
    const task = this.get(taskId);
    if (!task) throw new Error('任务不存在');
    const supervisor = this.ensureSupervisor();
    const client = await supervisor.ensureReady();
    const profileResult = await client.call<{ profile?: AuthorProfile } | AuthorProfile>('profile.resolve', {
      target: task.target,
    });
    const profile = (profileResult as { profile?: AuthorProfile }).profile ?? (profileResult as AuthorProfile);
    const items: ItemRef[] = [];
    const kinds: Record<string, number> = {};
    for (const kind of task.kinds) {
      for await (const event of client.stream('source.list', {
        target: profile.token,
        kind,
        maxPages: task.maxPages ?? null,
        full: false,
      })) {
        if (event.t !== 'item') continue;
        items.push(event.item);
        kinds[kind] = (kinds[kind] ?? 0) + 1;
      }
    }
    items.sort((a, b) => (b.voteup ?? 0) - (a.voteup ?? 0));
    return { items, kinds };
  }

  // ---------------------------------------------------------------- 运行
  isBusy(): boolean {
    return this.active !== null;
  }

  async start(taskId: string, overrides: Partial<TaskConfig> = {}): Promise<{ runId: string }> {
    const base = this.get(taskId);
    if (!base) throw new Error('任务不存在');
    const task = createTask({ ...base, ...overrides, id: base.id }, this.config.get());
    if (this.active) {
      throw new Error(`已有任务在运行（${this.active.taskId}），请等它结束或先取消`);
    }
    const runId = newId('run');
    const controller = new AbortController();
    this.active = { taskId, runId, controller };
    const startedAt = Date.now();
    this.setRuntime(taskId, { taskId, status: 'running', runId, startedAt, message: '开始运行' });
    this.emitState();

    // 后台跑，立即返回 runId，界面用 SSE 看进度
    void this.execute(task, runId, controller, startedAt).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logBus.append('error', `任务执行异常：${message}`, { source: 'pipeline', runId, taskId });
    });

    return { runId };
  }

  private async execute(
    task: TaskConfig,
    runId: string,
    controller: AbortController,
    startedAt: number,
  ): Promise<void> {
    const settings = this.config.get();
    const logger = new ScopedLogger(this.logBus, { source: 'pipeline', runId, taskId: task.id }, false);
    const progressByStage = new Map<string, RunProgress>();
    let currentStage = 'config';

    const state: BuildState = {
      task: { ...task },
      settings,
      logger,
      engine: null,
      outputDir: this.config.paths.outputDir,
      items: [],
      pending: [],
      topics: [],
      warnings: [],
      offline: Boolean(task.offline),
      stats: { fetched: 0, cached: 0, skipped: 0, commentFetched: 0, commentCached: 0 },
      cancelled: false,
    };

    const publishProgress = (): void => {
      const progress = progressByStage.get(currentStage);
      if (!progress) return;
      const runtime = this.runtimeOf(task.id);
      this.runtimes.set(task.id, { ...runtime, progress });
      this.events.progress({ taskId: task.id, runId, progress, stages: [...progressByStage.values()] });
    };

    const hooks: StageHooks = {
      report: (status, options = {}) => {
        const stage = currentStage as (typeof STAGE_ORDER)[number];
        const message = options.message ?? '';
        const previous = progressByStage.get(stage);
        progressByStage.set(stage, {
          runId,
          taskId: task.id,
          stage,
          stageTitle: STAGE_TITLE[stage] ?? stage,
          status,
          done: options.done ?? previous?.done ?? 0,
          total: options.total ?? previous?.total ?? 0,
          message,
          updatedAt: Date.now(),
        } as RunProgress);
        publishProgress();
        if (status === 'success' || status === 'failure' || status === 'partial') {
          logger.write(
            status === 'failure' ? 'error' : status === 'partial' ? 'warn' : 'info',
            `【${STAGE_TITLE[stage] ?? stage}】${message || status}`,
            { stage },
          );
        }
      },
      isCancelled: () => controller.signal.aborted,
      throwIfCancelled: () => {
        if (controller.signal.aborted) throw new CancelledError();
      },
    };

    const registry = new StageRegistry(DEFAULT_STAGES);

    try {
      if (!task.offline) {
        state.engine = (await this.ensureSupervisor().ensureReady()) as BuildState['engine'];
      }
      await registry.run(state, hooks, (stage) => {
        currentStage = stage.id;
        logger.info(`▶ 阶段：${STAGE_TITLE[stage.id] ?? stage.id}`, { stage: stage.id });
      });

      const finishedAt = Date.now();
      const summary: BuildResultSummary = {
        ...(state.result as BuildResultSummary),
        warnings: state.warnings,
        finishedAt,
        durationMs: finishedAt - startedAt,
      };
      // 输出历史
      const root = state.store?.root;
      if (root) {
        const record: OutputRecord = {
          id: newBuildId(),
          taskId: task.id,
          bookTitle: summary.bookTitle ?? task.name ?? task.target,
          outputDir: summary.outputDir ?? root,
          createdAt: finishedAt,
          status: state.warnings.length ? 'partial' : 'success',
          message: `${summary.itemCount} 篇 · ${summary.volumes} 卷 · ${summary.warnings.length} 条提示`,
          itemCount: summary.itemCount,
          volumes: summary.volumes,
          epub: summary.epub ?? [],
          markdownIndex: summary.markdownIndex ?? '',
          bytes: summary.bytes ?? 0,
        };
        await state.store?.appendBuild(record);
      }
      this.setRuntime(task.id, {
        taskId: task.id,
        status: state.warnings.length ? 'partial' : 'success',
        runId,
        startedAt,
        finishedAt,
        message: `完成：${summary.itemCount} 篇 / ${summary.volumes} 卷`,
        result: summary,
        progress: progressByStage.get('report') ?? progressByStage.get(currentStage as never),
      });
      logger.info(
        `✅ 完成：${summary.itemCount} 篇 · ${summary.topicCount} 个主题 · ${summary.volumes} 卷 · ${Math.round(
          (finishedAt - startedAt) / 1000,
        )}s`,
      );
      if (state.warnings.length) {
        for (const warning of state.warnings) logger.warn(warning);
      }
      if (settings.openOutputOnFinish && summary.outputDir) {
        this.events.toast(`已生成：${summary.outputDir}`);
      }
    } catch (error) {
      const cancelled = error instanceof CancelledError || controller.signal.aborted;
      const message = error instanceof Error ? error.message : String(error);
      const status: TaskStatus = cancelled ? 'cancelled' : 'failure';
      this.setRuntime(task.id, {
        taskId: task.id,
        status,
        runId,
        startedAt,
        finishedAt: Date.now(),
        message: cancelled ? '已取消' : message,
        progress: progressByStage.get(currentStage as never),
      });
      if (cancelled) logger.warn('任务已取消（缓存保留，下次接着跑）');
      else logger.error(`❌ 任务失败：${message}`);
    } finally {
      this.active = null;
      this.supervisor?.status();
      this.emitState();
    }
  }

  private setRuntime(taskId: string, runtime: TaskRuntime): void {
    this.runtimes.set(taskId, runtime);
  }

  cancel(taskId: string): boolean {
    if (!this.active || this.active.taskId !== taskId) return false;
    this.active.controller.abort();
    this.logBus.append('warn', '收到取消请求，正在收尾…', {
      source: 'pipeline',
      taskId,
      runId: this.active.runId,
    });
    return true;
  }

  /** 数据浏览：读取某个任务对应的工作区。 */
  async workspaceFor(taskId: string): Promise<WorkspaceStore | null> {
    const task = this.get(taskId);
    if (!task) return null;
    return findWorkspaceByTarget(this.config.paths.outputDir, task.target);
  }

  /**
   * 任务对应的产物目录（任务行「打开目录」用）。
   *
   * 顺序：
   * 1. 本次运行记下的 outputDir（最准：带分卷/自定义产物目录都对）；
   * 2. 输出目录里 target/token/昵称 与任务**精确匹配**的工作区（重启后靠它）；
   * 3. 目录已按作者昵称建好、但还没写 source.json 的情况。
   *
   * 找不到就返回 null：界面提示「先跑一次生成」，绝不退回到「随便开一个目录」。
   */
  async outputDirFor(taskId: string): Promise<string | null> {
    const task = this.get(taskId);
    if (!task) return null;

    const last = this.runtimeOf(taskId).result?.outputDir;
    if (last && exists(last)) return last;

    const store = await findWorkspaceByTarget(this.config.paths.outputDir, task.target, { fallbackSingle: false });
    if (store && exists(store.root)) return store.root;

    const author = (task.authorName ?? '').trim();
    if (author) {
      const guessed = bookRootFor(this.config.paths.outputDir, author);
      if (exists(guessed)) return guessed;
    }
    return null;
  }

  async shutdown(): Promise<void> {
    if (this.active) this.active.controller.abort();
    await this.supervisor?.stop();
    this.supervisor = null;
  }
}

/**
 * 选哪个引擎包：
 * 1. 设置里显式指定 → 用它；
 * 2. 设置里启用的列表 → 用第一个；
 * 3. 否则优先真实引擎（id 不以 demo 开头），演示包排最后。
 *
 * 这条规则是为了避免「装了个演示包，结果真实抓取被它接管」这种事故。
 */
function pickPack(packs: PackSource[], settings: AppSettings): PackSource | undefined {
  if (!packs.length) return undefined;
  const active = settings.activePackId?.trim();
  if (active) {
    const hit = packs.find((pack) => pack.manifest.id === active);
    if (hit) return hit;
  }
  if (settings.enabledPacks?.length) {
    const hit = packs.find((pack) => settings.enabledPacks.includes(pack.manifest.id));
    if (hit) return hit;
  }
  const real = packs.find((pack) => !/^demo/i.test(pack.manifest.id) && !pack.manifest.id.includes('demo'));
  return real ?? [...packs].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))[0];
}

export function ensureOutputDir(config: ConfigStore): string {
  return ensureDir(config.paths.outputDir);
}

export type { LogLevel };
