#!/usr/bin/env node
/**
 * 离线演示引擎：实现与 zhihu-spyder 完全相同的 NDJSON 协议，但数据来自本文件的样例。
 *
 * 用途有两个：
 * 1. 界面/流水线的端到端验证（不需要知乎登录、不会碰网络）；
 * 2. 新引擎包的参考实现——照着它实现 hello/profile.resolve/source.list/item.detail
 *    就能接进工作台，宿主与成书流水线完全不用改。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PORT_FILE = process.env.ZHIHU_STUDIO_PORTFILE ?? '';
const TOKEN = process.env.ZHIHU_STUDIO_TOKEN ?? '';
const PROFILE = {
  token: 'demo-author',
  screenName: '示例作者',
  headline: '离线演示数据 · 用来验证流水线',
  description: '这些内容都是编的，不来自知乎。',
  avatarUrl: 'https://pic1.zhimg.com/v2-demo-avatar.jpg',
  profileUrl: 'https://www.zhihu.com/people/demo-author',
  answersCount: 10,
  articlesCount: 3,
  pinsCount: 0,
  followersCount: 12345,
  source: 'demo',
};

// 1x1 PNG（合法图片，EPUB 里能正常解析）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const ITEMS = [
  {
    id: '9001',
    kind: 'answer',
    title: '为什么劝你别在三十岁前创业',
    question: '为什么劝你别在三十岁前创业？',
    createdAt: Date.UTC(2023, 3, 11, 1, 20),
    voteup: 1284,
    commentCount: 213,
    body: [
      '先说结论：不是不能创业，是别在**没有现金流**的时候创业。',
      '',
      '我见过太多人把「融资」当成目标，把「产品」当成结果。',
      '',
      '- 现金流第一',
      '- 先验证需求，再谈扩张',
      '- 别把家人的钱当风险投资',
      '',
      '> 创业不是勇敢者的游戏，是耐心者的游戏。',
      '',
      '```text',
      '收入 - 成本 > 0 才叫生意',
      '```',
    ].join('\n'),
    comments: [
      { id: 'c1', author: '路人甲', voteup: 302, text: '说得太对了。', isAuthor: false, time: '2023-04-12 10:00' },
      { id: 'c2', author: '示例作者', voteup: 45, text: '谢谢，补充一点：现金流第一。', isAuthor: true, time: '2023-04-12 11:00' },
    ],
  },
  {
    id: '9002',
    kind: 'answer',
    title: '前端工程化到底解决了什么问题',
    question: '前端工程化到底解决了什么问题？',
    createdAt: Date.UTC(2022, 8, 2, 3, 10),
    voteup: 986,
    commentCount: 88,
    body: '前端工程化的本质是**把重复劳动变成流水线**：构建、联调、灰度、监控。\n\n- 构建：模块化 + 缓存\n- 联调：契约先行\n- 质量：类型 + 测试',
    comments: [],
  },
  {
    id: '9003',
    kind: 'article',
    title: '《副业笔记》之一：从摆摊开始',
    createdAt: Date.UTC(2021, 5, 20, 6, 0),
    voteup: 421,
    commentCount: 31,
    body: '摆摊的第一课不是选品，是选址。\n\n周末两天，我卖掉了 47 杯柠檬茶，毛利 210 元。',
    comments: [],
  },
  {
    id: '9004',
    kind: 'article',
    title: '《副业笔记》之二：供应链的坑',
    createdAt: Date.UTC(2021, 6, 4, 2, 30),
    voteup: 388,
    commentCount: 12,
    body: '进货价差 3 毛，一个月就是 900 块。\n\n> 别小看这 3 毛。',
    comments: [],
  },
  {
    id: '9005',
    kind: 'article',
    title: '《副业笔记》之三：怎么算清一笔账',
    createdAt: Date.UTC(2021, 7, 1, 1, 0),
    voteup: 356,
    commentCount: 9,
    body: '收入 - 进货 - 摊位费 - 交通 > 0，才值得继续。\n\n| 项目 | 金额 |\n| --- | --- |\n| 收入 | 1200 |\n| 进货 | 620 |\n| 摊位费 | 200 |',
    comments: [],
  },
  {
    id: '9006',
    kind: 'answer',
    title: '劳动仲裁需要准备哪些材料',
    question: '劳动仲裁需要准备哪些材料？',
    createdAt: Date.UTC(2024, 0, 8, 7, 15),
    voteup: 745,
    commentCount: 64,
    body: '1. 劳动合同\n2. 工资流水\n3. 考勤记录\n\n没有合同也不怕，工牌、聊天记录、社保缴纳记录都能证明劳动关系。',
    comments: [
      { id: 'c3', author: '打工人', voteup: 88, text: '收藏了，谢谢。', isAuthor: false, time: '2024-01-09 09:00' },
    ],
  },
  {
    id: '9007',
    kind: 'answer',
    title: '考研和就业怎么选',
    question: '考研和就业怎么选？',
    createdAt: Date.UTC(2020, 10, 3, 4, 40),
    voteup: 512,
    commentCount: 40,
    body: '看你要的是**学历门槛**还是**项目经验**。\n\n两条路都能走通，别把它当成一次定终身的选择。',
    comments: [],
  },
  {
    id: '9008',
    kind: 'answer',
    title: '为什么劝你别在三十岁前创业',
    question: '为什么劝你别在三十岁前创业？（重复粘贴的那份）',
    createdAt: Date.UTC(2023, 5, 11, 1, 20),
    voteup: 1180,
    commentCount: 213,
    // 与 9001 正文几乎相同（用于演示除重）
    body: [
      '先说结论：不是不能创业，是别在**没有现金流**的时候创业。',
      '',
      '我见过太多人把「融资」当成目标，把「产品」当成结果。',
      '',
      '- 现金流第一',
      '- 先验证需求，再谈扩张',
      '- 别把家人的钱当风险投资',
      '',
      '> 创业不是勇敢者的游戏，是耐心者的游戏。',
      '',
      '```text',
      '收入 - 成本 > 0 才叫生意',
      '```',
    ].join('\n'),
    comments: [],
  },
  {
    id: '9009',
    kind: 'answer',
    title: '如何评价「把手机当相机用」',
    question: '如何评价「把手机当相机用」？',
    createdAt: Date.UTC(2023, 8, 19, 2, 5),
    voteup: 233,
    commentCount: 6,
    body: '设备决定下限，构图决定上限。\n\n![配图](https://pic1.zhimg.com/v2-demo-photo.jpg)',
    comments: [],
  },
  {
    id: '9010',
    kind: 'answer',
    title: '失眠的人该怎么调整作息',
    question: '失眠的人该怎么调整作息？',
    createdAt: Date.UTC(2024, 2, 2, 12, 0),
    voteup: 198,
    commentCount: 15,
    body: '固定起床时间比固定入睡时间更重要。\n\n- 早上晒太阳 10 分钟\n- 下午之后不喝咖啡\n- 床只用来睡觉',
    comments: [],
  },
  {
    id: '9011',
    kind: 'answer',
    title: '怎么挑第一份工作的公司',
    question: '怎么挑第一份工作的公司？',
    createdAt: Date.UTC(2019, 6, 15, 5, 25),
    voteup: 640,
    commentCount: 52,
    body: '看三件事：直属领导、团队是否在赚钱、你能不能碰到真实用户。',
    comments: [],
  },
  {
    id: '9012',
    kind: 'article',
    title: '写给自己的一年复盘',
    createdAt: Date.UTC(2024, 11, 20, 9, 0),
    voteup: 87,
    commentCount: 3,
    body: '一年里最重要的一件事：**把注意力从「读什么」换到「做什么」**。',
    comments: [],
  },
];

function writePortFile(port) {
  const payload = { port, token: TOKEN, engine: 'demo-offline', protocol: 1, pid: process.pid };
  const tmp = `${PORT_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, PORT_FILE);
}

function send(socket, payload) {
  socket.write(`${JSON.stringify(payload)}\n`);
}

async function handle(socket, request) {
  const { id, cmd, args = {} } = request;
  const log = (level, msg, scope = 'demo') => send(socket, { id, t: 'log', level, msg, scope, at: Date.now() });
  const progress = (stage, done, total, msg = '') => send(socket, { id, t: 'progress', stage, done, total, msg });

  try {
    switch (cmd) {
      case 'hello':
        send(socket, {
          id,
          t: 'result',
          data: {
            engine: { id: 'demo-offline', version: '1.0.0', protocol: 1 },
            capabilities: { sources: ['author_answers', 'author_articles'], features: ['auth_status', 'profile', 'comments'] },
            runtime: { node: process.version, demo: true },
          },
        });
        return;
      case 'auth.status':
        send(socket, { id, t: 'result', data: { loggedIn: true, name: '示例作者' } });
        return;
      case 'auth.login':
        log('info', '演示引擎：无需登录');
        send(socket, { id, t: 'result', data: { loggedIn: true, name: '示例作者' } });
        return;
      case 'profile.resolve':
        log('info', `解析目标：${args.target ?? ''}`);
        send(socket, { id, t: 'result', data: { profile: PROFILE } });
        return;
      case 'source.list': {
        const kind = String(args.kind ?? 'answer');
        const rows = ITEMS.filter((item) => item.kind === kind);
        log('info', `${kind} 列表：${rows.length} 条`);
        rows.forEach((item, index) => {
          send(socket, {
            id,
            t: 'item',
            item: {
              id: item.id,
              kind: item.kind,
              url: `https://www.zhihu.com/question/10000/answer/${item.id}`,
              title: item.title,
              createdAt: item.createdAt,
              voteup: item.voteup,
              commentCount: item.commentCount,
              question: item.question ?? '',
            },
          });
          progress(`list.${kind}`, index + 1, rows.length, '列出条目');
        });
        send(socket, { id, t: 'result', data: { count: rows.length, totals: rows.length } });
        return;
      }
      case 'item.detail': {
        const item = ITEMS.find((row) => row.id === String(args.id));
        if (!item) {
          send(socket, { id, t: 'error', code: 'NOT_FOUND', message: `没有这条样例：${args.id}` });
          return;
        }
        const assetsDir = String(args.assetsDir ?? '');
        const images = [];
        if (args.imageMode !== 'none' && assetsDir) {
          fs.mkdirSync(assetsDir, { recursive: true });
          const file = `img-${item.id}-01.png`;
          fs.writeFileSync(path.join(assetsDir, file), TINY_PNG);
          images.push({ url: 'https://pic1.zhimg.com/v2-demo-photo.jpg', file, bytes: TINY_PNG.length, route: 'demo' });
        }
        progress('detail', 1, 1, '取正文');
        send(socket, {
          id,
          t: 'result',
          data: {
            item: {
              id: item.id,
              kind: item.kind,
              title: item.title,
              question: item.question ?? '',
              url: `https://www.zhihu.com/question/10000/answer/${item.id}`,
              author: PROFILE.screenName,
              authorToken: PROFILE.token,
              createdAt: item.createdAt,
              voteup: item.voteup,
              commentCount: item.commentCount,
              bodyMd: item.body,
              images,
              detailRoute: 'demo',
            },
          },
        });
        return;
      }
      case 'comments.fetch': {
        const item = ITEMS.find((row) => row.id === String(args.id));
        const comments = (item?.comments ?? []).map((comment) => ({
          id: comment.id,
          author: comment.author,
          authorToken: '',
          voteup: comment.voteup,
          time: comment.time,
          text: comment.text,
          isAuthor: Boolean(comment.isAuthor),
          isPinned: false,
          replies: [],
        }));
        log('info', `评论区：${comments.length} 条`);
        send(socket, {
          id,
          t: 'result',
          data: { comments, scanned: comments.length, total: comments.length, authorReplies: 0, note: '演示数据' },
        });
        return;
      }
      case 'asset.fetch': {
        const dir = String(args.dir ?? '');
        const name = String(args.name ?? 'asset.png');
        if (dir) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, name), TINY_PNG);
        }
        send(socket, { id, t: 'result', data: { path: path.join(dir, name), bytes: TINY_PNG.length } });
        return;
      }
      case 'selftest':
        send(socket, {
          id,
          t: 'result',
          data: { ok: true, checks: [{ name: '演示引擎', ok: true, detail: '内置样例数据可用' }] },
        });
        return;
      case 'shutdown':
        send(socket, { id, t: 'result', data: { closed: true } });
        socket.end();
        setTimeout(() => process.exit(0), 60);
        return;
      default:
        send(socket, { id, t: 'error', code: 'UNKNOWN_COMMAND', message: `未知命令：${cmd}` });
    }
  } catch (error) {
    send(socket, { id, t: 'error', code: 'INTERNAL', message: String(error?.message ?? error) });
  }
}

const server = net.createServer((socket) => {
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      try {
        const request = JSON.parse(line);
        if (TOKEN && request.token && request.token !== TOKEN) {
          send(socket, { id: request.id, t: 'error', code: 'FORBIDDEN', message: 'token 不匹配' });
          continue;
        }
        void handle(socket, request);
      } catch (error) {
        send(socket, { id: 'r0', t: 'error', code: 'BAD_REQUEST', message: String(error) });
      }
    }
  });
  socket.on('error', () => undefined);
});

server.listen(0, '127.0.0.1', () => {
  if (PORT_FILE) writePortFile(server.address().port);
});
