/**
 * 内容类型与书名命名规则（宿主与界面共用，单一事实来源）。
 *
 * 「内容类型」刻意对齐 zhihuhelp（知乎助手）的任务类型叫法：
 * 用户的所有回答 / 用户发布的所有文章 / 混合类型。
 * 当前引擎包 `packs/zhihu-spyder` 只实现了回答与文章两类列表源，
 * 想法 / 提问 / 收藏夹 / 专栏 / 话题先登记在 PENDING_CONTENT_TYPES 里，
 * 等引擎补上能力再放开——界面上明确提示，避免「选了跑不动」。
 *
 * 书名默认值 = 「（昵称）的知乎（内容类型合集 / 多种类型用文集）」，
 * 例如 `Solana的知乎回答合集`、`Solana的知乎文章合集`、`Solana的知乎文集`。
 */
import type { TaskConfig } from './contracts.js';

/** 引擎当前支持的内容类型。 */
export type ContentKind = 'answer' | 'article';

export type TaskKinds = TaskConfig['kinds'];

export type ContentTypeId = 'answer' | 'article' | 'mix';

export interface ContentTypeOption {
  id: ContentTypeId;
  /** 界面简名（回答 / 文章 / 文集）。 */
  label: string;
  /** 对齐 zhihuhelp 的任务类型名。 */
  taskType: string;
  kinds: readonly ContentKind[];
  /** 书名后缀。 */
  suffix: string;
}

export const CONTENT_TYPES: readonly ContentTypeOption[] = [
  { id: 'answer', label: '回答', taskType: '用户的所有回答', kinds: ['answer'], suffix: '回答合集' },
  { id: 'article', label: '文章', taskType: '用户发布的所有文章', kinds: ['article'], suffix: '文章合集' },
  { id: 'mix', label: '文集', taskType: '混合类型（回答 + 文章）', kinds: ['answer', 'article'], suffix: '文集' },
];

/** zhihuhelp 里有、本仓库引擎包还没有的任务类型（界面上只做提示，不让选）。 */
export const PENDING_CONTENT_TYPES: ReadonlyArray<{ label: string; taskType: string }> = [
  { label: '想法', taskType: '用户发布的所有想法' },
  { label: '提问', taskType: '用户提问过的所有问题' },
  { label: '赞同', taskType: '用户赞同过的回答 / 文章' },
  { label: '收藏夹', taskType: '收藏夹' },
  { label: '专栏', taskType: '专栏' },
  { label: '话题', taskType: '话题' },
];

const KIND_LABEL: Record<string, string> = {
  answer: '回答',
  article: '文章',
  pin: '想法',
  question: '问题',
  column: '专栏',
  collection: '收藏夹',
  topic: '话题',
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

/** 把任意来源的 kinds 归一化成受支持的集合；空/非法值回落成「回答 + 文章」。 */
export function normalizeKinds(kinds: readonly string[] | undefined | null): ContentKind[] {
  const out: ContentKind[] = [];
  for (const raw of kinds ?? []) {
    const value = String(raw ?? '').trim();
    if (value !== 'answer' && value !== 'article') continue;
    if (!out.includes(value)) out.push(value);
  }
  return out.length ? out : ['answer', 'article'];
}

/** kinds → 内容类型选项（先归一化再按集合匹配）。 */
export function contentTypeOf(kinds: readonly string[] | undefined | null): ContentTypeOption {
  const set = new Set<string>(normalizeKinds(kinds));
  const hit = CONTENT_TYPES.find(
    (option) => option.kinds.length === set.size && option.kinds.every((kind) => set.has(kind)),
  );
  return hit ?? CONTENT_TYPES[CONTENT_TYPES.length - 1]!;
}

export function contentTypeId(kinds: readonly string[] | undefined | null): ContentTypeId {
  return contentTypeOf(kinds).id;
}

export function contentTypeKinds(id: string): ContentKind[] {
  const hit = CONTENT_TYPES.find((option) => option.id === id);
  return [...(hit ?? CONTENT_TYPES[CONTENT_TYPES.length - 1]!).kinds];
}

/** 界面徽标用：回答 / 文章 / 文集。 */
export function contentTypeLabel(kinds: readonly string[] | undefined | null): string {
  return contentTypeOf(kinds).label;
}

/** 书名后缀：回答合集 / 文章合集 / 文集。 */
export function contentTypeSuffix(kinds: readonly string[] | undefined | null): string {
  return contentTypeOf(kinds).suffix;
}

/** 书名（去掉用户手打的《》与首尾空白，空值返回 ''）。 */
export function normalizeBookName(name: string | null | undefined): string {
  return (name ?? '').replace(/^[《》\s]+|[《》\s]+$/g, '').trim();
}

/**
 * 书名默认值：`（昵称）的知乎（回答合集 / 文章合集 / 文集）`。
 * 多种内容类型用「文集」，单一类型用「回答合集 / 文章合集」。
 */
export function defaultBookTitle(screenName: string | null | undefined, kinds: readonly string[] | undefined | null): string {
  const nickname = (screenName ?? '').trim() || '知乎用户';
  return `${nickname}的知乎${contentTypeSuffix(kinds)}`;
}
