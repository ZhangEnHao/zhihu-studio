/**
 * 引擎包发现与运行时探测。
 *
 * 「包」= 一个目录：`pack.json` + 实现 NDJSON 协议的进程（这里是 Python）。
 * 知乎改版时只需要替换这个目录，kernel/界面/成书流水线都不用动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import type { AppSettings, PackInfo, PackManifest } from '../../shared/contracts.js';
import { ensureDir, exists, readJsonSync } from '../util/fsx.js';

const MANIFEST_NAME = 'pack.json';

export const CHROME_CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    `${os.homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'],
};

export function expandCandidates(platform = process.platform): string[] {
  const base = CHROME_CANDIDATES[platform] ?? CHROME_CANDIDATES.linux ?? [];
  const extra: string[] = [];
  if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) extra.push(`${local}/Google/Chrome/Application/chrome.exe`);
    const programFiles = process.env.ProgramFiles;
    if (programFiles) extra.push(`${programFiles}/Google/Chrome/Application/chrome.exe`);
  }
  return [...extra, ...base].map((item) => item.replace(/\//g, path.sep));
}

export function findChrome(settings: AppSettings): string | null {
  const configured = settings.chromePath?.trim();
  if (configured && exists(configured)) return configured;
  for (const candidate of expandCandidates()) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface PythonProbe {
  ok: boolean;
  path: string;
  version?: string;
  executable?: string;
  detail?: string;
}

/**
 * 探测 Python。
 *
 * 刻意不用 `spawnSync(..., {stdio: 'pipe'})` 读版本：在受限沙箱/某些企业策略下
 * 管道 stdio 会被拒绝，探测本身会成为不可用的假象。这里让子进程把结果写进临时文件，
 * stdio 全部 ignore，任何环境都能跑。
 */
export function probePython(pythonPath: string, timeoutMs = 15000): PythonProbe {
  const candidates = [pythonPath, 'python', 'python3', 'py'].filter(
    (candidate, index, list) => candidate && list.indexOf(candidate) === index,
  );
  let lastDetail = '';
  for (const candidate of candidates) {
    const tmpDir = ensureDir(path.join(os.tmpdir(), 'zhihu-studio-probe'));
    const outFile = path.join(tmpDir, `py-${process.pid}-${Date.now()}.json`);
    const script = [
      'import json, sys',
      `open(${JSON.stringify(outFile)}, "w", encoding="utf-8").write(json.dumps({`,
      '"version": ".".join(str(x) for x in sys.version_info[:3]),',
      '"executable": sys.executable',
      '}))',
    ].join('\n');
    try {
      const result = spawnSync(candidate, ['-c', script], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: timeoutMs,
      });
      if (result.error) {
        lastDetail = String(result.error.message);
        continue;
      }
      if (!exists(outFile)) {
        lastDetail = `exit ${result.status ?? '?'}`;
        continue;
      }
      const payload = readJsonSync<{ version?: string; executable?: string }>(outFile, {});
      try {
        fs.unlinkSync(outFile);
      } catch {
        /* ignore */
      }
      if (!payload.version) {
        lastDetail = '无法读取 Python 版本';
        continue;
      }
      const [major, minor] = payload.version.split('.').map((part) => Number(part));
      if (Number(major) < 3 || (Number(major) === 3 && Number(minor) < 9)) {
        lastDetail = `Python ${payload.version} 太旧（需要 3.9+）`;
        continue;
      }
      return { ok: true, path: candidate, version: payload.version, executable: payload.executable };
    } catch (error) {
      lastDetail = (error as Error).message;
    }
  }
  return { ok: false, path: pythonPath, detail: lastDetail || '未找到 Python 解释器' };
}

export interface PackSource {
  dir: string;
  manifest: PackManifest;
}

export function loadPacks(dirs: string[]): PackSource[] {
  const packs: PackSource[] = [];
  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const packDir = path.join(dir, entry.name);
      const manifestPath = path.join(packDir, MANIFEST_NAME);
      if (!exists(manifestPath)) continue;
      const manifest = readJsonSync<PackManifest | null>(manifestPath, null);
      if (!manifest?.id || manifest.protocol !== 1) continue;
      packs.push({ dir: packDir, manifest });
    }
  }
  return packs;
}

export function probePack(pack: PackSource, settings: AppSettings): PackInfo {
  const python = probePython(settings.pythonPath);
  const chrome = findChrome(settings);
  const missing: string[] = [];
  if (!python.ok) missing.push('Python 3.9+');
  if (!chrome) missing.push('Chrome / Edge');
  const docs: string[] = [];
  for (const name of ['README.md', 'SKILL.md', 'INSTALL.md', 'PACK.md']) {
    if (exists(path.join(pack.dir, name))) docs.push(path.join(pack.dir, name));
  }
  return {
    ...pack.manifest,
    available: missing.length === 0,
    dir: pack.dir,
    docs,
    probe: {
      ok: missing.length === 0,
      python: python.path,
      pythonVersion: python.version,
      missing,
      detail: python.ok ? undefined : python.detail,
    },
  };
}
