/**
 * 可插拔阶段注册表。
 *
 * 每个阶段是一个纯接口对象（id / title / run），由注册表按顺序执行：
 * - 想换分类策略：`registry.replace({ id: 'classify', ... })`；
 * - 想加一步（比如「敏感词体检」）：`registry.insertAfter('render', stage)`；
 * - 想砍掉不需要的产物：`registry.setEnabled('epub', false)`。
 *
 * 抓取阶段（list/detail/comments）也走这套机制，所以「知乎改版后只换爬取脚本」
 * 不会碰到分类、排序、成书这些上下游阶段。
 */
import type { AppSettings, StageId, StageStatus, TaskConfig } from '../../shared/contracts.js';
import { STAGE_TITLE } from '../../shared/contracts.js';
import type { ScopedLogger } from '../logbus.js';
import type { AuthorProfile, ItemRecord, ItemRef } from '../../shared/contracts.js';
import type { WorkspaceStore } from '../workspace/store.js';
import type { TopicDraft } from '../book/classify.js';
import type { BookMeta, BuildResultSummary } from '../../shared/contracts.js';
import type { EngineClient } from '../engine/client.js';
import type { EmitContext } from './emit.js';

export interface VolumeImage {
  bytes: Uint8Array;
  mediaType: string;
}

export interface BuildState {
  task: TaskConfig;
  settings: AppSettings;
  logger: ScopedLogger;
  engine: EngineClient | null;
  /** resolve 阶段之后才有（书籍根目录依赖作者昵称）。 */
  store?: WorkspaceStore;
  outputDir: string;
  profile?: AuthorProfile;
  items: ItemRecord[];
  /** 待取正文的清单。 */
  pending: ItemRef[];
  topics: TopicDraft[];
  meta?: BookMeta;
  emitCtx?: EmitContext;
  warnings: string[];
  result?: BuildResultSummary;
  /** 离线重排版：跳过所有联网阶段。 */
  offline: boolean;
  stats: { fetched: number; cached: number; skipped: number; commentFetched: number; commentCached: number };
  cancelled: boolean;
}

export interface StageHooks {
  /** 上报阶段状态变化（界面进度条 + 阶段标签）。 */
  report(status: StageStatus, options?: { done?: number; total?: number; message?: string }): void;
  /** 取消信号（用户点「取消」）。 */
  isCancelled(): boolean;
  throwIfCancelled(): void;
}

export interface StageDef {
  id: StageId;
  title?: string;
  /** 需要联网引擎；离线模式自动跳过。 */
  requiresEngine?: boolean;
  /** 失败不中断整轮（比如封面失败不该让书白抓）。 */
  optional?: boolean;
  run(state: BuildState, hooks: StageHooks): Promise<void>;
}

export class StageRegistry {
  private stages: StageDef[] = [];
  private disabled = new Set<StageId>();

  constructor(stages: StageDef[] = []) {
    this.stages = [...stages];
  }

  list(): StageDef[] {
    return [...this.stages];
  }

  get(id: StageId): StageDef | undefined {
    return this.stages.find((stage) => stage.id === id);
  }

  replace(stage: StageDef): this {
    const index = this.stages.findIndex((candidate) => candidate.id === stage.id);
    if (index === -1) this.stages.push(stage);
    else this.stages[index] = stage;
    return this;
  }

  insertAfter(after: StageId, stage: StageDef): this {
    const index = this.stages.findIndex((candidate) => candidate.id === after);
    if (index === -1) this.stages.push(stage);
    else this.stages.splice(index + 1, 0, stage);
    return this;
  }

  insertBefore(before: StageId, stage: StageDef): this {
    const index = this.stages.findIndex((candidate) => candidate.id === before);
    if (index === -1) this.stages.unshift(stage);
    else this.stages.splice(index, 0, stage);
    return this;
  }

  remove(id: StageId): this {
    this.stages = this.stages.filter((stage) => stage.id !== id);
    return this;
  }

  /** 关掉某个产物阶段（例如只想要 Markdown 时关掉 epub）。 */
  setEnabled(id: StageId, enabled: boolean): this {
    if (enabled) this.disabled.delete(id);
    else this.disabled.add(id);
    return this;
  }

  isEnabled(id: StageId): boolean {
    return !this.disabled.has(id);
  }

  /** 按注册顺序跑完所有阶段。 */
  async run(state: BuildState, hooks: StageHooks, onStage?: (stage: StageDef) => void): Promise<void> {
    for (const stage of this.stages) {
      if (!this.isEnabled(stage.id)) {
        hooks.report('skip', { message: '已关闭该阶段' });
        continue;
      }
      if (state.offline && stage.requiresEngine) {
        hooks.report('skip', { message: '离线重排版：跳过联网阶段' });
        continue;
      }
      if (state.cancelled || hooks.isCancelled()) throw new CancelledError();
      onStage?.(stage);
      hooks.report('start', { message: '' });
      const startedAt = Date.now();
      try {
        await stage.run(state, hooks);
        const elapsed = Math.round((Date.now() - startedAt) / 100) / 10;
        hooks.report('success', { message: `耗时 ${elapsed}s` });
      } catch (error) {
        if (error instanceof CancelledError) {
          hooks.report('failure', { message: '已取消' });
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (stage.optional) {
          state.warnings.push(`${stage.title ?? STAGE_TITLE[stage.id]}：${message}`);
          state.logger.warn(`阶段「${stage.title ?? STAGE_TITLE[stage.id]}」失败但继续：${message}`);
          hooks.report('partial', { message });
          continue;
        }
        hooks.report('failure', { message });
        throw error;
      }
    }
  }
}

export class CancelledError extends Error {
  constructor(message = '任务已取消') {
    super(message);
    this.name = 'CancelledError';
  }
}

export function stageTitle(stage: StageDef): string {
  return stage.title ?? STAGE_TITLE[stage.id];
}
