"""红戳检测用例（2026-12-22）：合成 PDF 验证命中/不命中与整页红底过滤。"""
import io

import pymupdf as fitz

from seal_detect import detect_seals


def _pdf(draw_red: bool, full_red: bool = False) -> bytes:
    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    if full_red:
        page.draw_rect(fitz.Rect(0, 0, 595, 842), color=(0.9, 0.05, 0.05), fill=(0.9, 0.05, 0.05))
    elif draw_red:
        # 印章尺度：半径 38pt 圆 ≈ 4500px@72dpi，占比约 1%
        page.draw_circle((300, 400), 38, color=(0.85, 0.05, 0.05), fill=(0.85, 0.05, 0.05))
    buf = io.BytesIO()
    doc.save(buf)
    doc.close()
    return buf.getvalue()


def test_detects_seal_scale_red():
    r = detect_seals(_pdf(draw_red=True))
    assert r["detected"] is True
    assert any(p["seal_scale"] for p in r["pages"])


def test_blank_page_not_detected():
    r = detect_seals(_pdf(draw_red=False))
    assert r["detected"] is False


def test_full_red_page_filtered():
    r = detect_seals(_pdf(draw_red=False, full_red=True))
    assert r["detected"] is False  # 整页红底不属印章尺度
