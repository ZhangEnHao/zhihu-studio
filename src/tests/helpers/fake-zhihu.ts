#!/usr/bin/env node
/**
 * 假知乎服务器：用来在没有网络的环境里验证「1000 条以上」与「免 Chrome」。
 *
 * 刻意复刻真实世界里最容易踩的两个事实：
 * 1. JSON 接口在深 offset 处**直接返回空**（知乎的隐式上限），靠 offset 硬翻必然拿不到全量；
 * 2. HTML 列表页（`?page=N`）仍然给 SSR 数据 —— HTTP 模式靠它兜底把剩下的捞回来；
 * 3. 允许注入「第 N 页 500」来验证容错与续抓。
 */
import http from 'node:http';

export interface FakeZhihuOptions {
  /** 总条目数。 */
  total?: number;
  /** JSON 接口的深 offset 上限（超过就返回空，模拟知乎）。 */
  jsonCap?: number;
  /** JSON 接口是否完全不可用（403，模拟必须签名）。 */
  jsonBlocked?: boolean;
  /** HTML 每页条数。 */
  htmlPageSize?: number;
  /** 指定「JSON 第 N 页」第一次请求返回 500（模拟偶发抖动，重试可恢复）。 */
  flakyJsonPages?: number[];
  /** HTML 第 N 页返回 500（持续失败）。 */
  flakyHtmlPages?: number[];
  /** 每条正文里塞多少字，用于验证正文抓取。 */
  bodyRepeat?: number;
}

export interface FakeZhihuServer {
  baseUrl: string;
  requests: string[];
  counts: { json: number; html: number };
  /** 模拟「作者又发了新内容」：插到列表最前面（接口按 created 排序）。 */
  addItems: (count: number) => string[];
  close: () => Promise<void>;
}

export async function startFakeZhihu(options: FakeZhihuOptions = {}): Promise<FakeZhihuServer> {
  const total = options.total ?? 1200;
  const jsonCap = options.jsonCap ?? 1000;
  const htmlPageSize = options.htmlPageSize ?? 20;
  const requests: string[] = [];
  const counts = { json: 0, html: 0 };
  const flakyJson = new Set(options.flakyJsonPages ?? []);
  const flakyHtml = new Set(options.flakyHtmlPages ?? []);
  const bodyRepeat = options.bodyRepeat ?? 3;

  const items = Array.from({ length: total }, (_, index) => {
    const id = 900000 + index;
    return {
      id: String(id),
      title: `第 ${index + 1} 篇：关于职场与副业的思考`,
      created: 1600000000 + index * 3600,
      voteup: total - index,
      comments: 3 + (index % 7),
      url: `https://www.zhihu.com/question/10000/answer/${id}`,
      body: `这是第 ${index + 1} 篇的正文。${'职场 副业 现金流。'.repeat(bodyRepeat)}`,
    };
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname + url.search);
    const path = url.pathname;

    const sendJson = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };
    const sendHtml = (html: string, status = 200): void => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    };

    // ---------- 用户资料
    if (path.startsWith('/api/v4/members/') && !path.includes('/answers') && !path.includes('/articles')) {
      if (options.jsonBlocked) {
        sendJson({ error: { code: 40353, message: 'need signin' } }, 403);
        return;
      }
      sendJson({
        url_token: 'fake-author',
        name: '压力测试作者',
        headline: '1200 篇回答',
        avatar_url: 'https://pic1.zhimg.com/v2-avatar.jpg',
        answers_count: total,
        articles_count: 0,
        pins_count: 0,
        follower_count: 123,
      });
      return;
    }

    // ---------- 列表（JSON）：超过 jsonCap 就返回空，模拟知乎的深分页上限
    if (/^\/api\/v4\/members\/[^/]+\/(answers|articles)$/.test(path)) {
      counts.json += 1;
      if (options.jsonBlocked) {
        sendJson({ error: { code: 40353, message: 'need signin' } }, 403);
        return;
      }
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '20');
      if (flakyJson.has(offset / limit + 1)) {
        // 只失败第一次：重试应当恢复，验证「容错不整任务失败」
        flakyJson.delete(offset / limit + 1);
        sendJson({ error: { code: 500, message: 'boom' } }, 500);
        return;
      }
      if (offset >= jsonCap) {
        // 真实知乎在深 offset 处的表现：空列表 + is_end 不明说
        sendJson({ data: [], paging: { is_end: false, totals: total, next: '' } });
        return;
      }
      const slice = items.slice(offset, Math.min(offset + limit, total));
      const nextOffset = offset + limit;
      const nextUrl =
        nextOffset < Math.min(jsonCap, total)
          ? `${serverUrl()}/api/v4/members/fake-author/answers?offset=${nextOffset}&limit=${limit}&sort_by=created`
          : '';
      sendJson({
        data: slice.map((item, index) => ({
          id: item.id,
          type: 'answer',
          created_time: item.created,
          voteup_count: item.voteup,
          comment_count: item.comments,
          question: { id: '10000', title: item.title },
          author: { name: '压力测试作者', url_token: 'fake-author' },
          url: `https://api.zhihu.com/answers/${item.id}`,
          content: `<p>${item.body}</p>`,
          _index: offset + index,
        })),
        paging: { is_end: nextOffset >= Math.min(jsonCap, total), totals: total, next: nextUrl },
      });
      return;
    }

    // ---------- 单篇正文（JSON）
    const detail = /^\/api\/v4\/(answers|articles)\/(\d+)$/.exec(path);
    if (detail) {
      if (options.jsonBlocked) {
        sendJson({ error: { code: 40353, message: 'need signin' } }, 403);
        return;
      }
      const id = detail[2] as string;
      const item = items.find((row) => row.id === id);
      sendJson({
        id,
        title: item?.title ?? '',
        content: `<p>${item?.body ?? ''}</p>`,
        voteup_count: item?.voteup ?? 0,
        comment_count: item?.comments ?? 0,
        created_time: item?.created ?? 0,
        author: { name: '压力测试作者' },
      });
      return;
    }

    // ---------- 评论（JSON，需要签名；这里模拟 403）
    if (path.includes('/comment_v5/')) {
      sendJson({ error: { code: 40353, message: 'need signin' } }, 403);
      return;
    }

    // ---------- HTML 列表页：HTTP 兜底路径
    const listPage = /^\/people\/[^/]+\/(answers|posts|pins)$/.exec(path);
    if (listPage) {
      counts.html += 1;
      const page = Number(url.searchParams.get('page') ?? '1');
      if (flakyHtml.has(page)) {
        sendHtml('<html><body>500</body></html>', 500);
        return;
      }
      const start = (page - 1) * htmlPageSize;
      const slice = items.slice(start, start + htmlPageSize);
      const entities = Object.fromEntries(
        slice.map((item) => [
          item.id,
          {
            id: item.id,
            title: item.title,
            content: `<p>${item.body}</p>`,
            voteup_count: item.voteup,
            comment_count: item.comments,
            created: item.created,
            question: { id: '10000', title: item.title },
            url: `https://www.zhihu.com/question/10000/answer/${item.id}`,
          },
        ]),
      );
      sendHtml(renderListHtml(entities, slice.length > 0));
      return;
    }

    // ---------- HTML 内容页：SSR 正文
    const contentPath = /^\/question\/\d+\/answer\/(\d+)$/.exec(path);
    if (contentPath) {
      const id = contentPath[1] as string;
      const item = items.find((row) => row.id === id);
      const entities = item
        ? {
            [id]: {
              id,
              title: item.title,
              content: `<p>${item.body}</p>`,
              voteup_count: item.voteup,
              comment_count: item.comments,
              created_time: item.created,
              question: { id: '10000', title: item.title },
            },
          }
        : {};
      sendHtml(renderContentHtml(entities, item?.title ?? ''));
      return;
    }

    sendJson({ error: { code: 404, message: `no route ${path}` } }, 404);
  });

  const serverUrl = (): string => {
    const address = server.address();
    if (typeof address === 'object' && address) return `http://127.0.0.1:${address.port}`;
    return '';
  };

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    baseUrl: serverUrl(),
    requests,
    counts,
    /** 往「最新」那端插若干条，模拟作者刚发布的新内容（id 用 99xxxx 段，便于和旧内容区分）。 */
    addItems: (count: number): string[] => {
      const added: string[] = [];
      const newest = items.length ? Math.max(...items.map((item) => item.created)) : 1600000000;
      for (let index = 0; index < count; index += 1) {
        const id = String(990000 + added.length + 1);
        items.unshift({
          id,
          title: `最新发布第 ${added.length + 1} 篇`,
          created: newest + (index + 1) * 3600,
          voteup: 5,
          comments: 1,
          url: `https://www.zhihu.com/question/10000/answer/${id}`,
          body: `这是新发布的正文。职场 副业 现金流。`,
        });
        added.push(id);
      }
      return added;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function renderListHtml(entities: Record<string, unknown>, hasMore: boolean): string {
  const state = { initialState: { entities: { answers: entities }, currentUser: { name: '压力测试作者' } } };
  return `<!DOCTYPE html><html><head><title>压力测试作者的答案</title></head><body>
<script id="js-initialData" type="text/json">${JSON.stringify(state)}</script>
<div class="List-item">${hasMore ? '有更多' : '空'}</div>
</body></html>`;
}

function renderContentHtml(entities: Record<string, unknown>, title: string): string {
  const state = { initialState: { entities: { answers: entities } } };
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body>
<script id="js-initialData" type="text/json">${JSON.stringify(state)}</script>
</body></html>`;
}
