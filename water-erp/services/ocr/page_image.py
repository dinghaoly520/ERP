"""页图预处理——纯图像函数，不碰识别引擎、不联网。

难页（红章压字、横着扫的证照、小字密排的截图）补救时用：去红章、红通道、二值化、上下分条、转正、存成 PNG。
阈值与分法出自 2026-12-04 在五份真实难页上的实验（数据记在 ARCHITECTURE.md「难页补救」一节），
改动后跑 `python ocr_quality_check.py`。
"""
import io

import numpy as np
from PIL import Image

# 上下两条在页面中间重叠多少：重叠带是它的两倍，每行字至少完整落在一条里。
# 数只写在 text_fusion 里一处：拼回一页时去掉重叠带里的行要按它估（text_fusion.STRIP_OVERLAP_SHARE）
from text_fusion import STRIP_OVERLAP  # noqa: E402

# 一个像素的红比绿、蓝里较高的那个高出这么多，算「明显偏红」——红章的颜色
RED_DIFF_THRESHOLD = 40


def remove_red(img: Image.Image, threshold: int = RED_DIFF_THRESHOLD) -> Image.Image:
    """去红章：偏红的像素变白，其余按亮度变灰度。

    章盖住的黑字（像素不发红）留着；章自己的笔画整段去掉，暗红的也去掉（章画得厚的地方是暗红）。
    代价是章上的红字（印章文字、红笔批注）一并没有了——调用方要给这类页带上「请对照原件」的标记。
    """
    arr = np.asarray(img.convert("RGB"), dtype=np.int32)
    redness = arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])
    gray = (arr[..., 0] * 299 + arr[..., 1] * 587 + arr[..., 2] * 114) // 1000
    return Image.fromarray(np.where(redness > threshold, 255, gray).astype(np.uint8), mode="L")


def red_channel(img: Image.Image) -> Image.Image:
    """只取红通道：红章在红通道里接近白底，黑字还是黑的。"""
    return Image.fromarray(np.asarray(img.convert("RGB"))[..., 0], mode="L")


def binarize(img: Image.Image) -> Image.Image:
    """大津法二值化：只剩纯黑纯白。"""
    gray = np.asarray(img.convert("L"))
    levels = np.arange(256, dtype=np.float64)
    hist = np.bincount(gray.ravel(), minlength=256).astype(np.float64)
    background = np.cumsum(hist)                       # 不大于这一灰度的像素
    foreground = gray.size - background
    sum_background = np.cumsum(hist * levels)
    mean_background = sum_background / np.maximum(background, 1)
    mean_foreground = (sum_background[-1] - sum_background) / np.maximum(foreground, 1)
    # 两类之间的差距：两类的像素数之积 × 两类平均灰度之差的平方，取让它最大的那个灰度当分界
    between = np.zeros(256)
    both_sides = (background > 0) & (foreground > 0)
    between[both_sides] = (background[both_sides] * foreground[both_sides]
                           * (mean_background[both_sides] - mean_foreground[both_sides]) ** 2)
    threshold = int(np.argmax(between))
    return Image.fromarray(np.where(gray > threshold, 255, 0).astype(np.uint8), mode="L")


def split_strips(img: Image.Image, overlap: float = STRIP_OVERLAP) -> list:
    """上下两条：[("top", 框, 图), ("bot", 框, 图)]，框是 (左, 上, 右, 下)。

    整页送出去容易复读，切开稳一些；只切一刀，行不会被切断（重叠带里同一行会出现在两条里，拼回时去掉）。
    """
    width, height = img.size
    middle = height // 2
    band = max(1, int(round(height * overlap / 2)))
    top_bottom = min(height, middle + band)
    bottom_top = max(0, middle - band)
    return [
        ("top", (0, 0, width, top_bottom), img.crop((0, 0, width, top_bottom))),
        ("bot", (0, bottom_top, width, height), img.crop((0, bottom_top, width, height))),
    ]


def rotate_cw(img: Image.Image, degrees: int) -> Image.Image:
    """顺时针转 90° 的整数倍。"""
    degrees %= 360
    if degrees == 0:
        return img
    turns = {
        90: Image.Transpose.ROTATE_270,     # PIL 的名字按逆时针数
        180: Image.Transpose.ROTATE_180,
        270: Image.Transpose.ROTATE_90,
    }
    if degrees not in turns:
        raise ValueError(f"只能转 90° 的整数倍，收到 {degrees}")
    return img.transpose(turns[degrees])


def to_png(img: Image.Image) -> bytes:
    """存成 PNG，不带任何附加信息。按像素重新建图再存：来源图带着的分辨率、色彩描述、说明文字不跟过来。"""
    clean = Image.frombytes(img.mode, img.size, img.tobytes())
    buffer = io.BytesIO()
    clean.save(buffer, format="PNG")
    return buffer.getvalue()
