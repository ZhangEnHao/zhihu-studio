# 知乎文集工作台（zhihu-studio）

把知乎作者的回答 / 文章抓下来，自动分类、排序，产出 **Markdown + 多页 HTML + 单文件 HTML + EPUB3** 的本地工具。
带图形界面，抓取 / 分类 / 排序 / 成书一条流水线跑完。

- **本地跑，数据在自己机器上**：产物就是一堆 `.md` / `.html` / `.epub`，没有云端账号
- **不用装 Chrome**：HTTP + Cookie 模式即可跑通全流程，浏览器只是可选项
- **抓取引擎可整包替换**：知乎改版时换掉 `packs/` 里一个包即可，界面与成书流程不用动
- **运行期零 npm 依赖**：ZIP / Markdown→XHTML / 分类 / EPUB 都是自己实现的

> 变更历史见 [CHANGELOG.md](CHANGELOG.md)；架构与设计取舍见 [docs/](docs/)。

---

## 1. 快速开始

### 方式 A：浏览器模式（无需打包，最省事）

环境：**Node 20+**（自带 Corepack）、**pnpm 12**。

```bash
cd zhihu-studio
corepack enable         # 一次性：启用 pnpm（也可以 pnpm install -g pnpm@12）
pnpm install            # 只装开发依赖（运行期零依赖）
pnpm run build          # 编译 TS + 拷贝前端资源
pnpm start              # 启动本地服务并自动打开浏览器
```

打开后进入「设置」页：

1. **抓取方式** 选「HTTP + Cookie（完全免 Chrome）」
2. 把知乎网页的 Cookie 粘进「知乎 Cookie」框（F12 → Network → 任意请求 → Request Headers → `cookie`，需含 `z_c0`、`d_c0`）
3. 回到「任务管理」→ 新建任务 → 粘贴作者主页链接 → 识别链接 → 开始

### 方式 B：桌面外壳（Electron，可选）

`electron` 与 `electron-builder` 已在 `devDependencies`，`pnpm install` 会一起装：

```bash
pnpm install            # 会顺带下载 Electron 二进制（约 100MB）
pnpm run icons          # 生成应用图标（已入仓，改了设计才需要重跑）
pnpm run desktop        # 开发模式起窗口
pnpm run pack:win       # Windows 安装包（x64）→ dist-desktop/
pnpm run pack:mac       # macOS dmg（x64 + arm64）
```

打包前会自动跑一次前置检查（`scripts/pack-guard.mjs`），缺什么会直接告诉你补什么。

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

---

## 2. 五个页面

| 页面 | 作用 |
|---|---|
| 任务管理 | 填链接、识别作者、预览清单、配参数（内容类型/排序/Top/评论/图片/分卷/抓取方式）、开始/取消/离线重排/打开产物目录 |
| 运行日志 | 阶段进度条 + 结构化日志控制台（级别/来源/关键字过滤、跟随最新、导出诊断） |
| 数据浏览 | 概览统计、内容列表（搜索/筛选/排序/分页）、正文预览、分类表编辑（保存后可一键重排） |
| 输出历史 | 书库与历次产物并排展示，直接打开目录 |
| 设置 | Python / Chrome / 抓取方式 / Cookie / 签名器 / 间隔 / 并发 / 主题 / 引擎包选择 / 登录与自检 |

内容类型、书名默认规则、分类规则、增量续爬等**行为细节**见 [docs/design-notes.md](docs/design-notes.md)。

---

## 3. 命令

```bash
pnpm run build       # 编译 TS + 拷贝前端资源到 dist/web
pnpm start           # 启动本地服务（--port / --data-dir / --no-open）
pnpm run dev         # 启动但不自动开浏览器
pnpm test            # 全部单测 + 集成测试（128 项）
pnpm run verify      # build + test
pnpm run clean       # 清理构建产物
pnpm run icons       # 重新生成应用图标
pnpm run desktop     # Electron 开发模式
pnpm run pack:win / pack:mac / pack:desktop
```

常用参数：

```bash
node dist/host/main.js --port 8791 --data-dir D:\zhihu-data --no-open
```

---

## 4. 常见问题

**`pnpm install` 报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`**
pnpm 12 默认拒绝安装「发布不满 24 小时」的包，而锁文件里的 `@types/node` 恰好属于这种。
`.npmrc` 已针对这一个包做豁免（`minimum-release-age-exclude[]`，纯类型依赖、零运行期风险），
其余包仍受策略保护。**如果仍报错**，说明还有别的包触发策略，按提示的包名追加一行豁免即可：

```ini
minimum-release-age-exclude[] = <包名>
```

**`pnpm run pack:win` 报 `'electron-builder' 不是内部或外部命令`**
依赖没装成功（`.bin` 里没有链接）。先 `pnpm install`，再跑一次；`pack-guard` 会把具体缺什么列出来。

**Electron 二进制下载失败**（`node_modules/electron/dist` 里没有 `electron.exe`）
国内网络常见，设镜像后重装：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
pnpm rebuild electron
```

**`ELOOP: too many symbolic links encountered`**
`node_modules` 被不同版本的 pnpm（或 npm）交替写过，junction 变成了自指环。
删掉 `node_modules` 用同一个 pnpm 重装；本项目已用 `node-linker=hoisted` 规避这类问题。

**别混用 pnpm 版本，也别混用 npm。** `package.json` 的 `packageManager` 与
`pnpm-lock.yaml` 的 `packageManagerDependencies` 是同一份约定，锁文件被哪个 pnpm
写过就继续用那个大版本。

---

## 5. 文档索引

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | 每次改动：改了什么 / 为什么 / 怎么验证 |
| [docs/architecture.md](docs/architecture.md) | 三层解耦架构、引擎协议、阶段注册表、如何新增引擎包 |
| [docs/design-notes.md](docs/design-notes.md) | 内容类型口径、书名规则、分类规则、增量续爬、抓取驱动对比、日志布局不变量、跨平台与验证状态 |
| [docs/zhihuhelp-1000-answers-fix.md](docs/zhihuhelp-1000-answers-fix.md) | 「超过 1000 条回答就失败」的根因与修复 |
| [docs/push-to-github.md](docs/push-to-github.md) | 推送到 GitHub 的操作步骤 |

---

仅供个人学习与技术研究使用；请遵守知乎的用户协议与相关法律法规，不要用于未授权的传播或商业用途。
