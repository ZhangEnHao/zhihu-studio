/**
 * 任务编辑器：**构建一次，之后只 patch**。
 *
 * 旧实现每次 `render()` 都重建整块表单，导致：下拉框改一下就丢焦点/丢滚动位置、
 * 输入到一半的提示语闪一下、节点无限增长。这里把表单拆成「字段句柄」（见 components/field.ts），
 * 结构性变更（增删排序规则）才重建那一小块，其余只更新值。
 */
import type { SortField, TaskConfig } from '../../../shared/contracts.js';
import { CONTENT_TYPES, PENDING_CONTENT_TYPES, contentTypeId, contentTypeKinds, contentTypeSuffix, defaultBookTitle } from '../../../shared/naming.js';
import { checkboxField, selectField, textField, type FieldHandle } from '../../components/field.js';
import { createButton } from '../../components/button.js';
import { el, fill } from '../../dom.js';
import type { TaskDraft } from './draft.js';

export interface TaskEditorHandlers {
  /** 任何会改变草稿的编辑都走这里（视图据此刷新抽屉底部提示与脏标记）。 */
  onChange(): void;
  onSave(): void | Promise<void>;
  onCancel(): void;
  onRecognize(): void | Promise<void>;
}

export interface TaskEditorView {
  body: HTMLElement;
  footer: HTMLElement[];
  /** 外部（识别完成、切换类型后）刷新显示值。 */
  sync(): void;
  /**
   * 抽屉内的识别结果条。
   *
   * 只靠右下角 toast 不够：抽屉盖住了页面，提示容易被忽略/被自己的滚动挡掉。
   * 识别结果直接写在表单顶部，用户抬眼就能确认「识别到的是不是这个人」。
   */
  setRecognition(state: 'idle' | 'busy' | 'ok' | 'error', message?: string): void;
}

const SORT_FIELDS: Array<{ value: SortField; label: string }> = [
  { value: 'voteup', label: '赞同数' },
  { value: 'createdAt', label: '发表时间' },
  { value: 'updatedAt', label: '更新时间' },
  { value: 'commentCount', label: '评论数' },
  { value: 'title', label: '标题' },
];

export function createTaskEditor(draft: TaskDraft, handlers: TaskEditorHandlers): TaskEditorView {
  const fields: Array<FieldHandle<HTMLElement>> = [];
  const track = <T extends HTMLElement>(handle: FieldHandle<T>): FieldHandle<T> => {
    fields.push(handle as unknown as FieldHandle<HTMLElement>);
    return handle;
  };

  // ---------- 基本三项：链接 / 书名 / 署名
  const targetField = track(
    textField({
      label: '目标（链接 / url_token / 昵称）',
      value: draft.config.target,
      placeholder: 'https://www.zhihu.com/people/xxx 或 url_token / 昵称',
      field: 'target',
      onChange: (value) => {
        draft.patch({ target: value });
        handlers.onChange();
      },
    }),
  );

  const nameField = track(
    textField({
      label: '书名',
      value: draft.config.name,
      placeholder: defaultBookTitle(draft.profile?.screenName ?? '昵称', draft.config.kinds),
      field: 'name',
      onChange: (value) => {
        draft.setName(value);
        handlers.onChange();
      },
    }),
  );
  nameField.root.append(el('span', { class: 'hint' }, `识别到昵称后自动填「${defaultBookTitle('昵称', draft.config.kinds)}」，手改后不再覆盖`));

  const authorField = track(
    textField({
      label: '署名',
      value: draft.config.authorName,
      placeholder: '默认取昵称',
      field: 'author',
      onChange: (value) => {
        draft.patch({ authorName: value });
        handlers.onChange();
      },
    }),
  );

  // ---------- 内容类型 / 图片
  const typeField = track(
    selectField(
      CONTENT_TYPES.map((option) => ({ value: option.id, label: `${option.label}（${option.taskType}）` })),
      {
        label: '内容类型（对齐知乎助手任务类型）',
        field: 'contentType',
        selected: contentTypeId(draft.config.kinds),
        onChange: (value) => {
          draft.setKinds(contentTypeKinds(value) as TaskConfig['kinds']);
          sync();
          handlers.onChange();
        },
      },
    ),
  );
  typeField.root.append(
    el(
      'span',
      { class: 'hint' },
      `书名后缀：${contentTypeSuffix(draft.config.kinds)}；暂未支持：${PENDING_CONTENT_TYPES.map((item) => item.label).join('、')}`,
    ),
  );

  const imageField = track(
    selectField(
      [
        { value: 'original', label: '原图（默认）' },
        { value: 'hd', label: '高清' },
        { value: 'none', label: '无图' },
      ],
      {
        label: '图片',
        field: 'imageMode',
        selected: draft.config.imageMode,
        onChange: (value) => {
          draft.patch({ imageMode: value as TaskConfig['imageMode'] });
          handlers.onChange();
        },
      },
    ),
  );

  // ---------- 排序规则（可增删 → 结构性变更，单独一小块重建）
  const sortHost = el('div', { class: 'field' }, el('label', {}, '排序规则（自上而下依次比较）'));
  const sortRows = el('div', { class: 'row' });
  sortHost.append(sortRows);

  function renderSortRules(): void {
    const children: HTMLElement[] = [];
    draft.config.sort.forEach((rule, index) => {
      const field = selectField(SORT_FIELDS, {
        selected: rule.field,
        onChange: (value) => {
          draft.setSort(value as SortField, rule.direction, index);
          handlers.onChange();
        },
      });
      const direction = selectField(
        [
          { value: 'desc', label: '降序' },
          { value: 'asc', label: '升序' },
        ],
        {
          selected: rule.direction,
          onChange: (value) => {
            draft.setSort(rule.field, value as 'asc' | 'desc', index);
            handlers.onChange();
          },
        },
      );
      const remove = createButton('×', {
        variant: 'xs',
        title: '删掉这条规则',
        onClick: () => {
          draft.removeSortRule(index);
          renderSortRules();
          handlers.onChange();
        },
      });
      children.push(el('span', { class: 'row', style: 'gap:4px' }, field.input, direction.input, remove));
    });
    children.push(
      createButton('+ 规则', {
        variant: 'xs',
        onClick: () => {
          draft.addSortRule();
          renderSortRules();
          handlers.onChange();
        },
      }),
    );
    fill(sortRows, ...children);
  }
  renderSortRules();

  // ---------- 数字参数
  const numberField = (
    label: string,
    value: number | null | undefined,
    apply: (value: number | null) => void,
    hint?: string,
    placeholder = '不限',
  ): FieldHandle<HTMLInputElement> => {
    const handle = textField({
      label,
      type: 'number',
      value: value === null || value === undefined ? '' : String(value),
      placeholder,
      // 不再给固定 110px：数值框跟着栅格走，标签和提示才不会挤成两行
      width: '100%',
      onChange: (raw) => {
        const trimmed = raw.trim();
        apply(trimmed ? Number(trimmed) : null);
        handlers.onChange();
      },
    });
    if (hint) handle.root.append(el('span', { class: 'hint' }, hint));
    return handle;
  };

  const topField = track(numberField('只抓赞同 Top N', draft.config.top, (value) => draft.patch({ top: value }), '文章不占名额'));
  const pageField = track(numberField('最多翻多少页', draft.config.maxPages, (value) => draft.patch({ maxPages: value })));
  const daysField = track(numberField('只抓最近 N 天', draft.config.days, (value) => draft.patch({ days: value })));
  const limitField = track(numberField('最多 N 条（调试）', draft.config.limit, (value) => draft.patch({ limit: value })));
  const volumeField = track(
    numberField('单本最多 N 篇分卷', draft.config.volumeLimit || null, (value) => draft.patch({ volumeLimit: value ?? 0 }), '0 = 不分卷'),
  );

  // ---------- 开关与分类表
  const flag = (label: string, key: 'withComments' | 'flat' | 'useTaxonomy' | 'incremental' | 'full' | 'force' | 'offline'): FieldHandle<HTMLInputElement> =>
    track(
      checkboxField(label, Boolean(draft.config[key]), (checked) => {
        draft.patch({ [key]: checked } as Partial<TaskConfig>);
        handlers.onChange();
      }),
    );

  const taxonomyField = track(
    textField({
      label: '分类表路径',
      value: draft.config.taxonomyPath ?? '',
      placeholder: '留空 = 用工作区 _taxonomy.json',
      onChange: (value) => {
        draft.patch({ taxonomyPath: value.trim() || null });
        handlers.onChange();
      },
    }),
  );

  // 识别结果条：平时不占位（display:none），识别中/成功/失败时出现
  const recognitionBar = el('div', { class: 'recognition-bar', 'data-recognition': 'idle', style: 'display:none' });

  function setRecognition(state: 'idle' | 'busy' | 'ok' | 'error', message?: string): void {
    recognitionBar.setAttribute('data-recognition', state);
    recognitionBar.style.display = state === 'idle' ? 'none' : '';
    recognitionBar.className = `recognition-bar ${state === 'idle' ? '' : state}`.trim();
    // 用 replaceChildren 而不是 textContent/replaceWith：最小 DOM 桩也支持它
    recognitionBar.replaceChildren(el('span', {}, message ?? ''));
  }

  // 一行一个字段：抽屉再宽也经不住两列长标签 + 长输入框，挤在一起就折行了
  const body = el(
    'div',
    { class: 'task-editor' },
    recognitionBar,
    targetField.root,
    nameField.root,
    el('div', { class: 'grid-2' }, authorField.root, imageField.root),
    typeField.root,
    sortHost,
    el('div', { class: 'grid-2' }, topField.root, pageField.root),
    el('div', { class: 'grid-2' }, daysField.root, limitField.root),
    el('div', { class: 'grid-2' }, volumeField.root, taxonomyField.root),
    el(
      'div',
      { class: 'field' },
      el('label', {}, '抓取与产出'),
      el(
        'div',
        { class: 'switch-grid' },
        flag('抓评论（只统计/保留按任务配置）', 'withComments').root,
        flag('平铺（不分类）', 'flat').root,
        flag('用分类表接管分类', 'useTaxonomy').root,
        flag('增量续爬（只补新发布）', 'incremental').root,
        flag('忽略缓存全量重抓（full）', 'full').root,
        flag('强制重抓正文（force）', 'force').root,
        flag('离线重排版（不联网）', 'offline').root,
      ),
    ),
  );

  const footer = [
    createButton('识别链接', { variant: 'ghost', onClick: () => void handlers.onRecognize() }),
    createButton('保存', { variant: 'primary', onClick: () => void handlers.onSave() }),
    createButton('取消', {
      variant: 'ghost',
      onClick: () => handlers.onCancel(),
    }),
  ];

  function sync(): void {
    targetField.setValue(draft.config.target);
    nameField.setValue(draft.config.name);
    authorField.setValue(draft.config.authorName);
    typeField.setValue(contentTypeId(draft.config.kinds));
    imageField.setValue(draft.config.imageMode);
    nameField.input.setAttribute('placeholder', defaultBookTitle(draft.profile?.screenName ?? '昵称', draft.config.kinds));
    // 注意：**不要**在这里遍历 fields 再按 input.value 回写一遍。
    // checkbox 的 value 恒为 "on"（真值），那样回写会把「抓取与产出」的所有开关全部勾上。
  }

  return { body, footer, sync, setRecognition };
}
