/**
 * 界面冒烟测试：用 DOM 桩把五个视图真正挂载一遍。
 *
 * 覆盖的是「跑起来不炸」：视图挂载、状态更新、按钮回调、日志控制台渲染与过滤。
 * 手写 DOM 的界面最容易栽在这类运行时错误上（例如某处 querySelector 返回 null、
 * 事件回调里拼错字段），而 TypeScript 是查不出来的。
 *
 * 注意：桩必须在 before 钩子里装、在 after 里还原——同一进程跑多个测试文件时，
 * 全局 document/fetch 被污染会直接把别的测试搞挂（这里踩过）。
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { asElement, installDomStub, StubElement, type InstalledStub } from './helpers/dom-stub.js';

let stub: InstalledStub;
let root: StubElement;
let sleep: (ms: number) => Promise<void>;
let store: { state: never; setInfo: (value: unknown) => void; setTasks: (value: unknown) => void; appendLogs: (value: unknown) => void; setFilter: (value: unknown) => void };
let ctx: { toast: (message: string) => void; navigate: () => void; refresh: () => Promise<void> };
let views: {
  tasks: typeof import('../web/views/tasks/index.js');
  logs: typeof import('../web/views/logs.js');
  data: typeof import('../web/views/data.js');
  outputs: typeof import('../web/views/outputs.js');
  settings: typeof import('../web/views/settings.js');
  logconsole: typeof import('../web/components/logconsole.js');
  api: typeof import('../web/api.js');
};
const toasts: string[] = [];
/** 记下所有写请求体，用来断言界面到底提交了什么（保存链接的回归就靠它）。 */
const posted: Array<{ key: string; body: unknown }> = [];
/** 记下所有请求（含无 body 的 POST，比如「打开目录」），用来断言按钮真的调了接口。 */
const requested: string[] = [];

const recognizedProfile = {
  token: 'solana',
  screenName: 'Solana',
  profileUrl: 'https://www.zhihu.com/people/solana',
  answersCount: 12,
  articlesCount: 3,
  pinsCount: 1,
  followersCount: 100,
};

/** 把状态对象喂给视图（视图只读 state，不需要 store 的方法）。 */
let snapshot: unknown;

const info = {
  version: '1.0.0',
  dataDir: 'C:/data',
  outputDir: 'C:/data/output',
  packs: [
    {
      id: 'zhihu-spyder',
      name: '知乎爬虫引擎',
      version: '1.0.0',
      available: true,
      dir: 'C:/pack',
      probe: { ok: true, python: 'python', pythonVersion: '3.13.1', missing: [] },
      capabilities: { sources: ['author_answers'], features: ['comments'] },
      runtime: { command: ['{python}', 'engine.py'] },
      protocol: 1,
    },
  ],
  settings: {
    dataDir: 'C:/data',
    pythonPath: 'python',
    chromePath: '',
    chromeDebugPort: 9223,
    requestDelay: 2,
    detailConcurrency: 1,
    imageConcurrency: 4,
    serverPort: 8790,
    openOutputOnFinish: false,
    defaultImageMode: 'hd',
    enabledPacks: [],
    activePackId: 'demo-offline',
    theme: 'light',
  },
  platform: 'win32 x64',
  node: 'v24.0.0',
  desktop: false,
};

const taskSnapshot = {
  tasks: [
    {
      config: {
        id: 'task-1',
        target: 'https://www.zhihu.com/people/demo',
        name: '演示文集',
        kinds: ['answer', 'article'],
        sort: [{ field: 'voteup', direction: 'desc' }],
        flat: false,
        withComments: true,
        commentScan: 100,
        commentTop: 50,
        commentReplies: 10,
        imageMode: 'hd',
        useTaxonomy: false,
        incremental: true,
        full: false,
        force: false,
        offline: false,
        volumeLimit: 0,
      },
      runtime: { taskId: 'task-1', status: 'success', message: '完成' },
    },
  ],
  activeRun: null,
};

const logEntries = [
  { seq: 1, at: Date.now(), level: 'info', source: 'pipeline', msg: '▶ 阶段：配置' },
  { seq: 2, at: Date.now(), level: 'warn', source: 'engine:zhihu-spyder', msg: '接口返回 403，预热后重试' },
  { seq: 3, at: Date.now(), level: 'error', source: 'pipeline', msg: '任务失败：未登录' },
];

const responses: Record<string, unknown> = {
  'GET /api/info': info,
  'GET /api/tasks': taskSnapshot,
  'GET /api/logs': {
    entries: logEntries,
    lastSeq: 3,
    stats: { counts: { debug: 0, info: 1, warn: 1, error: 1 }, lastSeq: 3, buffered: 3 },
    stages: [],
  },
  'GET /api/tasks/task-1/data': {
    bookTitle: '演示文集',
    profile: {
      token: 'demo',
      screenName: '示例作者',
      profileUrl: 'https://www.zhihu.com/people/demo',
      answersCount: 10,
      articlesCount: 3,
    },
    itemCount: 11,
    withComments: 2,
    imageCount: 11,
    imageBytes: 1024,
    topics: [{ name: '副业与赚钱', count: 4 }],
    kinds: { answer: 8, article: 3 },
    hasStore: true,
  },
  'GET /api/tasks/task-1/items': {
    rows: [
      {
        id: '9001',
        kind: 'answer',
        title: '为什么劝你别在三十岁前创业',
        topic: '副业与赚钱',
        voteup: 1284,
        commentCount: 213,
        commentsKept: 2,
        createdAt: Date.now(),
        bodyLength: 100,
        url: 'https://x',
        images: 1,
      },
    ],
    total: 1,
    page: 1,
    pageSize: 60,
  },
  'GET /api/tasks/task-1/item': {
    id: '9001',
    kind: 'answer',
    title: '为什么劝你别在三十岁前创业',
    url: 'https://x',
    author: '示例作者',
    createdAt: Date.now(),
    voteup: 1284,
    commentCount: 213,
    bodyMd: '正文内容\n\n- 列表项',
    images: [],
    fetchedAt: Date.now(),
    comments: [{ id: 'c1', author: '读者', voteup: 3, time: '', text: '写得好', isAuthor: false, isPinned: false, replies: [] }],
  },
  'GET /api/tasks/task-1/topics': { topics: { 副业与赚钱: ['9001'] } },
  // 输出历史里刻意放一条**带 EPUB** 的记录：用来盯住「打开 EPUB 所在目录」这个重复按钮不再回来
  'GET /api/outputs': {
    records: [
      {
        id: 'build-1',
        taskId: 'task-1',
        bookTitle: '演示文集',
        outputDir: 'C:/data/output/示例作者',
        createdAt: Date.now(),
        status: 'success',
        message: '11 篇 · 1 卷 · 0 条提示',
        itemCount: 11,
        volumes: 1,
        epub: ['C:/data/output/示例作者/演示文集.epub'],
        markdownIndex: 'C:/data/output/示例作者/00_目录.md',
        bytes: 1024,
      },
    ],
  },
  'GET /api/books': {
    books: [
      {
        root: 'C:/data/output/Solana',
        name: 'Solana',
        overview: { itemCount: 24, topics: [], kinds: {} },
        bytes: 2048,
      },
    ],
  },
  'POST /api/tasks/task-1/open': { opened: true, path: 'C:/data/output/示例作者' },
  'GET /api/engine/auth-status': { loggedIn: true, name: '示例作者' },
  'GET /api/settings': info.settings,
};

before(async () => {
  stub = installDomStub();
  stub.document.registerMountPoint('app');
  stub.document.registerMountPoint('toast-root');

  const globalAny = globalThis as unknown as Record<string, unknown>;
  globalAny.fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const key = `${method} ${String(url).split('?')[0] ?? ''}`;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    if (body !== undefined) posted.push({ key, body });
    requested.push(key);

    // 动态路径（任务 id 是随机的）在这里按前缀兜住
    let data = responses[key];
    if (data === undefined && /^POST \/api\/tasks\/[^/]+\/recognize$/.test(key)) data = recognizedProfile;
    if (data === undefined && /^POST \/api\/tasks\/[^/]+\/preview$/.test(key)) data = { items: [], kinds: {} };
    if (data === undefined && key === 'POST /api/tasks') data = body;

    return {
      ok: true,
      status: 200,
      json: async () =>
        data === undefined ? { ok: false, error: { code: 'NOT_FOUND', message: key } } : { ok: true, data },
      text: async () => '',
    } as unknown as Response;
  };

  sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const storeModule = await import('../web/store.js');
  store = storeModule.store as unknown as typeof store;
  globalAny.__studio = { store: storeModule.store };
  store.setInfo(info as never);
  store.setTasks(taskSnapshot as never);
  store.appendLogs(logEntries as never);
  root = stub.document.registerMountPoint('mount');

  views = {
    tasks: await import('../web/views/tasks/index.js'),
    logs: await import('../web/views/logs.js'),
    data: await import('../web/views/data.js'),
    outputs: await import('../web/views/outputs.js'),
    settings: await import('../web/views/settings.js'),
    logconsole: await import('../web/components/logconsole.js'),
    api: await import('../web/api.js'),
  };

  ctx = {
    toast: (message: string) => toasts.push(message),
    navigate: () => undefined,
    refresh: async () => undefined,
  };
});

after(() => {
  stub.restore();
});

test('store：任务快照与日志追加', () => {
  const state = (store as unknown as { state: { tasks: { tasks: unknown[] }; logs: unknown[]; logCounts: Record<string, number> } }).state;
  assert.equal(state.tasks.tasks.length, 1);
  assert.equal(state.logs.length, 3);
  assert.equal(state.logCounts.error, 1);
  void root;
  void snapshot;
});

test('任务视图：挂载并渲染任务行与「新建任务」', () => {
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  assert.ok(element.querySelectorAll('.task-row').length >= 1, '应渲染任务行');
  const buttons = element.querySelectorAll('button');
  assert.ok(buttons.some((button) => button.textContent.includes('新建任务')));
  // 配置改成了右侧抽屉：未打开时页面上不应有抽屉
  assert.equal(element.querySelectorAll('[data-drawer="panel"]').length, 0, '默认不显示抽屉');
});

test('任务视图：点「编辑」从右侧滑出抽屉（不再有页面下方的编辑卡）', async () => {
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  const editButton = element.querySelectorAll('button').find((button) => button.textContent === '编辑');
  assert.ok(editButton, '应有编辑按钮');
  editButton.fire('click');
  await sleep(5);

  const panel = element.querySelector('[data-drawer="panel"]');
  assert.ok(panel, '应出现抽屉面板');
  assert.equal(panel?.querySelector('.drawer-title')?.textContent, '任务配置');
  assert.ok(panel!.querySelectorAll('input').length >= 5, '抽屉里应有输入框');
  assert.ok(panel!.querySelectorAll('select').length >= 2);
  // 关闭按钮存在，且点它能收起抽屉
  const closeButton = panel!.querySelectorAll('button').find((button) => button.textContent === '×');
  assert.ok(closeButton, '抽屉应有关闭按钮');
  closeButton!.fire('click');
  assert.equal(element.querySelectorAll('[data-drawer="panel"]').length, 0, '点关闭后抽屉应移除');
});

/** 打开「新建任务」并返回抽屉面板。 */
function openNewTask(root: StubElement): StubElement {
  const newButton = root.querySelectorAll('button').find((button) => button.textContent === '新建任务');
  assert.ok(newButton, '应有新建任务按钮');
  newButton.fire('click');
  const panel = root.querySelector('[data-drawer="panel"]');
  assert.ok(panel, '应有抽屉面板');
  return panel as StubElement;
}

test('任务视图：新建任务里填的链接会被保存（回归：识别链接报「请先填写知乎链接或昵称」）', async () => {
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  const editor = openNewTask(element);

  const targetInput = editor.querySelector('[data-field="target"]');
  assert.ok(targetInput, '应有目标输入框');
  const target = 'https://www.zhihu.com/people/4-73-85-48-9';
  // 模拟用户手输：只改 value 并派发 input，视图不会因此重渲染（这正是原来丢链接的场景）
  (targetInput as unknown as { value: string }).value = target;
  targetInput.fire('input');

  posted.length = 0;
  const saveButton = editor.querySelectorAll('button').find((button) => button.textContent === '保存');
  assert.ok(saveButton, '应有保存按钮');
  saveButton.fire('click');
  await sleep(80);

  // 没识别过就保存：会先识别，再保存（书名不为空）
  const saved = posted.filter((entry) => entry.key === 'POST /api/tasks').pop();
  assert.ok(saved, '应该发出保存请求');
  const payload = saved.body as { target: string; imageMode: string; kinds: string[] };
  assert.equal(payload.target, target, '保存的应该是输入框里刚填的链接');
  assert.equal(payload.imageMode, 'original', '图片质量默认原图');
  assert.deepEqual(payload.kinds, ['answer', 'article'], '默认内容类型 = 回答 + 文章（文集）');

  // 保存成功即结束这轮编辑：抽屉收起，回到列表看结果
  const panelAfter = element.querySelector('[data-drawer="panel"]');
  assert.equal(panelAfter, null, '保存成功后抽屉应收起');

  // 列表里出现保存后的任务（标题带书名，不再是「未命名」）
  const rowsAfter = element.querySelectorAll('.task-row');
  assert.ok(rowsAfter.length >= 1, '保存后列表应有任务行');
  assert.ok(
    rowsAfter.some((row) => /Solana的知乎文集/.test(row.querySelector('.task-title-text')?.textContent ?? '')),
    '列表应显示保存后的书名',
  );
});

test('任务视图：识别链接后书名按「昵称的知乎文集」自动填充', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  const drawer = openNewTask(element);

  const targetInput = drawer.querySelector('[data-field="target"]');
  assert.ok(targetInput);
  (targetInput as unknown as { value: string }).value = 'Solana';
  targetInput.fire('input');

  const recognizeButton = drawer
    .querySelectorAll('button')
    .find((button) => button.textContent === '识别链接');
  assert.ok(recognizeButton, '抽屉里应有识别链接按钮');
  recognizeButton.fire('click');
  await sleep(40);

  // 识别成功**不关**抽屉：用户还要核对参数再保存
  const panelAfterRecognize = element.querySelector('[data-drawer="panel"]') as StubElement;
  assert.ok(panelAfterRecognize, '识别成功后抽屉应保持打开');
  const recognizedName = panelAfterRecognize.querySelector('[data-field="name"]');
  assert.equal(recognizedName?.getAttribute('value'), 'Solana的知乎文集', '书名默认 = 昵称 + 的知乎 + 文集');
  const bar = panelAfterRecognize.querySelector('[data-recognition]');
  assert.equal(bar?.getAttribute('data-recognition'), 'ok', '抽屉里应显示识别成功');

  store.setTasks(taskSnapshot as never);
});

test('任务视图：已保存的任务识别后，列表标题跟着更新（不再一直「未命名」）', async () => {
  // 用一份「名字为空」的已保存任务，复现用户看到的现象：列表叫「未命名」、抽屉里却已识别到作者
  store.setTasks({
    tasks: [{ config: { ...taskSnapshot.tasks[0]!.config, name: '', authorName: '' }, runtime: taskSnapshot.tasks[0]!.runtime }],
    activeRun: null,
  } as never);

  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  const rowBefore = element.querySelectorAll('.task-row')[0];
  assert.match(rowBefore.querySelector('.task-title-text')?.textContent ?? '', /未命名/, '一开始是未命名');

  element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
  await sleep(5);
  const panel = element.querySelector('[data-drawer="panel"]') as StubElement;
  assert.ok(panel, '抽屉应打开');

  posted.length = 0;
  panel.querySelectorAll('button').find((button) => button.textContent === '识别链接')!.fire('click');
  await sleep(30);

  // 识别结果落库：基底是服务端那份任务，只覆盖 target/name/authorName
  const saved = posted.find((entry) => entry.key === 'POST /api/tasks');
  assert.ok(saved, '已保存的任务识别后应把书名落库');
  const payload = saved?.body as Record<string, unknown>;
  assert.equal(payload.name, 'Solana的知乎文集', '书名按「昵称 + 内容类型」生成');
  assert.equal(payload.target, taskSnapshot.tasks[0]!.config.target, '链接保持不变');

  // 列表标题随识别结果更新
  const rowAfter = element.querySelectorAll('.task-row')[0];
  assert.match(rowAfter.querySelector('.task-title-text')?.textContent ?? '', /Solana的知乎文集/);

  // 复原共享状态，避免影响后面的用例
  store.setTasks(taskSnapshot as never);
});

test('任务视图：列表键控复用，状态刷新不重建行 DOM', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  const rowFirst = element.querySelectorAll('.task-row')[0];
  assert.ok(rowFirst, '应有任务行');

  // 模拟 SSE 推来一次新状态（运行中 + 新消息）
  store.setTasks({
    tasks: [
      {
        config: { ...taskSnapshot.tasks[0]!.config, name: '改过的书名' },
        runtime: { taskId: 'task-1', status: 'running', message: '抓取中' },
      },
    ],
    activeRun: { taskId: 'task-1', runId: 'r1' },
  } as never);
  view.update((store as unknown as { state: never }).state);

  const rowAfter = element.querySelectorAll('.task-row')[0];
  assert.equal(rowAfter, rowFirst, '同一任务的行应是同一个 DOM 节点（键控复用，不重建）');
  assert.equal(rowAfter.querySelector('.task-title-text')?.textContent, '改过的书名', '文本应被 patch');

  store.setTasks(taskSnapshot as never);
});

test('任务视图：任务行有「打开目录」，点了会请服务端打开该任务的产物目录', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  const openButton = element
    .querySelectorAll('.task-row button')
    .find((button) => button.textContent === '打开目录');
  assert.ok(openButton, '每个任务行都应有「打开目录」按钮');

  requested.length = 0;
  const toastsBefore = toasts.length;
  openButton.fire('click');
  await sleep(30);

  assert.ok(
    requested.includes('POST /api/tasks/task-1/open'),
    `点「打开目录」应调用任务的打开接口，实际请求：${requested.join(' / ')}`,
  );
  // 目录由服务端解析，界面只把结果显示出来（别自己拼 output/<昵称>）
  assert.match(toasts[toasts.length - 1] ?? '', /C:\/data\/output\/示例作者/, '应提示实际打开的目录');
  assert.ok(toasts.length > toastsBefore);

  store.setTasks(taskSnapshot as never);
});

test('任务视图：识别/保存不会把「抓取与产出」的开关全部勾上', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
  await sleep(5);
  const panel = element.querySelector('[data-drawer="panel"]') as StubElement;

  // 关键契约：识别**不改动**这些开关。这里不假设默认值（快照里 withComments/incremental 本来是开的），
  // 只要求「识别前后勾选状态完全一致」——这才是不把开关误勾上的判据。
  // （用识别而不是保存来验证：保存成功会收起抽屉，那时已经无从检查表单。）
  const checkedState = (root: StubElement): boolean[] =>
    root
      .querySelectorAll('.switch')
      .map((node) => node.querySelector('input')?.getAttribute('checked') !== null);
  const before = checkedState(panel);
  assert.ok(before.length >= 6, '应有多个开关');

  panel.querySelectorAll('button').find((button) => button.textContent === '识别链接')!.fire('click');
  await sleep(50);

  const panelAfter = element.querySelector('[data-drawer="panel"]') as StubElement;
  assert.ok(panelAfter, '识别后抽屉应仍打开');
  const after = checkedState(panelAfter);
  assert.deepEqual(after, before, `识别不该改动「抓取与产出」的开关，改前 ${JSON.stringify(before)}、改后 ${JSON.stringify(after)}`);

  store.setTasks(taskSnapshot as never);
});

test('任务视图：没识别过就点保存，会先识别再保存（任务名不为空）', async () => {
  const unnamed = { ...taskSnapshot.tasks[0]!.config, name: '', authorName: '' };
  store.setTasks({ tasks: [{ config: unnamed, runtime: taskSnapshot.tasks[0]!.runtime }], activeRun: null } as never);

  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
  await sleep(5);
  const panel = element.querySelector('[data-drawer="panel"]') as StubElement;

  posted.length = 0;
  panel.querySelectorAll('button').find((button) => button.textContent === '保存')!.fire('click');
  await sleep(80);

  assert.ok(
    posted.some((entry) => /\/recognize$/.test(entry.key)),
    '没识别过就保存时应先调用识别',
  );
  const saved = posted.filter((entry) => entry.key === 'POST /api/tasks').pop();
  assert.ok(saved, '识别后应完成保存');
  assert.equal((saved?.body as Record<string, unknown>).name, 'Solana的知乎文集', '保存的任务不应是空书名');

  store.setTasks(taskSnapshot as never);
});

test('任务视图：识别失败保持抽屉打开，并在抽屉里与提示条上说明原因', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  // 让识别失败
  const globalAny = globalThis as unknown as Record<string, unknown>;
  const original = globalAny.fetch;
  globalAny.fetch = async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, error: { code: 'ENGINE_TIMEOUT', message: '引擎超时' } }),
      text: async () => '',
    }) as unknown as Response;

  try {
    element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
    await sleep(5);
    const panel = element.querySelector('[data-drawer="panel"]') as StubElement;
    const before = toasts.length;
    panel.querySelectorAll('button').find((button) => button.textContent === '识别链接')!.fire('click');
    await sleep(50);

    assert.ok(element.querySelectorAll('[data-drawer="panel"]').length > 0, '识别失败时抽屉应保持打开');
    assert.ok(toasts.length > before, '识别失败应有提示');
    assert.match(toasts[toasts.length - 1] ?? '', /识别失败/);

    const bar = panel.querySelector('[data-recognition]');
    assert.equal(bar?.getAttribute('data-recognition'), 'error', '抽屉里应显示识别失败');
    assert.match(bar?.textContent ?? '', /识别失败/);
  } finally {
    globalAny.fetch = original;
    store.setTasks(taskSnapshot as never);
  }
});

test('任务视图：点遮罩不关闭抽屉（避免误触丢掉正在填的内容）', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
  await sleep(5);
  const overlay = element.querySelector('[data-drawer="overlay"]') as StubElement;
  assert.ok(overlay, '应有遮罩');

  overlay.fire('mousedown');
  await sleep(5);
  assert.ok(element.querySelector('[data-drawer="panel"]'), '点遮罩后抽屉应仍打开');

  // 「×」是显式关闭：没有未保存修改时直接关
  const panel = element.querySelector('[data-drawer="panel"]') as StubElement;
  panel.querySelectorAll('button').find((button) => button.textContent === '×')!.fire('click');
  await sleep(5);
  assert.equal(element.querySelectorAll('[data-drawer="panel"]').length, 0, '点 × 应关闭抽屉');

  store.setTasks(taskSnapshot as never);
});

test('任务视图：有未保存修改时点「取消」会先确认，选“取消”则留在抽屉里', async () => {
  store.setTasks(taskSnapshot as never);
  const view = views.tasks.mountTasksView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);

  element.querySelectorAll('button').find((button) => button.textContent === '编辑')!.fire('click');
  await sleep(5);
  let panel = element.querySelector('[data-drawer="panel"]') as StubElement;

  // 改一处 → 变成「有未保存修改」
  const targetInput = panel.querySelector('[data-field="target"]')!;
  (targetInput as unknown as { value: string }).value = 'https://www.zhihu.com/people/changed';
  targetInput.fire('input');

  const globalAny = globalThis as unknown as Record<string, unknown>;
  const originalConfirm = globalAny.confirm;
  let asked = 0;
  globalAny.confirm = () => {
    asked += 1;
    return false; // 用户选择「不放弃」
  };

  try {
    panel.querySelectorAll('button').find((button) => button.textContent === '取消')!.fire('click');
    await sleep(5);
    assert.equal(asked, 1, '有未保存修改时应弹一次确认');
    assert.ok(element.querySelector('[data-drawer="panel"]'), '选择不放弃时抽屉应仍在');

    // 用户确认放弃后才真正关闭
    globalAny.confirm = () => {
      asked += 1;
      return true;
    };
    panel = element.querySelector('[data-drawer="panel"]') as StubElement;
    panel.querySelectorAll('button').find((button) => button.textContent === '取消')!.fire('click');
    await sleep(5);
    assert.equal(element.querySelectorAll('[data-drawer="panel"]').length, 0, '确认放弃后应关闭');
  } finally {
    globalAny.confirm = originalConfirm;
    store.setTasks(taskSnapshot as never);
  }
});

test('日志视图：控制台渲染 + 过滤 + 清空', async () => {
  const view = views.logs.mountLogsView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  await sleep(20);

  assert.ok(element.querySelector('.log-viewport'), '应有日志视口');
  assert.ok(element.querySelector('.log-toolbar'), '应有工具栏');
  assert.equal(element.querySelectorAll('.log-row').length, 3);

  // 过滤到 error：只剩 1 行（视图是被动渲染，这里手动推一次状态）
  store.setFilter({ minLevel: 'error' } as never);
  view.update((store as unknown as { state: never }).state);
  await sleep(5);
  assert.equal(element.querySelectorAll('.log-row').length, 1);

  store.setFilter({ minLevel: 'info' } as never);
  view.update((store as unknown as { state: never }).state);
  await sleep(5);

  const clearButton = element.querySelectorAll('button').find((button) => button.textContent === '清空显示');
  assert.ok(clearButton);
  clearButton?.fire('click');
  await sleep(10);
  void toasts;
});

test('日志控制台：追加大量日志只渲染可见窗口', () => {
  const console = new views.logconsole.LogConsole(
    { minLevel: 'debug', source: '', text: '', followCurrent: false },
    {
      onClear: () => undefined,
      onDiagnostics: () => undefined,
      onOpenOutputDir: () => undefined,
      onFilterChange: () => undefined,
    },
  );
  const element = asElement(console.root);
  const viewport = element.querySelector('.log-viewport') as StubElement;
  viewport.clientHeight = 440;
  const entries = Array.from({ length: 2000 }, (_, index) => ({
    seq: index + 1,
    at: Date.now(),
    level: 'info' as const,
    source: 'pipeline',
    msg: `第 ${index + 1} 条日志内容`,
  }));
  console.setEntries(entries);
  const rendered = element.querySelectorAll('.log-row').length;
  assert.ok(rendered > 0, '应该有行被渲染');
  assert.ok(rendered < 80, `只应渲染可见窗口，实际 ${rendered} 行`);
});

test('数据视图：概览 + 列表 + 详情', async () => {
  const view = views.data.mountDataView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  await sleep(40);
  assert.ok(element.querySelector('.split'), '应有两栏布局');
  assert.ok(element.querySelector('table'), '应有内容表格');
  const row = element.querySelectorAll('tbody tr')[0];
  assert.ok(row, '应有数据行');
  row.fire('click');
  await sleep(20);
});

test('输出视图与设置视图能挂载', async () => {
  const outputs = views.outputs.mountOutputsView(ctx as never);
  outputs.update((store as unknown as { state: never }).state);
  await sleep(20);
  assert.ok(asElement(outputs.root).querySelectorAll('.card').length >= 2);

  const settings = views.settings.mountSettingsView(ctx as never);
  settings.update((store as unknown as { state: never }).state);
  await sleep(20);
  const settingsRoot = asElement(settings.root);
  assert.ok(settingsRoot.querySelectorAll('.card').length >= 3);
  assert.ok(settingsRoot.querySelectorAll('button').some((button) => button.textContent.includes('登录知乎')));
});

test('输出历史：产物入口只留「打开目录」（不再有重复的「打开 EPUB 所在目录」）', async () => {
  const view = views.outputs.mountOutputsView(ctx as never);
  const element = asElement(view.root);
  view.update((store as unknown as { state: never }).state);
  await sleep(40);

  const labels = element.querySelectorAll('button').map((button) => button.textContent);
  assert.ok(labels.includes('打开目录'), `应有「打开目录」按钮，实际：${labels.join(' / ')}`);
  // 这条记录本身带 epub，所以旧代码一定会渲染出两个按钮；现在只该有一个
  assert.ok(
    !labels.some((label) => /EPUB/i.test(label)),
    `产物入口不该再出现 EPUB 目录按钮，实际：${labels.join(' / ')}`,
  );

  // 点「输出历史」那一条的「打开目录」：打开的是这条记录的产物目录（不是书库那本）
  const historyCard = element.querySelectorAll('.card')[1];
  assert.ok(historyCard, '应有输出历史卡片');
  requested.length = 0;
  historyCard.querySelectorAll('button').find((button) => button.textContent === '打开目录')!.fire('click');
  await sleep(20);
  assert.ok(requested.includes('POST /api/open'), `应调用打开路径接口，实际：${requested.join(' / ')}`);
  const opened = posted.filter((entry) => entry.key === 'POST /api/open').pop();
  assert.equal((opened?.body as { targetPath?: string })?.targetPath, 'C:/data/output/示例作者');
});

test('API 客户端：成功与失败分支', async () => {
  const data = await views.api.api.info();
  assert.equal((data as { version: string }).version, '1.0.0');
  await assert.rejects(
    () => views.api.api.selftest(),
    (error: unknown) => (error as Error).name === 'ApiError',
  );
});
