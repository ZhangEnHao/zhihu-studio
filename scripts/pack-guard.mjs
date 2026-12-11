#!/usr/bin/env node
/**
 * 打包前置检查（`prepack:win` / `prepack:mac` / `prepack:desktop` 自动跑）。
 *
 * 打包失败时最没用的报错就是 `'electron-builder' 不是内部或外部命令`：
 * 它只说明「命令不存在」，却不说为什么。常见原因只有三种，这里逐个查明白，
 * 直接给出下一步该敲什么命令。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

function binPath(name) {
  // pnpm/npm 都会把依赖的可执行文件链接到 node_modules/.bin
  const candidates =
    process.platform === 'win32'
      ? [`${name}.cmd`, `${name}.exe`, name]
      : [name];
  for (const candidate of candidates) {
    const full = path.join(root, 'node_modules', '.bin', candidate);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

// 1) electron-builder 在不在
if (!binPath('electron-builder')) {
  problems.push(
    [
      '找不到 electron-builder（node_modules/.bin 里没有）。',
      '  → 依赖没装好：pnpm install',
      '  → 如果上一步报 ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION，.npmrc 里已经有豁免，重试即可',
    ].join('\n'),
  );
}

// 2) electron 二进制在不在（包在 ≠ 二进制下载成功）
const electronDir = path.join(root, 'node_modules', 'electron');
if (!fs.existsSync(electronDir)) {
  problems.push('找不到 electron 包。\n  → pnpm install');
} else {
  let installedExe = '';
  try {
    // electron 包的 index.js 在二进制缺失时会去下载，这里只读 path.txt，不触发下载
    const pathTxt = path.join(electronDir, 'path.txt');
    if (fs.existsSync(pathTxt)) {
      installedExe = path.join(electronDir, 'dist', fs.readFileSync(pathTxt, 'utf8').trim());
    }
  } catch {
    installedExe = '';
  }
  if (!installedExe || !fs.existsSync(installedExe)) {
    problems.push(
      [
        'electron 二进制没下载成功（node_modules/electron/dist 里没有 electron.exe）。',
        '  → 国内网络常见，设镜像后重装：',
        '      $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"',
        '      pnpm rebuild electron',
        '  → 或者删掉 node_modules/electron 再 pnpm install',
      ].join('\n'),
    );
  }
}

// 3) dist 有没有构建（打包只带 dist/**，没构建就是空壳）
if (!fs.existsSync(path.join(root, 'dist', 'host', 'main.js'))) {
  problems.push('dist/ 还没构建。\n  → pnpm run build');
}

if (problems.length) {
  console.error('\n打包前置检查没通过：\n');
  for (const [index, problem] of problems.entries()) {
    console.error(`${index + 1}. ${problem}\n`);
  }
  process.exit(1);
}

console.log('· 打包前置检查通过（electron-builder、electron 二进制、dist/ 都在）');
