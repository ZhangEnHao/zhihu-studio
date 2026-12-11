/**
 * 开发模式：直接起 Electron 窗口（`pnpm run desktop`）。
 *
 * 和打包后的桌面外壳是同一份 `desktop/main.cjs`，区别只有：
 * 加载的是项目目录（不是 asar），且窗口里能用 devtools。
 *
 * 两个容易踩的点：
 * 1. 必须先有 `dist/`（宿主代码 + 前端资源），否则窗口只会显示「本地服务启动失败」，
 *    所以这里发现缺失就先跑一次构建；
 * 2. `require('electron')` 在 Node 里返回的是 electron 可执行文件路径（不是模块），
 *    这正好是我们要 spawn 的东西。
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

let electronPath;
try {
  electronPath = require('electron');
} catch {
  console.error('没有安装 electron。先执行：pnpm install（或 pnpm add -D electron electron-builder）');
  process.exit(1);
}
if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  console.error(`electron 可执行文件不存在：${String(electronPath)}`);
  console.error('通常是二进制没下载成功：重跑 pnpm install，或设置 ELECTRON_MIRROR 后重试。');
  process.exit(1);
}

// dist 缺失就先构建（等价于 pnpm run build）
if (!fs.existsSync(path.join(root, 'dist', 'host', 'main.js'))) {
  console.log('· dist/ 不存在，先构建一次…');
  const built = spawnSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const child = spawn(electronPath, [root], { cwd: root, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
