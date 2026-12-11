/**
 * 封面合成的规格测试：直接跑引擎包里的 `cover.py`（Python + Pillow）。
 *
 * 宿主侧的打包路径在 unit-zip-epub 里测；这里测的是「图长什么样」——
 * 画布尺寸、图片摆放与缩放、封顶、副标题比例、书名号、模糊延伸不是死色块。
 * 没装 Python/Pillow 的机器上这些用例会 skip，并打印原因。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');
const PACK_DIR = path.join(PROJECT_ROOT, 'packs', 'zhihu-spyder');

interface CoverInfo {
  width: number;
  height: number;
  style: string;
  titleSize: number;
  subtitleSize: number;
  titleLines: string[];
  subtitleLines: string[];
  imageBox: [number, number, number, number];
  ink: string;
}

function pythonCommand(): string | null {
  for (const candidate of [process.env.ZHIHU_STUDIO_PYTHON || 'python', 'python3', 'py']) {
    const probe = spawnSync(candidate, ['-c', 'import PIL, sys; sys.stdout.write("ok")'], { encoding: 'utf8' });
    if (probe.status === 0 && (probe.stdout ?? '').includes('ok')) return candidate;
  }
  return null;
}

const PYTHON = pythonCommand();
const SKIP = PYTHON ? false : '没有可用的 Python + Pillow';

function runPython(script: string): string {
  const run = spawnSync(PYTHON as string, ['-c', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, `Python 脚本失败：${run.stderr}`);
  return run.stdout;
}

/** 造一张测试图：左暗右亮的斜向渐变，便于检查「不是单色」。 */
function makeImage(dir: string, name: string, width: number, height: number): string {
  const target = path.join(dir, name);
  runPython(`
from PIL import Image
im = Image.new("RGB", (${width}, ${height}))
px = im.load()
for y in range(${height}):
    for x in range(${width}):
        px[x, y] = (40 + int(180 * x / ${width}), 60 + int(120 * y / ${height}), 90)
im.save(${JSON.stringify(target)})
`);
  return target;
}

function compose(
  image: string,
  title: string,
  subtitle: string,
  style = 'blur',
): { info: CoverInfo; out: string } {
  const out = path.join(path.dirname(image), `cover-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`);
  const stdout = runPython(`
import json, sys
sys.path.insert(0, ${JSON.stringify(PACK_DIR)})
import cover
info = cover.compose_cover(${JSON.stringify(image)}, ${JSON.stringify(title)}, ${JSON.stringify(subtitle)},
                           out_path=${JSON.stringify(out)}, style=${JSON.stringify(style)})
box = info.get("image_box") or (0, 0, 0, 0)
sys.stdout.write(json.dumps({
    "width": info["size"][0], "height": info["size"][1], "style": info["style"],
    "titleSize": info["title_size"], "subtitleSize": info["subtitle_size"],
    "titleLines": info["title_lines"], "subtitleLines": info.get("subtitle_lines") or [],
    "imageBox": [box[0], box[1], box[2], box[3]], "ink": info.get("ink", ""),
}, ensure_ascii=False))
`);
  assert.ok(fs.existsSync(out), '封面文件应写出来');
  return { info: JSON.parse(stdout) as CoverInfo, out };
}

/** 读 JPEG 的像素尺寸（不为测试引入图像库）。 */
function jpegSize(file: string): { width: number; height: number } {
  const data = fs.readFileSync(file);
  assert.equal(data[0], 0xff, '不是 JPEG');
  assert.equal(data[1], 0xd8, '不是 JPEG');
  let offset = 2;
  while (offset < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1] as number;
    const length = data.readUInt16BE(offset + 2);
    // SOF0/SOF2 等帧头里带尺寸
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  throw new Error('没找到 JPEG 尺寸段');
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-spec-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('封面：画布 48:69、1200×1725', { skip: SKIP }, () => {
  withTempDir((dir) => {
    const image = makeImage(dir, 'square.png', 200, 200);
    const { info, out } = compose(image, '测试文集', '2026-10-15 09:00');
    assert.deepEqual(jpegSize(out), { width: 1200, height: 1725 });
    assert.equal(info.width, 1200);
    assert.equal(info.height, 1725);
    assert.equal(info.style, 'blur', '默认底色策略是模糊延伸');
  });
});

test('封面：图片顶部对齐、撑满宽度、等比缩放', { skip: SKIP }, () => {
  withTempDir((dir) => {
    // 4:3 横宽图：满宽 1200 → 高 900，等比
    const image = makeImage(dir, 'wide.png', 400, 300);
    const { info } = compose(image, '测试文集', '2026-10-15 09:00');
    const [x, y, w, h] = info.imageBox;
    assert.equal(x, 0, '满宽时贴左');
    assert.equal(y, 0, '顶部对齐');
    assert.equal(w, 1200);
    assert.equal(h, 900, '1200 × 300/400');
    assert.ok(Math.abs(w / h - 400 / 300) < 0.01, '宽高比必须与源图一致（不许拉伸）');
  });
});

test('封面：竖长图高度封顶 80%，宽度按比例、水平居中', { skip: SKIP }, () => {
  withTempDir((dir) => {
    // 1:3 竖长图：满宽会是 3600 高，必须封顶
    const image = makeImage(dir, 'tall.png', 200, 600);
    const { info } = compose(image, '测试文集', '2026-10-15 09:00');
    const [x, y, w, h] = info.imageBox;
    assert.equal(y, 0, '顶部对齐');
    assert.equal(h, 1380, '封顶＝1725 的 80%');
    assert.ok(w < 1200, '封顶后宽度按比例收窄');
    assert.ok(Math.abs(w / h - 200 / 600) < 0.01, '仍然等比');
    assert.ok(Math.abs(x + w / 2 - 600) <= 1, '水平居中');
  });
});

test('封面：副标题约为书名的 0.33 倍，书名不带书名号', { skip: SKIP }, () => {
  withTempDir((dir) => {
    const image = makeImage(dir, 'square.png', 200, 200);
    const { info } = compose(image, '《力量的账本》', '2026-10-15 09:00');
    const ratio = info.subtitleSize / info.titleSize;
    assert.ok(Math.abs(ratio - 0.33) <= 0.02, `副标题/书名 应约为 0.33，实际 ${ratio.toFixed(3)}`);
    const title = info.titleLines.join('');
    assert.ok(!title.includes('《') && !title.includes('》'), `书名号应被剥掉：${title}`);
    assert.equal(title, '力量的账本');
    assert.deepEqual(info.subtitleLines, ['2026-10-15 09:00']);
  });
});

test('封面：默认模糊延伸不是死色块', { skip: SKIP }, () => {
  withTempDir((dir) => {
    const image = makeImage(dir, 'square.png', 200, 200);
    const { out } = compose(image, '测试文集', '2026-10-15 09:00');
    // 图片只占顶部 1200 行：正下方这一行应当仍有明暗差异（同一张图的模糊区，不是单色）
    const deviation = Number(
      runPython(`
from PIL import Image
im = Image.open(${JSON.stringify(out)}).convert("RGB")
reds = [im.getpixel((x, 1220))[0] for x in range(0, 1200, 7)]
mean = sum(reds) / len(reds)
stdev = (sum((v - mean) ** 2 for v in reds) / len(reds)) ** 0.5
print(round(stdev, 2))
`).trim(),
    );
    assert.ok(deviation > 2, `模糊延伸区应有明暗变化（R 通道标准差 ${deviation}）`);
  });
});

test('封面：深色照片上自动换浅字', { skip: SKIP }, () => {
  withTempDir((dir) => {
    const image = path.join(dir, 'dark.png');
    runPython(`
from PIL import Image
im = Image.new("RGB", (200, 200), (12, 14, 18))
im.save(${JSON.stringify(image)})
`);
    const { info } = compose(image, '深色封面测试', '2026-10-15 09:00');
    assert.equal(info.ink, 'light', '深底下应当用浅字');
  });
});
