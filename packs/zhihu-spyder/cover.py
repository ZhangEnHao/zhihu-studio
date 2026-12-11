"""封面合成（Pillow）。

规格（与 zhihu-spyder 技能的 cover.py 一致，只更换底色策略）：

- 画布 48:69 → **1200 × 1725**
- 图片**顶部对齐、撑满宽度、等比缩放、绝不拉伸**；竖长图高度**封顶 80%**
- 图与下部的交界**羽化**，不出现硬接缝
- **书名粗体居中、自动折行、字号自适应**，**不带书名号**
- **副标题约为书名的 0.33 倍**
- 副标题内容固定为「已抓到的最新一篇的发表时间」（由调用方决定文案）

底色三种（`style`）：

| 值 | 做法 |
|---|---|
| `blur`（默认） | 下半用同一张图的**模糊放大区**延伸，再压一层极淡的纸色提亮 |
| `card` | 图在上，下半换米白纸色 ＋ 近黑字 |
| `bleed` | 图按 48:69 裁切铺满全页，底部渐变压暗，浅字压在图上 |

这条模块属于**引擎包**而不是宿主：宿主（Node）零依赖、不做像素活儿，
Pillow 已经是包的既有前提（`selftest` 里就在检查它）。
"""
import argparse
import logging
import os

from PIL import Image, ImageDraw, ImageFilter, ImageFont

logger = logging.getLogger(__name__)

WIDTH, HEIGHT = 1200, 1725          # 48:69
RATIO = (48, 69)
MAX_IMAGE_HEIGHT_RATIO = 0.80       # 竖长图的高度上限
FEATHER = 16                        # 交界羽化像素
TITLE_MAX_WIDTH_RATIO = 0.86
BLUR_RADIUS = 48
PAPER_MIX = 0.22                    # 模糊区与纸色的混合比例（极淡提亮）
PAPER = (245, 242, 234)
INK = (34, 44, 39)                  # 浅底上的深墨
INK_MUTED = (86, 98, 90)
LIGHT = (250, 250, 250)             # 深底上的浅字
LIGHT_MUTED = (214, 222, 216)
SUBTITLE_RATIO = 0.33               # 副标题 ≈ 书名的 0.33 倍
MIN_SUBTITLE_SIZE = 26

FONT_CANDIDATES_BOLD = ["msyhbd.ttc", "msyh.ttc", "simhei.ttf", "Deng.ttf", "simsun.ttc"]
FONT_CANDIDATES = ["msyh.ttc", "msyhbd.ttc", "Deng.ttf", "simhei.ttf", "simsun.ttc"]

STYLES = ("blur", "card", "bleed")


# ---------------------------------------------------------------- 字体
def _font_dir():
    return os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")


def find_font_path(bold=False):
    names = FONT_CANDIDATES_BOLD if bold else FONT_CANDIDATES
    for name in names:
        path = os.path.join(_font_dir(), name)
        if os.path.isfile(path):
            return path
    return None


def load_font(size, bold=False):
    """按候选表找中文字体；找不到就退回默认字体（会记一次 warning）。"""
    path = find_font_path(bold)
    if path:
        try:
            return ImageFont.truetype(path, max(1, int(size)), index=0)
        except OSError:
            pass
    logger.warning("未找到中文字体，封面文字可能显示为方块")
    return ImageFont.load_default()


# ---------------------------------------------------------------- 颜色
def mix(color_a, color_b, ratio):
    """ratio=0 返回 a，1 返回 b。"""
    return tuple(int(round(a * (1 - ratio) + b * ratio)) for a, b in zip(color_a, color_b))


def luminance(color):
    r, g, b = color[:3]
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255.0


def region_luminance(image, top, bottom, step=8):
    """区域内平均亮度（抽样即可，够用来决定深字还是浅字）。"""
    top = max(0, int(top))
    bottom = min(image.height, int(bottom))
    if bottom <= top:
        return 1.0
    total = 0.0
    count = 0
    pixels = image.load()
    for y in range(top, bottom, max(1, step)):
        for x in range(0, image.width, max(1, step * 2)):
            total += luminance(pixels[x, y])
            count += 1
    return total / count if count else 1.0


def strip_book_marks(text):
    """封面/书名里不要《》这类书名号（调用方通常已经剥过，这里兜底）。"""
    text = (text or "").strip()
    return text.strip("《》 ").strip() or text


# ---------------------------------------------------------------- 图片
def _load_rgb(path_or_image):
    image = path_or_image if isinstance(path_or_image, Image.Image) else Image.open(path_or_image)
    image.load()
    if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
        rgba = image.convert("RGBA")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.split()[-1])
        return flat
    return image.convert("RGB")


def fill_crop(image, width, height, focus_x=0.55, focus_y=0.55):
    """等比放大到铺满 width×height 再按焦点裁切——不拉伸。"""
    scale = max(width / float(image.width), height / float(image.height))
    new_w = max(1, int(round(image.width * scale)))
    new_h = max(1, int(round(image.height * scale)))
    big = image.resize((new_w, new_h), Image.LANCZOS)
    x = int((new_w - width) * focus_x)
    y = int((new_h - height) * focus_y)
    return big.crop((x, y, x + width, y + height))


def place_image(image, width, height):
    """按规格摆放图片：满宽、贴顶、等比、封顶 80%；封顶后水平居中。"""
    src_w, src_h = image.size
    new_w = width
    new_h = max(1, int(round(src_h * width / float(src_w))))
    capped = False
    if new_h > int(height * MAX_IMAGE_HEIGHT_RATIO):
        new_h = int(height * MAX_IMAGE_HEIGHT_RATIO)
        new_w = max(1, int(round(src_w * new_h / float(src_h))))
        capped = True
    scaled = image.resize((new_w, new_h), Image.LANCZOS)
    x_offset = (width - new_w) // 2
    return scaled, x_offset, new_w, new_h, capped


def blur_backdrop(image, width, height):
    """模糊延伸：同一张图铺满画布 → 高斯模糊 → 与纸色极淡混合 → 向下渐强提亮。"""
    backdrop = fill_crop(image, width, height).filter(ImageFilter.GaussianBlur(BLUR_RADIUS))
    backdrop = Image.blend(backdrop, Image.new("RGB", (width, height), PAPER), PAPER_MIX)
    shade = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    sdraw = ImageDraw.Draw(shade)
    for y in range(height):
        t = y / float(max(1, height - 1))
        sdraw.line([(0, y), (width, y)], fill=(255, 255, 255, int(70 * (t ** 1.6))))
    return Image.alpha_composite(backdrop.convert("RGBA"), shade).convert("RGB")


def feather_join(canvas, backdrop, x_offset, new_w, new_h, fill):
    """图片下缘与底色的交界羽化（逐行渐变，不出现硬接缝）。"""
    for i in range(FEATHER):
        y = new_h - FEATHER + i
        if y < 0 or y >= canvas.height:
            continue
        ratio = min(0.9, (i + 1) / float(FEATHER))
        row = canvas.crop((x_offset, y, x_offset + new_w, y + 1))
        target = (
            backdrop.crop((x_offset, y, x_offset + new_w, y + 1))
            if backdrop is not None
            else Image.new("RGB", row.size, fill)
        )
        canvas.paste(Image.blend(row, target, ratio), (x_offset, y))


# ---------------------------------------------------------------- 排版
def wrap_text(text, font, max_width, draw):
    lines, current = [], ""
    for char in text:
        trial = current + char
        if draw.textlength(trial, font=font) <= max_width or not current:
            current = trial
        else:
            lines.append(current)
            current = char
    if current:
        lines.append(current)
    return lines or [""]


def _fit_title(draw, title, subtitle, max_width, area_height):
    """字号自适应：从 104 往下试，直到行数 ≤3 且总高 ≤ 区域的 82%。"""
    size = 104
    while size > 40:
        font = load_font(size, bold=True)
        lines = wrap_text(title, font, max_width, draw)
        sub_size = max(MIN_SUBTITLE_SIZE, int(round(size * SUBTITLE_RATIO)))
        sub_font = load_font(sub_size)
        sub_lines = wrap_text(subtitle, sub_font, max_width, draw) if subtitle else []
        block_h = int(size * 1.32) * len(lines) + (
            (int(size * 0.5) + int(sub_size * 1.5) * len(sub_lines)) if sub_lines else 0
        )
        if block_h <= area_height * 0.82 and len(lines) <= 3:
            break
        size -= 4
    return size, lines, sub_lines


def draw_text_block(canvas, title, subtitle, area_top, area_bottom, ink, muted):
    """把书名与副标题居中画在 [area_top, area_bottom) 里。"""
    draw = ImageDraw.Draw(canvas)
    width = canvas.width
    max_width = int(width * TITLE_MAX_WIDTH_RATIO)
    area_height = max(1, area_bottom - area_top)

    size, lines, sub_lines = _fit_title(draw, title, subtitle, max_width, area_height)
    font = load_font(size, bold=True)
    line_h = int(size * 1.32)
    sub_size = max(MIN_SUBTITLE_SIZE, int(round(size * SUBTITLE_RATIO)))
    sub_font = load_font(sub_size)
    sub_line_h = int(sub_size * 1.5)
    gap = int(size * 0.5)
    block_h = line_h * len(lines) + ((gap + sub_line_h * len(sub_lines)) if sub_lines else 0)

    y = area_top + max(20, (area_height - block_h) // 2)
    for line in lines:
        line_w = draw.textlength(line, font=font)
        draw.text(((width - line_w) / 2, y), line, font=font, fill=ink)
        y += line_h
    if sub_lines:
        y += gap
        for line in sub_lines:
            line_w = draw.textlength(line, font=sub_font)
            draw.text(((width - line_w) / 2, y), line, font=sub_font, fill=muted)
            y += sub_line_h

    return {
        "title_lines": lines,
        "subtitle_lines": sub_lines,
        "title_size": size,
        "subtitle_size": sub_size,
        "text_rgb": ink,
    }


# ---------------------------------------------------------------- 主函数
def compose_cover(image, title, subtitle="", out_path=None, style="blur", size=(WIDTH, HEIGHT)):
    """合成封面并返回规格信息。

    image: 图片路径 / PIL.Image / bytes
    style: blur（默认）/ card / bleed
    """
    if style not in STYLES:
        raise ValueError("未知底色策略：%s（可选 %s）" % (style, " / ".join(STYLES)))
    width, height = int(size[0]), int(size[1])
    title = strip_book_marks(title) or "知乎文集"
    subtitle = (subtitle or "").strip()

    if isinstance(image, (bytes, bytearray)):
        from io import BytesIO

        source = _load_rgb(Image.open(BytesIO(image)))
    else:
        source = _load_rgb(image)
    src_w, src_h = source.size

    info = {
        "size": (width, height),
        "ratio": "48:69",
        "style": style,
        "image_source": (src_w, src_h),
    }

    if style == "bleed":
        canvas = fill_crop(source, width, height)
        overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        odraw = ImageDraw.Draw(overlay)
        start = int(height * 0.50)
        for y in range(start, height):
            t = (y - start) / float(height - start)
            odraw.line([(0, y), (width, y)], fill=(12, 16, 14, int(235 * (t ** 1.25))))
        canvas = Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB")
        drawn = draw_text_block(
            canvas, title, subtitle, int(height * 0.62), int(height * 0.94), LIGHT, LIGHT_MUTED
        )
        info.update({"image_box": (0, 0, width, height), "mode": "full-bleed", "ink": "light"})
    else:
        scaled, x_offset, new_w, new_h, capped = place_image(source, width, height)
        if style == "blur":
            backdrop = blur_backdrop(source, width, height)
            fill = mix(PAPER, (255, 255, 255), 0.15)
        else:
            backdrop = None
            fill = PAPER
            canvas = Image.new("RGB", (width, height), fill)

        if style == "blur":
            canvas = backdrop.copy()
        canvas.paste(scaled, (x_offset, 0))
        feather_join(canvas, backdrop, x_offset, new_w, new_h, fill)

        # 深底上压深墨看不清，按图片下方的亮度选字色
        lit = region_luminance(canvas, new_h, height) > 0.55
        ink, muted = (INK, INK_MUTED) if lit else (LIGHT, LIGHT_MUTED)
        drawn = draw_text_block(canvas, title, subtitle, new_h, height, ink, muted)
        info.update(
            {
                "image_box": (x_offset, 0, x_offset + new_w, new_h),
                "image_scaled": (new_w, new_h),
                "mode": "image-capped" if capped else "image-full-width",
                "ink": "dark" if lit else "light",
            }
        )

    info.update(drawn)

    if out_path:
        directory = os.path.dirname(os.path.abspath(out_path))
        if directory:
            os.makedirs(directory, exist_ok=True)
        canvas.save(out_path, "JPEG", quality=92, optimize=True, progressive=True)
        info["path"] = out_path
        info["bytes"] = os.path.getsize(out_path)
    return info


def main():
    parser = argparse.ArgumentParser(description="合成 48:69 电子书封面（默认模糊延伸）")
    parser.add_argument("--image", required=True, help="图片路径（通常是作者头像）")
    parser.add_argument("--title", required=True, help="书名（书名号会被剥掉）")
    parser.add_argument("--subtitle", default="", help="副标题（最新一篇的发表时间）")
    parser.add_argument("--out", default="cover.jpg", help="输出路径")
    parser.add_argument("--style", default="blur", choices=list(STYLES))
    args = parser.parse_args()
    info = compose_cover(args.image, args.title, args.subtitle, args.out, args.style)
    for key, value in info.items():
        print("%s: %s" % (key, value))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    main()
