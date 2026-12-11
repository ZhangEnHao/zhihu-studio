/**
 * 可选桌面外壳（Electron）。
 *
 * 说明：工作台本身是一个本地 Web 服务（`node dist/host/main.js` 打开浏览器即可用），
 * 这个外壳只是把它包成「双击即开的桌面窗口」。没有 Electron 也能正常使用，
 * 因此 Electron 放在 optionalDependencies 里，装不上不影响主流程。
 */
const { app, BrowserWindow, shell, dialog } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const HOST_ENTRY = path.join(__dirname, '..', 'dist', 'host', 'main.js');
/**
 * 应用图标（窗口 / 任务栏 / 快捷方式）。
 *
 * 打包后 icon.ico 已嵌进 exe（electron-builder 用 desktop/build/icon.*），
 * 但**开发模式**（`node desktop/dev.cjs`）没有 exe 图标可继承，必须显式给 BrowserWindow，
 * 否则任务栏显示的是 Electron 默认的原子图标。
 */
const ICON_PNG = path.join(__dirname, 'build', 'icon.png');
const ICON_ICO = path.join(__dirname, 'build', 'icon.ico');
let serverProcess = null;
let serverUrl = null;

function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const request = http.get(`${url}/api/info`, (response) => {
        response.resume();
        if (response.statusCode === 200) resolve(true);
        else retry();
      });
      request.on('error', retry);
      request.setTimeout(1500, () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() > deadline) reject(new Error('本地服务启动超时'));
      else setTimeout(tick, 300);
    };
    tick();
  });
}

async function startServer() {
  const port = process.env.ZHIHU_STUDIO_PORT || '8790';
  serverUrl = `http://127.0.0.1:${port}`;
  serverProcess = spawn(process.execPath, [HOST_ENTRY, '--desktop', '--port', port], {
    stdio: ['pipe', 'inherit', 'inherit'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  });
  serverProcess.on('exit', (code) => {
    if (code && code !== 0) console.error(`本地服务退出：code=${code}`);
  });
  await waitForServer(serverUrl);
  return serverUrl;
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 640,
    title: '知乎文集工作台',
    backgroundColor: '#f5f6f8',
    autoHideMenuBar: true,
    // Linux 与开发模式靠它显示图标；Windows 打包后以 exe 内嵌图标为准
    icon: fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  try {
    const url = await startServer();
    await window.loadURL(url);
  } catch (error) {
    await window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(
        `<body style="font-family:system-ui;padding:40px"><h2>本地服务启动失败</h2><pre>${String(error)}</pre>
         <p>请先在项目目录执行 <code>npm run build</code>，或直接用浏览器打开 <code>node dist/host/main.js</code>。</p></body>`,
      )}`,
    );
    dialog.showErrorBox('启动失败', String(error));
  }

  // 外链一律交给系统浏览器
  window.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  return window;
}

// Windows 任务栏/开始菜单按 AppUserModelID 归组：不设的话，快捷方式与运行中的窗口
// 会被当成两个不同的应用（固定到任务栏后图标对不上）。必须与 electron-builder 的 appId 一致。
if (process.platform === 'win32') {
  app.setAppUserModelId('online.yaozeyuan.zhihu-studio');
}

app.whenReady().then(async () => {
  await createWindow();
  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (serverProcess && !serverProcess.killed) {
    try {
      serverProcess.stdin.end();
    } catch {
      /* ignore */
    }
    serverProcess.kill();
  }
});
