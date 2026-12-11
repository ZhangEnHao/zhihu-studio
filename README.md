# 知乎文集工作台（zhihu-studio）

把本地 `zhihu-spyder` 技能包成**带 GUI 的桌面工具**：抓取 → 分类 → 排序 → 成书（Markdown / HTML / EPUB）。

- **抓取**：知乎作者的回答 + 专栏文章，支持增量续爬（只补上次归档之后新发布的）、`Top N` 切片、评论区
- **分类**：规则式主题分类（11 类 + 系列识别）。规则是本项目自带的
  `rules/classify-rules.json`——可改、可评审、可测试，某本书还能用 `_classify_rules.json` 覆盖；
  **不依赖大模型**
- **排序**：默认「评论数降序 → 点赞降序」，也可多规则 + 升降序（赞同 / 时间 / 更新 / 评论 / 标题）、可平铺
- **成书**：一次产出 Markdown 目录树 + 多页 HTML + 单文件 HTML + EPUB3，自动分卷
- **不用装 Chrome**：HTTP + Cookie 模式即可跑通全流程，Chrome 只是可选项

---

## 1. 快速开始

### 方式 A：浏览器模式（无需打包，最省事）

包管理器用 **pnpm 12**（`packageManager` 已固定版本；Node 20+ 自带 Corepack）：

```bash
cd zhihu-studio
corepack enable         # 一次性：启用 pnpm（也可以 pnpm install -g pnpm@12）
pnpm install            # 只装开发依赖（运行期零依赖）
pnpm run build          # 编译 TS + 拷贝前端
pnpm start              # 启动本地服务并自动打开浏览器
```

> **别混用 pnpm 版本，也别混用 npm。** `package.json` 的 `packageManager` 与
> `pnpm-lock.yaml` 里的 `packageManagerDependencies` 是同一份约定：锁文件被哪个
> pnpm 写过，就继续用那个大版本。两个 pnpm（或 npm 与 pnpm）交替写同一个
> `node_modules`，在 Windows 上会把 junction 链接搞成「指向自己的环」，
> 之后任何遍历 `node_modules` 的工具都会报
> `ELOOP: too many symbolic links`（打包时最容易撞上）。
> 真遇到了：删掉 `node_modules` 重装一次即可。

打开后进入「设置」页：

1. **抓取方式** 选「HTTP + Cookie（完全免 Chrome）」
2. 把知乎网页的 Cookie 粘进「知乎 Cookie」框（F12 → Network → 任意请求 → Request Headers → `cookie`，需含 `z_c0`、`d_c0`）
3. 回到「任务管理」→ 新建任务 → 粘贴作者主页链接 → 识别链接 → 开始

### 数据与产物目录（都可自定义）

设置页顶部有两个目录项，各带「检查」（验证可写）与「打开」按钮：

| 项 | 默认 | 改动后 |
|---|---|---|
| **应用数据目录** | `%LOCALAPPDATA%\zhihu-studio`（macOS：`~/Library/Application Support/zhihu-studio`） | **需重启**；保存时会把 `settings.json` 与 `tasks.json` 预写到新目录，重启后配置照旧 |
| **作品目录**（书 + 抓取缓存） | `<数据目录>/output` | **立即生效**；自动建目录并校验可写，不可写会明确报错且不改动现有配置 |

```bash
# 也可以用启动参数直接指定数据目录（优先级最高）
pnpm start -- --data-dir D:\zhihu-data
```

每本书在作品目录下是一个独立文件夹：

```
<作品目录>/<作者昵称>/
├── 00_目录.md            按赞排行 + 主题分组
├── 01_主题名/*.md        每篇一个 Markdown
├── html/                 多页 HTML（含 index.html）
├── 单文件版/<书名>.html
├── <书名>.epub
├── _assets/              头像与正文图片
└── _store/               抓取缓存与索引（增量续爬靠它）
```

### 方式 B：桌面外壳（可选）

`electron` 与 `electron-builder` 已经在 `devDependencies` 里，`pnpm install` 会一起装：

```bash
pnpm install                           # 会顺带下载 Electron 二进制（约 100MB）
pnpm run icons                         # 生成应用图标（desktop/build/*，已入仓，改了设计才需要重跑）
pnpm run desktop                       # 开发模式起窗口
pnpm run pack:win                      # Windows 安装包（x64）→ dist-desktop/
pnpm run pack:mac                      # macOS dmg（x64 + arm64）
```

> **Electron 二进制下载失败**（国内网络常见）时，`pnpm install` 会停在
> `electron` 的 postinstall，`node_modules/electron/dist` 里没有 `electron.exe`。
> 设镜像后重装即可：
>
> ```bash
> # PowerShell
> $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
> pnpm rebuild electron      # 或删掉 node_modules/electron 后 pnpm install
> ```
>
> `pnpm run pack:win` 之前请确认 `node_modules/electron/dist/electron.exe` 存在，
> 否则 electron-builder 会报「cannot find electron」。

#### 图标

`desktop/build/` 是本应用的图标目录（electron-builder 的 `buildResources`）：

| 文件 | 用途 |
|---|---|
| `icon.ico` | Windows：exe 图标、安装包、桌面/开始菜单快捷方式 |
| `icon.icns` | macOS：.app 与 dmg |
| `icon.png`（1024） | 通用入口、Linux、开发模式下的窗口图标 |
| `icon-<n>.png` | 512/256/128/64/48/32/16，按需取用 |
| `favicon.png` | 浏览器模式（方式 A）的页签图标，构建时拷到 `dist/web/` |

图标是画出来的自家标识（知乎蓝圆角底 + 白色「知」+ 底部册页线），**不是**知乎官方 Logo 原图——
那是它的商标，跟着本工具分发不合适。想换成自己的图，直接替换 `desktop/build/icon.png`
并重跑 `pnpm run icons` 即可（脚本会重新生成全部尺寸）。

---

## 2. 五个页面

| 页面 | 作用 |
|---|---|
| 任务管理 | 填链接、识别作者、预览清单、配参数（内容类型/排序/Top/评论/图片/分卷/抓取方式）、开始/取消/离线重排 |
| 运行日志 | 阶段进度条 + 结构化日志控制台（级别/来源/关键字过滤、跟随最新、导出诊断） |
| 数据浏览 | 概览统计、内容列表（搜索/筛选/排序/分页）、正文预览、分类表编辑（保存后可一键重排） |
| 输出历史 | 书库与历次产物，直接打开目录 |
| 设置 | Python / Chrome / 抓取方式 / Cookie / 签名器 / 间隔 / 并发 / 主题 / 引擎包选择 / 登录与自检 |

### 内容类型（对齐知乎助手的任务类型）

任务页的「内容类型」按 zhihuhelp（知乎助手）的任务类型口径给出三档，规则集中在
`src/shared/naming.ts`，界面与流水线共用同一份：

| 选项 | 对应 zhihuhelp 任务类型 | 抓什么 | 书名后缀 |
|---|---|---|---|
| 回答 | 用户的所有回答 | 作者全部回答 | 回答合集 |
| 文章 | 用户发布的所有文章 | 作者全部专栏文章 | 文章合集 |
| 文集 | 混合类型（回答 + 文章） | 两者都抓（默认） | 文集 |

想法 / 提问 / 收藏夹 / 专栏 / 话题等类型已在 `PENDING_CONTENT_TYPES` 里登记，
等引擎包补上对应列表源后放开；界面会明确提示「暂未支持」，不会让人选了跑不动。

### 书名默认值

书名留空时按「**（昵称）的知乎（内容类型合集 / 多种类型用文集）**」生成，
例如 `Solana的知乎回答合集`、`Solana的知乎文章合集`、`Solana的知乎文集`：

- 点「识别链接」拿到昵称后，编辑框里的书名会**自动填好**；
- 手改过书名后不再被覆盖（清空书名输入框则回到默认规则）；
- 成书阶段若书名仍为空，按同一规则兜底（`order` 阶段，见 `src/host/pipeline/stages.ts`）。

### 分类规则是本项目的功能（不是大模型）

主题分类完全由规则决定，规则就是仓库里的 `rules/classify-rules.json`：

```json
{
  "minScore": 3,
  "titleWeight": 4,
  "strongKeywords": ["情劫", "渣男", "限流", "春晚"],
  "topics": [{ "name": "生活与情感", "keywords": ["结婚", "恋爱", "渣男", "熟女"] }]
}
```

- **改规则不用改代码**：调 `keywords` / `strongKeywords` / `minScore`，重跑即生效；
- **单本覆盖**：把同名文件放到那本书的目录里（`output/<昵称>/_classify_rules.json`），
  优先级高于项目自带规则，适合某一本有特殊题材的集子；
- **可追溯**：每次分类会写 `_topics_detail.json`（每篇落在哪个主题、得了几分、用的是哪份规则），
  想查「为什么这篇分到这里」看它就行；
- 判定顺序：系列识别 → 关键词打分（标题权重更高、强信号词额外加权）→ 分数低于 `minScore` 归「其他」。
  实测 6 批真实语料，「其他」占比 1%–14%（改之前某本 24 篇里有 19 篇是「其他」）。

### 增量续爬：只补新发布的

任务的「增量」打开后，第二次运行会：

- 把**已归档的条目 id** 交给引擎，翻列表时一旦遇到整页都是旧内容就停止继续翻页；
- 正文阶段**命中缓存就不再联网**（`force` 才会重抓）；
- 于是「重新爬取」变成「只抓上次归档之后新发布的那部分」，不再把几百篇正文重打一遍。

### 图片质量默认原图
新建任务的图片档位默认 **原图**（不降分辨率、不转码档位），仍可切「高清 / 无图」；
`createTask()` 与默认设置（`DEFAULT_SETTINGS.defaultImageMode`）同为 `original`。

---

## 3. 日志界面：为什么不会再「撑开窗口」

旧版（zhihuhelp）的原始日志区用**固定像素高度**（`height={768}`）渲染虚拟列表，
容器一高就把整个工具顶出视口，底部工具栏必须滚动才能看见。

这版从**布局约束**上根除：

```
html, body        height:100% + overflow:hidden      ← 整页永不滚动
.app              grid: 52px / minmax(0, 1fr)        ← 顶栏 + 主体
.app-body/.main   min-height: 0                      ← 缺这一句滚动条就会撑高
.view-logs        grid: auto / minmax(0, 1fr)
.log-console      grid: 工具栏 / 列表(1fr) / 详情     ← 列表只在中间那格内滚动
```

配套的**行为**也做了优化：日志是结构化的（级别 / 来源 / 任务 / 条目 id），
可按级别与来源过滤、按关键字搜、跟随最新；DOM 只渲染可见的几十行（虚拟滚动），
6000 条日志也不卡。这些都有单测锁住（`unit-logview`：过滤 + 虚拟窗口 + CSS 不变量）。

---

## 4. 架构：为什么「换爬取脚本不影响上下游」

```
┌──────────────────────────── 宿主（Node，零运行期依赖） ────────────────────────────┐
│  UI（原生 TS/ESM）  ⇄  HTTP API + SSE  ⇄  TaskManager                              │
│                                            │                                       │
│                        ┌───────────────────┴──────────────────┐                    │
│                        │ 流水线（可插拔阶段注册表）           │                    │
│                        │ config→resolve→list→detail→comments  │  ← 需要引擎         │
│                        │ →dedupe→classify→order→cover          │  ← 纯计算，离线可跑 │
│                        │ →render(MD/HTML)→epub→report          │                    │
│                        └───────────────────┬──────────────────┘                    │
│                                            │ NDJSON over loopback TCP                │
└────────────────────────────────────────────┼───────────────────────────────────────┘
                                             │
                              ┌──────────────┴───────────────┐
                              │ 引擎包 packs/zhihu-spyder    │  ← 可整包替换
                              │  driver=http|browser         │
                              │  复用技能：session / crawler │
                              │  / htmldown / comments       │
                              └──────────────────────────────┘
```

三层解耦的关键：

1. **契约层** `src/shared/contracts.ts`：GUI、流水线、引擎包只依赖这里的类型；
   `src/shared/naming.ts` 再放一份**前后端共用的纯函数**（内容类型口径 + 书名默认规则），
   前端以 ESM 直接 `import` 编译后的 `dist/shared/*.js`（服务端为 `/shared/*` 单独做静态挂载，
   见 `src/host/server/server.ts`），因此不需要打包器也能做到「规则只写一遍」；
2. **引擎协议**（NDJSON，一行一报文）：`hello / auth.status / auth.login / profile.resolve /
   source.list / item.detail / comments.fetch / asset.fetch / selftest / shutdown`；
   只要求「能产出标准化条目」，怎么抓由包决定；
3. **阶段注册表**：`registry.replace({id:'classify', …})` 换分类、`insertAfter('render', …)` 加新步骤、
   `setEnabled('epub', false)` 砍产物 —— 都不需要改别处。

### 加一个新引擎包（比如知乎再改版）

```
packs/<新包>/
  pack.json        # id/version/protocol/capabilities/runtime.command
  engine.py|mjs    # 实现上面 10 个命令，端口握手写 portfile
```

`packs/demo-offline/` 是一份**可直接跑的参考实现**（60 行协议骨架 + 内置样例数据），
照着它实现即可接入；界面「设置 → 引擎包」里切换。

---

## 5. 抓取驱动：HTTP（免 Chrome）与浏览器

| | HTTP + Cookie（默认推荐） | 浏览器（Chrome） |
|---|---|---|
| 需要 Chrome | ❌ 不需要 | ✅ 需要 |
| 登录方式 | 粘贴一次 Cookie | 弹窗扫码登录 |
| 列表 | 游标分页（JSON）+ HTML 分页兜底 | 浏览器会话内翻页 |
| 正文 | SSR 内容页（无需签名） | 三层降级（接口/SSR/DOM） |
| 评论区 | 需要签名器才可用（会明确提示） | 完整支持 |
| 适用 | 绝大多数「抓作者文集」场景 | 需要评论/深分页/接口签名时 |

`auto`（默认）：有 Cookie 就先走 HTTP，遇到签名拦截自动回落浏览器，并在日志里说明。

**签名器**（可选，设置页可填任意命令）：`stdin` 收 `{"d_c0": "...", "url": "/api/..."}`，
`stdout` 输出 `x-zse-96`。这样需要签名的接口也能在 HTTP 模式下用，且**替换签名实现不影响任何上下游代码**。

---

## 6. 「超过 1000 条回答就失败」的修复

这是实际使用中踩到的坑，根因与修复详见 [`docs/zhihuhelp-1000-answers-fix.md`](docs/zhihuhelp-1000-answers-fix.md)：

- 旧实现按 `answer_count` 一次性把所有 offset 丢进并发池（1000 条 = 50 个并发请求），
  且不看 `paging.is_end`、空页直接抛错 → 整任务失败；
- 新实现：**游标分页 + 串行节流 + 页级重试 + 空页/重复页优雅收尾 + id 去重**，
  并在 JSON 接口触到深分页上限时自动转 HTML 分页续抓剩余部分。

同一套逻辑已回归测试覆盖（`integration-1000-answers`）：

- 1200 条回答 **一条不少**（API 到 offset 1000 后自动转 HTML 续抓）
- JSON 接口整体 403 时，纯 HTML 路径照样抓全（= 不装 Chrome 也能抓）
- 中途某页 500，重试后恢复，不整任务失败

同时，`zhihuhelp` 仓库里的 `src/api/batch/author_answer.ts` 也已按同样策略重写
（串行 + 游标 + 页级容错），并新增 `asyncGetAutherAnswerListPage()` / `extractPaginatedData()`。

---

## 7. 跨平台

| 平台 | 状态 |
|---|---|
| Windows 10/11 x64 | ✅ 主开发环境，全流程与测试均在此验证 |
| macOS Intel (x64) | ✅ 无原生依赖（Node + 纯 JS/Python 标准库），打包配置输出 x64 dmg |
| macOS Apple Silicon | ✅ 同上，打包配置输出 arm64 dmg |
| Linux | ✅ 提供 AppImage 配置 |

运行期**零 npm 依赖**（自己实现的 ZIP、Markdown→XHTML、分类、EPUB），
所以不存在原生模块重编译/架构不匹配的问题。

---

## 8. 命令

```bash
pnpm run build       # 编译 TS + 拷贝前端资源到 dist/web
pnpm start           # 启动本地服务（--port/--data-dir/--no-open）
pnpm run dev         # 启动但不自动开浏览器
pnpm test            # 全部单测 + 集成测试（80 项）
pnpm run verify      # build + test
pnpm run clean       # 清理构建产物
pnpm run pack:win / pack:mac / pack:desktop
```

常用参数：

```bash
node dist/host/main.js --port 8791 --data-dir D:\zhihu-data --no-open
```

---

## 9. 已验证 / 未验证（如实说明）

**已验证**（本环境实际跑通）：

- 80 项测试全绿：文本/命名、Markdown→XHTML、ZIP/EPUB 结构与自检、分类/排序/除重、
  日志总线、引擎协议客户端、流水线端到端（演示引擎）、HTTP API + SSE、界面视图挂载（DOM 桩）、
  1200 条分页回归；
- 真实 Python 引擎包握手、`hello`、`selftest`（含 HTML→Markdown 与图片识别）；
- 端到端出书：12 篇样例 → 除重 11 篇 → 4 主题 → Markdown/HTML/EPUB（EPUB 结构自检通过）。

**未在本次环境验证**（环境限制，非代码问题）：

- **真实知乎抓取**：本环境无可用 Cookie，也未对 zhihu.com 发起请求；
- **浏览器内视觉走查**：Chrome 在此沙箱无法启动（命名管道被禁），
  故改为用 DOM 桩跑通全部视图 + CSS 布局不变量测试来守住日志区布局；
- **Electron 打包产物**：无法下载 Electron 二进制；配置已就绪，见方式 B。

---

仅供个人学习与技术研究使用；请遵守知乎的用户协议与相关法律法规，不要用于未授权的传播或商业用途。
