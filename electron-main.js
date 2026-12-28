const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, dialog, shell } = require('electron');

let service = null;
let mainWindow = null;
let quitting = false;

app.setName('JNU 蹲课抢课助手');
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

async function createWindow() {
  process.env.JNU_RUNTIME_DIR = path.join(app.getPath('userData'), 'runtime');
  // Playwright 会在系统临时目录创建浏览器/进程临时文件。部分受限桌面环境
  // 对系统临时目录没有写权限，导致点击“启动任务”后浏览器根本打不开。
  // 改放到本软件自己的 userData 下，避免被系统临时目录 ACL 卡住。
  try {
    const tempDir = path.join(app.getPath('userData'), 'tmp');
    fs.mkdirSync(tempDir, { recursive: true });
    process.env.TEMP = tempDir;
    process.env.TMP = tempDir;
    process.env.TMPDIR = tempDir;
  } catch (error) {
    console.warn(`无法创建本地临时目录，将使用系统临时目录: ${error.message}`);
  }
  // Playwright 在 Electron 主进程里启动 Edge 时，某些桌面环境会继承
  // Chromium 的进程句柄/沙箱限制，出现 Edge 已启动但 Playwright 无法
  // 通过调试管道连接（180 秒超时）。把本地服务放到独立的 Node 子进程，
  // 浏览器由这个子进程启动，界面仍由 Electron 窗口承载。
  service = await startServerProcess();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#08152f',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    title: 'JNU 蹲课抢课助手',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  const appUrl = `http://127.0.0.1:${service.port}`;
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === appUrl || url.startsWith(`${appUrl}/`)) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  await mainWindow.loadURL(appUrl);
}

function startServerProcess() {
  return new Promise((resolve, reject) => {
    // 浏览器自动化放在独立的普通 Node 进程里；Electron 自带运行时的
    // Playwright/Edge 调试管道在部分 Windows 会话中会被 Chromium 沙箱拒绝。
    const nodeExecutable = process.env.npm_node_execpath || process.env.JNU_NODE_EXECUTABLE || 'node';
    const child = spawn(nodeExecutable, [path.join(__dirname, 'src', 'server.js')], {
      cwd: __dirname,
      env: (() => {
        const env = {
          ...process.env,
          JNU_RUNTIME_DIR: process.env.JNU_RUNTIME_DIR,
          PORT: '0',
        };
        // Electron 主进程会带一批 Chromium/Electron 专用环境变量。
        // 这些变量传给独立 Node 服务后，Edge 子进程会误以为是同一
        // Chromium 会话，出现 plugin_browser_pipe 拒绝访问并卡在启动。
        for (const key of Object.keys(env)) {
          if (/^(?:ELECTRON_|CHROME_|CHROMIUM_|PLAYWRIGHT_|GOOGLE_CHROME_)/i.test(key) || key === 'NODE_OPTIONS') {
            delete env[key];
          }
        }
        return env;
      })(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let output = '';
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill();
      finish(new Error(`本地服务启动超时：${output.slice(-500)}`));
    }, 20_000);
    const handleOutput = chunk => {
      output += chunk.toString('utf8');
      if (settled) return;
      const match = output.match(/JNU Course Watch & Rush: (http:\/\/127\.0\.0\.1:(\d+))/);
      if (!match) {
        if (output.length > 8_000) output = output.slice(-4_000);
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        port: Number(match[2]),
        child,
        shutdown: async () => {
          await fetch(`${match[1]}/api/stop`, { method: 'POST' }).catch(() => {});
          await new Promise(resolveStop => {
            if (child.exitCode !== null || child.killed) return resolveStop();
            child.once('exit', resolveStop);
            child.kill();
            setTimeout(resolveStop, 2_000);
          });
        },
      });
    };
    child.stdout.on('data', handleOutput);
    child.stderr.on('data', handleOutput);
    child.on('error', error => finish(new Error(`无法启动本地服务进程：${error.message}`)));
    child.on('exit', code => {
      if (!settled) finish(new Error(`本地服务进程提前退出（code=${code}）：${output.slice(-500)}`));
    });
  });
}

if (hasSingleInstanceLock) {
  app.whenReady().then(createWindow).catch(error => {
    dialog.showErrorBox('JNU 蹲课抢课助手启动失败', error.stack || error.message);
    app.exit(1);
  });
}

app.on('window-all-closed', async () => {
  if (quitting) return;
  quitting = true;
  if (service) await service.shutdown().catch(() => {});
  app.quit();
});
