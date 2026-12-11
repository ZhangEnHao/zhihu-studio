/**
 * 可选桌面外壳（Electron）。
 *
 * 说明：工作台本身是一个本地 Web 服务（`node dist/host/main.js` 打开浏览器即可用），
 * 这个外壳只是把它包成「双击即开的桌面窗口」。没有 Electron 也能正常使用，
 * 因此 Electron 放在 optionalDependencies 里，装不上不影响主流程。
 */
const { app, BrowserWindow, shell, dialog } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');

const HOST_ENTRY = path.join(__dirname, '..', 'dist', 'host', 'main.js');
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
