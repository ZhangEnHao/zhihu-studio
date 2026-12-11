/** 输出历史：历次生成结果与产物入口。 */
import type { OutputRecord } from '../../shared/contracts.js';
import { api } from '../api.js';
import { el, fmtBytes, fmtNumber, fmtTime, on } from '../dom.js';
import type { AppState } from '../store.js';
import type { ViewContext, ViewInstance } from '../main.js';

export function mountOutputsView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view view-scroll' });
  const booksCard = el('div', { class: 'card' });
  const historyCard = el('div', { class: 'card' });
  root.append(booksCard, historyCard);

  let records: OutputRecord[] = [];
  let books: Array<{ root: string; name: string; overview: { itemCount: number; topicCount?: number; topics: Array<{ name: string; count: number }> }; bytes: number }> = [];
  let loaded = false;

  async function load(): Promise<void> {
    try {
      const [history, bookList] = await Promise.all([api.outputs(), api.books()]);
      records = history.records;
      books = bookList.books as typeof books;
      loaded = true;
      render();
    } catch (error) {
      ctx.toast((error as Error).message, 'error');
    }
  }

  function render(): void {
    const bookRows = books.map((book) =>
      el(
        'div',
        { class: 'row', style: 'justify-content:space-between;border-bottom:1px solid var(--border);padding:8px 0' },
        el(
          'div',
          { style: 'min-width:0' },
          el('strong', {}, book.name),
          el('div', { class: 'small muted ellipsis' }, book.root),
          el(
            'div',
            { class: 'small muted' },
            `${book.overview.itemCount} 篇 · ${book.overview.topics.length} 个主题 · ${fmtBytes(book.bytes)}`,
          ),
        ),
        el(
          'div',
          { class: 'row' },
          buildButton('打开目录', '', async () => {
            try {
              await api.openPath(book.root);
            } catch (error) {
              ctx.toast((error as Error).message, 'error');
            }
          }),
        ),
      ),
    );

    booksCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h2', {}, `书库（${books.length}）`),
        el('div', { class: 'spacer' }),
        buildButton('刷新', '', () => void load()),
      ),
      books.length ? el('div', {}, ...bookRows) : el('div', { class: 'empty' }, '还没有生成过书。'),
    );

    const recordRows = records.map((record) =>
      el(
        'div',
        { style: 'border-bottom:1px solid var(--border);padding:10px 0' },
        el(
          'div',
          { class: 'row', style: 'justify-content:space-between' },
          el(
            'div',
            { style: 'min-width:0' },
            el(
              'div',
              { class: 'row' },
              el('strong', {}, record.bookTitle),
              el(
                'span',
                { class: `chip ${record.status === 'success' ? 'ok' : record.status === 'partial' ? 'warn' : 'error'}` },
                statusLabel(record.status),
              ),
              el('span', { class: 'chip' }, `${fmtNumber(record.itemCount)} 篇`),
              record.volumes > 1 ? el('span', { class: 'chip accent' }, `${record.volumes} 卷`) : null,
              el('span', { class: 'chip' }, fmtBytes(record.bytes)),
            ),
            el('div', { class: 'small muted' }, `${fmtTime(record.createdAt)} · ${record.message}`),
            el('div', { class: 'small muted ellipsis' }, record.outputDir),
          ),
          el(
            'div',
            { class: 'row' },
            record.epub[0]
              ? buildButton('打开 EPUB 所在目录', '', async () => {
                  try {
                    await api.openPath(record.outputDir);
                  } catch (error) {
                    ctx.toast((error as Error).message, 'error');
                  }
                })
              : null,
            buildButton('打开目录', '', async () => {
              try {
                await api.openPath(record.outputDir);
              } catch (error) {
                ctx.toast((error as Error).message, 'error');
              }
            }),
          ),
        ),
      ),
    );

    historyCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h2', {}, `输出历史（${records.length}）`),
        el('div', { class: 'spacer' }),
        el('span', { class: 'small muted' }, '每次生成都会记一条，方便回头对比'),
      ),
      records.length ? el('div', {}, ...recordRows) : el('div', { class: 'empty' }, '暂无输出历史。'),
    );
  }

  void load();

  return {
    root,
    update(_state: AppState) {
      if (!loaded) render();
    },
  };
}

function statusLabel(status: string): string {
  return (
    {
      success: '成功',
      partial: '部分完成',
      failure: '失败',
      cancelled: '已取消',
      running: '运行中',
      idle: '未开始',
    } as Record<string, string>
  )[status] ?? status;
}

function buildButton(label: string, variant: string, handler: () => void | Promise<void>): HTMLElement {
  const cls = variant === 'primary' ? 'btn sm primary' : 'btn sm';
  const button = el('button', { class: cls }, label);
  on(button, 'click', () => {
    void handler();
  });
  return button;
}
