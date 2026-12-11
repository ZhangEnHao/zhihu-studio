/**
 * 应用图标资产的自检。
 *
 * 图标是「打包才用到」的静态资产，坏掉不会让任何测试失败——直到用户装上 exe
 * 发现快捷方式是白纸图标。这里把格式与必需尺寸钉住。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUILD = path.join(ROOT, 'desktop', 'build');

function readIfExists(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/** 读 PNG 的宽高（IHDR 紧跟在 8 字节签名后）。 */
function pngSize(buffer: Buffer): { width: number; height: number } {
  assert.equal(buffer.toString('ascii', 1, 4), 'PNG', '不是 PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test('图标：必需文件都在，且是正确格式', () => {
  const required = ['icon.png', 'icon.ico', 'icon.icns', 'favicon.png'];
  for (const name of required) {
    const file = path.join(BUILD, name);
    assert.ok(fs.existsSync(file), `缺少图标 ${name}（跑 pnpm run icons）`);
  }

  // 主图标 1024×1024（electron-builder 与 macOS 都要求足够大的源图）
  const master = readIfExists(path.join(BUILD, 'icon.png'));
  assert.ok(master);
  assert.deepEqual(pngSize(master as Buffer), { width: 1024, height: 1024 });

  // 各种子尺寸齐备：缺哪个都会让某个场景（任务栏/托盘/页签）糊掉
  for (const size of [512, 256, 128, 64, 48, 32, 16]) {
    const file = readIfExists(path.join(BUILD, `icon-${size}.png`));
    assert.ok(file, `缺少 icon-${size}.png`);
    assert.deepEqual(pngSize(file as Buffer), { width: size, height: size });
  }
});

test('图标：ICO 是合法多尺寸容器（Windows 快捷方式靠它）', () => {
  const ico = readIfExists(path.join(BUILD, 'icon.ico'));
  assert.ok(ico, '缺少 icon.ico');
  const buffer = ico as Buffer;

  // ICONDIR: reserved=0, type=1(icon), count>0
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO 头部 reserved 应为 0');
  assert.equal(buffer.readUInt16LE(2), 1, 'ICO 类型应为 1（icon）');
  const count = buffer.readUInt16LE(4);
  assert.ok(count >= 5, `ICO 里的尺寸数太少：${count}`);

  // 逐条检查目录项：宽高字段（0 表示 256）+ 数据偏移是否落在文件内
  const sizes: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const offset = 6 + index * 16;
    const width = buffer[offset] === 0 ? 256 : (buffer[offset] as number);
    const height = buffer[offset + 1] === 0 ? 256 : (buffer[offset + 1] as number);
    const bytes = buffer.readUInt32LE(offset + 8);
    const dataOffset = buffer.readUInt32LE(offset + 12);
    assert.equal(width, height, `第 ${index} 项不是正方形`);
    assert.ok(dataOffset + bytes <= buffer.length, `第 ${index} 项数据越界`);
    sizes.push(width);
  }
  for (const wanted of [256, 128, 64, 48, 32, 16]) {
    assert.ok(sizes.includes(wanted), `ICO 里缺少 ${wanted}px（现有 ${sizes.join(',')}）`);
  }
});

test('图标：ICNS 是合法容器（macOS .app 靠它）', () => {
  const icns = readIfExists(path.join(BUILD, 'icon.icns'));
  assert.ok(icns, '缺少 icon.icns');
  const buffer = icns as Buffer;

  assert.equal(buffer.toString('ascii', 0, 4), 'icns', 'ICNS magic 不对');
  assert.equal(buffer.readUInt32BE(4), buffer.length, 'ICNS 声明长度与文件实际长度不一致');

  // 逐块遍历，确认每块长度自洽、且覆盖常见尺寸
  const types: string[] = [];
  let offset = 8;
  while (offset < buffer.length) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32BE(offset + 4);
    assert.ok(length >= 8, `${type} 块长度非法`);
    assert.ok(offset + length <= buffer.length, `${type} 块越界`);
    types.push(type);
    offset += length;
  }
  for (const wanted of ['icp4', 'icp5', 'ic07', 'ic08', 'ic09', 'ic10']) {
    assert.ok(types.includes(wanted), `ICNS 缺少 ${wanted}（现有 ${types.join(',')}）`);
  }
});

test('图标：浏览器模式的页签图标随构建进 dist/web', () => {
  const distIcon = readIfExists(path.join(ROOT, 'dist', 'web', 'favicon.png'));
  assert.ok(distIcon, 'dist/web/favicon.png 缺失（先跑 pnpm run build）');
  const size = pngSize(distIcon as Buffer);
  assert.ok(size.width >= 32, '页签图标太小');

  const html = fs.readFileSync(path.join(ROOT, 'dist', 'web', 'index.html'), 'utf8');
  assert.match(html, /rel="icon"[^>]*favicon\.png/, 'index.html 应引用页签图标');
});
