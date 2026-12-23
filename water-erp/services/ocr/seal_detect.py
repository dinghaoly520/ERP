"""红戳检测（2026-12-22，spec docs/superpowers/specs/2026-12-22-contract-verify-design.md 追加）：
合同校验的「签字盖章终版」判定需要红色印记的客观证据——把 PDF 各页低清渲染后统计
红色主导像素（红章物理特征），供接口侧并入判定依据。纯像素统计，不做图形理解。

判定口径：单页红色占比落在 [0.1%, 20%] 且红色像素 ≥ 400 视为「检出印章尺度红色印记」
（下限滤噪点，上限滤整页红底）；detected=任一页命中。返回逐页数据供证据展示。
"""
from typing import Any, Dict, List

import numpy as np
import pymupdf as fitz

_RENDER_DPI = 72
_MIN_RATIO = 0.001
_MAX_RATIO = 0.20
_MIN_PIXELS = 400


def detect_seals(pdf_bytes: bytes, max_pages: int = 40) -> Dict[str, Any]:
    pages: List[Dict[str, Any]] = []
    detected = False
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        count = min(doc.page_count, max_pages)
        for i in range(count):
            pix = doc[i].get_pixmap(dpi=_RENDER_DPI)
            arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, :3].astype(np.int16)
            r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
            red_mask = (r > 140) & ((r - g) > 50) & ((r - b) > 50)
            red_pixels = int(red_mask.sum())
            total = int(red_mask.size)
            ratio = red_pixels / total if total else 0.0
            hit = (_MIN_RATIO <= ratio <= _MAX_RATIO) and red_pixels >= _MIN_PIXELS
            detected = detected or hit
            if red_pixels > 0:
                pages.append({"page": i + 1, "red_pixels": red_pixels, "red_ratio": round(ratio, 6), "seal_scale": hit})
    return {"detected": detected, "rendered_pages": count, "pages": pages}
