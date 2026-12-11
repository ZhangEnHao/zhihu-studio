# 「超过 1000 条回答，任务失败」根因与修复

## 现象

用 zhihuhelp 抓一位回答数上千的作者时，任务整体失败（日志里大量实体抓取失败，最后
`BatchFetchError`）。几百条回答的号则一切正常。

## 根因（两处叠加）

### 1. 一次性把「所有 offset」丢进并发池（`src/api/batch/author_answer.ts` 旧实现）

```ts
for (let offset = 0; offset < answerCount; offset = offset + this.fetchLimit) {
  const asyncTaskFunc = async () => {
    let answerList = await AuthorApi.asyncGetAutherAnswerList(canonicalUrlToken, offset, this.fetchLimit)
    ...
  }
  CommonUtil.addAsyncTaskFunc({ asyncTaskFunc, needProtect: true })   // ← 全丢进全局并发池
}
```

- 回答数 N → 任务数 N/20。**1000 条 = 50 个并发列表请求**，3000 条 = 150 个。
  几百条的号只产生几个并发请求，所以小号永远碰不到这个问题。
- 并发越高越容易被知乎判定为异常流量，返回 403/429；命中退避后继续堆请求，越滚越大。

### 2. 分页信号被忽略

- 循环条件用的是「总数 ÷ 每页」预先生成的 offset，不看 `paging.is_end`；
- 知乎对**深分页**有隐式上限：往 1000 条之后要，接口直接返回空列表；
  旧实现把空列表当异常（`assertZhihuPaginatedData`），于是整页任务算失败；
- 少量页面失败就会累积到 `hasFatalExecutionFailure`，最终把整个作者任务判死，
  **已经抓到的数据也一起作废**。

一句话：失败不是「抓不动」，而是「并发打满 + 空页被当成错误 + 一错全废」。

## 修复

`src/api/batch/author_answer.ts` 重写为「串行 + 游标 + 页级容错」：

| 项 | 旧 | 新 |
|---|---|---|
| 翻页驱动 | 预生成 offset 列表 | 跟随 `paging.next` 里的 offset，`is_end` 即停 |
| 并发 | N/20 个并发请求 | **串行**，页间 300ms 节流 |
| 单页失败 | 计入整体失败 | 该页重试最多 3 次，仍失败则停止翻页并保留已抓数据 |
| 空页 | 抛错（整任务失败） | 视为「没有更多」，正常收尾 |
| 重复条目 | 可能重复入队 | 按 id 去重；整页重复即停（防死循环） |
| 总数不符 | 隐含报错 | 明确提示「差额是已删除/审核中内容，属正常」 |

配套在 `src/api/single/author.ts` 新增两个方法：

- `asyncGetAutherAnswerListPage()`：返回**整条响应**，让调用方看到 `paging.is_end / next`；
- `extractPaginatedData()`：宽容取 `data`，结构异常时按空页处理而不是抛错。

## 验收方式

新实现的行为已由 zhihu-studio 仓库的回归测试覆盖（同一套分页语义）：

```bash
cd zhihu-studio
pnpm run build && pnpm run test -- integration-1000-answers
```

- `1200 条回答`：游标翻页全量拿回，且 API 到 offset 1000 上限后自动转 HTML 分页续抓；
- `JSON 接口整体 403`：纯 HTML/SSR 路径照样抓全（也就是「不装 Chrome」也能抓）；
- `中途页面 500`：重试恢复，不整任务失败。

## 顺带说明：为什么「不需要内置 Chrome」是可行的

zhihuhelp 本身就走**纯 HTTP + Cookie + `x-zse-96` 签名**（`src/library/http/index.ts`），
并没有驱动真实 Chrome——它只需要一个能跑知乎签名 JS 的运行环境（Electron 渲染进程的 js-rpc）。

因此 zhihu-studio 的引擎包提供了两条路（`packs/zhihu-spyder/http_driver.py`）：

1. **HTTP + Cookie**（默认，免 Chrome）：列表用游标分页，正文走 SSR 内容页，
   不需要任何签名；
2. **浏览器模式**（可选）：需要登录态/评论区/更深分页时再开 Chrome。

签名器等高级能力可以通过设置页的「签名器命令」外挂，替换实现不影响上下游。
