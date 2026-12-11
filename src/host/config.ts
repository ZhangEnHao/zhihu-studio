/** 运行期配置、路径解析与设置持久化。 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { AppSettings } from '../shared/contracts.js';
import { ensureDir, readJsonSync, writeJsonAtomicSync } from './util/fsx.js';

export const APP_NAME = 'zhihu-studio';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（dist/host → 项目根）。 */
export const PROJECT_ROOT = path.resolve(here, '..', '..');

export function readAppVersion(): string {
  const pkg = readJsonSync<{ version?: string }>(path.join(PROJECT_ROOT, 'package.json'), {});
  return pkg.version ?? '0.0.0';
}

export interface Paths {
  dataDir: string;
  settingsFile: string;
  tasksFile: string;
  outputDir: string;
  logsDir: string;
  packsDir: string;
  userPacksDir: string;
  webDir: string;
  runDir: string;
}

export function defaultDataDir(): string {
  const fromEnv = process.env.ZHIHU_STUDIO_DATA;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  const platform = process.platform;
  if (platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, APP_NAME);
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  }
  const xdg = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, APP_NAME);
}

export function resolvePaths(dataDir: string, outputDir?: string): Paths {
  const root = path.resolve(dataDir || defaultDataDir());
  return {
    dataDir: root,
    settingsFile: path.join(root, 'settings.json'),
    tasksFile: path.join(root, 'tasks.json'),
    outputDir: outputDir && outputDir.trim() ? path.resolve(outputDir.trim()) : path.join(root, 'output'),
    logsDir: path.join(root, 'logs'),
    runDir: path.join(root, 'runtime'),
    packsDir: path.join(PROJECT_ROOT, 'packs'),
    userPacksDir: path.join(root, 'packs'),
    webDir: path.join(PROJECT_ROOT, 'dist', 'web'),
  };
}

export const DEFAULT_SETTINGS: AppSettings = {
  dataDir: '',
  outputDir: '',
  pythonPath: 'python',
  chromePath: '',
  cookie: '',
  signerCmd: '',
  fetchDriver: 'auto',
  chromeDebugPort: 9223,
  requestDelay: 2,
  detailConcurrency: 1,
  imageConcurrency: 4,
  serverPort: 8790,
  openOutputOnFinish: false,
  /** 默认抓原图（不降分辨率）。 */
  defaultImageMode: 'original',
  enabledPacks: [],
  activePackId: '',
  theme: 'light',
};

export interface UpdateResult {
  settings: AppSettings;
  /** true 表示改了「应用数据目录」，需要重启工作台才生效。 */
  requiresRestart: boolean;
  /** 已经生效的路径（重启后才是最终值）。 */
  paths: { dataDir: string; outputDir: string };
}

/** 检查目录是否可写（不存在就尝试创建）。返回错误信息或 null。 */
export function checkWritableDir(dirPath: string): string | null {
  const target = (dirPath ?? '').trim();
  if (!target) return '目录不能为空';
  try {
    const resolved = path.resolve(target);
    ensureDir(resolved);
    const probe = path.join(resolved, `.write-test-${process.pid}.tmp`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export class ConfigStore {
  readonly paths: Paths;
  private settings: AppSettings;

  constructor(dataDir?: string) {
    const initialDataDir = dataDir ?? process.env.ZHIHU_STUDIO_DATA ?? defaultDataDir();
    const stored = readJsonSync<Partial<AppSettings>>(path.join(path.resolve(initialDataDir), 'settings.json'), {});
    // 产物目录可以在设置里自定义；数据目录以启动参数/环境变量为准
    this.paths = resolvePaths(initialDataDir, stored.outputDir);
    ensureDir(this.paths.dataDir);
    ensureDir(this.paths.outputDir);
    ensureDir(this.paths.logsDir);
    ensureDir(this.paths.runDir);
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...stored,
      dataDir: this.paths.dataDir,
      outputDir: this.paths.outputDir,
    };
    if (!fs.existsSync(this.paths.settingsFile)) this.persist();
  }

  get(): AppSettings {
    return this.settings;
  }

  /**
   * 局部更新。
   *
   * - `outputDir`：立即可改，会创建目录并校验可写，工作区/产物随之切换；
   * - `dataDir`：应用状态（设置/任务/日志/登录态）的位置，改了需要重启；
   *   这里会把设置与任务清单**预写**到新目录，重启后不用重新配置。
   */
  update(patch: Partial<AppSettings>): UpdateResult {
    const next: AppSettings = { ...this.settings, ...patch };
    if (typeof next.requestDelay === 'number') {
      next.requestDelay = Math.min(30, Math.max(0.2, next.requestDelay));
    }
    if (typeof next.detailConcurrency === 'number') {
      next.detailConcurrency = Math.min(4, Math.max(1, Math.round(next.detailConcurrency)));
    }
    if (typeof next.imageConcurrency === 'number') {
      next.imageConcurrency = Math.min(8, Math.max(1, Math.round(next.imageConcurrency)));
    }
    if (typeof next.chromeDebugPort === 'number') {
      next.chromeDebugPort = Math.min(65535, Math.max(1024, Math.round(next.chromeDebugPort)));
    }

    let requiresRestart = false;

    // ---------- 产物目录：立即生效
    const wantedOutput = (next.outputDir ?? '').trim();
    if (wantedOutput && path.resolve(wantedOutput) !== path.resolve(this.paths.outputDir)) {
      const problem = checkWritableDir(wantedOutput);
      if (problem) throw new Error(`产物目录不可用：${problem}`);
      const resolved = path.resolve(wantedOutput);
      this.paths.outputDir = resolved;
      next.outputDir = resolved;
      ensureDir(resolved);
    } else {
      next.outputDir = this.paths.outputDir;
    }

    // ---------- 应用数据目录：需要重启，先把配置预写到新位置
    const wantedData = (next.dataDir ?? '').trim();
    if (wantedData && path.resolve(wantedData) !== path.resolve(this.paths.dataDir)) {
      const problem = checkWritableDir(wantedData);
      if (problem) throw new Error(`数据目录不可用：${problem}`);
      const resolved = path.resolve(wantedData);
      requiresRestart = true;
      next.dataDir = resolved;
      // 预写设置与任务清单，重启后直接沿用
      const targetSettingsFile = path.join(resolved, 'settings.json');
      const targetTasksFile = path.join(resolved, 'tasks.json');
      writeJsonAtomicSync(targetSettingsFile, next, 2);
      if (!fs.existsSync(targetTasksFile) && fs.existsSync(this.paths.tasksFile)) {
        try {
          fs.copyFileSync(this.paths.tasksFile, targetTasksFile);
        } catch {
          /* 复制失败不阻塞保存 */
        }
      }
    } else {
      next.dataDir = this.paths.dataDir;
    }

    this.settings = next;
    this.persist();
    return {
      settings: this.settings,
      requiresRestart,
      paths: { dataDir: this.paths.dataDir, outputDir: this.paths.outputDir },
    };
  }

  persist(): void {
    writeJsonAtomicSync(this.paths.settingsFile, this.settings, 2);
  }
}
