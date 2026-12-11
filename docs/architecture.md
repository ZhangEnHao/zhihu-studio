# 架构：为什么「换爬取脚本不影响上下游」

> 从 README 拆出来的一份细节文档。看整体思路读本文即可，改代码时以源码注释为准。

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

## 三层解耦的关键

1. **契约层** `src/shared/contracts.ts`：GUI、流水线、引擎包只依赖这里的类型；
   `src/shared/naming.ts` 再放一份**前后端共用的纯函数**（内容类型口径 + 书名默认规则），
   前端以 ESM 直接 `import` 编译后的 `dist/shared/*.js`（服务端为 `/shared/*` 单独做静态挂载，
   见 `src/host/server/server.ts`），因此不需要打包器也能做到「规则只写一遍」；
2. **引擎协议**（NDJSON，一行一报文）：`hello / auth.status / auth.login / profile.resolve /
   source.list / item.detail / comments.fetch / asset.fetch / cover.render / selftest / shutdown`；
   只要求「能产出标准化条目」，怎么抓由包决定；
3. **阶段注册表**：`registry.replace({id:'classify', …})` 换分类、`insertAfter('render', …)` 加新步骤、
   `setEnabled('epub', false)` 砍产物 —— 都不需要改别处。

## 加一个新引擎包（比如知乎再改版）

```
packs/<新包>/
  pack.json        # id/version/protocol/capabilities/runtime.command
  engine.py|mjs    # 实现上面那批命令，端口握手写 portfile
```

`packs/demo-offline/` 是一份**可直接跑的参考实现**（60 行协议骨架 + 内置样例数据），
照着它实现即可接入；界面「设置 → 引擎包」里切换。

## 目录结构（源码）

```
src/
├── shared/         契约与前后端共用纯函数（contracts.ts / naming.ts）
├── host/           宿主：配置、任务管理、流水线、工作区存储、HTTP 服务、引擎客户端
│   ├── book/       成书：分类、除重、排序、Markdown、HTML、EPUB、ZIP
│   ├── engine/     引擎包发现、探测、进程监督、NDJSON 客户端
│   ├── pipeline/   阶段注册表与各阶段实现
│   ├── server/     HTTP 路由 / 静态资源 / SSE
│   └── workspace/  一本书一个目录的存储层
├── web/            界面：原生 TS + ESM，无框架、无打包器
└── tests/          单测 + 集成测试（node:test）
```
