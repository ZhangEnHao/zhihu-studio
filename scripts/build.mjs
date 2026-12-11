#!/usr/bin/env node
/**
 * 构建：tsc 编译 + 拷贝前端静态资源。
 *
 * 前端刻意不用打包器（没有 React/Vite）：浏览器原生就能加载 ESM，
 * 少一层工具链，构建快、产物小，也方便用户直接改 dist/web 里的文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = ['index.html', 'styles.css'];

function main() {
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tsc)) {
    console.error('缺少 typescript：先跑 npm install');
    process.exit(1);
  }
  console.log('· 编译 TypeScript…');
  execFileSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.json')], {
    cwd: root,
    stdio: 'inherit',
  });

  const webSource = path.join(root, 'src', 'web');
  const webDist = path.join(root, 'dist', 'web');
  fs.mkdirSync(webDist, { recursive: true });
  for (const asset of assets) {
    fs.copyFileSync(path.join(webSource, asset), path.join(webDist, asset));
  }
  console.log(`· 前端资源已拷贝到 ${path.relative(root, webDist)}`);
  console.log('构建完成。启动：node dist/host/main.js');
}

main();
