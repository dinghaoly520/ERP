"""页面朝向判定——纯逻辑，引擎由外面传进来（接线在 ocr_engine.detect_page_rotation）。

横着扫的证照、倒着放的页，整页送出去多半复读。做法分两步：
1. 引擎找出文字框，看字行是横的还是竖的——按每个框的长边投票。竖的占多数，说明页要转 90° 才正；
2. 把页转正之后，用引擎自带的 0/180 分类器看裁出来的字行哪头朝上，朝下的占多数就再转 180°。

判不出（字太少、横竖说不清）就是 0：按不用转处理。
"""
import numpy as np

# 比这小的框不算一行字（噪声、表格线、页码点）
MIN_LONG_EDGE = 12.0
MIN_SHORT_EDGE = 4.0
# 所有字行的长边加起来不到这个数：字太少，不判
MIN_TOTAL_WEIGHT = 60.0
# 一边要占到总长边的这个比例才算是横的／竖的
DOMINANCE = 0.7
# 朝下的字行要压过朝上的这个比例才判「原来头朝下」
FLIP_DOMINANCE = 0.6
FLIP_CONFIDENCE = 0.9      # 分类器说 180 的可信度要到这个数才算一票
UPRIGHT_CONFIDENCE = 0.5


def line_axis_vote(boxes) -> tuple:
    """文字框 → (横行的长边之和, 竖行的长边之和)。框点序是图像坐标下的 左上、右上、右下、左下。"""
    horizontal = vertical = 0.0
    for box in boxes or []:
        points = np.asarray(box, dtype=float).reshape(-1, 2)
        if len(points) < 4:
            continue
        first, second = points[1] - points[0], points[2] - points[1]
        lengths = (float(np.hypot(*first)), float(np.hypot(*second)))
        long_edge, short_edge = max(lengths), min(lengths)
        if long_edge < MIN_LONG_EDGE or short_edge < MIN_SHORT_EDGE:
            continue
        along = first if lengths[0] >= lengths[1] else second
        if abs(along[0]) >= abs(along[1]):
            horizontal += long_edge
        else:
            vertical += long_edge
    return horizontal, vertical


def decide_axis(horizontal: float, vertical: float):
    """→ 0（字行是横的）、90（字行是竖的：页要顺时针转 90° 才放平）、None（说不清）。"""
    total = horizontal + vertical
    if total < MIN_TOTAL_WEIGHT:
        return None
    if horizontal >= DOMINANCE * total:
        return 0
    if vertical >= DOMINANCE * total:
        return 90
    return None


def decide_flip(labels) -> bool:
    """字行放平之后哪头朝上。→ True = 原来头朝下。

    `labels` 每项是 (标签, 可信度[, 字行的宽])，标签 "0" 朝上、"180" 朝下；按字行的宽计票，没给宽就每行一票。
    """
    up = down = 0.0
    for item in labels or []:
        label, score = str(item[0]), float(item[1])
        width = float(item[2]) if len(item) > 2 else 1.0
        if label == "180":
            if score > FLIP_CONFIDENCE:
                down += width
        elif score > UPRIGHT_CONFIDENCE:
            up += width
    return down > up and down >= FLIP_DOMINANCE * (up + down)


def rotation_cw_to_upright(axis, upside_down: bool) -> int:
    """页要顺时针转多少度就正：0 / 90 / 180 / 270。"""
    return (axis + (180 if upside_down else 0)) % 360


def page_rotation(arr: np.ndarray, detect, classify) -> int:
    """→ 页面顺时针转多少度就正（0/90/180/270）。

    `detect(arr)` 用引擎找文字框；`classify(arr, boxes)` → 判 0/180 的票（见 `decide_flip`）。
    """
    boxes = detect(arr) or []
    axis = decide_axis(*line_axis_vote(boxes))
    if axis is None:
        return 0
    flat = arr if axis == 0 else np.ascontiguousarray(np.rot90(arr, k=-1))    # 顺时针 90°
    flat_boxes = boxes if axis == 0 else (detect(flat) or [])
    if not flat_boxes:
        return axis
    return rotation_cw_to_upright(axis, decide_flip(classify(flat, flat_boxes)))
