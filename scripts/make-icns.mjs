/**
 * 用 PNG 组装 macOS 的 .icns（Pillow 只能读 icns，不能写）。
 *
 * ICNS 结构很简单：
 *   'icns' + 总长度(4B, BE) + 若干块
 *   每块 = 类型(4B) + 块长度(4B, BE, 含 8B 头) + PNG 数据
 * 类型对应尺寸（都是 PNG 载荷）：
 *   icp4=16  icp5=32  icp6=64  ic07=128  ic08=256  ic09=512  ic10=1024
 *
 * 用法：node scripts/make-icns.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'desktop', 'build');

/** 类型 → 尺寸。 */
const ENTRIES = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
];

function pngFor(size) {
  const candidates = [path.join(buildDir, `icon-${size}.png`), path.join(buildDir, 'icon.png')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate);
  }
  throw new Error(`缺少 ${size}px 图标：先跑 python scripts/make-icons.py`);
}

const chunks = [];
for (const [type, size] of ENTRIES) {
  const payload = pngFor(size);
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32BE(payload.length + 8, 4);
  chunks.push(header, payload);
}

const body = Buffer.concat(chunks);
const head = Buffer.alloc(8);
head.write('icns', 0, 'ascii');
head.writeUInt32BE(body.length + 8, 4);

const target = path.join(buildDir, 'icon.icns');
fs.writeFileSync(target, Buffer.concat([head, body]));
console.log(`icon.icns → ${ENTRIES.map(([, size]) => `${size}px`).join(', ')}（${fs.statSync(target).size} 字节）`);
