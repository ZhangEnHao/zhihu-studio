# CHANGELOG

本文件记录**每一次改动**。README 只留「项目介绍 + 操作步骤」，过程与取舍都写在这里。

## 约定（改代码前请先读这一段）

- **只追加，不改写历史**：新条目加在 `## [未发布]` 下面，旧条目永远不动。
  这样任何人（包括 AI 助手）续写时只需读最上面一小段，不必回看全文。
- **一条改动一个条目**，标题行固定格式：`### YYYY-MM-DD · <type>(<scope>): <一句话>`
  （type/scope 沿用 Conventional Commits：feat / fix / refactor / docs / test / chore）。
- **正文固定四个字段**，缺一不可（这四个字段是「git log 里查不到、但下次改这里必须知道」的信息）：

  | 字段 | 写什么 |
  |---|---|
  | **改了什么** | 用户可见的行为变化，不要复述代码 |
  | **为什么** | 触发原因：bug 根因、需求原话、踩到的坑。**最重要的一栏** |
  | **影响面** | 兼容性、需要重建/重启、动了哪些约定 |
  | **验证** | 怎么确认它真的好了（测试名、实测数据、手动步骤） |

- 末尾附 `commit: <短 hash>`，方便回查 diff；**本条目自身所在的提交**没法写自己的 hash，
  统一写成 `见 git log --grep '…'`，其余条目照常写 hash。
- 已经发布过版本的，把 `## [未发布]` 的内容整段挪到 `## [x.y.z] - YYYY-MM-DD` 下并新建空的 `## [未发布]`。

---

## [未发布]

### 2026-12-11 · fix(build): 解掉 pnpm 12 的最小发布时长策略导致的安装/打包失败

- **改了什么**
  - `.npmrc` 增加 `minimum-release-age-exclude[] = @types/node`，`pnpm install` 与
    `pnpm run pack:win` 不再被 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 中断。
  - 新增 `scripts/pack-guard.mjs`，挂到 `prepack:win` / `prepack:mac` / `prepack:desktop`：
    打包前检查 electron-builder、Electron 二进制、`dist/`，缺什么就打印「补什么命令」。
- **为什么**
  - pnpm 12 默认拒绝安装「发布不满 24 小时」的包。锁文件里的 `@types/node@22.20.8`
    发布时间在 cutoff 之内，于是**连 `pnpm run` 前的自动校验安装都会失败**，
    后续 `electron-builder` 因为 `.bin` 没链接而报「不是内部或外部命令」——
    两个报错其实是同一个根因。
  - 修法取「精准豁免」而不是关掉策略：`@types/node` 是纯类型开发依赖，不进运行期、
    不执行代码；其余包继续受 24 小时保护。键名与取值核对过 pnpm 自身源码
    （`minimum-release-age-exclude`，类型 `[String, Array]`，`key[]` 表示数组）。
- **影响面**
  - 不改依赖版本，不改锁文件格式；`pnpm-lock.yaml` 仍需一次 `pnpm install` 才能把
    `electron` / `electron-builder` 记进 importer。
  - `pack-guard` 只是前置检查，不改变打包参数；它失败时 `pack:*` 会直接中止。
- **验证**
  - `node scripts/pack-guard.mjs` 在当前未装好依赖的检出上正确列出两项缺失并退出码 1；
  - `tsc` 通过、`pnpm test` 128 项全绿。
  - commit: cef4eb9

### 2026-12-11 · docs: README 只留介绍与操作，细节拆到 docs/，新增 CHANGELOG

- **改了什么**
  - README 从 341 行收缩为「项目介绍 / 快速开始（浏览器与桌面两种方式）/ 五个页面 /
    命令 / 常见问题 / 文档索引」，并补上「常见问题」一节（安装与打包报错的自助排查）。
  - 架构、引擎协议、内容类型口径、分类规则、增量续爬、抓取驱动对比、日志布局不变量、
    跨平台与验证状态，分别拆到 `docs/architecture.md` 与 `docs/design-notes.md`。
  - 新增本文件 `CHANGELOG.md`（含写入约定）。
- **为什么**
  - README 里混了大量「为什么这么设计」的长文，第一次来的人要先翻过几百行才看到怎么跑；
    而每次改动的记录原来完全散在 git log 里，看不出动机与验证方式。
- **影响面**
  - 纯文档调整，无代码改动。README 里指向 `docs/` 的链接已核对。
- **验证**
  - 逐条核对 README 中引用的文件都存在；`docs/` 下四个文档均可在仓库内打开。
  - commit: 见 `git log --grep 'docs: README 只留介绍与操作'`

### 2026-12-11 · fix(pkg): 修掉打包时的 ELOOP，统一 pnpm 版本并改用扁平 node_modules

- **改了什么**
  - `package.json`：`packageManager` → `pnpm@12.26.0`，`engines.pnpm` → `>=12`；
    `electron@^45.7.0`、`electron-builder@^26.18.0` 写进 `devDependencies`。
  - `.npmrc`：`node-linker = hoisted`。
  - `desktop/electron-builder.yml`：`files` 补上 `desktop/main.cjs`。
  - 新增 `desktop/dev.cjs`（`pnpm run desktop` 一直引用它，但文件不存在）。
- **为什么**
  - `ELOOP: too many symbolic links` 的根因是 `@types/node` 变成了**指向自己的 junction**
    （实测 link target 与自身路径完全相同，真实内容被改名到 `.ignored_node`）。
    成因是三套工具写同一棵树：`packageManager` 钉在 pnpm 10、锁文件却已被 pnpm 12 改写
    （`packageManagerDependencies` 是 pnpm 12 的字段）、`node_modules/.package-lock.json`
    说明 npm 也跑过。
  - `files` 漏掉 `desktop/main.cjs` 是独立的打包 bug：`extraMetadata.main` 指向它，
    而 electron-builder 不会自动收集 main 指向的文件，打出来的 app 会找不到入口。
- **影响面**
  - `node-linker` 变更后需要重建 `node_modules`（`pnpm install` 会处理）。
  - 依赖版本未变，只是把已在 `.pnpm` 里的 electron / electron-builder 记进清单。
- **验证**
  - 修好本地那棵树后 `@types/node@22.20.8` 可正常解析，全树无自指链接；
  - `tsc` 通过、构建通过、128 项测试全绿。
  - commit: 7ee5cc4

### 2026-12-11 · fix(ui): 数据浏览去掉横向滚动条并让正文区撑满，输出历史改为左右分栏

- **改了什么**
  - 数据浏览表格改 `table-layout: fixed` + `<colgroup>`：表格宽度恒等于容器，不再有横向滚动条；
    标题列为弹性列（吃掉剩余宽度并换行），其余列定宽；「发表时间」132px 完整显示。
  - 右侧正文区解掉 `max-height: 46vh`，改为 `flex: 1` 撑满卡片剩余高度，底边与左侧表格底边齐平；
    评论区包一层 `.detail-comments`，条数多时自己滚。
  - 输出历史：书库与历史从上下堆叠改为左右并排（0.8fr / 1.2fr），两栏撑满高度、各自内部滚动。
  - 分栏断点 1200 → 1500（输出历史 1300）：更窄时退回上下排。
- **为什么**
  - 用户反馈两处：表格标题列太宽且出现横向滚动条；右侧正文区没撑到底，与左侧表格底边不齐。
  - 「发表时间」列原为 118px，文字实测 99px、扣掉内边距只剩 98px，**差 1px** 总被截成 `2025-10-31 22:…`。
  - 窄窗口下 6 列表格再并排正文栏，标题列会只剩几十像素（虽无滚动条但没法读），故提高断点。
- **影响面**
  - 纯前端样式与视图结构，无需重启宿主，刷新页面即可。
  - 被裁掉的标题/主题/时间加了 `title`，悬停可看全文。
- **验证**
  - 用无头 Chrome + CDP 在 1920×879 与 1440×879 下实测：`scrollWidth-clientWidth = 0`、
    正文与表格底边同为 y=850、输出历史两栏 top 66 / height 799 等高；
  - 截图人工核对；`unit-ui-smoke` 全绿。
  - commit: 1272b3a

### 2026-12-11 · feat(tasks): 任务行新增「打开目录」，输出历史去掉重复入口

- **改了什么**
  - 任务行操作区新增「打开目录」，走 `POST /api/tasks/:id/open`，目录由服务端解析。
  - 输出历史删掉「打开 EPUB 所在目录」（与「打开目录」传的是同一个 `record.outputDir`）。
- **为什么**
  - 用户指出输出历史里两个按钮功能重复，同时希望每个任务都能直接打开自己的产物目录。
  - 目录不能在界面拼：书名、分卷、自定义产物目录都会让 `output/<昵称>` 这种猜测失效。
- **影响面**
  - 新增一个只读接口；`findWorkspaceByTarget` 增加 `fallbackSingle` 选项，
    数据浏览/离线重排保留兜底，「打开目录」关掉（避免打开别人的书）。
- **验证**
  - 新增用例：任务行「打开目录」会请求 `POST /api/tasks/task-1/open` 并提示实际目录；
    输出历史只剩一个「打开目录」（用例里刻意放了带 EPUB 的记录，旧代码必然渲染两个按钮）；
    `outputDirFor` 的正向与空态。128 项全绿。
  - commit: 177a269

### 2026-12-11 · feat(icons): 应用图标与快捷方式图标

- **改了什么**：`desktop/build/` 下补齐多尺寸图标（ico / icns / png / favicon），
  并提供 `pnpm run icons` 从一张 1024 源图重新生成全部尺寸。
- **为什么**：Windows 快捷方式、任务栏、安装包都需要图标；图标只维护一份，避免多处各存一张。
- **影响面**：`favicon.png` 构建时拷到 `dist/web/`。
- **验证**：`unit-icons` 校验各尺寸与格式。
- **commit**: e12cf0d

### 2026-12-11 · fix(tasks): 抽屉不再误关，识别结果就地展示

- **改了什么**：点遮罩/ESC 不再关闭配置抽屉；识别成功后在抽屉顶部显示结果条，抽屉保持打开。
- **为什么**：抽屉里有用户正在填的表单，误触关闭会白填；识别完还要核对参数，关掉等于白跑一次往返。
- **影响面**：`×` 与「取消」仍是显式关闭，有未保存修改时先确认。
- **验证**：`unit-ui-smoke` 中「点遮罩不关闭抽屉」「有未保存修改时点取消会先确认」等用例。
- **commit**: 25decad

### 2026-12-11 · fix(tasks): 抽屉表单布局与识别/保存行为

- **改了什么**：抽屉表单改为两列网格，开关区独立成网格；保存后不再清空表单。
- **为什么**：字段多时单列会被挤成两行；保存即消失会让用户以为丢了。
- **影响面**：仅界面。
- **验证**：`unit-ui-smoke` 表单与保存用例。
- **commit**: 1572adf

### 2026-12-11 · refactor(tasks): 任务配置改为右侧抽屉，任务视图组件化

- **改了什么**：任务配置从页面下方挪进右侧抽屉；`tasks` 视图拆成 draft / task-row / task-editor 三个组件。
- **为什么**：页面里常驻一个编辑卡会挤压任务列表；列表行需要按键控复用（进度事件每秒多次，整块重建会闪、会跳滚动位置、会丢点击）。
- **影响面**：`task-row.ts` 采用键控 patch，仅更新变化的文本/类名/进度条。
- **验证**：`unit-ui-smoke` 中「列表键控复用，状态刷新不重建行 DOM」。
- **commit**: 046eb2b

### 2026-12-11 · feat: 封面图、书籍结构、可编辑分类规则、默认排序与增量续爬

- **改了什么**：48:69 封面合成、书籍结构（分类标题写在该类第一篇、两级目录）、
  `rules/classify-rules.json` 可编辑并可单本覆盖、默认排序（评论数 → 赞同）、增量续爬。
- **为什么**：成书质量与二次抓取成本。分类规则的实测效果见 `docs/design-notes.md`。
- **影响面**：EPUB 结构变化（不放目录页与章节清单页）。
- **验证**：`unit-cover-render`、`unit-zip-epub`、`unit-classify-order`、`integration-incremental`。
- **commit**: fe196a8

### 2026-12-11 · feat: 知乎文集工作台（zhihu-studio）初始版本

- **改了什么**：宿主（零运行期依赖）+ 原生 TS 界面 + 可插拔引擎包 + 五阶段成书流水线。
- **为什么**：把 zhihu-spyder 技能包成带 GUI 的本地工具。
- **影响面**：首次提交。
- **验证**：单测 + 集成测试 + 演示引擎端到端出书。
- **commit**: a7ff4c1
