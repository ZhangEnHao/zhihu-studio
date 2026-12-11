#!/usr/bin/env node
/**
 * 独立性自检：确认本项目不依赖工作区里的 zhihuhelp/ 目录。
 *
 * 用法：node scripts/check-standalone.mjs
 *
 * 检查项：
 * 1. package.json 运行期无依赖；
 * 2. 源码/脚本/引擎包里没有指向 zhihuhelp 的路径引用（注释与文档里的出处说明不算）；
 * 3. PROJECT_ROOT 解析到本项目自身，且 packs/ 存在；
 * 4. 引擎包的技能代码是包内自包含副本（vendor/ 齐全）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

// 1) 运行期零依赖
const pkg = readJson('package.json');
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
if (runtimeDeps.length) problems.push(`运行期存在依赖：${runtimeDeps.join(', ')}`);
else notes.push('运行期零依赖（只靠 Node 标准库）');

// 2) 代码里不得引用工作区外的 zhihuhelp 目录
const scanDirs = ['src', 'packs', 'scripts', 'desktop'];
const codeExt = /\.(ts|mjs|cjs|js|py|json|yml)$/;
const suspicious = /(?:\.\.\/)+zhihuhelp|workspace[\\/]+zhihuhelp|\bzhihuhelp\/src\//;
let scanned = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === 'vendor') continue;
      walk(full);
      continue;
    }
    if (!codeExt.test(entry.name)) continue;
    // 引擎包 vendor 是技能代码副本，本身自包含，不参与引用扫描
    if (full.includes(`${path.sep}vendor${path.sep}`)) continue;
    scanned += 1;
    const text = fs.readFileSync(full, 'utf8');
    text.split('\n').forEach((line, index) => {
      if (suspicious.test(line)) {
        problems.push(`${path.relative(root, full)}:${index + 1} 引用了工作区外的 zhihuhelp 路径`);
      }
    });
  }
}
for (const dir of scanDirs) {
  const full = path.join(root, dir);
  if (fs.existsSync(full)) walk(full);
}
notes.push(`已扫描 ${scanned} 个代码文件，无外部目录引用`);

// 3) 项目根与 packs
const distConfig = path.join(root, 'dist', 'host', 'config.js');
let configModule = null;
if (fs.existsSync(distConfig)) {
  // Windows 绝对路径必须转成 file:// URL 才能被 ESM 动态 import
  const { pathToFileURL } = await import('node:url');
  configModule = await import(pathToFileURL(distConfig).href).catch(() => null);
}
if (!configModule) {
  problems.push('dist/ 未构建或无法加载：请先运行 pnpm run build');
} else {
  if (path.resolve(configModule.PROJECT_ROOT) !== root) {
    problems.push(`PROJECT_ROOT 指向了别处：${configModule.PROJECT_ROOT}`);
  } else {
    notes.push(`PROJECT_ROOT = ${root}`);
  }
  if (!fs.existsSync(path.join(configModule.PROJECT_ROOT, 'packs'))) problems.push('packs/ 目录缺失');
}

// 4) 引擎包自包含
const vendorDir = path.join(root, 'packs', 'zhihu-spyder', 'vendor');
const requiredVendor = ['config.py', 'session.py', 'zhihu_crawler.py', 'htmldown.py', 'archive.py', 'comments.py'];
for (const file of requiredVendor) {
  if (!fs.existsSync(path.join(vendorDir, file))) problems.push(`引擎包缺少 vendor/${file}`);
}
if (fs.existsSync(vendorDir)) notes.push(`引擎包 vendor 完整（${requiredVendor.length} 个技能模块）`);

// 5) 前端静态资源
if (!fs.existsSync(path.join(root, 'src', 'web', 'index.html'))) problems.push('src/web/index.html 缺失');

console.log('独立性自检');
console.log('─'.repeat(56));
for (const note of notes) console.log(`  ✓ ${note}`);
if (problems.length) {
  console.log('');
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  console.log('');
  console.log(`结论：存在 ${problems.length} 处问题`);
  process.exit(1);
}
console.log('');
console.log('结论：zhihu-studio 可独立运行，不依赖 zhihuhelp/ 目录');
