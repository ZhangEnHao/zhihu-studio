"""生成应用图标（Windows .ico / macOS .icns 所需的各个 PNG 尺寸）。

设计取向：
- 蓝色圆角方块（呼应知乎的品牌蓝），白色「知」字作主体，底部一条「书脊」暗示「文集/成书」；
- 画面只用大块面 + 一个汉字，16px 缩下去还认得出（任务栏、快捷方式、页签都能用）；
- 不用知乎官方 Logo 原图：那是它的商标，这里画一个自家的标识（同色系、不同图形）。

用法：
    python scripts/make-icons.py            # 生成 desktop/build/icon.png 等全套
产物：
    desktop/build/icon.png         1024×1024（electron-builder 的默认入口）
    desktop/build/icon-<n>.png     512/256/128/64/48/32/16
    desktop/build/icon.ico         Windows 多尺寸图标（exe / 快捷方式用它）
    desktop/build/favicon.png      Web 页签用（96×96）
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "desktop", "build")

BASE = 1024          # 主尺寸
SUPERSAMPLE = 2      # 超采样倍数：先画 2048 再缩到 1024，边缘更干净

# 知乎蓝
BLUE = (0, 132, 255)
BLUE_DARK = (0, 96, 199)
WHITE = (255, 255, 255)

FONT_CANDIDATES = ["msyhbd.ttc", "msyh.ttc", "simhei.ttf", "Deng.ttf", "simsun.ttc"]


def font_dir():
    return os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")


def load_font(size):
    for name in FONT_CANDIDATES:
        path = os.path.join(font_dir(), name)
        if os.path.isfile(path):
            try:
                return ImageFont.truetype(path, size, index=0)
            except OSError:
                continue
    print("警告：未找到中文字体，图标里的汉字会缺失", file=sys.stderr)
    return ImageFont.load_default()


def rounded_rect_mask(size, radius):
    """圆角矩形遮罩（图标外轮廓）。"""
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def draw_icon(size):
    """画一张 size×size 的图标（带圆角与内阴影感的渐变蓝底 + 白色「知」+ 书脊）。"""
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    # 1. 竖向渐变蓝底（上浅下深，模拟一点体积感）
    gradient = Image.new("RGB", (1, size))
    gdraw = ImageDraw.Draw(gradient)
    for y in range(size):
        t = y / float(size - 1)
        gdraw.point((0, y), fill=tuple(int(BLUE[i] * (1 - t) + BLUE_DARK[i] * t) for i in range(3)))
    canvas.paste(gradient.resize((size, size)), (0, 0))

    # 2. 圆角裁切（macOS/Windows 都按圆角图标显示更统一）
    radius = int(size * 0.22)
    base = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    base.paste(canvas, (0, 0), rounded_rect_mask(size, radius))
    canvas = base
    draw = ImageDraw.Draw(canvas)

    # 3. 白色「知」字：占画面主体，略偏上，给底部书脊留位置
    glyph = "知"
    font_size = int(size * 0.56)
    font = load_font(font_size)
    box = draw.textbbox((0, 0), glyph, font=font)
    text_w = box[2] - box[0]
    text_h = box[3] - box[1]
    x = (size - text_w) / 2 - box[0]
    y = (size - text_h) / 2 - box[1] - int(size * 0.10)
    draw.text((x, y), glyph, font=font, fill=WHITE)

    # 4. 底部「书脊」：两条圆角短横，暗示这是一本文集/一本书
    bar_h = max(2, int(size * 0.042))
    bar_w = int(size * 0.40)
    bar_x = (size - bar_w) // 2
    bar_y = int(size * 0.78)
    draw.rounded_rectangle(
        (bar_x, bar_y, bar_x + bar_w, bar_y + bar_h),
        radius=bar_h // 2,
        fill=(255, 255, 255, 235),
    )
    # 书脊上再压一条更细的线，读起来像「叠起来的册页」
    thin_h = max(2, int(size * 0.020))
    thin_w = int(size * 0.26)
    thin_x = (size - thin_w) // 2
    thin_y = bar_y + bar_h + int(size * 0.040)
    draw.rounded_rectangle(
        (thin_x, thin_y, thin_x + thin_w, thin_y + thin_h),
        radius=thin_h // 2,
        fill=(255, 255, 255, 150),
    )

    return canvas


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    big = draw_icon(BASE * SUPERSAMPLE)
    master = big.resize((BASE, BASE), Image.LANCZOS)
    master.save(os.path.join(OUT_DIR, "icon.png"), "PNG")
    print("icon.png", master.size)

    sizes = [512, 256, 128, 64, 48, 32, 16]
    for size in sizes:
        icon = master.resize((size, size), Image.LANCZOS)
        icon.save(os.path.join(OUT_DIR, f"icon-{size}.png"), "PNG")
    print("子尺寸：", ", ".join(str(size) for size in sizes))

    # ICO：Windows 用，内含多尺寸（exe 图标与桌面快捷方式都读它）
    ico_sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
    master.save(
        os.path.join(OUT_DIR, "icon.ico"),
        format="ICO",
        sizes=ico_sizes,
    )
    print("icon.ico →", ", ".join(f"{w}x{h}" for w, h in ico_sizes))

    # Web 页签：96px 够用，太大反而浪费
    master.resize((96, 96), Image.LANCZOS).save(os.path.join(OUT_DIR, "favicon.png"), "PNG")
    print("favicon.png 96")


if __name__ == "__main__":
    main()
